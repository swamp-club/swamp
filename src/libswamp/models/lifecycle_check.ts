// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import type { DefinitionRepository } from "../../domain/definitions/repositories.ts";
import type { DefinitionId } from "../../domain/definitions/definition.ts";
import { UserError } from "../../domain/errors.ts";
import { vaultlessRefusingEvaluate } from "../../domain/expressions/expression_evaluation_service.ts";
import {
  decideTransition,
  isInvalidLifecycle,
  LIFECYCLE_ERROR_CODES,
  lifecycleRefusal,
  lifecycleTypeDefinition,
  requiresRefusal,
  resolveLifecycle,
} from "../../domain/models/lifecycle.ts";
import {
  adoptRefusal,
  adoptState,
} from "../../domain/models/lifecycle_adopt.ts";
import { evaluateRequires } from "../../domain/models/lifecycle_requires.ts";
import { readLifecycleRecord } from "../../domain/models/lifecycle_store.ts";
import { lifecycleRequiresInputs } from "../../domain/models/method_execution_service.ts";
import { inferMethodKind } from "../../domain/models/model.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import { behaviorNotFound, type SwampError } from "../errors.ts";

export interface ModelLifecycleCheckData {
  modelId: string;
  modelName: string;
  modelType: string;
  method: string;
  /** null when the record cannot be read */
  state: string | null;
  /** whether a run started now would pass the lifecycle gate */
  allowed: boolean;
  /** where the run would move the behavior; absent when it keeps the state */
  to?: string;
  /** set when the method's limit is used up, so the run goes to then */
  limited?: true;
  /** the refusal code a run would get, when allowed is false */
  code?: string;
  message?: string;
  /** absent when the transition has no condition */
  condition?: {
    when: string;
    /** skipped for a read method or a run its limit redirects */
    result: "met" | "not_met" | "failed" | "skipped";
  };
}

export type ModelLifecycleCheckEvent =
  | { kind: "checking" }
  | { kind: "completed"; data: ModelLifecycleCheckData }
  | { kind: "error"; error: SwampError };

export interface ModelLifecycleCheckInput {
  modelType: ModelType;
  modelId: string;
  method: string;
}

export interface ModelLifecycleCheckDeps {
  definitionRepo: DefinitionRepository;
  dataRepo: UnifiedDataRepository;
}

export function createModelLifecycleCheckDeps(
  definitionRepo: DefinitionRepository,
  dataRepo: UnifiedDataRepository,
): ModelLifecycleCheckDeps {
  return { definitionRepo, dataRepo };
}

/** takes no lock, so its answer is a snapshot the gate decides again at run time */
export async function* modelLifecycleCheck(
  _ctx: LibSwampContext,
  deps: ModelLifecycleCheckDeps,
  input: ModelLifecycleCheckInput,
): AsyncIterable<ModelLifecycleCheckEvent> {
  yield* withGeneratorSpan(
    "swamp.model.lifecycle.check",
    { "model.id": input.modelId },
    (async function* () {
      yield { kind: "checking" };
      const type = input.modelType;
      const definition = await deps.definitionRepo.findById(
        type,
        input.modelId as DefinitionId,
      );
      if (!definition) {
        yield { kind: "error", error: behaviorNotFound(input.modelId) };
        return;
      }
      const modelDef = await lifecycleTypeDefinition(type);
      const method = modelDef?.methods[input.method];
      if (
        !modelDef || !method || !Object.hasOwn(modelDef.methods, input.method)
      ) {
        yield {
          kind: "error",
          error: {
            code: "method_not_found",
            message:
              `"${definition.name}" (${type.normalized}) has no method "${input.method}".`,
          },
        };
        return;
      }
      const resolved = resolveLifecycle(modelDef, definition);
      if (!resolved) {
        yield {
          kind: "error",
          error: {
            code: "lifecycle_absent",
            message:
              `"${definition.name}" has no lifecycle, so every method may run.`,
          },
        };
        return;
      }
      const base = {
        modelId: definition.id,
        modelName: definition.name,
        modelType: type.normalized,
        method: input.method,
      };
      if (isInvalidLifecycle(resolved)) {
        yield {
          kind: "completed",
          data: {
            ...base,
            state: null,
            allowed: false,
            code: LIFECYCLE_ERROR_CODES.lifecycleInvalid,
            message: resolved.invalid,
          },
        };
        return;
      }
      const key = { repo: deps.dataRepo, type, modelId: definition.id };
      const stored = await readLifecycleRecord(key);
      if (stored.kind === "unreadable") {
        yield {
          kind: "completed",
          data: {
            ...base,
            state: null,
            allowed: false,
            code: LIFECYCLE_ERROR_CODES.lifecycleInvalid,
            message:
              `The lifecycle record of "${definition.name}" cannot be read.`,
          },
        };
        return;
      }
      const record = stored.kind === "read" ? stored.value : undefined;
      const adoption = record === undefined
        ? await adoptState(resolved.lifecycle, {
          repo: deps.dataRepo,
          type,
          behavior: { id: definition.id, name: definition.name },
          resources: modelDef.resources,
        })
        : undefined;
      if (adoption?.kind === "invalid") {
        const refused = adoptRefusal(
          { behavior: definition.name, method: input.method },
          adoption.reason,
        );
        yield {
          kind: "completed",
          data: {
            ...base,
            state: null,
            allowed: false,
            ...(refused.code ? { code: refused.code } : {}),
            message: refused.message,
          },
        };
        return;
      }
      const adopted = adoption?.kind === "adopted" ? adoption.state : undefined;
      const state = record?.state ?? adopted ?? resolved.lifecycle.initial;
      const subject = { behavior: definition.name, method: input.method };
      const decision = decideTransition({
        resolved,
        record,
        ...(adopted !== undefined ? { adopted } : {}),
        method: input.method,
        kind: inferMethodKind(input.method, method),
      });
      const refusal = lifecycleRefusal(decision, subject);
      if (refusal || decision.outcome !== "allowed") {
        yield {
          kind: "completed",
          data: {
            ...base,
            state,
            allowed: false,
            code: refusal?.code ?? decision.outcome,
            message: refusal?.message ?? decision.outcome,
          },
        };
        return;
      }
      const requires =
        Object.hasOwn(resolved.lifecycle.transitions, input.method)
          ? resolved.lifecycle.transitions[input.method].requires
          : undefined;
      const moves = {
        ...(decision.to === undefined ? {} : { to: decision.to }),
        ...(decision.limited ? { limited: true as const } : {}),
      };
      if (requires === undefined) {
        yield {
          kind: "completed",
          data: { ...base, state, allowed: true, ...moves },
        };
        return;
      }
      if (decision.from === undefined || decision.limited) {
        yield {
          kind: "completed",
          data: {
            ...base,
            state,
            allowed: true,
            ...moves,
            condition: { when: requires.when, result: "skipped" },
          },
        };
        return;
      }
      try {
        const outcome = await evaluateRequires(
          requires,
          lifecycleRequiresInputs({
            definition,
            modelDef,
            method,
            methodName: input.method,
            dataRepository: deps.dataRepo,
            modelType: type,
            record,
            state,
          }),
          vaultlessRefusingEvaluate(),
        );
        if (outcome.kind === "met") {
          yield {
            kind: "completed",
            data: {
              ...base,
              state,
              allowed: true,
              ...moves,
              condition: { when: requires.when, result: "met" },
            },
          };
          return;
        }
        const refused = requiresRefusal(outcome, subject);
        yield {
          kind: "completed",
          data: {
            ...base,
            state,
            allowed: false,
            code: refused.code,
            message: refused.message,
            condition: { when: requires.when, result: outcome.kind },
          },
        };
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        yield {
          kind: "error",
          error: {
            code: error.code ?? "validation_failed",
            message: error.message,
          },
        };
      }
    })(),
  );
}

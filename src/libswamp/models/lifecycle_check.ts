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
import { lifecycleTypeDefinition } from "../../domain/models/lifecycle.ts";
import { decideLifecycleGate } from "../../domain/models/method_execution_service.ts";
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
            code: "unknown_method",
            message:
              `Unknown method '${input.method}' for type '${type.normalized}'. Available methods: ${
                Object.keys(modelDef?.methods ?? {}).join(", ") || "none"
              }`,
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
      let outcome;
      try {
        outcome = await decideLifecycleGate({
          definition,
          modelDef,
          method,
          methodName: input.method,
          dataRepository: deps.dataRepo,
          modelType: type,
        });
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        yield {
          kind: "error",
          error: {
            code: error.code ?? "validation_failed",
            message: error.message,
          },
        };
        return;
      }
      switch (outcome.kind) {
        case "ungated":
          yield {
            kind: "error",
            error: {
              code: "lifecycle_absent",
              message:
                `"${definition.name}" has no lifecycle, so every method may run.`,
            },
          };
          return;
        case "read_only":
          yield {
            kind: "completed",
            data: { ...base, state: outcome.state ?? null, allowed: true },
          };
          return;
        case "refused":
          yield {
            kind: "completed",
            data: {
              ...base,
              state: outcome.state ?? null,
              allowed: false,
              ...(outcome.error.code ? { code: outcome.error.code } : {}),
              message: outcome.error.message,
              ...(outcome.condition ? { condition: outcome.condition } : {}),
            },
          };
          return;
        case "allowed":
          yield {
            kind: "completed",
            data: {
              ...base,
              state: outcome.state,
              allowed: true,
              ...(outcome.decision.to === undefined
                ? {}
                : { to: outcome.decision.to }),
              ...(outcome.decision.limited ? { limited: true as const } : {}),
              ...(outcome.condition ? { condition: outcome.condition } : {}),
            },
          };
      }
    })(),
  );
}

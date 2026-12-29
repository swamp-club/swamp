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
import { UserError } from "../../domain/errors.ts";
import {
  attachedLifecycleSelects,
  describeLifecycleSelect,
  isInvalidLifecycle,
  LIFECYCLE_ERROR_CODES,
  lifecycleTypeDefinition,
  resolveLifecycle,
} from "../../domain/models/lifecycle.ts";
import { setLifecycleState } from "../../domain/models/lifecycle_store.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import type { DefinitionId } from "../../domain/definitions/definition.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import { behaviorNotFound, type SwampError } from "../errors.ts";
import { withUnitOfWork } from "../unit_of_work.ts";

export interface ModelLifecycleSetData {
  modelId: string;
  modelName: string;
  modelType: string;
  state: string;
  /** null when the record it replaced could not be read */
  previousState: string | null;
  /** the run whose lost transition this repair cleared */
  settledRunId?: string;
  /** an intent that could not be read was replaced by a settled one */
  clearedUnreadableIntent?: true;
}

export type ModelLifecycleSetEvent =
  | { kind: "setting" }
  | { kind: "completed"; data: ModelLifecycleSetData }
  | { kind: "error"; error: SwampError };

/**
 * the definition the caller authorized and locked, by type and id: an id can
 * repeat across types, so it alone could reach another type's behavior
 */
export interface ModelLifecycleSetInput {
  modelType: ModelType;
  modelId: string;
  state: string;
}

export interface ModelLifecycleSetDeps {
  definitionRepo: DefinitionRepository;
  dataRepo: UnifiedDataRepository;
}

export function createModelLifecycleSetDeps(
  definitionRepo: DefinitionRepository,
  dataRepo: UnifiedDataRepository,
): ModelLifecycleSetDeps {
  return { definitionRepo, dataRepo };
}

/** the caller holds the behavior's lock */
export async function* modelLifecycleSet(
  ctx: LibSwampContext,
  deps: ModelLifecycleSetDeps,
  input: ModelLifecycleSetInput,
): AsyncIterable<ModelLifecycleSetEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.model.lifecycle.set",
      { "model.id": input.modelId },
      (async function* () {
        yield { kind: "setting" };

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
        const resolved = modelDef
          ? resolveLifecycle(modelDef, definition)
          : undefined;
        if (resolved && isInvalidLifecycle(resolved)) {
          yield {
            kind: "error",
            error: {
              code: LIFECYCLE_ERROR_CODES.lifecycleInvalid,
              message: `The lifecycle of "${definition.name}" cannot be ` +
                `used, so its state cannot be set: ${resolved.invalid}`,
            },
          };
          return;
        }
        // the type has lifecycles, but none selects this definition
        const selects = modelDef && !resolved
          ? attachedLifecycleSelects(type)
          : [];
        if (!resolved && selects.length > 0) {
          yield {
            kind: "error",
            error: {
              code: LIFECYCLE_ERROR_CODES.notSelected,
              message:
                `"${definition.name}" is not selected by any lifecycle ` +
                `attached to ${type.normalized} (${
                  selects.map((s) =>
                    `${s.owner}: ${describeLifecycleSelect(s.select)}`
                  ).join("; ")
                }). Change its name or tags, or the lifecycle's select.`,
            },
          };
          return;
        }
        if (!resolved) {
          yield {
            kind: "error",
            error: {
              code: "lifecycle_absent",
              message:
                `"${definition.name}" is a ${type.normalized} behavior, whose type has no lifecycle.`,
            },
          };
          return;
        }

        try {
          const result = await setLifecycleState(
            {
              repo: deps.dataRepo,
              type,
              modelId: definition.id,
              behaviorName: definition.name,
            },
            resolved,
            input.state,
            {
              name: definition.name,
              ...(modelDef?.resources ? { resources: modelDef.resources } : {}),
            },
          );
          yield {
            kind: "completed",
            data: {
              modelId: definition.id,
              modelName: definition.name,
              modelType: type.normalized,
              ...result,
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
    ));
}

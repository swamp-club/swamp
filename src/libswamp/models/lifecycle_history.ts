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
import type { LifecycleChain } from "../../domain/models/lifecycle.ts";
import { readLifecycleHistory } from "../../domain/models/lifecycle_store.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import { behaviorNotFound, type SwampError } from "../errors.ts";

export const LIFECYCLE_HISTORY_DEFAULT_LIMIT = 50;
export const LIFECYCLE_HISTORY_MAX_LIMIT = 500;

export type LifecycleHistoryRecord =
  | {
    version: number;
    state: string;
    previousState: string | null;
    method: string | null;
    setByHand: boolean;
    transitionedAt: string;
    runId?: string;
    counts?: Record<string, number>;
    limited?: true;
    chain?: LifecycleChain;
  }
  | { version: number; unreadable: true };

export interface ModelLifecycleHistoryData {
  modelId: string;
  modelName: string;
  modelType: string;
  /** newest first */
  records: LifecycleHistoryRecord[];
  /** pass as before for the next page; absent when none are older */
  nextBefore?: number;
}

export type ModelLifecycleHistoryEvent =
  | { kind: "reading" }
  | { kind: "completed"; data: ModelLifecycleHistoryData }
  | { kind: "error"; error: SwampError };

/** the definition the caller found and authorized, by type and id */
export interface ModelLifecycleHistoryInput {
  modelType: ModelType;
  modelId: string;
  limit?: number;
  before?: number;
}

export interface ModelLifecycleHistoryDeps {
  definitionRepo: DefinitionRepository;
  dataRepo: UnifiedDataRepository;
}

export function createModelLifecycleHistoryDeps(
  definitionRepo: DefinitionRepository,
  dataRepo: UnifiedDataRepository,
): ModelLifecycleHistoryDeps {
  return { definitionRepo, dataRepo };
}

export async function* modelLifecycleHistory(
  _ctx: LibSwampContext,
  deps: ModelLifecycleHistoryDeps,
  input: ModelLifecycleHistoryInput,
): AsyncIterable<ModelLifecycleHistoryEvent> {
  yield* withGeneratorSpan(
    "swamp.model.lifecycle.history",
    { "model.id": input.modelId },
    (async function* () {
      yield { kind: "reading" };
      const limit = input.limit ?? LIFECYCLE_HISTORY_DEFAULT_LIMIT;
      if (
        !Number.isInteger(limit) || limit < 1 ||
        limit > LIFECYCLE_HISTORY_MAX_LIMIT
      ) {
        yield {
          kind: "error",
          error: {
            code: "validation_failed",
            message:
              `--limit must be a whole number from 1 to ${LIFECYCLE_HISTORY_MAX_LIMIT}.`,
          },
        };
        return;
      }
      if (
        input.before !== undefined &&
        (!Number.isInteger(input.before) || input.before < 1)
      ) {
        yield {
          kind: "error",
          error: {
            code: "validation_failed",
            message: "--before must be a version number, 1 or more.",
          },
        };
        return;
      }
      const type = input.modelType;
      const definition = await deps.definitionRepo.findById(
        type,
        input.modelId as DefinitionId,
      );
      if (!definition) {
        yield { kind: "error", error: behaviorNotFound(input.modelId) };
        return;
      }
      const page = await readLifecycleHistory(
        { repo: deps.dataRepo, type, modelId: definition.id },
        {
          limit,
          ...(input.before !== undefined ? { before: input.before } : {}),
        },
      );
      // a behavior with no lifecycle, or none any longer, simply has no records
      yield {
        kind: "completed",
        data: {
          modelId: definition.id,
          modelName: definition.name,
          modelType: type.normalized,
          records: page.entries.map((entry) => {
            if ("unreadable" in entry) return entry;
            const r = entry.record;
            return {
              version: entry.version,
              state: r.state,
              previousState: r.previousState,
              method: r.method,
              setByHand: r.method === null,
              transitionedAt: r.transitionedAt,
              ...(r.runId !== undefined ? { runId: r.runId } : {}),
              ...(r.counts !== undefined ? { counts: r.counts } : {}),
              ...(r.limited ? { limited: true as const } : {}),
              ...(r.chain !== undefined ? { chain: r.chain } : {}),
            };
          }),
          ...(page.nextBefore !== undefined
            ? { nextBefore: page.nextBefore }
            : {}),
        },
      };
    })(),
  );
}

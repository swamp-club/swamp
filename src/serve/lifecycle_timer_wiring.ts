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

import { FIRING_REFUSAL_CODES } from "../domain/models/firing_anchor.ts";
import {
  isInvalidLifecycle,
  LIFECYCLE_ERROR_CODES,
  type LifecycleDefinition,
  resolveLifecycle,
} from "../domain/models/lifecycle.ts";
import type { TimerSkipReason } from "../domain/models/lifecycle_timer.ts";
import { readLifecycleRecordVersioned } from "../domain/models/lifecycle_store.ts";
import type { ModelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { ModelMethodRunEvent } from "../libswamp/models/run.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type {
  LifecycleTimerIndexDeps,
  TimerBehavior,
} from "./lifecycle_timer_index.ts";
import type { TimerFireOutcome } from "./lifecycle_timer_service.ts";

const logger = getSwampLogger(["serve", "lifecycle-timers"]);

function declaresTimers(lifecycle: LifecycleDefinition | undefined): boolean {
  return lifecycle?.timers !== undefined && lifecycle.timers.length > 0;
}

export function registryTimerTypes(registry: ModelRegistry): string[] {
  const types: string[] = [];
  for (const type of registry.types()) {
    const definition = registry.get(type);
    if (definition === undefined) continue;
    const attached = [...registry.lifecycleAttachmentsOf(type).applied.values()]
      .some((attachment) => declaresTimers(attachment.lifecycle));
    if (declaresTimers(definition.lifecycle) || attached) {
      types.push(type.normalized);
    }
  }
  return types;
}

/** loads what the catalog cannot rule out, so an unloaded type's timers are found */
export async function loadedTimerTypes(
  registry: ModelRegistry,
): Promise<string[]> {
  const { bearing, unverified } = registry.timerBearingTypes();
  for (const type of [...bearing, ...unverified]) {
    if (registry.get(type) !== undefined) continue;
    try {
      await registry.getOrLoad(type);
    } catch (error) {
      logger
        .warn`Loading ${type} to find its lifecycle timers failed: ${error}`;
    }
  }
  return registryTimerTypes(registry);
}

export function lifecycleTimerIndexDeps(
  registry: ModelRegistry,
  repoContext: Pick<RepositoryContext, "definitionRepo" | "unifiedDataRepo">,
): LifecycleTimerIndexDeps {
  return {
    timerTypes: () => loadedTimerTypes(registry),
    behaviorsOf: async (type) =>
      (await repoContext.definitionRepo.findAll(ModelType.create(type))).map(
        (definition): TimerBehavior => ({
          id: definition.id,
          name: definition.name,
          type,
          tags: definition.tags,
        }),
      ),
    lifecycleOf: (behavior) => {
      const source = registry.get(behavior.type);
      if (source === undefined) return undefined;
      const resolved = resolveLifecycle(source, {
        name: behavior.name,
        tags: behavior.tags ?? {},
      });
      return resolved === undefined || isInvalidLifecycle(resolved)
        ? undefined
        : resolved.lifecycle;
    },
    readRecord: (behavior) =>
      readLifecycleRecordVersioned({
        repo: repoContext.unifiedDataRepo,
        type: ModelType.create(behavior.type),
        modelId: behavior.id,
      }),
  };
}

const SKIPPED_BY_CODE: ReadonlyMap<string, TimerSkipReason> = new Map([
  [FIRING_REFUSAL_CODES.stale, "stale"],
  [FIRING_REFUSAL_CODES.transition_pending, "transition_pending"],
  [LIFECYCLE_ERROR_CODES.wrongState, "wrong_state"],
  [LIFECYCLE_ERROR_CODES.remoteUnsupported, "remote_unsupported"],
]);

/**
 * what a timer's run came to, from the events it produced; with none, the run
 * never started (its lock or its setup failed), so it is tried again
 */
export function timerFireOutcome(
  events: readonly ModelMethodRunEvent[],
  thrown?: unknown,
): TimerFireOutcome {
  if (events.length === 0) {
    return {
      kind: "retry",
      error: thrown instanceof Error
        ? thrown.message
        : String(thrown ?? "no run events"),
    };
  }
  for (const event of events) {
    if (event.kind === "completed" || event.kind === "cancelled") {
      return event.kind === "completed" && event.run.status === "succeeded"
        ? { kind: "ran", runId: event.run.outputId }
        : {
          kind: "failed",
          errorCode: `method_${event.run.status}`,
          runId: event.run.outputId,
        };
    }
    if (event.kind === "error") {
      const reason = SKIPPED_BY_CODE.get(event.error.code);
      return reason !== undefined
        ? { kind: "skipped", reason }
        : { kind: "failed", errorCode: event.error.code };
    }
  }
  return { kind: "failed", errorCode: "method_execution_failed" };
}

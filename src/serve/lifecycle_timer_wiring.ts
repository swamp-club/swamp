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
import type { ActiveRunRegistry } from "./active_run_registry.ts";
import type { DueTimer } from "./lifecycle_timer_index.ts";
import { RunEventBuffer } from "./run_event_buffer.ts";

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
    // a registered type too: the extension attaching its lifecycle may still be loading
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
      (await repoContext.definitionRepo.findAllIncludingAuto(
        ModelType.create(type),
      )).map(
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
  [LIFECYCLE_ERROR_CODES.requiresNotMet, "requires_not_met"],
]);

/**
 * only a run with no events (its lock failed) or one aborted before it executed
 * is tried again at once; any other failure before executing is marked
 * beforeExecuting, which the timer service retries a bounded number of times
 */
export function timerFireOutcome(
  events: readonly ModelMethodRunEvent[],
  thrown?: unknown,
  aborted = false,
): TimerFireOutcome {
  // aborted before it executed, it did nothing, so it is tried again; after,
  // it may have, so it is a failed firing a person repairs
  const executed = events.some((event) => event.kind === "executing");
  if (events.length === 0 || (aborted && !executed)) {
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
      if (reason !== undefined) return { kind: "skipped", reason };
      return executed ? { kind: "failed", errorCode: event.error.code } : {
        kind: "failed",
        errorCode: event.error.code,
        beforeExecuting: true,
      };
    }
  }
  return executed ? { kind: "failed", errorCode: "method_execution_failed" } : {
    kind: "failed",
    errorCode: "method_execution_failed",
    beforeExecuting: true,
  };
}

const TIMER_RUN_BUFFER_CAPACITY = 1_000;

export interface FiringSubject {
  behavior: TimerBehavior;
  method: string;
  label: string;
}

export function timerFiringSubject(due: DueTimer): FiringSubject {
  return {
    behavior: due.entry.behavior,
    method: due.armed.timer.run,
    label: due.armed.name,
  };
}

/**
 * runs a firing as a registered run, so shutdown keeps its writer markers and
 * cancel reaches it; a run the registry refuses never started
 */
export async function fireAsRegisteredRun(
  registry: Pick<ActiveRunRegistry, "register" | "deregister"> | undefined,
  subject: FiringSubject,
  initiatedBy: string,
  signal: AbortSignal,
  run: (
    signal: AbortSignal,
    onEvent: (event: ModelMethodRunEvent) => void,
  ) => Promise<void>,
): Promise<TimerFireOutcome> {
  if (signal.aborted) return { kind: "retry", error: "serve is stopping" };
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const runId = crypto.randomUUID();
  let settle!: () => void;
  const completion = new Promise<void>((resolve) => {
    settle = resolve;
  });
  try {
    registry?.register({
      runId,
      kind: "method-run",
      resourceName: subject.behavior.name,
      resourceId: subject.behavior.id,
      methodName: subject.method,
      resourceType: subject.behavior.type,
      buffer: new RunEventBuffer(TIMER_RUN_BUFFER_CAPACITY),
      controller,
      startedAt: new Date(),
      completion,
      principalId: initiatedBy,
    });
  } catch (error) {
    signal.removeEventListener("abort", onAbort);
    settle();
    return {
      kind: "retry",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const events: ModelMethodRunEvent[] = [];
  let thrown: unknown;
  try {
    await run(controller.signal, (event) => events.push(event));
  } catch (error) {
    thrown = error;
    logger
      .warn`Lifecycle firing ${subject.label} on ${subject.behavior.name} failed: ${error}`;
  } finally {
    registry?.deregister(runId);
    settle();
    signal.removeEventListener("abort", onAbort);
  }
  return timerFireOutcome(events, thrown, controller.signal.aborted);
}

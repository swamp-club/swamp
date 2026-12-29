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

import { assertEquals } from "@std/assert";
import { LifecycleDefinitionSchema } from "../domain/models/lifecycle.ts";
import { Definition } from "../domain/definitions/definition.ts";
import { type ModelRegistry, modelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { ModelMethodRunEvent } from "../libswamp/models/run.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import {
  attachedType,
  lookDuringLoad,
  withAttachedTypes,
} from "./held_type_load_test_helpers.ts";
import { LifecycleTimerIndex } from "./lifecycle_timer_index.ts";
import { LifecycleTimerService } from "./lifecycle_timer_service.ts";
import {
  fireAsRegisteredRun,
  lifecycleTimerIndexDeps,
  loadedTimerTypes,
  registryTimerTypes,
  timerFireOutcome,
  timerFiringSubject,
} from "./lifecycle_timer_wiring.ts";
import { ActiveRunRegistry } from "./active_run_registry.ts";

function view(status: "succeeded" | "failed" | "cancelled") {
  return {
    modelId: "b1",
    modelName: "change-1",
    modelType: "@test/change",
    methodName: "escalate",
    status,
    outputId: "out-1",
    dataArtifacts: [],
  };
}

function errorEvent(code: string): ModelMethodRunEvent {
  return {
    kind: "error",
    error: { code, message: code },
  } as unknown as ModelMethodRunEvent;
}

Deno.test("timerFireOutcome: every event kind and code maps to ran, failed, skipped or retry", () => {
  const cases: [string, ModelMethodRunEvent[], unknown][] = [
    ["succeeded", [{ kind: "completed", run: view("succeeded") }], {
      kind: "ran",
      runId: "out-1",
    }],
    ["completed but failed", [{ kind: "completed", run: view("failed") }], {
      kind: "failed",
      errorCode: "method_failed",
      runId: "out-1",
    }],
    ["cancelled", [{ kind: "cancelled", run: view("cancelled") }], {
      kind: "failed",
      errorCode: "method_cancelled",
      runId: "out-1",
    }],
    ["stale", [errorEvent("firing_stale")], {
      kind: "skipped",
      reason: "stale",
    }],
    ["transition pending", [errorEvent("firing_transition_pending")], {
      kind: "skipped",
      reason: "transition_pending",
    }],
    ["wrong state", [errorEvent("wrong_state")], {
      kind: "skipped",
      reason: "wrong_state",
    }],
    ["remote", [errorEvent("lifecycle_remote_unsupported")], {
      kind: "skipped",
      reason: "remote_unsupported",
    }],
    ["a false condition", [errorEvent("requires_not_met")], {
      kind: "skipped",
      reason: "requires_not_met",
    }],
    ["a condition that fails", [errorEvent("requires_failed")], {
      kind: "failed",
      errorCode: "requires_failed",
      beforeExecuting: true,
    }],
    ["another error", [errorEvent("method_execution_failed")], {
      kind: "failed",
      errorCode: "method_execution_failed",
      beforeExecuting: true,
    }],
    ["progress only", [{ kind: "validating_inputs" }], {
      kind: "failed",
      errorCode: "method_execution_failed",
      beforeExecuting: true,
    }],
    ["an error after executing", [
      { kind: "executing", modelName: "change-1", methodName: "escalate" },
      errorEvent("method_execution_failed"),
    ], {
      kind: "failed",
      errorCode: "method_execution_failed",
    }],
    ["executing with no completion", [{
      kind: "executing",
      modelName: "change-1",
      methodName: "escalate",
    }], {
      kind: "failed",
      errorCode: "method_execution_failed",
    }],
  ];
  for (const [label, events, expected] of cases) {
    assertEquals(timerFireOutcome(events), expected, label);
  }
});

Deno.test("timerFireOutcome: with no events the run never started, so it is a retry carrying what was thrown", () => {
  assertEquals(timerFireOutcome([], new Error("lock busy")), {
    kind: "retry",
    error: "lock busy",
  });
  assertEquals(timerFireOutcome([]), {
    kind: "retry",
    error: "no run events",
  });
});

Deno.test("registryTimerTypes: a type counts when its own or an attached lifecycle declares timers", () => {
  const timed = LifecycleDefinitionSchema.parse({
    states: ["a", "b"],
    transitions: { go: { from: ["a"], to: "b" } },
    timers: [{ in: "a", after: "1h", run: "go" }],
  });
  const plain = LifecycleDefinitionSchema.parse({
    states: ["a", "b"],
    transitions: { go: { from: ["a"], to: "b" } },
  });
  const types = ["@test/own", "@test/attached", "@test/plain", "@test/lazy"];
  const registry = {
    types: () => types.map((t) => ModelType.create(t)),
    get: (type: ModelType | string) => {
      const key = typeof type === "string" ? type : type.normalized;
      if (key === "@test/own") return { lifecycle: timed };
      if (key === "@test/lazy") return undefined;
      return { lifecycle: key === "@test/plain" ? plain : undefined };
    },
    lifecycleAttachmentsOf: (type: ModelType | string) => {
      const key = typeof type === "string" ? type : type.normalized;
      return {
        expected: new Map(),
        applied: new Map(
          key === "@test/attached"
            ? [["/x.ts", {
              sourcePath: "/x.ts",
              owner: "@x",
              lifecycle: timed,
            }]]
            : [],
        ),
      };
    },
  } as unknown as ModelRegistry;
  assertEquals(registryTimerTypes(registry).sort(), [
    "@test/attached",
    "@test/own",
  ]);
});

Deno.test("timerFireOutcome: a run aborted before it executed is a retry, and one aborted after is a failed firing", () => {
  assertEquals(
    timerFireOutcome([{ kind: "validating_inputs" }], undefined, true),
    { kind: "retry", error: "no run events" },
  );
  assertEquals(
    timerFireOutcome(
      [
        { kind: "executing", modelName: "change-1", methodName: "escalate" },
        { kind: "cancelled", run: view("cancelled") },
      ],
      undefined,
      true,
    ),
    { kind: "failed", errorCode: "method_cancelled", runId: "out-1" },
  );
});

const DUE = {
  entry: {
    behavior: { id: "b1", name: "change-1", type: "@test/change" },
    version: 3,
    armed: [],
  },
  armed: {
    name: "review:escalate",
    timer: { in: "review", after: "1h", run: "escalate" },
    dueAt: new Date(0),
  },
};

Deno.test("fireAsRegisteredRun: the firing is a registered run while it runs, so cancel reaches it, and is gone after", async () => {
  const registry = new ActiveRunRegistry();
  let seen: string[] = [];
  const outcome = await fireAsRegisteredRun(
    registry,
    timerFiringSubject(DUE),
    "service:lifecycle-timer",
    new AbortController().signal,
    (signal, onEvent) => {
      seen = registry.list().map((run) => run.resourceName ?? "");
      onEvent({
        kind: "executing",
        modelName: "change-1",
        methodName: "escalate",
      });
      registry.cancel(registry.list()[0].runId);
      assertEquals(signal.aborted, true, "cancel reached the run");
      onEvent({ kind: "cancelled", run: view("cancelled") });
      return Promise.resolve();
    },
  );
  assertEquals(seen, ["change-1"]);
  assertEquals(registry.size, 0);
  assertEquals(outcome, {
    kind: "failed",
    errorCode: "method_cancelled",
    runId: "out-1",
  });
});

Deno.test("fireAsRegisteredRun: a draining registry refuses the run, which never started, so it is a retry", async () => {
  const registry = new ActiveRunRegistry();
  registry.beginDraining();
  let ran = false;
  const outcome = await fireAsRegisteredRun(
    registry,
    timerFiringSubject(DUE),
    "service:lifecycle-timer",
    new AbortController().signal,
    () => {
      ran = true;
      return Promise.resolve();
    },
  );
  assertEquals(ran, false);
  assertEquals(outcome.kind, "retry");
});

Deno.test("fireAsRegisteredRun: the service's stop signal aborts the run; before it executed that is a retry", async () => {
  const stop = new AbortController();
  const outcome = await fireAsRegisteredRun(
    new ActiveRunRegistry(),
    timerFiringSubject(DUE),
    "service:lifecycle-timer",
    stop.signal,
    (signal, onEvent) => {
      onEvent({ kind: "validating_inputs" });
      stop.abort();
      assertEquals(signal.aborted, true);
      return Promise.resolve();
    },
  );
  assertEquals(outcome.kind, "retry");
});

const TIMERS = [{ in: "waiting", after: "1h", run: "begin" }];

Deno.test("LifecycleTimerService: a timer already due fires when serve first looks while the extension attaching its lifecycle is still loading", async () => {
  const held = attachedType("held", { timers: TIMERS });
  await withAttachedTypes([held], async () => {
    const waiting = Definition.create({ name: "a", globalArguments: {} });
    const repoContext = {
      definitionRepo: {
        findAllIncludingAuto: () => Promise.resolve([waiting]),
      },
    } as unknown as RepositoryContext;
    const fired: string[] = [];
    const service = new LifecycleTimerService({
      index: new LifecycleTimerIndex({
        ...lifecycleTimerIndexDeps(modelRegistry, repoContext),
        readRecord: () =>
          Promise.resolve({
            kind: "read",
            version: 1,
            value: {
              state: "waiting",
              previousState: null,
              method: null,
              lifecycleOwner: "@test/process",
              transitionedAt: "2026-12-28T00:00:00.000Z",
            },
          }),
      }),
      leads: () => true,
      now: () => new Date("2026-12-28T02:00:00.000Z"),
      claim: () => Promise.resolve("claimed"),
      release: () => Promise.resolve(),
      authorize: () =>
        Promise.resolve({
          allowed: true,
          behaviorIdOrName: waiting.id,
          action: "run",
          resource: { kind: "model", name: "a", fields: {} },
          decision: null,
        }),
      onDenied: () => {},
      fire: (due) => {
        fired.push(due.entry.behavior.name);
        return Promise.resolve({ kind: "ran", runId: "r1" });
      },
      audit: () => {},
      reap: () => Promise.resolve(0),
    });
    await lookDuringLoad(held, () => service.atLead());
    assertEquals(fired, ["a"]);
    await service.stop();
  });
});

Deno.test("loadedTimerTypes: finds a lifecycle attached to a type registered at startup that nothing has used yet", async () => {
  const builtIn = attachedType("built-in", { timers: TIMERS });
  await withAttachedTypes([builtIn], async () => {
    builtIn.register();
    modelRegistry.setExtensionAttacher(() => {
      builtIn.attach();
      return Promise.resolve();
    });
    const types = await loadedTimerTypes(modelRegistry);
    assertEquals(types.includes(builtIn.type.normalized), true);
  });
});

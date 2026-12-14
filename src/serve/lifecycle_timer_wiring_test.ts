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
import type { ModelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { ModelMethodRunEvent } from "../libswamp/models/run.ts";
import {
  registryTimerTypes,
  timerFireOutcome,
} from "./lifecycle_timer_wiring.ts";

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
    ["another error", [errorEvent("method_execution_failed")], {
      kind: "failed",
      errorCode: "method_execution_failed",
    }],
    ["progress only", [{ kind: "validating_inputs" }], {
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

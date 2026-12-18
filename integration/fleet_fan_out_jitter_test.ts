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

import { assert, assertEquals } from "@std/assert";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { WorkflowRunEvent } from "../src/libswamp/workflows/run.ts";
import { Fleet } from "./fleet_harness.ts";

await initializeLogging({});

// The gateway's grace and dispatch timers outlive a test body by design.
const SANITIZE = { sanitizeOps: false, sanitizeResources: false };
const WEB = { fleet: "web" };

function jitterJob(fleet: Fleet, fanOut: object) {
  return {
    name: "patch",
    fanOut,
    labels: WEB,
    steps: [{
      name: "apply",
      task: {
        type: "model_method",
        modelType: fleet.modelType.normalized,
        modelName: "host-patch",
        methodName: "run",
      },
    }],
  };
}

function delays(events: WorkflowRunEvent[]): [string, number][] {
  return events.flatMap((e) =>
    e.kind === "job_fanout_lane_delayed" ? [[e.worker, e.delayMs]] : []
  );
}

for (
  const [shape, fanOut] of [
    ["a plain fan-out", { jitter: 1 }],
    ["a rollout", { jitter: 1, rollout: { batches: [1, "100%"] } }],
  ] as const
) {
  Deno.test({
    name:
      `fan-out jitter: ${shape} through serve's run path delays lanes within the window and dispatches each once`,
    ...SANITIZE,
    fn: async () => {
      await using fleet = await Fleet.start();
      for (const name of ["w-1", "w-2", "w-3"]) {
        await fleet.addWorker(name, { labels: WEB });
      }
      await fleet.saveWorkflow({
        name: "spread",
        inputs: {},
        jobs: [jitterJob(fleet, fanOut)],
      });
      const events: WorkflowRunEvent[] = [];

      const run = await fleet.runWorkflow("spread", { events });

      assertEquals(run.status, "succeeded");
      assertEquals(fleet.dispatchCounts(), { "w-1": 1, "w-2": 1, "w-3": 1 });
      const delayed = delays(events);
      // a lane misses its event only if its offset passed before it started
      assert(delayed.length > 0, "no lane reported its delay");
      assert(
        delayed.every(([worker, ms]) =>
          ["w-1", "w-2", "w-3"].includes(worker) && ms > 0 && ms <= 1_000
        ),
        JSON.stringify(delayed),
      );
      assertEquals(
        new Set(delayed.map(([worker]) => worker)).size,
        delayed.length,
      );
    },
  });
}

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
import fc from "fast-check";
import { Workflow } from "./workflow.ts";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepTask } from "./step_task.ts";
import { WorkflowRun } from "./workflow_run.ts";
import { SignalWait } from "./signal_wait.ts";
import {
  acceptedOutcomeFor,
  InMemorySignalWaitStore,
  unsignalledOutcomeFor,
} from "./signal_wait_store_test_helpers.ts";
import {
  type ChildrenRelease,
  decideContinuation,
} from "./run_continuation.ts";

const OPENED = new Date("2026-01-01T00:00:00.000Z");
const SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string" as const, enum: ["ship", "fix"] } },
};

type StepState =
  | "wait_settled"
  | "wait_timed_out"
  | "wait_open"
  | "gate_undecided"
  | "work_running"
  | "work_done"
  | "nested_finished"
  | "nested_running"
  | "nested_unread";

const stepsArb = fc.array(
  fc.constantFrom<StepState>(
    "wait_settled",
    "wait_timed_out",
    "wait_open",
    "gate_undecided",
    "work_running",
    "work_done",
    "nested_finished",
    "nested_running",
    "nested_unread",
  ),
  { minLength: 1, maxLength: 6 },
);

Deno.test("decideContinuation: a run is resumable exactly when it is suspended and nothing on it is still open, a finished child counting only when its caller reads children and, for a caller with no grant, only past a wait of its own that timed out, and an unread one named only when nothing else holds it (property)", async () => {
  await fc.assert(
    fc.asyncProperty(
      stepsArb,
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom<ChildrenRelease>("caller", "own_timeout"),
      async (states, suspended, readsChildren, release) => {
        const run = WorkflowRun.create(
          Workflow.create({
            name: "release",
            jobs: [
              Job.create({
                name: "main",
                steps: states.map((state, i) =>
                  Step.create({
                    name: `s${i}`,
                    task: state.startsWith("wait")
                      ? StepTask.waitForSignal(60, SCHEMA)
                      : state === "gate_undecided"
                      ? StepTask.manualApproval("ok?")
                      : state.startsWith("nested")
                      ? StepTask.workflow("child")
                      : StepTask.modelMethod("model", "method"),
                  })
                ),
              }),
            ],
          }),
        );
        run.start();
        const job = run.getJob("main")!;
        job.start();
        const store = new InMemorySignalWaitStore();
        for (const [i, state] of states.entries()) {
          const step = job.getStep(`s${i}`)!;
          step.start();
          if (state.startsWith("wait")) {
            const wait = SignalWait.open(SCHEMA, 60, OPENED);
            step.waitForSignal(wait);
            if (state === "wait_settled") {
              await store.settle(
                acceptedOutcomeFor(wait, { verdict: "ship" }, {
                  runId: run.id,
                }),
              );
            } else if (state === "wait_timed_out") {
              await store.settle(
                unsignalledOutcomeFor(wait, "timed_out", { runId: run.id }),
              );
            }
          } else if (state === "gate_undecided") {
            step.waitForApproval();
          } else if (state === "work_done") {
            step.succeed();
          } else if (state.startsWith("nested")) {
            step.waitForNestedRun({
              workflowId: "child",
              workflowName: "child",
              runId: `child-${i}`,
            });
          }
        }
        if (suspended) run.suspend();

        const children = {
          childrenState: () =>
            Promise.resolve(
              states.includes("nested_running")
                ? "running" as const
                : states.includes("nested_unread")
                ? "unread" as const
                : "finished" as const,
            ),
        };

        const pastChildren = release === "caller" ||
          !states.some((s) => s.startsWith("nested")) ||
          states.includes("wait_timed_out");
        const openOnlyFor = (unreadCounts: boolean) =>
          suspended && pastChildren &&
          states.every((s) =>
            s === "wait_settled" || s === "wait_timed_out" ||
            s === "work_done" ||
            (readsChildren &&
              (s === "nested_finished" ||
                (unreadCounts && s === "nested_unread")))
          );
        const verdict = await decideContinuation(
          run,
          store,
          readsChildren ? children : undefined,
          release,
        );
        assertEquals(verdict.kind === "resumable", openOnlyFor(false));
        assertEquals(
          verdict.kind === "blocked" && verdict.reason === "nested_run_unread",
          !openOnlyFor(false) && openOnlyFor(true),
        );
      },
    ),
  );
});

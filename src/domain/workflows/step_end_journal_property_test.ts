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

import { assertEquals, assertThrows } from "@std/assert";
import fc from "fast-check";
import { Job } from "./job.ts";
import { Step } from "./step.ts";
import { StepStart } from "./step_start.ts";
import { StepTask } from "./step_task.ts";
import { Workflow } from "./workflow.ts";
import { type StepRunData, WorkflowRun } from "./workflow_run.ts";

function newRun(steps: number): WorkflowRun {
  const run = WorkflowRun.create(Workflow.create({
    name: "flow",
    jobs: [Job.create({
      name: "main",
      steps: Array.from({ length: steps }, (_, i) =>
        Step.create({
          name: `s${i}`,
          task: StepTask.model("writer", "write", {}),
        })),
    })],
  }));
  run.start();
  run.jobs[0].start();
  return run;
}

function entryOf(run: WorkflowRun, at: number, ended: boolean): StepStart {
  const step = run.jobs[0].steps[at];
  return StepStart.create({
    workflowId: run.workflowId,
    runId: run.id,
    jobName: "main",
    stepName: step.stepName,
    startedAt: step.startedAt!.getTime(),
    ...(ended
      ? {
        end: {
          attempt: run.attempt,
          step: run.toPersistedData().jobs[0].steps[at] as StepRunData,
        },
      }
      : {}),
  });
}

const copyOf = (run: WorkflowRun) => WorkflowRun.fromData(run.toData());

Deno.test("step end journal: whatever record a takeover finds, a journalled end is kept with its output and only the step cut off is unknown", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 6 }),
      fc.nat(),
      fc.nat(),
      fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
      (count, killedSeed, recordSeed, failed) => {
        const killed = killedSeed % count;
        const run = newRun(count);
        const records = [copyOf(run)];
        const journal: StepStart[] = [];
        for (let i = 0; i <= killed; i++) {
          const step = run.jobs[0].steps[i];
          step.start(new Date(1_000 + i));
          journal.push(entryOf(run, i, false));
          records.push(copyOf(run));
          if (i === killed) break;
          if (failed[i]) step.fail("broken");
          else step.succeed({ value: i });
          journal.push(entryOf(run, i, true));
          records.push(copyOf(run));
        }
        const found = records[recordSeed % records.length];
        found.interruptOrphaned("server_crash", [...journal].reverse());
        const steps = found.jobs[0].steps;
        for (let i = 0; i < killed; i++) {
          assertEquals(steps[i].toData(), run.jobs[0].steps[i].toData());
        }
        assertEquals(steps[killed].status, "unknown");
        assertEquals(steps.length, count);
      },
    ),
  );
});

Deno.test("step end journal: an end of an earlier attempt never marks a step a resume reset, whatever the clocks say", () => {
  const run = newRun(2);
  const step = run.jobs[0].steps[0];
  step.start(new Date(Date.now() + 3_600_000));
  step.succeed();
  const end = entryOf(run, 0, true);
  const data = newRun(2).toData();
  const resumed = WorkflowRun.fromData({
    ...data,
    id: run.id,
    resumedAt: new Date(run.attempt + 1).toISOString(),
  });
  resumed.applyStepStarts([end]);
  assertEquals(resumed.jobs[0].steps[0].status === "succeeded", false);
});

Deno.test("step end journal: an end is dropped when its step was started again in the same attempt", () => {
  const run = newRun(1);
  const step = run.jobs[0].steps[0];
  step.start(new Date(1_000));
  step.succeed();
  const end = entryOf(run, 0, true);
  const found = newRun(1).toData();
  const stale = WorkflowRun.fromData({
    ...found,
    id: run.id,
    startedAt: new Date(run.attempt).toISOString(),
  });
  const again = StepStart.create({
    ...end.toData(),
    startedAt: 2_000,
    end: undefined,
  });
  stale.interruptOrphaned("server_crash", [end, again]);
  assertEquals(stale.jobs[0].steps[0].status, "unknown");
});

Deno.test("StepStart: an end round-trips under a name of its own, and one of another step or still running is refused", () => {
  const run = newRun(1);
  const step = run.jobs[0].steps[0];
  step.start(new Date(1_000));
  const start = entryOf(run, 0, false);
  assertThrows(() => entryOf(run, 0, true));
  step.succeed({ value: [1, "two"] });
  const end = entryOf(run, 0, true);
  const read = StepStart.fromYaml(end.toYaml());
  assertEquals(read.end?.step.output, { value: [1, "two"] });
  assertEquals(read.fileName, end.fileName);
  assertEquals(start.fileName === end.fileName, false);
  assertThrows(() => StepStart.create({ ...end.toData(), stepName: "other" }));
});

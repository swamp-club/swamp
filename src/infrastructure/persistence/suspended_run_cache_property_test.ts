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
import { join } from "@std/path";
import fc from "fast-check";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";
import { Workflow } from "../../domain/workflows/workflow.ts";
import { WorkflowRun } from "../../domain/workflows/workflow_run.ts";
import {
  compactRunIndex,
  dropRunIndexEntries,
  getIndexPath,
  markRunIndexesForRepair,
} from "./workflow_run_index.ts";
import { YamlWorkflowRunRepository } from "./yaml_workflow_run_repository.ts";

type Op =
  | { kind: "create"; suspended: boolean }
  | { kind: "suspend" | "resume" | "complete"; run: number }
  | { kind: "pull" | "lose"; run: number }
  | { kind: "compact" | "park" | "tear" | "read" | "interleave" };

const run = fc.nat({ max: 5 });
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("create" as const), suspended: fc.boolean() }),
  fc.record({
    kind: fc.constantFrom(
      "suspend" as const,
      "resume" as const,
      "complete" as const,
    ),
    run,
  }),
  fc.record({ kind: fc.constantFrom("pull" as const, "lose" as const), run }),
  fc.record({
    kind: fc.constantFrom(
      "compact" as const,
      "park" as const,
      "tear" as const,
      "read" as const,
      "interleave" as const,
    ),
  }),
);

function workflowOf(): Workflow {
  return Workflow.create({
    name: "followed",
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("test-model", "run"),
          }),
        ],
      }),
    ],
  });
}

async function remove(dir: string) {
  if (Deno.build.os === "windows") {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  } else {
    await Deno.remove(dir, { recursive: true });
  }
}

for (const layout of ["beside the index", "elsewhere"] as const) {
  Deno.test(`findSummariesByStatus: with records ${layout}, a following reader lists what a first read lists`, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 25 }), async (ops) => {
        const dir = await Deno.makeTempDir({ prefix: "swamp-suspended-" });
        try {
          const base = layout === "elsewhere"
            ? join(dir, "datastore", "workflow-runs")
            : undefined;
          const open = () =>
            new YamlWorkflowRunRepository(dir, undefined, base);
          const writer = open();
          const reader = open();
          const workflow = workflowOf();
          const indexDir = join(dir, ".swamp", "workflow-runs", workflow.id);
          const runs: WorkflowRun[] = [];
          const suspendedIds = async (repo: YamlWorkflowRunRepository) =>
            (await repo.findSummariesByStatus(workflow.id, "suspended"))
              .map((s) => s.id).sort();

          const create = async (suspended: boolean) => {
            const created = WorkflowRun.create(workflow);
            created.start();
            if (suspended) created.suspend();
            await writer.save(workflow.id, created);
            runs.push(created);
          };
          await create(true);
          await suspendedIds(reader);

          for (const next of ops) {
            const target = "run" in next
              ? runs[next.run % Math.max(runs.length, 1)]
              : undefined;
            if ("run" in next && target === undefined) continue;
            switch (next.kind) {
              case "create":
                await create(next.suspended);
                break;
              case "suspend":
                if (target!.status !== "running") break;
                target!.suspend();
                await writer.save(workflow.id, target!);
                break;
              case "resume":
                if (target!.status !== "suspended") break;
                target!.resumeFromSuspended({ pid: 1 });
                await writer.save(workflow.id, target!);
                break;
              case "complete":
                target!.complete();
                await writer.save(workflow.id, target!);
                break;
              case "pull":
                await dropRunIndexEntries(dir, [
                  `workflow-runs/${workflow.id}/workflow-run-${
                    target!.id
                  }.yaml`,
                ]);
                break;
              case "lose":
                runs.splice(runs.indexOf(target!), 1);
                await Deno.remove(writer.getPath(workflow.id, target!.id));
                await dropRunIndexEntries(dir, [
                  `workflow-runs/${workflow.id}/workflow-run-${
                    target!.id
                  }.yaml`,
                ]);
                break;
              case "compact":
                await compactRunIndex(indexDir);
                break;
              case "park":
                await markRunIndexesForRepair(dir);
                break;
              case "tear": {
                await create(true);
                const path = getIndexPath(indexDir);
                const size = (await Deno.stat(path).catch(() => null))?.size;
                if (!size) break;
                await Deno.truncate(path, size - 5);
                await Deno.writeTextFile(path, "\n", { append: true });
                break;
              }
              case "read":
                assertEquals(
                  await suspendedIds(reader),
                  await suspendedIds(open()),
                );
                break;
              case "interleave":
                await Promise.all([
                  suspendedIds(reader),
                  create(true),
                  suspendedIds(reader),
                ]);
                break;
            }
          }
          const expected = runs.filter((r) => r.status === "suspended")
            .map((r) => r.id as string).sort();
          assertEquals(await suspendedIds(reader), expected);
        } finally {
          await remove(dir);
        }
      }),
      { numRuns: 100 },
    );
  });
}

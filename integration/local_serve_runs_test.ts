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
import { interruptedRuns } from "../src/cli/local_serve_runs.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import "../src/domain/models/models.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { createWorkflowId } from "../src/domain/workflows/workflow_id.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

function workflow(name: string, guard?: string): Workflow {
  return Workflow.create({
    name,
    jobs: [Job.create({
      name: "main",
      steps: [Step.create({
        name: "charge",
        guard,
        task: StepTask.directExecution("command/shell", "s", "execute", {
          run: "true",
        }),
      })],
    })],
  });
}

Deno.test("interruptedRuns: a cut-off run goes on by itself when its step has a guard, and one a step started is left out", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-local-runs-" });
  try {
    await Deno.writeTextFile(
      join(repoDir, ".swamp.yaml"),
      "swampVersion: 0.0.0\ninitializedAt: 2026-01-01T00:00:00.000Z\n",
    );
    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    const cut = async (
      flow: Workflow,
      change: (run: WorkflowRun) => void = () => {},
    ) => {
      await repoContext.workflowRepo.save(flow);
      const run = WorkflowRun.create(flow);
      run.start();
      run.jobs[0].start();
      run.jobs[0].steps[0].start();
      const data = run.toData();
      data.instanceId = "serve-gone";
      const stored = WorkflowRun.fromData(data);
      change(stored);
      stored.interrupt("server_crash");
      stored.markContinuable(new Date());
      await repoContext.workflowRunRepo.save(createWorkflowId(flow.id), stored);
      return stored;
    };
    const guarded = await cut(workflow("guarded", "${{ false }}"));
    const plain = await cut(workflow("plain"));
    // a cancel is recorded in the datastore's control plane, where the next serve looks
    const cancelled = await cut(workflow("cancelled", "${{ false }}"));
    await repoContext.continuationClaims!.store.recordCancel({
      runId: cancelled.id,
      requestedAt: new Date().toISOString(),
      reason: "no longer wanted",
    });
    await cut(workflow("nested", "${{ false }}"), (run) => {
      run.recordParentRun({
        workflowId: guarded.workflowId,
        runId: guarded.id,
        workflowName: guarded.workflowName,
        jobName: "main",
        stepName: "charge",
        nestingDepth: 1,
        ancestorWorkflowNames: [],
      });
    });

    const found = await interruptedRuns(repoDir);
    assertEquals(
      found.toSorted((a, b) => a.name < b.name ? -1 : 1).map((
        { id, name, next, unguarded },
      ) => ({ id, name, next, unguarded })),
      [
        {
          id: cancelled.id,
          name: "cancelled",
          next: "recover",
          unguarded: [],
        },
        { id: guarded.id, name: "guarded", next: "continues", unguarded: [] },
        { id: plain.id, name: "plain", next: "recover", unguarded: ["charge"] },
      ],
    );
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

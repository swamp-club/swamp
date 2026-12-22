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

import { assertEquals, assertNotStrictEquals } from "@std/assert";
import {
  cachedWorkflow,
  keepWorkflow,
  workflowDefinitionCacheStatsForTesting,
} from "./workflow_definition_cache.ts";
import { ProcessRuntime } from "../runtime/process_runtime.ts";
import {
  Workflow,
  type WorkflowInput,
} from "../../domain/workflows/workflow.ts";
import { Job } from "../../domain/workflows/job.ts";
import { Step } from "../../domain/workflows/step.ts";
import { StepTask } from "../../domain/workflows/step_task.ts";

function inFreshProcess<T>(fn: () => T): T {
  return new ProcessRuntime(crypto.randomUUID()).run(fn);
}

function testWorkflow(name: string): Workflow {
  return Workflow.create({
    name,
    tags: { team: "a" },
    jobs: [
      Job.create({
        name: "job1",
        steps: [
          Step.create({
            name: "step1",
            task: StepTask.model("test-model", "run", { value: 1 }),
          }),
        ],
      }),
    ],
  });
}

Deno.test("cachedWorkflow: a kept file read with the same text builds a new workflow equal to the kept one", () => {
  inFreshProcess(() => {
    const workflow = testWorkflow("kept");
    keepWorkflow("/w/workflow-kept.yaml", "text", workflow);
    const first = cachedWorkflow("/w/workflow-kept.yaml", "text");
    const second = cachedWorkflow("/w/workflow-kept.yaml", "text");
    assertEquals(first?.toData(), workflow.toData());
    assertNotStrictEquals(first, second);
    assertEquals(workflowDefinitionCacheStatsForTesting(), {
      hits: 2,
      kept: 1,
    });
  });
});

Deno.test("cachedWorkflow: changing a returned or kept workflow never reaches the next caller", () => {
  inFreshProcess(() => {
    const workflow = testWorkflow("isolated");
    keepWorkflow("/w/workflow-isolated.yaml", "text", workflow);
    workflow.addJob(
      Job.create({ name: "after-keep", steps: [...workflow.jobs[0].steps] }),
    );
    (workflow.tags as Record<string, string>).team = "changed";

    const first = cachedWorkflow("/w/workflow-isolated.yaml", "text")!;
    first.addJob(
      Job.create({ name: "extra", steps: [...first.jobs[0].steps] }),
    );
    (first.tags as Record<string, string>).team = "changed";
    (first.jobs[0].steps[0].task.data as unknown as {
      inputs: { value: number };
    }).inputs
      .value = 2;

    const second = cachedWorkflow("/w/workflow-isolated.yaml", "text")!;
    assertEquals(second.jobs.map((j) => j.name), ["job1"]);
    assertEquals(second.tags, { team: "a" });
    assertEquals(second.jobs[0].steps[0].task.toData(), {
      type: "model_method",
      modelIdOrName: "test-model",
      methodName: "run",
      inputs: { value: 1 },
    });
  });
});

Deno.test("cachedWorkflow: different text at a kept path misses, and drops the entry", () => {
  inFreshProcess(() => {
    keepWorkflow("/w/workflow-edited.yaml", "before", testWorkflow("edited"));
    assertEquals(cachedWorkflow("/w/workflow-edited.yaml", "after"), null);
    assertEquals(cachedWorkflow("/w/workflow-edited.yaml", "before"), null);
    assertEquals(cachedWorkflow("/w/other.yaml", "before"), null);
  });
});

Deno.test("keepWorkflow: a file over the per-file ceiling is never kept", () => {
  inFreshProcess(() => {
    const text = "x".repeat(1024 * 1024 + 1);
    keepWorkflow("/w/workflow-huge.yaml", text, testWorkflow("huge"));
    assertEquals(cachedWorkflow("/w/workflow-huge.yaml", text), null);
  });
});

Deno.test("keepWorkflow: past the text budget the least recently used file goes first", () => {
  inFreshProcess(() => {
    const workflow = testWorkflow("budget");
    const text = (i: number) => `${i}`.padEnd(1024 * 1024, "x");
    keepWorkflow("/w/0.yaml", text(0), workflow);
    keepWorkflow("/w/1.yaml", text(1), workflow);
    for (let i = 2; i < 16; i++) {
      keepWorkflow(`/w/${i}.yaml`, text(i), workflow);
    }
    // a hit makes 0 the most recent, so 1 is the oldest when 16 overflows
    assertEquals(cachedWorkflow("/w/0.yaml", text(0))?.name, "budget");
    keepWorkflow("/w/16.yaml", text(16), workflow);
    keepWorkflow("/w/17.yaml", text(17), workflow);
    assertEquals(cachedWorkflow("/w/1.yaml", text(1)), null);
    assertEquals(cachedWorkflow("/w/2.yaml", text(2)), null);
    assertEquals(cachedWorkflow("/w/0.yaml", text(0))?.name, "budget");
    assertEquals(cachedWorkflow("/w/17.yaml", text(17))?.name, "budget");
  });
});

Deno.test("cachedWorkflow: a cache hit keeps the task keys the file held but its schema dropped", () => {
  inFreshProcess(() => {
    const workflow = Workflow.fromData({
      id: crypto.randomUUID(),
      name: "ignored-keys",
      jobs: [{
        name: "main",
        steps: [{
          name: "s",
          task: {
            type: "model_method",
            modelIdOrName: "m",
            methodName: "run",
            bogusKey: 1,
          },
        }],
      }],
    } as unknown as WorkflowInput);
    keepWorkflow("/w/workflow-ignored-keys.yaml", "text", workflow);
    const hit = cachedWorkflow("/w/workflow-ignored-keys.yaml", "text");
    assertEquals(hit?.ignoredTaskKeys.map((k) => k.key), ["bogusKey"]);
  });
});

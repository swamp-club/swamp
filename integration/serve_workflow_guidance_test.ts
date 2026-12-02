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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { stringify as stringifyYaml } from "@std/yaml";
import "../src/domain/models/models.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveModel,
  saveWorkflow,
  sendRequest,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const GUIDANCE = {
  description: "Use when a member asks to deploy a service.",
  body: "# Deploy\n\nConfirm the service first.",
};

async function request(
  ctx: ConnectionContext,
  type: string,
  payload: Record<string, unknown>,
): Promise<Frame[]> {
  return await sendRequest(ctx, { type, id: crypto.randomUUID(), payload });
}

Deno.test("workflow.edit saves guidance that workflow.get returns to a reader", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "step-model");
    const workflow = await saveWorkflow(repo, "flow", model);
    const edited = {
      ...JSON.parse(JSON.stringify(workflow.toData())),
      guidance: GUIDANCE,
    };
    const saved = await request(createServeCtx(repo), "workflow.edit", {
      workflowIdOrName: workflow.name,
      content: stringifyYaml(edited),
    });
    assertEquals(errorFrame(saved), undefined, JSON.stringify(saved));

    const reader = createServeCtx(repo, [
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "flow" },
      }),
    ]);
    const got = await request(reader, "workflow.get", {
      workflowIdOrName: workflow.name,
    });
    assertEquals(errorFrame(got), undefined, JSON.stringify(got));
    const data = got[0].payload!.data as Record<string, unknown>;
    assertEquals(data.guidance, GUIDANCE);
  });
});

Deno.test("workflow.edit refuses oversized guidance and keeps the stored workflow", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "step-model");
    const workflow = await saveWorkflow(repo, "flow", model);
    const oversized = {
      ...JSON.parse(JSON.stringify(workflow.toData())),
      guidance: { description: "d", body: "a".repeat(32 * 1024 + 1) },
    };
    const refused = await request(createServeCtx(repo), "workflow.edit", {
      workflowIdOrName: workflow.name,
      content: stringifyYaml(oversized),
    });
    const error = errorFrame(refused);
    assert(error !== undefined, JSON.stringify(refused).slice(0, 500));
    assertStringIncludes(
      JSON.stringify(error),
      "guidance.body must be at most 32 KiB",
    );
    const stored = await repo.repoContext.workflowRepo.findByName("flow");
    assertEquals(stored?.guidance, undefined);
  });
});

Deno.test("workflow.search with hasGuidance lists only readable workflows with guidance, through the request schema", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "step-model");
    for (const name of ["guided", "hidden-guided"]) {
      await repo.repoContext.workflowRepo.save(Workflow.create({
        name,
        guidance: GUIDANCE,
        jobs: [Job.create({
          name: "main",
          steps: [Step.create({
            name: "noop",
            task: StepTask.modelMethod(model.name, "noop"),
          })],
        })],
      }));
    }
    await saveWorkflow(repo, "plain", model);
    const reader = createServeCtx(repo, [
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "guided" },
      }),
      grant({
        actions: ["read"],
        resource: { kind: "workflow", pattern: "plain" },
      }),
    ]);
    const frames = await request(reader, "workflow.search", {
      hasGuidance: true,
    });
    assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
    const payload = frames[0].payload as {
      data: { results: { name: string; guidance?: unknown }[] };
      total: number;
    };
    assertEquals(payload.data.results.map((w) => w.name), ["guided"]);
    assertEquals(payload.data.results[0].guidance, {
      description: GUIDANCE.description,
    });
    assertEquals(payload.total, 1);
  });
});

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
import { join } from "@std/path";
import "../src/domain/models/models.ts";
import { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import type { Definition } from "../src/domain/definitions/definition.ts";
import {
  ModelOutput,
  type TriggerType,
} from "../src/domain/models/model_output.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import { YamlOutputRepository } from "../src/infrastructure/persistence/yaml_output_repository.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  createServeCtx,
  errorFrame,
  grant,
  saveModel,
  saveWorkflow,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const READ: Grant["actions"] = ["read"];

function saveRun(
  repo: ServeRepo,
  model: Definition,
  methodName: string,
  day: number,
  triggeredBy: TriggerType,
) {
  return repo.repoContext.outputRepo.save(
    repo.modelType,
    methodName,
    ModelOutput.create({
      definitionId: model.id,
      methodName,
      status: "failed",
      error: { message: "secret detail" },
      startedAt: new Date(Date.UTC(2026, 0, day)),
      provenance: {
        definitionHash: "hash",
        modelVersion: "2026.01.01.1",
        triggeredBy,
      },
    }),
  );
}

Deno.test("execution.search: lists and counts only the direct runs each principal may read, with no error text", async () => {
  await withServeRepo(async (repo) => {
    const dev = await saveModel(repo, "dev-db");
    const prod = await saveModel(repo, "prod-db");
    await saveRun(repo, dev, "sync", 1, "manual");
    await saveRun(repo, dev, "sweep", 2, "manual");
    await saveRun(repo, dev, "sync", 3, "workflow");
    await saveRun(repo, dev, "sync", 4, "model");
    await saveRun(repo, prod, "sync", 5, "manual");
    await repo.repoContext.outputRepo.directRuns.refresh();

    const named = (pattern: string, methods?: string[]) =>
      grant({
        actions: READ,
        resource: { kind: "model", pattern },
        ...(methods ? { methods } : {}),
      });
    const cases: [string, Grant[] | undefined, string[]][] = [
      ["auth off", undefined, ["prod-db sync", "dev-db sweep", "dev-db sync"]],
      ["one behavior", [named("dev-db")], ["dev-db sweep", "dev-db sync"]],
      ["one method", [named("dev-db", ["sync"])], ["dev-db sync"]],
      ["another behavior", [named("other")], []],
    ];
    for (const [label, grants, expected] of cases) {
      const frames = await sendRequest(createServeCtx(repo, grants), {
        type: "execution.search",
        id: crypto.randomUUID(),
        payload: { kinds: ["behavior"] },
      });
      assertEquals(errorFrame(frames), undefined, label);
      const reply = frames.find((frame) => frame.type === "execution.search");
      assert(reply, label);
      const { data, total } = reply.payload as {
        data: {
          results: { modelName: string; methodName: string }[];
          totals: { runs: number; failed: number };
        };
        total: number;
      };
      assertEquals(
        data.results.map((r) => `${r.modelName} ${r.methodName}`),
        expected,
        label,
      );
      assertEquals(total, expected.length, label);
      assertEquals(data.totals.runs, expected.length, label);
      assertEquals(data.totals.failed, expected.length, label);
      assert(!JSON.stringify(reply).includes("secret detail"), label);
    }
  });
});

Deno.test("execution.search: lists workflow and direct runs together, and a finished run without a new read", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "dev-db");
    const workflow = await saveWorkflow(repo, "nightly", model);
    await saveRun(repo, model, "sync", 1, "manual");
    const run = WorkflowRun.create(workflow);
    run.start();
    await repo.repoContext.workflowRunRepo.save(workflow.id, run);
    await repo.repoContext.outputRepo.directRuns.refresh();

    const search = async (payload: Record<string, unknown>) => {
      const frames = await sendRequest(createServeCtx(repo), {
        type: "execution.search",
        id: crypto.randomUUID(),
        payload,
      });
      assertEquals(errorFrame(frames), undefined);
      const { data } = frames.find((f) => f.type === "execution.search")!
        .payload as {
          data: { results: { kind: string; methodName?: string }[] };
        };
      return data.results.map((r) => r.methodName ?? r.kind);
    };
    assertEquals(await search({}), ["workflow", "sync"]);
    assertEquals(await search({ kinds: ["workflow"] }), ["workflow"]);
    assertEquals(await search({ workflows: ["nightly"] }), ["workflow"]);
    await saveRun(repo, model, "sweep", 2, "manual");
    assertEquals(await search({}), ["workflow", "sweep", "sync"]);
    assertEquals(await search({ query: "SWEEP" }), ["sweep"]);
  });
});

Deno.test("direct runs: read back from summaries, a run whose record was replaced shows the new one and steps stay out", async () => {
  await withServeRepo(async (repo) => {
    const model = await saveModel(repo, "dev-db");
    await saveRun(repo, model, "sync", 1, "manual");
    await saveRun(repo, model, "sync", 2, "manual");
    await saveRun(repo, model, "sync", 3, "workflow");
    // Summaries are kept only for records older than a moment.
    const opened = () =>
      new YamlOutputRepository(
        repo.repoDir,
        undefined,
        undefined,
        undefined,
        () => Date.now() + 60_000,
      );
    const statuses = async () => {
      const { directRuns } = opened();
      await directRuns.refresh();
      return (await directRuns.read()).runs.map((run) => run.status);
    };
    assertEquals(await statuses(), ["failed", "failed"]);
    const dir = join(
      repo.repoDir,
      ".swamp",
      "outputs",
      repo.modelType.toDirectoryPath(),
      "sync",
    );
    const newest = [...Deno.readDirSync(dir)].map((e) => e.name)
      .find((name) => name.includes("2026-01-02"))!;
    const path = join(dir, newest);
    await Deno.writeTextFile(
      path,
      (await Deno.readTextFile(path)).replace(
        "status: failed",
        "status: cancelled",
      ),
    );
    assertEquals(await statuses(), ["cancelled", "failed"]);
  });
});

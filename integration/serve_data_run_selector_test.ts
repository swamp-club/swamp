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
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { Definition } from "../src/domain/definitions/definition.ts";
import type { WorkflowRun } from "../src/domain/workflows/workflow_run.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveModel,
  saveRun,
  saveRunStepData,
  saveWorkflow,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const READER = [
  grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
];
const STRANGER = [
  grant({ actions: ["read"], resource: { kind: "data", pattern: "other" } }),
];
const REQUESTS = ["data.get", "data.list"];

async function twoRuns(
  repo: ServeRepo,
  name: string,
): Promise<{ model: Definition; first: WorkflowRun }> {
  const model = await saveModel(repo, name);
  const workflow = await saveWorkflow(repo, "deploy", model);
  const first = await saveRun(repo, workflow);
  await saveRunStepData(repo, model, first, "result");
  await saveRunStepData(repo, model, await saveRun(repo, workflow), "result");
  return { model, first };
}

function ask(
  ctx: ConnectionContext,
  type: string,
  payload: Record<string, unknown>,
): Promise<Frame[]> {
  return sendRequest(ctx, {
    type,
    id: crypto.randomUUID(),
    payload: {
      ...payload,
      ...(type === "data.get" && { dataName: "result" }),
    },
  });
}

/** the predicate the refusal suggests, unquoted as a shell would */
function suggestedPredicate(message: string): string {
  const quoted = message.match(/swamp data query '(.*)'/);
  assert(quoted, message);
  return quoted[1];
}

Deno.test("serve data.get and data.list: a run id with a behavior is refused with a query that reads that run", async () => {
  await withServeRepo(async (repo) => {
    // a scoped name must not make serve withhold the message as a server path
    const { model, first } = await twoRuns(repo, "@acme/seen");
    const ctx = createServeCtx(repo, READER);
    for (const type of REQUESTS) {
      for (const modelIdOrName of [model.name, model.id]) {
        const frames = await ask(ctx, type, { modelIdOrName, runId: first.id });
        const message = errorFrame(frames)?.error?.message ?? "";
        assertStringIncludes(
          message,
          "A run id picks one of a workflow's runs",
        );

        const found = await sendRequest(ctx, {
          type: "data.query",
          id: crypto.randomUUID(),
          payload: { predicate: suggestedPredicate(message) },
        });
        assertEquals(errorFrame(found), undefined, JSON.stringify(found));
        const reply = found.find((frame) => frame.type === "data.query");
        assertEquals(
          (reply?.payload as { data: { results: { version: number }[] } })
            .data.results.map((item) => item.version),
          [1],
        );
      }
    }
  });
});

Deno.test("serve data.get and data.list: a caller who may not read the behavior is refused access, not told about run ids", async () => {
  await withServeRepo(async (repo) => {
    const { model, first } = await twoRuns(repo, "seen");
    const ctx = createServeCtx(repo, STRANGER);
    for (const type of REQUESTS) {
      const asked = { modelIdOrName: model.name };
      const withRun = await ask(ctx, type, { ...asked, runId: first.id });
      const without = await ask(ctx, type, asked);
      assert(errorFrame(without), JSON.stringify(without));
      assertEquals(errorFrame(withRun)?.error, errorFrame(without)?.error);
      assert(!JSON.stringify(withRun).includes(model.id));
    }
  });
});

Deno.test("serve data.get and data.list: a long behavior name is cut from the query, never from the advice", async () => {
  await withServeRepo(async (repo) => {
    const ctx = createServeCtx(repo);
    for (const type of REQUESTS) {
      const frames = await ask(ctx, type, {
        modelIdOrName: "x".repeat(2000),
        runId: crypto.randomUUID(),
      });
      assertStringIncludes(
        errorFrame(frames)?.error?.message ?? "",
        "--workflow instead of the behavior",
      );
    }
  });
});

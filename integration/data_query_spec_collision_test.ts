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
import { Data } from "../src/domain/data/data.ts";
import type { Definition } from "../src/domain/definitions/definition.ts";
import {
  createServeCtx,
  errorFrame,
  grant,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

async function saveSpecData(
  repo: ServeRepo,
  model: Definition,
  name: string,
  specName: string,
): Promise<void> {
  const data = Data.create({
    name,
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource", modelName: model.name, specName },
    ownerDefinition: {
      ownerType: "model-method",
      ownerRef: `${repo.modelType.normalized}:${model.id}`,
    },
  });
  await repo.repoContext.unifiedDataRepo.save(
    repo.modelType,
    model.id,
    data,
    new TextEncoder().encode(JSON.stringify({ specName })),
  );
}

async function seed(repo: ServeRepo): Promise<void> {
  const runs = await saveModel(repo, "workers-runs");
  const hosts = await saveModel(repo, "workers-hosts");
  await saveSpecData(repo, runs, "run-1", "run");
  await saveSpecData(repo, hosts, "run-1", "host");
}

const ALLOW_DATA = grant({
  actions: ["read"],
  resource: { kind: "data", pattern: "*" },
});

async function query(
  ctx: ReturnType<typeof createServeCtx>,
  payload: Record<string, unknown>,
): Promise<{ total: number; warnings?: string[] }> {
  const frames = await sendRequest(ctx, {
    type: "data.query",
    id: crypto.randomUUID(),
    payload,
  });
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const frame = frames.find((f) => f.type === "data.query") as
    | { payload: { data: { total: number; warnings?: string[] } } }
    | undefined;
  assert(frame, JSON.stringify(frames));
  return frame.payload.data;
}

Deno.test("data.query spec collision: a query by type and name over a run and a host record warns once, naming both specs and instances", async () => {
  await withServeRepo(async (repo) => {
    await seed(repo);
    const ctx = createServeCtx(repo, [ALLOW_DATA]);

    for (const select of [undefined, "name"]) {
      const data = await query(ctx, {
        predicate:
          `modelType == "${repo.modelType.normalized}" && name == "run-1"`,
        ...(select && { select }),
      });
      assertEquals(data.total, 2);
      assertEquals(data.warnings?.length, 1, String(select));
      const [warning] = data.warnings!;
      assertStringIncludes(warning, '"host" (from "workers-hosts")');
      assertStringIncludes(warning, '"run" (from "workers-runs")');
      assertStringIncludes(warning, 'specName == "host"');
    }
  });
});

Deno.test("data.query spec collision: a spec condition, a listing, or a history read does not warn", async () => {
  await withServeRepo(async (repo) => {
    await seed(repo);
    const ctx = createServeCtx(repo, [ALLOW_DATA]);

    for (
      const predicate of [
        'name == "run-1" && specName == "run"',
        'name == "run-1" && tags.specName == "run"',
        `modelType == "${repo.modelType.normalized}"`,
        'name == "run-1" && version >= 0',
      ]
    ) {
      const data = await query(ctx, { predicate });
      assert(data.total > 0, predicate);
      assertEquals(data.warnings, undefined, predicate);
    }
  });
});

Deno.test("data.query spec collision: a record the caller may not read is never named", async () => {
  await withServeRepo(async (repo) => {
    await seed(repo);
    const ctx = createServeCtx(repo, [
      grant({
        actions: ["read"],
        resource: { kind: "data", pattern: "workers-runs*" },
      }),
    ]);

    const data = await query(ctx, { predicate: 'name == "run-1"' });
    assertEquals(data.total, 1);
    assertEquals(data.warnings, undefined);
  });
});

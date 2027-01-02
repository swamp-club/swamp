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
import "../src/domain/models/models.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { ResourceKind } from "../src/domain/access/resource_selector.ts";
import { Data } from "../src/domain/data/data.ts";
import type { Definition } from "../src/domain/definitions/definition.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import type { DataSearchData } from "../src/libswamp/data/search.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  saveModel,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const MINE = 3;
const THEIRS = 60;

const reads = (kind: ResourceKind, pattern: string): Grant =>
  grant({ actions: ["read"], resource: { kind, pattern } });
const READS_MINE = [reads("data", "mine")];
const READS_BOTH = [reads("data", "mine"), reads("data", "theirs")];

async function saveItems(
  repo: ServeRepo,
  owner: Definition,
  count: number,
  startedAt: string,
): Promise<void> {
  for (let i = 1; i <= count; i++) {
    await repo.repoContext.unifiedDataRepo.save(
      repo.modelType,
      owner.id,
      Data.create({
        name: `server-${owner.name}-${i}`,
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", modelName: owner.name },
        ownerDefinition: {
          ownerType: "model-method",
          ownerRef: `${repo.modelType.normalized}:${owner.id}`,
        },
        createdAt: new Date(Date.parse(startedAt) + i * 1000),
      }),
      new TextEncoder().encode("{}"),
    );
  }
}

/** every item of "theirs" is newer than every item of "mine" */
async function withItems(
  fn: (
    repo: ServeRepo,
    owners: { mine: Definition; theirs: Definition },
  ) => Promise<void>,
): Promise<void> {
  await withServeRepo(async (repo) => {
    const mine = await saveModel(repo, "mine");
    const theirs = await saveModel(repo, "theirs");
    await saveItems(repo, mine, MINE, "2026-01-01T00:00:00Z");
    await saveItems(repo, theirs, THEIRS, "2026-02-01T00:00:00Z");
    await fn(repo, { mine, theirs });
  });
}

async function request(
  ctx: ConnectionContext,
  payload: Record<string, unknown>,
  type = "data.search",
): Promise<Frame[]> {
  return await sendRequest(ctx, { type, id: crypto.randomUUID(), payload });
}

async function search(
  ctx: ConnectionContext,
  payload: Record<string, unknown>,
): Promise<DataSearchData> {
  const frames = await request(ctx, payload);
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  return frames.find((f) => f.type === "data.search")!.payload!
    .data as DataSearchData;
}

const shown = ({ results, total, limited }: DataSearchData) => ({
  names: results.map((r) => r.name),
  total,
  limited,
});

Deno.test("serve data.search: the limit counts only items the caller may read", async () => {
  await withItems(async (repo) => {
    const ctx = createServeCtx(repo, READS_MINE);
    const all = ["server-mine-3", "server-mine-2", "server-mine-1"];

    for (const limit of [undefined, 3, 50, 200]) {
      assertEquals(
        shown(await search(ctx, { query: "server", limit })),
        { names: all, total: 3, limited: false },
        `limit ${limit}`,
      );
    }
    assertEquals(
      shown(await search(ctx, { query: "server", limit: 2 })),
      { names: all.slice(0, 2), total: 3, limited: true },
    );
  });
});

Deno.test("serve data.search: a text with no readable match replies as one that matches nothing", async () => {
  await withItems(async (repo) => {
    const ctx = createServeCtx(repo, READS_MINE);
    for (const limit of [undefined, 1, 59, 60, 200]) {
      const nothing = await search(ctx, { query: "no-such-text", limit });
      const unread = await search(ctx, { query: "server-theirs", limit });
      assertEquals({ ...unread, query: "" }, { ...nothing, query: "" });
    }
  });
});

Deno.test("serve data.search: total and limited count every readable match", async () => {
  await withItems(async (repo) => {
    const admin = [
      grant({
        actions: ["admin"],
        resource: { kind: "access", pattern: "*" },
      }),
    ];
    for (const grants of [READS_BOTH, admin]) {
      const ctx = createServeCtx(repo, grants);
      const first = await search(ctx, { query: "server" });
      assertEquals(first.results.length, 50);
      assertEquals(first.results[0].name, `server-theirs-${THEIRS}`);
      assertEquals(first.total, MINE + THEIRS);
      assertEquals(first.limited, true);

      const all = await search(ctx, { query: "server", limit: 200 });
      assertEquals(all.results.length, MINE + THEIRS);
      assertEquals(all.limited, false);
    }
  });
});

Deno.test("serve data.search: a named behavior is authorized as the other requests that name one do", async () => {
  await withItems(async (repo) => {
    const ctx = createServeCtx(repo, [
      ...READS_MINE,
      reads("model", "mine"),
      reads("workflow", "mine"),
    ]);
    const refusal = async (type: string, key: string, name: string) => {
      const frames = await request(ctx, { [key]: name }, type);
      const error = errorFrame(frames)?.error;
      return {
        code: error?.code,
        message: error?.message.replace(name, "<name>"),
      };
    };
    const expected = {
      code: "unauthorized",
      message: "Access denied: user:caller does not have 'read' on data:<name>",
    };
    for (
      const [type, key] of [
        ["data.search", "model"],
        ["report.search", "model"],
        ["data.list", "modelIdOrName"],
      ]
    ) {
      for (const name of ["theirs", "no-such-behavior"]) {
        assertEquals(await refusal(type, key, name), expected, type);
      }
    }
  });
});

Deno.test("serve data.search: a caller who may read the named behavior gets its data", async () => {
  await withItems(async (repo) => {
    const found = await search(createServeCtx(repo, READS_MINE), {
      model: "mine",
    });
    assertEquals(found.total, MINE);

    const reader = createServeCtx(repo, [
      ...READS_MINE,
      reads("data", "no-such-behavior"),
    ]);
    const missing = errorFrame(
      await request(reader, { model: "no-such-behavior" }),
    )?.error;
    assertEquals(missing?.code, "data_search_failed");
    assertEquals(missing?.message, "Behavior not found: no-such-behavior");
  });
});

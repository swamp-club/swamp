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
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import type { Grant } from "../src/domain/models/access/grant_model.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  createDataGetDeps,
  dataGet,
  type DataGetData,
  type DataGetEvent,
} from "../src/libswamp/data/get.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  createServeCtx,
  errorFrame,
  type Frame,
  grant,
  sendRequest,
  type ServeRepo,
  withServeRepo,
} from "./serve_request_harness.ts";

await initializeLogging({});

const MEMBER = ModelType.create("swamp/serve-member");
const SHARE = ModelType.create("swamp/serve-share");

interface Owner {
  type: ModelType;
  id: string;
  secret: string;
}

// a definition and one data item under it, as a federation hub keeps for a member
async function saveOwner(
  repo: ServeRepo,
  type: ModelType,
  name: string,
  role: string,
): Promise<Owner> {
  const definition = Definition.create({ name, tags: { role } });
  await repo.repoContext.definitionRepo.save(type, definition);
  const secret = `secret-${role}-${crypto.randomUUID()}`;
  await repo.repoContext.unifiedDataRepo.save(
    type,
    definition.id,
    Data.create({
      name: "result",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "resource", modelName: name },
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: `${type.normalized}:${definition.id}`,
      },
    }),
    new TextEncoder().encode(JSON.stringify({ value: secret })),
  );
  return { type, id: definition.id, secret };
}

// which one a lookup by name alone reaches depends on the walk, so the tests
// ask rather than assume
async function sameNamedPair(
  repo: ServeRepo,
): Promise<{ name: string; first: Owner; second: Owner }> {
  const name = `edge-${crypto.randomUUID().slice(0, 8)}`;
  const member = await saveOwner(repo, MEMBER, name, "member");
  const share = await saveOwner(repo, SHARE, name, "share");
  const found = await repo.repoContext.definitionRepo.findByNameGlobal(name);
  const memberFirst = found?.definition.id === member.id;
  return memberFirst
    ? { name, first: member, second: share }
    : { name, first: share, second: member };
}

const roleReader = (role: string): Grant[] => [
  grant({
    actions: ["read"],
    resource: { kind: "data", pattern: "*" },
    condition: `tags.role == "${role}"`,
  }),
];
const allReader: Grant[] = [
  grant({ actions: ["read"], resource: { kind: "data", pattern: "*" } }),
];

function roleOf(owner: Owner): string {
  return owner.type.equals(MEMBER) ? "member" : "share";
}

async function get(
  ctx: ConnectionContext,
  name: string,
  modelType?: string,
): Promise<Frame[]> {
  return await sendRequest(ctx, {
    type: "data.get",
    id: crypto.randomUUID(),
    payload: {
      modelIdOrName: name,
      dataName: "result",
      ...(modelType !== undefined && { modelType }),
    },
  });
}

function reply(frames: Frame[]): Record<string, unknown> {
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const found = frames.find((frame) => frame.type === "data.get");
  assert(found, JSON.stringify(frames));
  return (found.payload as { data: Record<string, unknown> }).data;
}

function refusedWithout(frames: Frame[], ...withheld: string[]): void {
  assert(errorFrame(frames), JSON.stringify(frames));
  const body = JSON.stringify(frames);
  for (const value of withheld) assert(!body.includes(value), body);
}

Deno.test("serve data.get: a behavior type reads the owner of that type, whichever a name reaches first", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);
    const ctx = createServeCtx(repo, allReader);

    for (const owner of [first, second]) {
      const got = reply(await get(ctx, name, owner.type.normalized));
      assertEquals([got.modelType, got.modelId], [
        owner.type.normalized,
        owner.id,
      ]);
      assertStringIncludes(String(got.content), owner.secret);
    }
  });
});

Deno.test("serve data.get: the typed owner is the one authorized, not the first owner of the name", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);
    const secondOnly = createServeCtx(repo, roleReader(roleOf(second)));
    const firstOnly = createServeCtx(repo, roleReader(roleOf(first)));

    const typed = reply(await get(secondOnly, name, second.type.normalized));
    assertEquals(typed.modelId, second.id);
    refusedWithout(await get(secondOnly, name), first.secret, second.secret);
    refusedWithout(
      await get(firstOnly, name, second.type.normalized),
      first.secret,
      second.secret,
    );
  });
});

Deno.test("serve data.get: a separator spelling of the type reads the same owner, an @ spelling reads nothing", async () => {
  await withServeRepo(async (repo) => {
    const { name } = await sameNamedPair(repo);
    // a caller spelling @swamp/... must not be judged as namespace swamp
    const namespaced = createServeCtx(repo, [
      grant({
        actions: ["read"],
        resource: { kind: "data", pattern: "*" },
        condition: 'ns == "swamp"',
      }),
    ]);
    const ctx = createServeCtx(repo, allReader);
    const share = await repo.repoContext.definitionRepo.findByName(SHARE, name);

    const dotted = reply(await get(ctx, name, "swamp.serve-share"));
    assertEquals([dotted.modelType, dotted.modelId], [
      SHARE.normalized,
      share?.id,
    ]);
    refusedWithout(await get(ctx, name, "@swamp/serve-share"), "secret-");
    refusedWithout(
      await get(namespaced, name, "@swamp/serve-share"),
      "secret-",
    );
    refusedWithout(await get(namespaced, name, "swamp/serve-share"), "secret-");
  });
});

Deno.test("serve data.get: a control-plane type asked for by type still needs admin", async () => {
  await withServeRepo(async (repo) => {
    const name = `edge-${crypto.randomUUID().slice(0, 8)}`;
    const record = await saveOwner(
      repo,
      ModelType.create("@swamp/grant"),
      name,
      "grant",
    );
    const ctx = createServeCtx(repo, allReader);

    for (const spelling of ["@swamp/grant", "swamp/grant", "swamp.grant"]) {
      refusedWithout(await get(ctx, name, spelling), record.secret);
    }
  });
});

Deno.test("serve data.get: an invalid behavior type is refused as a validation failure", async () => {
  await withServeRepo(async (repo) => {
    const { name } = await sameNamedPair(repo);
    const frames = await get(createServeCtx(repo, allReader), name, "//");
    const error = errorFrame(frames) as
      | { error: { details?: { reason?: string } } }
      | undefined;
    assertEquals(error?.error.details?.reason, "validation_failed");
  });
});

Deno.test("serve data.get: an untyped read warns of a same-named owner only to a caller who may read it", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);

    const everything = reply(
      await get(createServeCtx(repo, allReader), name),
    );
    const firstOnly = reply(
      await get(createServeCtx(repo, roleReader(roleOf(first))), name),
    );

    assertEquals(everything.modelId, first.id);
    const warnings = everything.warnings as string[];
    assert(
      warnings.some((w) => w.includes(second.type.normalized)),
      JSON.stringify(warnings),
    );
    assertEquals(firstOnly.modelId, first.id);
    const withheld = JSON.stringify(firstOnly.warnings);
    assert(!withheld.includes(second.type.normalized), withheld);
  });
});

Deno.test("serve data.get: an untyped miss names a same-named owner only to a caller who may read it", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);
    const request = (ctx: ConnectionContext) =>
      sendRequest(ctx, {
        type: "data.get",
        id: crypto.randomUUID(),
        payload: { modelIdOrName: name, dataName: "no-such-item" },
      });

    const everything = JSON.stringify(
      errorFrame(await request(createServeCtx(repo, allReader))),
    );
    const firstOnly = JSON.stringify(
      errorFrame(
        await request(createServeCtx(repo, roleReader(roleOf(first)))),
      ),
    );

    assertStringIncludes(everything, second.type.normalized);
    assertStringIncludes(firstOnly, "not found");
    assert(!firstOnly.includes(second.type.normalized), firstOnly);
  });
});

async function readLocally(
  repo: ServeRepo,
  name: string,
  modelType?: string,
): Promise<DataGetData> {
  const deps = createDataGetDeps(
    repo.repoDir,
    repo.datastoreResolver,
    repo.repoContext.unifiedDataRepo,
    repo.repoContext.workflowRepo,
    repo.repoContext.definitionRepo,
    repo.repoContext.catalogStore,
  );
  const events = await collect<DataGetEvent>(
    dataGet(createLibSwampContext(), deps, {
      modelIdOrName: name,
      dataName: "result",
      modelType,
      includeContent: true,
      repoDir: repo.repoDir,
    }),
  );
  const last = events[events.length - 1];
  if (last.kind !== "completed") throw new Error(JSON.stringify(last));
  return last.data;
}

Deno.test("dataGet: a local read by type reads each owner; without a type it reads the first and names the other", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);

    for (const owner of [first, second]) {
      const got = await readLocally(repo, name, owner.type.normalized);
      assertEquals(got.modelId, owner.id);
      assertStringIncludes(got.content ?? "", owner.secret);
    }
    const untyped = await readLocally(repo, name);
    assertEquals(untyped.modelId, first.id);
    assert(
      untyped.warnings?.some((w) => w.includes(second.type.normalized)),
      JSON.stringify(untyped.warnings),
    );
  });
});

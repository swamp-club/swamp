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

Deno.test("serve data.get: an untyped name several types share is refused for a caller who may read both, and read for one who may read only the first", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);

    const everything = await get(createServeCtx(repo, allReader), name);
    const firstOnly = reply(
      await get(createServeCtx(repo, roleReader(roleOf(first))), name),
    );

    refusedWithout(everything, first.secret, second.secret);
    const refusal = JSON.stringify(errorFrame(everything));
    assertStringIncludes(refusal, first.type.normalized);
    assertStringIncludes(refusal, second.type.normalized);
    assertStringIncludes(refusal, "--behavior-type");
    assertEquals(firstOnly.modelId, first.id);
    assert(
      !JSON.stringify(firstOnly).includes(second.type.normalized),
      JSON.stringify(firstOnly),
    );
  });
});

const writer: Grant[] = [
  grant({
    actions: ["read", "write"],
    resource: { kind: "data", pattern: "*" },
  }),
];

async function send(
  ctx: ConnectionContext,
  type: "data.list" | "data.versions" | "data.delete" | "data.rename",
  payload: Record<string, unknown>,
): Promise<Frame[]> {
  return await sendRequest(
    ctx,
    {
      type,
      id: crypto.randomUUID(),
      payload,
    } as Parameters<typeof sendRequest>[1],
  );
}

function replyOf(frames: Frame[], type: string): Record<string, unknown> {
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const found = frames.find((frame) => frame.type === type);
  assert(found, JSON.stringify(frames));
  return (found.payload as { data: Record<string, unknown> }).data;
}

Deno.test("serve data.list and data.versions: a type reads that owner; an untyped name several types share is refused", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);
    const ctx = createServeCtx(repo, allReader);
    const firstOnly = createServeCtx(repo, roleReader(roleOf(first)));

    const listed = replyOf(
      await send(ctx, "data.list", {
        modelIdOrName: name,
        modelType: second.type.normalized,
      }),
      "data.list",
    );
    const versions = replyOf(
      await send(ctx, "data.versions", {
        modelIdOrName: name,
        dataName: "result",
        modelType: second.type.normalized,
      }),
      "data.versions",
    );
    assertEquals([listed.modelId, versions.modelId], [second.id, second.id]);

    for (
      const [type, payload] of [
        ["data.list", { modelIdOrName: name }],
        ["data.versions", { modelIdOrName: name, dataName: "result" }],
      ] as const
    ) {
      const refused = JSON.stringify(
        errorFrame(await send(ctx, type, payload)),
      );
      assertStringIncludes(refused, second.type.normalized);
      const allowed = replyOf(await send(firstOnly, type, payload), type);
      assertEquals(allowed.modelId, first.id);
    }
  });
});

Deno.test("serve data.rename and data.delete: a type acts on that owner; an untyped name several types share is refused before any write", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);
    const ctx = createServeCtx(repo, writer);
    const typedRead = async (owner: Owner, dataName: string) =>
      await send(ctx, "data.versions", {
        modelIdOrName: name,
        dataName,
        modelType: owner.type.normalized,
      });

    for (
      const [type, payload] of [
        [
          "data.rename",
          { modelIdOrName: name, oldName: "result", newName: "renamed" },
        ],
        ["data.delete", { modelIdOrName: name, dataName: "result" }],
      ] as const
    ) {
      const refused = JSON.stringify(
        errorFrame(await send(ctx, type, payload)),
      );
      assertStringIncludes(refused, "several types");
    }
    replyOf(await typedRead(first, "result"), "data.versions");
    replyOf(await typedRead(second, "result"), "data.versions");

    const renamed = replyOf(
      await send(ctx, "data.rename", {
        modelIdOrName: name,
        oldName: "result",
        newName: "renamed",
        modelType: second.type.normalized,
      }),
      "data.rename",
    );
    assertEquals(renamed.modelId, second.id);
    replyOf(await typedRead(second, "renamed"), "data.versions");
    replyOf(await typedRead(first, "result"), "data.versions");

    const deleted = replyOf(
      await send(ctx, "data.delete", {
        modelIdOrName: name,
        dataName: "renamed",
        modelType: second.type.normalized,
      }),
      "data.delete",
    );
    assertEquals(deleted.modelId, second.id);
    assert(errorFrame(await typedRead(second, "renamed")));
    replyOf(await typedRead(first, "result"), "data.versions");
  });
});

Deno.test("serve data.delete and data.rename: a restricted type asked for by type still needs admin", async () => {
  await withServeRepo(async (repo) => {
    const { name, second } = await sameNamedPair(repo);
    const ctx = createServeCtx(repo, writer, {
      restrictedModelTypes: [second.type.normalized],
    });

    for (
      const [type, payload] of [
        ["data.delete", { modelIdOrName: name, dataName: "result" }],
        [
          "data.rename",
          { modelIdOrName: name, oldName: "result", newName: "renamed" },
        ],
      ] as const
    ) {
      assert(
        errorFrame(
          await send(ctx, type, {
            ...payload,
            modelType: second.type.normalized,
          }),
        ),
      );
    }
    const still = replyOf(
      await send(createServeCtx(repo, allReader), "data.versions", {
        modelIdOrName: name,
        dataName: "result",
        modelType: second.type.normalized,
      }),
      "data.versions",
    );
    assertEquals(still.modelId, second.id);
  });
});

Deno.test("serve data requests by id are never ambiguous, with or without a type", async () => {
  await withServeRepo(async (repo) => {
    const { first, second } = await sameNamedPair(repo);
    const ctx = createServeCtx(repo, writer);

    for (const owner of [first, second]) {
      const got = reply(
        await sendRequest(ctx, {
          type: "data.get",
          id: crypto.randomUUID(),
          payload: { modelIdOrName: owner.id, dataName: "result" },
        }),
      );
      assertEquals(got.modelId, owner.id);
      const listed = replyOf(
        await send(ctx, "data.list", { modelIdOrName: owner.id }),
        "data.list",
      );
      assertEquals(listed.modelId, owner.id);
      const versions = replyOf(
        await send(ctx, "data.versions", {
          modelIdOrName: owner.id,
          dataName: "result",
        }),
        "data.versions",
      );
      assertEquals(versions.modelId, owner.id);
    }
    const renamed = replyOf(
      await send(ctx, "data.rename", {
        modelIdOrName: second.id,
        oldName: "result",
        newName: "by-id",
      }),
      "data.rename",
    );
    assertEquals(renamed.modelId, second.id);
    const deleted = replyOf(
      await send(ctx, "data.delete", {
        modelIdOrName: second.id,
        dataName: "by-id",
      }),
      "data.delete",
    );
    assertEquals(deleted.modelId, second.id);
  });
});

Deno.test("serve data.get and data.delete: a definition filed under another type's directory is read and deleted under the type it declares", async () => {
  await withServeRepo(async (repo) => {
    const name = `misfiled-${crypto.randomUUID().slice(0, 8)}`;
    const shell = ModelType.create("command/shell");
    const declared = ModelType.create("command/shell-misfiled");
    const definition = Definition.create({ name, globalArguments: {} });
    await repo.repoContext.definitionRepo.save(shell, definition);
    const path = repo.repoContext.definitionRepo.getPath(shell, definition.id);
    await Deno.writeTextFile(
      path,
      (await Deno.readTextFile(path)).replace(
        "type: command/shell",
        `type: ${declared.normalized}`,
      ),
    );
    await repo.repoContext.unifiedDataRepo.save(
      declared,
      definition.id,
      Data.create({
        name: "result",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", modelName: name },
        ownerDefinition: {
          ownerType: "model-method",
          ownerRef: `${declared.normalized}:${definition.id}`,
        },
      }),
      new TextEncoder().encode(JSON.stringify({ value: "misfiled" })),
    );
    const ctx = createServeCtx(repo, writer);

    const got = reply(await get(ctx, name));
    assertEquals([got.modelId, got.modelType], [
      definition.id,
      declared.normalized,
    ]);
    const deleted = replyOf(
      await send(ctx, "data.delete", {
        modelIdOrName: name,
        dataName: "result",
      }),
      "data.delete",
    );
    assertEquals(deleted.modelId, definition.id);
  });
});

async function readLocally(
  repo: ServeRepo,
  name: string,
  modelType?: string,
): Promise<DataGetEvent> {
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
  return events[events.length - 1];
}

Deno.test("dataGet: a local read by type reads each owner; an untyped name several types share is refused", async () => {
  await withServeRepo(async (repo) => {
    const { name, first, second } = await sameNamedPair(repo);

    for (const owner of [first, second]) {
      const got = await readLocally(repo, name, owner.type.normalized);
      const data = got.kind === "completed" ? got.data as DataGetData : null;
      assertEquals(data?.modelId, owner.id);
      assertStringIncludes(data?.content ?? "", owner.secret);
    }
    const untyped = await readLocally(repo, name);
    assertEquals(
      untyped.kind === "error" ? untyped.error.code : null,
      "validation_failed",
    );
  });
});

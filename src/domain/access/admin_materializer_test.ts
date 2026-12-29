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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { ensureDir } from "@std/fs";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import type { Grant } from "../models/access/grant_model.ts";
import {
  type AdminGrantStore,
  hashPrincipal,
  instanceNameForAdmin,
  materializeAdmins,
  migrateGrantDefinitions,
  type StoredConfigGrant,
} from "./admin_materializer.ts";

import { createAdminGrantStore } from "./admin_materializer.ts";
import { UnreadableAccessRecordsError } from "./unreadable_access_records.ts";
import { Data } from "../data/data.ts";
import type { UnifiedDataRepository } from "../data/repositories.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import { GRANT_MODEL_TYPE } from "../models/access/grant_model.ts";
import type { ModelType } from "../models/model_type.ts";
import { DefinitionNameTakenError } from "../definitions/definition_name_taken.ts";

await initializeLogging({});

function makeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
    state: "active",
    source: "config",
    createdBy: { kind: "user", id: "system" },
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function createMockStore(
  existingGrants: Map<string, { grant: Grant; modelId: string }> = new Map(),
  options: {
    duplicates?: Map<string, StoredConfigGrant[]>;
    definitionIds?: Map<string, string>;
  } = {},
): AdminGrantStore & {
  written: Map<string, Grant>;
  writtenByModelId: Map<string, Grant>;
  definitions: Set<string>;
} {
  const written = new Map<string, Grant>();
  const writtenByModelId = new Map<string, Grant>();
  const definitions = new Set<string>();
  const grants = new Map<string, StoredConfigGrant[]>();
  for (const [instanceName, copy] of existingGrants) {
    grants.set(instanceName, [copy]);
  }
  for (const [instanceName, copies] of options.duplicates ?? []) {
    grants.set(instanceName, [...copies]);
  }

  return {
    written,
    writtenByModelId,
    definitions,
    queryConfigGrants() {
      return Promise.resolve(
        new Map([...grants].map(([name, copies]) => [name, [...copies]])),
      );
    },
    findDefinitionId(instanceName: string) {
      return Promise.resolve(options.definitionIds?.get(instanceName));
    },
    ensureDefinition(instanceName: string) {
      definitions.add(instanceName);
      return Promise.resolve(`model-id-for-${instanceName}`);
    },
    writeGrant(
      modelId: string,
      instanceName: string,
      grant: Grant,
    ) {
      written.set(instanceName, grant);
      writtenByModelId.set(modelId, grant);
      const copies = (grants.get(instanceName) ?? []).filter((c) =>
        c.modelId !== modelId
      );
      grants.set(instanceName, [...copies, { grant, modelId }]);
      return Promise.resolve();
    },
  };
}

Deno.test("materializeAdmins: creates grants for new admins", async () => {
  const store = createMockStore();
  const result = await materializeAdmins("token", ["user:adam"], store);

  assertEquals(result.created, 1);
  assertEquals(result.revoked, 0);
  assertEquals(result.reactivated, 0);
  assertEquals(result.unchanged, 0);

  const hash = await hashPrincipal("user:adam");
  const instanceName = instanceNameForAdmin(hash);
  const grant = store.written.get(instanceName)!;
  assertEquals(grant.subject, { kind: "user", name: "adam" });
  assertEquals(grant.effect, "allow");
  assertEquals(grant.actions, ["admin"]);
  assertEquals(grant.resource, { kind: "access", pattern: "*" });
  assertEquals(grant.state, "active");
  assertEquals(grant.source, "config");
  assertEquals(grant.createdBy, { kind: "user", id: "system" });
  assertEquals(store.definitions.has(instanceName), true);
});

Deno.test("materializeAdmins: a grant whose name another behavior has is left for the next run, and the others are created (swamp-club#6580)", async () => {
  const store = createMockStore();
  const held = instanceNameForAdmin(await hashPrincipal("user:adam"));
  const { ensureDefinition } = store;
  store.ensureDefinition = (name) =>
    name === held
      ? Promise.reject(new DefinitionNameTakenError(name))
      : ensureDefinition(name);
  const admins = ["user:adam", "user:eve"];
  const first = await materializeAdmins("token", admins, store);
  assertEquals([first.created, store.written.has(held)], [1, false]);
  store.ensureDefinition = ensureDefinition;
  const second = await materializeAdmins("token", admins, store);
  assertEquals([second.created, second.unchanged], [1, 1]);
  assertEquals(store.written.get(held)?.state, "active");

  store.ensureDefinition = () => Promise.reject(new Error("disk full"));
  await assertRejects(
    () => materializeAdmins("token", [...admins, "user:sam"], store),
    Error,
    "disk full",
  );
});

Deno.test("materializeAdmins: idempotent on second run with same admins", async () => {
  const hash = await hashPrincipal("user:adam");
  const instanceName = instanceNameForAdmin(hash);
  const existing = new Map([
    [instanceName, { grant: makeGrant(), modelId: "model-1" }],
  ]);
  const store = createMockStore(existing);

  const result = await materializeAdmins("token", ["user:adam"], store);

  assertEquals(result.created, 0);
  assertEquals(result.revoked, 0);
  assertEquals(result.reactivated, 0);
  assertEquals(result.unchanged, 1);
  assertEquals(store.written.size, 0);
});

Deno.test("materializeAdmins: revokes grants for removed admins", async () => {
  const hashAdam = await hashPrincipal("user:adam");
  const hashSarah = await hashPrincipal("user:sarah");
  const nameAdam = instanceNameForAdmin(hashAdam);
  const nameSarah = instanceNameForAdmin(hashSarah);
  const existing = new Map([
    [nameAdam, { grant: makeGrant(), modelId: "model-1" }],
    [
      nameSarah,
      {
        grant: makeGrant({ subject: { kind: "user", name: "sarah" } }),
        modelId: "model-2",
      },
    ],
  ]);
  const store = createMockStore(existing);

  const result = await materializeAdmins("token", ["user:adam"], store);

  assertEquals(result.created, 0);
  assertEquals(result.revoked, 1);
  assertEquals(result.unchanged, 1);

  const revokedGrant = store.written.get(nameSarah)!;
  assertEquals(revokedGrant.state, "revoked");
});

Deno.test("materializeAdmins: idempotent after revocation", async () => {
  const hashAdam = await hashPrincipal("user:adam");
  const hashSarah = await hashPrincipal("user:sarah");
  const nameAdam = instanceNameForAdmin(hashAdam);
  const nameSarah = instanceNameForAdmin(hashSarah);
  const existing = new Map([
    [nameAdam, { grant: makeGrant(), modelId: "model-1" }],
    [
      nameSarah,
      {
        grant: makeGrant({
          subject: { kind: "user", name: "sarah" },
          state: "revoked",
        }),
        modelId: "model-2",
      },
    ],
  ]);
  const store = createMockStore(existing);

  const result = await materializeAdmins("token", ["user:adam"], store);

  assertEquals(result.created, 0);
  assertEquals(result.revoked, 0);
  assertEquals(result.reactivated, 0);
  assertEquals(result.unchanged, 2);
  assertEquals(store.written.size, 0);
});

Deno.test("materializeAdmins: re-activates grant after add-remove-re-add cycle", async () => {
  const hash = await hashPrincipal("user:adam");
  const instanceName = instanceNameForAdmin(hash);

  const store = createMockStore();

  const r1 = await materializeAdmins("token", ["user:adam"], store);
  assertEquals(r1.created, 1);

  const r2 = await materializeAdmins("token", [], store);
  assertEquals(r2.revoked, 1);
  const revokedGrant = store.written.get(instanceName)!;
  assertEquals(revokedGrant.state, "revoked");

  const r3 = await materializeAdmins("token", ["user:adam"], store);
  assertEquals(r3.reactivated, 1);
  const reactivatedGrant = store.written.get(instanceName)!;
  assertEquals(reactivatedGrant.state, "active");
});

Deno.test("materializeAdmins: runtime source:method grants are untouched", async () => {
  // source:method grants are filtered out by queryConfigGrants, so the
  // materializer never sees them; it must create only the requested admin grant
  const store = createMockStore();

  const result = await materializeAdmins("token", ["user:adam"], store);

  assertEquals(result.created, 1);
  assertEquals(result.revoked, 0);

  const hash = await hashPrincipal("user:adam");
  const instanceName = instanceNameForAdmin(hash);
  assertEquals(store.written.has(instanceName), true);
  assertEquals(store.written.has("grant-tom"), false);
});

Deno.test("materializeAdmins: mode none skips entirely", async () => {
  const store = createMockStore();
  const result = await materializeAdmins("none", ["user:adam"], store);

  assertEquals(result.created, 0);
  assertEquals(result.revoked, 0);
  assertEquals(result.reactivated, 0);
  assertEquals(result.unchanged, 0);
  assertEquals(store.written.size, 0);
  assertEquals(store.definitions.size, 0);
});

Deno.test("materializeAdmins: handles multiple admins", async () => {
  const store = createMockStore();
  const result = await materializeAdmins(
    "token",
    ["user:adam", "user:sarah", "user:agent-1"],
    store,
  );

  assertEquals(result.created, 3);
  assertEquals(store.written.size, 3);
  assertEquals(store.definitions.size, 3);
});

Deno.test("materializeAdmins: works with oauth mode", async () => {
  const store = createMockStore();
  const result = await materializeAdmins("oauth", ["user:adam"], store);

  assertEquals(result.created, 1);
});

Deno.test("hashPrincipal: deterministic across calls", async () => {
  const h1 = await hashPrincipal("user:adam");
  const h2 = await hashPrincipal("user:adam");
  assertEquals(h1, h2);
});

Deno.test("hashPrincipal: different principals produce different hashes", async () => {
  const h1 = await hashPrincipal("user:adam");
  const h2 = await hashPrincipal("user:sarah");
  assertEquals(h1 !== h2, true);
});

Deno.test("instanceNameForAdmin: produces grant-config- prefix", () => {
  assertEquals(
    instanceNameForAdmin("abc123").startsWith("grant-config-"),
    true,
  );
});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-test-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("migrateGrantDefinitions: moves YAML files from source to destination", async () => {
  await withTempDir(async (dir) => {
    const sourceDir = join(dir, "models", "swamp", "grant");
    const destDir = join(dir, ".swamp", "auto-definitions", "swamp", "grant");

    await ensureDir(sourceDir);
    await Deno.writeTextFile(
      join(sourceDir, "abc-123.yaml"),
      "name: grant-config-abc\ntype: swamp/grant\n",
    );
    await Deno.writeTextFile(
      join(sourceDir, "def-456.yaml"),
      "name: grant-config-def\ntype: swamp/grant\n",
    );

    const result = await migrateGrantDefinitions(sourceDir, destDir);

    assertEquals(result.moved, 2);
    assertEquals(result.skipped, 0);
    assertEquals(result.movedPaths.sort(), [
      join(destDir, "abc-123.yaml"),
      join(destDir, "def-456.yaml"),
    ]);

    const destContent1 = await Deno.readTextFile(
      join(destDir, "abc-123.yaml"),
    );
    assertEquals(destContent1, "name: grant-config-abc\ntype: swamp/grant\n");

    const destContent2 = await Deno.readTextFile(
      join(destDir, "def-456.yaml"),
    );
    assertEquals(destContent2, "name: grant-config-def\ntype: swamp/grant\n");
  });
});

Deno.test("migrateGrantDefinitions: no-op when source directory does not exist", async () => {
  await withTempDir(async (dir) => {
    const sourceDir = join(dir, "models", "swamp", "grant");
    const destDir = join(dir, ".swamp", "auto-definitions", "swamp", "grant");

    const result = await migrateGrantDefinitions(sourceDir, destDir);

    assertEquals(result.moved, 0);
    assertEquals(result.skipped, 0);
    assertEquals(result.movedPaths, []);
  });
});

Deno.test("migrateGrantDefinitions: skips files that already exist at destination", async () => {
  await withTempDir(async (dir) => {
    const sourceDir = join(dir, "models", "swamp", "grant");
    const destDir = join(dir, ".swamp", "auto-definitions", "swamp", "grant");

    await ensureDir(sourceDir);
    await ensureDir(destDir);

    await Deno.writeTextFile(
      join(sourceDir, "abc-123.yaml"),
      "source version",
    );
    await Deno.writeTextFile(
      join(destDir, "abc-123.yaml"),
      "dest version",
    );
    await Deno.writeTextFile(
      join(sourceDir, "def-456.yaml"),
      "only in source",
    );

    const result = await migrateGrantDefinitions(sourceDir, destDir);

    assertEquals(result.moved, 1);
    assertEquals(result.skipped, 1);
    assertEquals(result.movedPaths, [join(destDir, "def-456.yaml")]);

    const destExisting = await Deno.readTextFile(
      join(destDir, "abc-123.yaml"),
    );
    assertEquals(destExisting, "dest version");

    const destMoved = await Deno.readTextFile(join(destDir, "def-456.yaml"));
    assertEquals(destMoved, "only in source");
  });
});

Deno.test("migrateGrantDefinitions: ignores non-YAML files", async () => {
  await withTempDir(async (dir) => {
    const sourceDir = join(dir, "models", "swamp", "grant");
    const destDir = join(dir, ".swamp", "auto-definitions", "swamp", "grant");

    await ensureDir(sourceDir);
    await Deno.writeTextFile(
      join(sourceDir, "abc-123.yaml"),
      "content",
    );
    await Deno.writeTextFile(
      join(sourceDir, "notes.txt"),
      "not a definition",
    );

    const result = await migrateGrantDefinitions(sourceDir, destDir);

    assertEquals(result.moved, 1);
    assertEquals(result.skipped, 0);
  });
});

async function adminInstanceName(principal: string): Promise<string> {
  return instanceNameForAdmin(await hashPrincipal(principal));
}

Deno.test("materializeAdmins: revokes every active copy of a removed admin", async () => {
  // two serve instances on one datastore each created a copy
  const instanceName = await adminInstanceName("user:adam");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[instanceName, [
      { grant: makeGrant(), modelId: "model-b" },
      { grant: makeGrant(), modelId: "model-a" },
    ]]]),
  });

  const result = await materializeAdmins("token", ["user:bob"], store);

  assertEquals(result.revoked, 2);
  assertEquals(store.writtenByModelId.get("model-a")?.state, "revoked");
  assertEquals(store.writtenByModelId.get("model-b")?.state, "revoked");

  const second = await materializeAdmins("token", ["user:bob"], store);
  assertEquals(second.revoked, 0);
});

Deno.test("materializeAdmins: leaves every active copy of a wanted admin active", async () => {
  // Revoking extras could leave no active copy if peers pick differently.
  const instanceName = await adminInstanceName("user:adam");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[instanceName, [
      { grant: makeGrant(), modelId: "model-a" },
      { grant: makeGrant(), modelId: "model-b" },
    ]]]),
    definitionIds: new Map([[instanceName, "model-b"]]),
  });

  const result = await materializeAdmins("token", ["user:adam"], store);

  assertEquals(result.unchanged, 1);
  assertEquals(result.revoked, 0);
  assertEquals(store.writtenByModelId.size, 0);
});

Deno.test("materializeAdmins: reactivates the lowest-modelId copy when no copy has a definition", async () => {
  const instanceName = await adminInstanceName("user:adam");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[instanceName, [
      { grant: makeGrant({ state: "revoked" }), modelId: "model-b" },
      { grant: makeGrant({ state: "revoked" }), modelId: "model-a" },
    ]]]),
  });

  const result = await materializeAdmins("token", ["user:adam"], store);

  assertEquals(result.reactivated, 1);
  assertEquals(store.writtenByModelId.get("model-a")?.state, "active");
  assertEquals(store.writtenByModelId.has("model-b"), false);
});

Deno.test("materializeAdmins: reactivates only the definition-backed copy of several revoked copies", async () => {
  const instanceName = await adminInstanceName("user:adam");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[instanceName, [
      { grant: makeGrant({ state: "revoked" }), modelId: "model-a" },
      { grant: makeGrant({ state: "revoked" }), modelId: "model-b" },
    ]]]),
    definitionIds: new Map([[instanceName, "model-b"]]),
  });

  const result = await materializeAdmins("token", ["user:adam"], store);

  assertEquals(result.reactivated, 1);
  assertEquals(store.writtenByModelId.get("model-b")?.state, "active");
  assertEquals(store.writtenByModelId.has("model-a"), false);
});

function repoWithUnreadableGrant(): UnifiedDataRepository {
  const data = Data.create({
    name: "grant-main",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 5,
    tags: { type: "resource", modelName: "g" },
    ownerDefinition: { ownerType: "model-method", ownerRef: "test" },
  });
  return {
    findAllForType(type: ModelType) {
      if (type.normalized !== GRANT_MODEL_TYPE.normalized) {
        return Promise.resolve([]);
      }
      return Promise.resolve(
        ["ok", "bad"].map((modelId) => ({ data, modelType: type, modelId })),
      );
    },
    getContent(_type: ModelType, modelId: string) {
      if (modelId === "bad") {
        return Promise.reject(new Deno.errors.PermissionDenied("raw"));
      }
      const grant: Grant = {
        id: "ok",
        subject: { kind: "user", name: "adam" },
        effect: "allow",
        actions: ["read"],
        resource: { kind: "workflow", pattern: "*" },
        state: "active",
        source: "method",
        createdBy: { kind: "user", id: "admin" },
        createdAt: "2026-01-01T00:00:00Z",
      };
      return Promise.resolve(new TextEncoder().encode(JSON.stringify(grant)));
    },
  } as unknown as UnifiedDataRepository;
}

Deno.test("createAdminGrantStore: a grant whose content cannot be read refuses the query with the error naming it and its fix", async () => {
  const definitions = {} as DefinitionRepository;
  const store = createAdminGrantStore(
    definitions,
    definitions,
    repoWithUnreadableGrant(),
  );
  const error = await assertRejects(
    () => store.queryConfigGrants(),
    UnreadableAccessRecordsError,
  );
  assertEquals(error.records.map((r) => [r.modelId, r.cause]), [[
    "bad",
    "unreadable",
  ]]);
  assertStringIncludes(error.message, "swamp/grant/bad cannot be read");
  assertStringIncludes(error.message, "read access");
});

const READ_AT = new Date("2026-06-01T12:00:00Z");
const BEFORE = new Date("2026-06-01T11:00:00Z");
const AFTER = new Date("2026-06-01T13:00:00Z");

Deno.test("materializeAdmins: does not reactivate an admin grant revoked after this instance read its admins", async () => {
  const name = await adminInstanceName("user:alice");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[name, [{
      grant: makeGrant({
        subject: { kind: "user", name: "alice" },
        state: "revoked",
      }),
      modelId: "m1",
      writtenAt: AFTER,
    }]]]),
  });
  const result = await materializeAdmins("token", ["user:alice"], store, {
    adminsReadAt: READ_AT,
  });
  assertEquals(result.reactivated, 0);
  assertEquals(result.unchanged, 1);
  assertEquals(store.written.size, 0);
});

Deno.test("materializeAdmins: reactivates an admin grant revoked before this instance read its admins", async () => {
  const name = await adminInstanceName("user:alice");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[name, [{
      grant: makeGrant({
        subject: { kind: "user", name: "alice" },
        state: "revoked",
      }),
      modelId: "m1",
      writtenAt: BEFORE,
    }]]]),
  });
  const result = await materializeAdmins("token", ["user:alice"], store, {
    adminsReadAt: READ_AT,
  });
  assertEquals(result.reactivated, 1);
  assertEquals(store.written.get(name)?.state, "active");
});

Deno.test("materializeAdmins: does not revoke an admin grant written after this instance read its admins", async () => {
  const name = await adminInstanceName("user:bob");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[name, [{
      grant: makeGrant({ subject: { kind: "user", name: "bob" } }),
      modelId: "m1",
      writtenAt: AFTER,
    }]]]),
  });
  const result = await materializeAdmins("token", ["user:alice"], store, {
    adminsReadAt: READ_AT,
  });
  assertEquals(result.revoked, 0);
  assertEquals(store.written.get(name), undefined);
});

Deno.test("materializeAdmins: revokes a removed admin's grant written before this instance read its admins", async () => {
  const name = await adminInstanceName("user:bob");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[name, [{
      grant: makeGrant({ subject: { kind: "user", name: "bob" } }),
      modelId: "m1",
      writtenAt: BEFORE,
    }]]]),
  });
  const result = await materializeAdmins("token", ["user:alice"], store, {
    adminsReadAt: READ_AT,
  });
  assertEquals(result.revoked, 1);
  assertEquals(store.written.get(name)?.state, "revoked");
});

Deno.test("materializeAdmins: a retained admin is neither created nor revoked", async () => {
  const name = await adminInstanceName("user:bob");
  const store = createMockStore(new Map(), {
    duplicates: new Map([[name, [{
      grant: makeGrant({ subject: { kind: "user", name: "bob" } }),
      modelId: "m1",
      writtenAt: BEFORE,
    }]]]),
  });
  const result = await materializeAdmins("token", [], store, {
    adminsReadAt: READ_AT,
    retain: ["user:bob", "user:carol"],
  });
  assertEquals(result.revoked, 0);
  assertEquals(result.created, 0);
  assertEquals(store.written.size, 0);
});

Deno.test("materializeAdmins: without adminsReadAt, timestamps change nothing", async () => {
  const alice = await adminInstanceName("user:alice");
  const bob = await adminInstanceName("user:bob");
  const store = createMockStore(new Map(), {
    duplicates: new Map([
      [alice, [{
        grant: makeGrant({
          subject: { kind: "user", name: "alice" },
          state: "revoked",
        }),
        modelId: "m1",
        writtenAt: AFTER,
      }]],
      [bob, [{
        grant: makeGrant({ subject: { kind: "user", name: "bob" } }),
        modelId: "m2",
        writtenAt: AFTER,
      }]],
    ]),
  });
  const result = await materializeAdmins("token", ["user:alice"], store);
  assertEquals(result.reactivated, 1);
  assertEquals(result.revoked, 1);
});

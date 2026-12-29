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

import "../src/domain/models/models.ts";
import { assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { Data } from "../src/domain/data/mod.ts";
import type { DataRecord } from "../src/domain/data/data_record.ts";
import { ENROLLMENT_TOKEN_MODEL_TYPE } from "../src/domain/models/worker/enrollment_token_model.ts";
import type { VaultProvider } from "../src/domain/vaults/vault_provider.ts";
import { VaultService } from "../src/domain/vaults/vault_service.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import {
  handleWorkerTokenList,
  handleWorkerTokenReveal,
} from "../src/serve/handlers/admin_handlers.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import {
  datastoreNamespaceMigrate,
  INFRASTRUCTURE_FILES,
  type NamespaceMigrateEvent,
} from "../src/libswamp/datastores/namespace_migrate.ts";
import { DEFAULT_DATASTORE_SUBDIRS } from "../src/domain/datastore/datastore_config.ts";
import {
  compareFiles,
  dirContents,
  dirHasFiles,
  findFileCollisions,
  mergeDirInto,
  removeCatalogFiles,
} from "../src/infrastructure/persistence/directory_merge.ts";
import {
  listNamespaceManifests,
  removeNamespaceManifest,
  writeNamespaceManifest,
} from "../src/infrastructure/persistence/namespace_manifest.ts";

await initializeLogging({});

const TOKEN_PREDICATE =
  `modelType == "${ENROLLMENT_TOKEN_MODEL_TYPE.normalized}" && ` +
  `name == "token-main" && modelName == "t1"`;

async function initRepo(
  repoDir: string,
  datastorePath: string,
  namespace: string | undefined,
  format: 2 | 3 = 3,
): Promise<void> {
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  const markerPath = join(repoDir, ".swamp.yaml");
  const marker = await Deno.readTextFile(markerPath);
  await Deno.writeTextFile(
    markerPath,
    marker.trimEnd() + "\n" + [
      "datastore:",
      "  type: filesystem",
      `  path: ${JSON.stringify(datastorePath)}`,
      `  format: ${format}`,
      ...(namespace === undefined ? [] : [`  namespace: ${namespace}`]),
    ].join("\n") + "\n",
  );
}

async function writeToken(
  repoDir: string,
  token: {
    createdAt: string;
    vaultName: string;
    secretKey: string;
    modelId?: string;
    state?: string;
  },
): Promise<string> {
  const modelId = token.modelId ?? crypto.randomUUID();
  const { repoContext } = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  await runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
    await repoContext.unifiedDataRepo.save(
      ENROLLMENT_TOKEN_MODEL_TYPE,
      modelId,
      Data.create({
        name: "token-main",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", modelName: "t1", specName: "token" },
        ownerDefinition: {
          ownerType: "model-method",
          ownerRef: `${ENROLLMENT_TOKEN_MODEL_TYPE.normalized}:t1`,
        },
      }),
      new TextEncoder().encode(JSON.stringify({
        name: "t1",
        state: token.state ?? "unused",
        createdAt: token.createdAt,
        expiresAt: "2099-01-01T00:00:00.000Z",
        vaultName: token.vaultName,
        secretKey: token.secretKey,
        maxEnrollments: 1,
        bindings: [],
      })),
    );
  });
  return modelId;
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

/** swamp datastore namespace set, then namespace migrate --confirm, as the CLI wires them */
async function setNamespaceAndMigrate(
  repoDir: string,
  datastorePath: string,
  namespace: string,
): Promise<void> {
  const markerPath = join(repoDir, ".swamp.yaml");
  const marker = await Deno.readTextFile(markerPath);
  await Deno.writeTextFile(
    markerPath,
    marker.trimEnd() + `\n  namespace: ${namespace}\n`,
  );
  await writeNamespaceManifest(datastorePath, namespace, crypto.randomUUID());

  const { repoContext } = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  const events = await collect<NamespaceMigrateEvent>(
    datastoreNamespaceMigrate(createLibSwampContext({}), {
      getDatastorePath: () => datastorePath,
      getNamespace: () => namespace,
      getDatastoreDirectories: () => DEFAULT_DATASTORE_SUBDIRS,
      dirExists: isDir,
      dirHasDataFiles: async (path) => {
        if (!(await isDir(path))) return false;
        for await (const entry of Deno.readDir(path)) {
          if (!INFRASTRUCTURE_FILES.has(entry.name)) return true;
        }
        return false;
      },
      dirContents,
      isCheckoutLocal: false,
      dirHasFiles,
      dirSize: async (path) => ({
        fileCount: await dirHasFiles(path) ? 1 : 0,
        totalBytes: 0,
      }),
      renameDir: (source, destination) => Deno.rename(source, destination),
      mergeDirInto,
      findFileCollisions,
      compareFiles,
      removeFile: (path) => Deno.remove(path),
      ensureDir,
      removeOrphanedCatalogFiles: (namespaceDataDir) =>
        removeCatalogFiles(namespaceDataDir, join(repoDir, ".swamp", "data")),
      invalidateCatalog: () =>
        repoContext.catalogStore.invalidate({ rowsMoved: true }),
      markDirtyBulk: () => Promise.resolve(),
      removeNamespaceManifest: (ns) =>
        removeNamespaceManifest(datastorePath, ns),
      listLocalNamespaces: async () =>
        (await listNamespaceManifests(datastorePath)).map((m) => m.namespace),
      isExtensionDatastore: false,
    }, { confirm: true, reverse: false }),
  );
  assertEquals(
    events.at(-1)?.kind,
    "completed",
    JSON.stringify(events.at(-1)),
  );
}

function memoryVault(
  name: string,
  secrets: Record<string, string>,
  reads: string[],
): VaultProvider {
  return {
    get: (key) => {
      reads.push(key);
      return key in secrets
        ? Promise.resolve(secrets[key])
        : Promise.reject(Object.assign(new Error("absent"), {
          code: "secret_not_found",
        }));
    },
    put: () => Promise.resolve(),
    list: () => Promise.resolve(Object.keys(secrets)),
    getName: () => name,
  };
}

function mockSocket(): WebSocket & { sent: string[] } {
  const sent: string[] = [];
  return {
    readyState: WebSocket.OPEN,
    send: (data: string) => sent.push(data),
    close() {},
    sent,
  } as unknown as WebSocket & { sent: string[] };
}

Deno.test("worker token reveal and list (admin handlers, v3): a newer team-b token of the same name never chooses team-a's vault entry", async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-token-ns-" }),
  );
  const vaultName = `tokens-${crypto.randomUUID().slice(0, 8)}`;
  const reads: string[] = [];
  VaultService.registerGlobalProvider(
    vaultName,
    "memory",
    memoryVault(vaultName, {
      "worker-token-t1": "own-secret",
      canary: "CANARY-SECRET",
    }, reads),
  );
  try {
    const datastorePath = join(dir, "datastore");
    await initializeV3Datastore(datastorePath, "test");
    const repoA = join(dir, "team-a");
    const repoB = join(dir, "team-b");
    await initRepo(repoA, datastorePath, "team-a");
    await initRepo(repoB, datastorePath, "team-b");
    // team-b first: team-a's first open then catches up past team-b's commit
    await writeToken(repoB, {
      createdAt: "2026-12-02T00:00:00.000Z",
      vaultName,
      secretKey: "canary",
    });
    await writeToken(repoA, {
      createdAt: "2026-12-01T00:00:00.000Z",
      vaultName,
      secretKey: "worker-token-t1",
    });

    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir: repoA,
      outputMode: "json",
    });
    // the precondition the fix guards: team-a's catalog serves team-b's row
    const unscoped = await repoContext.dataQueryService.query(
      TOKEN_PREDICATE,
    ) as DataRecord[];
    assertEquals(unscoped.map((r) => r.namespace).sort(), ["team-a", "team-b"]);

    const ctx = {
      repoDir: repoA,
      repoContext,
      datastoreConfig: { type: "filesystem" },
      authConfig: { mode: "none" },
    } as unknown as ConnectionContext;

    const revealSocket = mockSocket();
    await handleWorkerTokenReveal(
      revealSocket,
      ctx,
      "req-reveal",
      { name: "t1" },
      new AbortController(),
      null,
    );
    const revealed = JSON.parse(revealSocket.sent[0]);
    assertEquals(revealed.type, "worker.token.reveal", revealSocket.sent[0]);
    assertEquals(revealed.payload.data.token, "t1.own-secret");
    assertEquals(reads, ["worker-token-t1"]);

    const listSocket = mockSocket();
    await handleWorkerTokenList(
      listSocket,
      ctx,
      "req-list",
      new AbortController(),
      null,
    );
    const listed = JSON.parse(listSocket.sent[0]);
    assertEquals(listed.type, "worker.token.list", listSocket.sent[0]);
    assertEquals(
      listed.payload.data.tokens.map((
        t: { name: string; secretKey: string },
      ) => [t.name, t.secretKey]),
      [["t1", "worker-token-t1"]],
    );
  } finally {
    VaultService.unregisterGlobalProvider(vaultName);
    await closeV3Datastores();
    await flushDatastoreSync();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("worker token reveal and list (admin handlers, v2): a token revoked after namespace migrate reads as revoked and lists once beside a stale solo row", async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-token-ns-v2-" }),
  );
  const vaultName = `tokens-${crypto.randomUUID().slice(0, 8)}`;
  const reads: string[] = [];
  VaultService.registerGlobalProvider(
    vaultName,
    "memory",
    memoryVault(vaultName, { "worker-token-t1": "revoked-secret" }, reads),
  );
  try {
    const datastorePath = join(dir, "datastore");
    const repoDir = join(dir, "repo");
    await initRepo(repoDir, datastorePath, undefined, 2);
    const token = {
      createdAt: "2026-12-01T00:00:00.000Z",
      vaultName,
      secretKey: "worker-token-t1",
    };
    const modelId = await writeToken(repoDir, token);
    await setNamespaceAndMigrate(repoDir, datastorePath, "team-a");
    // a revoke keeps createdAt, so only the namespace tells the rows apart
    await writeToken(repoDir, { ...token, modelId, state: "revoked" });

    const { repoContext } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    // a process still running under the old namespace can write the solo row
    // back; it goes before the own rows, since reveal keeps the first of a tie
    await repoContext.dataQueryService.query(TOKEN_PREDICATE);
    const { catalogStore } = repoContext;
    const own = [...catalogStore.iterateFiltered("model_id = ?", [modelId])];
    const solo = own.find((row) => row.version === 1)!;
    const flags = { is_latest: 1, is_step_latest: 1 };
    for (const row of [{ ...solo, ...flags, namespace: "" }, ...own]) {
      catalogStore.upsert(row);
    }
    const unscoped = await repoContext.dataQueryService.query(
      TOKEN_PREDICATE,
      { loadAttributes: true },
    ) as DataRecord[];
    assertEquals(
      unscoped.map((r) => [r.namespace, r.attributes?.state]).sort(),
      [["", "unused"], ["team-a", "revoked"]],
    );

    const ctx = {
      repoDir,
      repoContext,
      datastoreConfig: { type: "filesystem" },
      authConfig: { mode: "none" },
    } as unknown as ConnectionContext;

    const revealSocket = mockSocket();
    await handleWorkerTokenReveal(
      revealSocket,
      ctx,
      "req-reveal",
      { name: "t1" },
      new AbortController(),
      null,
    );
    assertEquals(
      JSON.parse(revealSocket.sent[0]).error?.code,
      "token_revoked",
      revealSocket.sent[0],
    );
    assertEquals(reads, []);

    const listSocket = mockSocket();
    await handleWorkerTokenList(
      listSocket,
      ctx,
      "req-list",
      new AbortController(),
      null,
    );
    const listed = JSON.parse(listSocket.sent[0]);
    assertEquals(listed.type, "worker.token.list", listSocket.sent[0]);
    assertEquals(
      listed.payload.data.tokens.map((t: { name: string; state: string }) => [
        t.name,
        t.state,
      ]),
      [["t1", "revoked"]],
    );
  } finally {
    VaultService.unregisterGlobalProvider(vaultName);
    await flushDatastoreSync();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

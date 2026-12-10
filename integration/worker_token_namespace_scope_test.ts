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

await initializeLogging({});

const TOKEN_PREDICATE =
  `modelType == "${ENROLLMENT_TOKEN_MODEL_TYPE.normalized}" && ` +
  `name == "token-main" && modelName == "t1"`;

async function initRepo(
  repoDir: string,
  datastorePath: string,
  namespace: string,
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
      "  format: 3",
      `  namespace: ${namespace}`,
    ].join("\n") + "\n",
  );
}

async function writeToken(
  repoDir: string,
  token: { createdAt: string; vaultName: string; secretKey: string },
): Promise<void> {
  const { repoContext } = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  await runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
    await repoContext.unifiedDataRepo.save(
      ENROLLMENT_TOKEN_MODEL_TYPE,
      crypto.randomUUID(),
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
        state: "unused",
        createdAt: token.createdAt,
        expiresAt: "2099-01-01T00:00:00.000Z",
        vaultName: token.vaultName,
        secretKey: token.secretKey,
        maxEnrollments: 1,
        bindings: [],
      })),
    );
  });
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

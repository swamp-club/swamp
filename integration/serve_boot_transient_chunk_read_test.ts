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
import { ModelType } from "../src/domain/models/model_type.ts";
import { Data } from "../src/domain/data/data.ts";
import type { DatastoreStorage } from "../src/domain/datastore/datastore_storage.ts";
import { SERVE_WRITER_LEASE_TTL_MS } from "../src/domain/datastore_v3/writer_lease.ts";
import { MAX_INLINE_BYTES } from "../src/domain/datastore_v3/op.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import {
  initializeV3Datastore,
  setV3DatastoreFaultsForTesting,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";

await initializeLogging({});

const modelType = ModelType.create("test/serve-boot-transient-read");
const CONTENT = "x".repeat(MAX_INLINE_BYTES * 3);

async function initRepo(repoDir: string, datastorePath: string) {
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
    ].join("\n") + "\n",
  );
}

function stateData(modelId: string): Data {
  return Data.create({
    name: "state",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource" },
    ownerDefinition: {
      ownerType: "model-method",
      ownerRef: `${modelType.normalized}:${modelId}`,
    },
  });
}

// as the GCS extension throws a listObjects failure from a chunk get
function gcs503(): Error {
  const error = Object.assign(
    new Error("GCS listObjects failed HTTP 503 backendError"),
    { httpStatusCode: 503, code: "backendError" },
  );
  error.name = "GcsOperationError";
  return error;
}

function failingFirstGet(
  injected: { pending: number; thrown: number },
): (storage: DatastoreStorage) => DatastoreStorage {
  return (storage) =>
    new Proxy(storage, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property !== "get") return value.bind(target);
        return (...args: unknown[]) => {
          if (injected.pending > 0) {
            injected.pending--;
            injected.thrown++;
            return Promise.reject(gcs503());
          }
          return value.apply(target, args);
        };
      },
    });
}

Deno.test("serve boot: one HTTP 503 reading a chunk during the boot catch-up is retried, and the repository opens as serve opens it", async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-serve-boot-503-" }),
  );
  try {
    await withMockedEnv({ SWAMP_DATASTORE_DURABLE: undefined }, async () => {
      const datastorePath = join(dir, "datastore");
      await initializeV3Datastore(datastorePath, "test");
      const writer = join(dir, "writer");
      const serveRepo = join(dir, "serve");
      await initRepo(writer, datastorePath);
      await initRepo(serveRepo, datastorePath);
      const modelId = crypto.randomUUID();

      const ctx = await requireInitializedRepoUnlocked({
        repoDir: writer,
        outputMode: "json",
      });
      const repo = ctx.repoContext.unifiedDataRepo;
      await runInRootUnitOfWork(
        ctx.repoContext,
        { flush: undefined },
        async () => {
          const data = stateData(modelId);
          const allocated = await repo.allocateVersion(
            modelType,
            modelId,
            data,
          );
          await Deno.writeTextFile(allocated.contentPath, CONTENT);
          await repo.finalizeVersion(
            modelType,
            modelId,
            data,
            allocated.version,
            allocated.priorVersions,
          );
        },
      );
      await closeV3Datastores();

      const injected = { pending: 1, thrown: 0 };
      setV3DatastoreFaultsForTesting({
        wrapStorage: failingFirstGet(injected),
      });
      try {
        // the options serve's start-up opens its repository with (serve.ts)
        const opened = await requireInitializedRepoUnlocked({
          repoDir: serveRepo,
          outputMode: "json",
          retakeLostV3Lease: true,
          followV3Lease: true,
          v3OwnerCheck: { as: "serve", address: "http://127.0.0.1:9090" },
          v3LeaseTtlMs: SERVE_WRITER_LEASE_TTL_MS,
        });
        assertEquals(opened.v3Role, "writer");
        assertEquals(injected.thrown, 1, "the boot catch-up read a chunk");
        const content = await opened.repoContext.unifiedDataRepo.getContent(
          modelType,
          modelId,
          "state",
        );
        assertEquals(
          content === null ? null : new TextDecoder().decode(content),
          CONTENT,
        );
      } finally {
        setV3DatastoreFaultsForTesting(undefined);
        await closeV3Datastores();
      }
    });
  } finally {
    await closeV3Datastores();
    await flushDatastoreSync();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

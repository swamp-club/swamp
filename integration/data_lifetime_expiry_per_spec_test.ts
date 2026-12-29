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
import { join } from "@std/path";
import { ensureDir } from "@std/fs";
import { Data } from "../src/domain/data/data.ts";
import { DefaultDataLifecycleService } from "../src/domain/data/data_lifecycle_service.ts";
import { CompositeUnifiedDataRepository } from "../src/domain/data/composite_data_repository.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { autoGc } from "../src/libswamp/data/gc.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { InMemoryUnifiedDataRepository } from "../src/infrastructure/persistence/in_memory_data_repository.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlWorkflowRunRepository } from "../src/infrastructure/persistence/yaml_workflow_run_repository.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

const TYPE = ModelType.create("test/lifetime-per-spec");
const LONG_AGO = new Date("2020-01-01T00:00:00Z");

interface Env {
  repo: FileSystemUnifiedDataRepository;
  service: DefaultDataLifecycleService;
  modelId: string;
  write: (specName: string, lifetime: string, options?: {
    expired?: boolean;
  }) => Promise<number>;
  versions: () => Promise<number[]>;
  specLatest: () => Array<{ spec: string; version: number }>;
}

async function withEnv(fn: (env: Env) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-expiry-per-spec-" });
  const catalog = new CatalogStore(join(dir, "_catalog.db"));
  try {
    await ensureDir(join(dir, ".swamp", "data"));
    const repo = new FileSystemUnifiedDataRepository(dir, undefined, catalog);
    const service = new DefaultDataLifecycleService(
      repo,
      new YamlWorkflowRunRepository(dir),
    );
    const modelId = crypto.randomUUID();
    const write: Env["write"] = async (specName, lifetime, options) => {
      const data = Data.create({
        name: "x",
        contentType: "application/json",
        lifetime: lifetime as never,
        garbageCollection: 10,
        // an empty specName writes a version without one
        tags: specName === ""
          ? { type: "resource", modelName: "m" }
          : { type: "resource", specName, modelName: "m" },
        ownerDefinition: { ownerType: "model-method", ownerRef: "m:run" },
      });
      const { version } = await repo.save(
        TYPE,
        modelId,
        data,
        new TextEncoder().encode(JSON.stringify({ specName })),
      );
      if (options?.expired) {
        // save stamps createdAt itself, so the version is aged on disk
        const path = join(
          repo.getPath(TYPE, modelId, "x", version),
          "metadata.yaml",
        );
        await Deno.writeTextFile(
          path,
          (await Deno.readTextFile(path)).replace(
            /^createdAt: .*$/m,
            `createdAt: '${LONG_AGO.toISOString()}'`,
          ),
        );
      }
      return version;
    };
    await fn({
      repo,
      service,
      modelId,
      write,
      versions: () => repo.listVersions(TYPE, modelId, "x"),
      specLatest: () =>
        repo.findSpecLatestForModelSync(TYPE, modelId)
          .map((data) => ({
            spec: data.tags["specName"],
            version: data.version,
          }))
          .sort((a, b) => a.version - b.version),
    });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("lifetime expiry: an expired spec's write keeps another spec's version, which a read by spec still returns", async () => {
  await withEnv(async (env) => {
    await env.write("metrics", "infinite");
    await env.write("server", "1h", { expired: true });

    const result = await env.service.deleteExpiredData();

    assertEquals(result.expiredEntries.map((e) => e.specNames), [["server"]]);
    assertEquals(await env.versions(), [1]);
    assertEquals(env.repo.getLatestVersionSync(TYPE, env.modelId, "x"), 1);
    assertEquals(env.specLatest(), [{ spec: "metrics", version: 1 }]);
    assertEquals(await env.write("metrics", "infinite"), 3);
  });
});

Deno.test("lifetime expiry: interleaved writes lose every version of the expired spec only", async () => {
  await withEnv(async (env) => {
    await env.write("server", "1h", { expired: true });
    await env.write("metrics", "infinite");
    await env.write("server", "1h", { expired: true });

    await env.service.deleteExpiredData();

    assertEquals(await env.versions(), [2]);
    assertEquals(env.specLatest(), [{ spec: "metrics", version: 2 }]);
  });
});

Deno.test("lifetime expiry: an expired older spec under a live latest goes, and the latest stays", async () => {
  await withEnv(async (env) => {
    await env.write("server", "1h", { expired: true });
    await env.write("metrics", "infinite");

    const result = await env.service.deleteExpiredData();

    assertEquals(
      result.expiredEntries.map((e) => [e.specNames, e.reason]),
      [[["server"], "duration-expired"]],
    );
    assertEquals(await env.versions(), [2]);
    assertEquals(env.repo.getLatestVersionSync(TYPE, env.modelId, "x"), 2);
    assertEquals(env.specLatest(), [{ spec: "metrics", version: 2 }]);
    assertEquals(await env.write("server", "1h"), 3);
  });
});

Deno.test("lifetime expiry: a live older spec under a live latest expires nothing", async () => {
  await withEnv(async (env) => {
    await env.write("server", "1h");
    await env.write("metrics", "infinite");

    const result = await env.service.deleteExpiredData();

    assertEquals(result.expiredEntries, []);
    assertEquals(await env.versions(), [1, 2]);
  });
});

Deno.test("lifetime expiry: expired versions without a spec stay under a live latest", async () => {
  await withEnv(async (env) => {
    await env.write("", "1h", { expired: true });
    await env.write("metrics", "infinite");

    const result = await env.service.deleteExpiredData();

    assertEquals(result.expiredEntries, []);
    assertEquals(await env.versions(), [1, 2]);
  });
});

Deno.test("lifetime expiry: under a live latest the preview and a dry run agree with the real pass", async () => {
  await withEnv(async (env) => {
    await env.write("server", "1h", { expired: true });
    await env.write("metrics", "infinite");

    const preview = await env.service.findExpiredData();
    const dry = await env.service.deleteExpiredData({ dryRun: true });
    assertEquals(await env.versions(), [1, 2]);
    const real = await env.service.deleteExpiredData();

    assertEquals(preview.map((item) => [item.versions, item.specNames]), [
      [[1], ["server"]],
    ]);
    assertEquals(dry.expiredEntries, real.expiredEntries);
    assertEquals(dry.versionsDeleted, real.versionsDeleted);
    assertEquals(dry.bytesReclaimed, real.bytesReclaimed);
  });
});

Deno.test("lifetime expiry: post-run autoGc through the composite expires an older spec under a live latest", async () => {
  await withEnv(async (env) => {
    await env.write("server", "1h", { expired: true });
    await env.write("metrics", "infinite");
    const composite = new CompositeUnifiedDataRepository(
      env.repo,
      new InMemoryUnifiedDataRepository(new CatalogStore(":memory:")),
    );

    const result = await autoGc(composite, TYPE, env.modelId, {
      dataRepo: composite,
      lifecycleService: new DefaultDataLifecycleService(
        composite,
        { findById: () => Promise.resolve(null) } as never,
      ),
    });

    assertEquals(result?.dataEntriesExpired, 1);
    assertEquals(await env.versions(), [2]);
    assertEquals(env.specLatest(), [{ spec: "metrics", version: 2 }]);
  });
});

Deno.test("lifetime expiry: a name written by one spec still goes whole", async () => {
  await withEnv(async (env) => {
    await env.write("server", "1h", { expired: true });
    await env.write("server", "1h", { expired: true });

    const result = await env.service.deleteExpiredData();

    assertEquals(result.expiredEntries[0].specNames, undefined);
    assertEquals(result.expiredEntries[0].versionCount, 2);
    assertEquals(await env.versions(), []);
  });
});

Deno.test("lifetime expiry: a spec only below a deletion marker does not keep the name", async () => {
  await withEnv(async (env) => {
    await env.write("metrics", "infinite");
    await env.repo.removeLatestMarker(TYPE, env.modelId, "x");
    const latest = await env.repo.findByName(TYPE, env.modelId, "x", 1);
    await env.repo.save(
      TYPE,
      env.modelId,
      latest!.withDeletionMarker({ version: 2 }),
      new TextEncoder().encode("{}"),
    );
    await env.write("server", "1h", { expired: true });

    const result = await env.service.deleteExpiredData();

    assertEquals(result.expiredEntries[0].specNames, undefined);
    assertEquals(await env.versions(), []);
  });
});

Deno.test("lifetime expiry: the preview and a dry run agree with the real pass", async () => {
  await withEnv(async (env) => {
    await env.write("metrics", "infinite");
    await env.write("server", "1h", { expired: true });

    const preview = await env.service.findExpiredData();
    const dry = await env.service.deleteExpiredData({ dryRun: true });
    assertEquals(await env.versions(), [1, 2]);
    const real = await env.service.deleteExpiredData();

    assertEquals(preview.map((item) => [item.versions, item.specNames]), [
      [[2], ["server"]],
    ]);
    assertEquals(dry.expiredEntries, real.expiredEntries);
    assertEquals(dry.versionsDeleted, real.versionsDeleted);
    assertEquals(dry.bytesReclaimed, real.bytesReclaimed);
  });
});

Deno.test("lifetime expiry: post-run autoGc through the composite keeps the live spec and never reuses the deleted number", async () => {
  await withEnv(async (env) => {
    await env.write("metrics", "infinite");
    await env.write("server", "1h", { expired: true });
    const composite = new CompositeUnifiedDataRepository(
      env.repo,
      new InMemoryUnifiedDataRepository(new CatalogStore(":memory:")),
    );

    const result = await autoGc(composite, TYPE, env.modelId, {
      dataRepo: composite,
      lifecycleService: new DefaultDataLifecycleService(
        composite,
        { findById: () => Promise.resolve(null) } as never,
      ),
    });

    assertEquals(result?.dataEntriesExpired, 1);
    assertEquals(await env.versions(), [1]);
    assertEquals(await env.write("server", "1h"), 3);
  });
});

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
import { assert, assertEquals, assertRejects } from "@std/assert";
import { dirname, join, relative, SEPARATOR } from "@std/path";
import { walk } from "@std/fs";
import { z } from "zod";
import { outgoingBucket } from "../src/cli/commands/datastore_setup.ts";
import {
  resolveDatastoreConfig,
  resolveSetupConfigExpressions,
} from "../src/cli/resolve_datastore.ts";
import {
  type CustomDatastoreConfig,
  isCustomDatastoreConfig,
} from "../src/domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../src/domain/datastore/datastore_sync_service.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { DefaultDatastorePathResolver } from "../src/infrastructure/persistence/default_datastore_path_resolver.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { pendingPublishDir } from "../src/infrastructure/persistence/pending_publish_store.ts";
import { RepoMarkerRepository } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { createCatalogStore } from "../src/infrastructure/persistence/repository_factory.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createDatastoreSetupDeps,
  type DatastoreSetupDeps,
  datastoreSetupExtension,
} from "../src/libswamp/datastores/setup.ts";
import { createDatastoreSyncDeps } from "../src/libswamp/datastores/sync.ts";
import { collect } from "../src/libswamp/testing.ts";

await initializeLogging({});

interface Bucket {
  files: Map<string, string>;
  commitSeq: number;
}

const STATE = ".state.json";

/**
 * keeps its bookkeeping as the S3 and GCS extensions do: a commit counter of
 * each bucket's own, and the keys last synced, whose absence is a deletion
 */
function countingService(bucket: Bucket, cache: string): DatastoreSyncService {
  const readState = async (): Promise<{ seq: number; keys: string[] }> => {
    try {
      return JSON.parse(await Deno.readTextFile(join(cache, STATE)));
    } catch {
      return { seq: 0, keys: [] };
    }
  };
  const saveState = async () => {
    await Deno.mkdir(cache, { recursive: true });
    await Deno.writeTextFile(
      join(cache, STATE),
      JSON.stringify({ seq: bucket.commitSeq, keys: [...bucket.files.keys()] }),
    );
  };
  return {
    markDirty: () => Promise.resolve(),
    readControlPlane: () =>
      Promise.resolve({ own: (async function* () {})(), rootCandidates: [] }),
    pullChanged: async () => {
      const state = await readState();
      if (state.seq === bucket.commitSeq) return 0;
      for (const key of state.keys) {
        if (!bucket.files.has(key)) {
          await Deno.remove(join(cache, key)).catch(() => {});
        }
      }
      let pulled = 0;
      for (const [key, content] of bucket.files) {
        const path = join(cache, key);
        if (await Deno.readTextFile(path).catch(() => null) === content) {
          continue;
        }
        await write(path, content);
        pulled++;
      }
      await saveState();
      return pulled;
    },
    pushChanged: async () => {
      let pushed = 0;
      for await (const entry of walk(cache, { includeDirs: false })) {
        const key = relative(cache, entry.path).split(SEPARATOR).join("/");
        if (key === STATE) continue;
        const content = await Deno.readTextFile(entry.path);
        if (bucket.files.get(key) === content) continue;
        bucket.files.set(key, content);
        pushed++;
      }
      if (pushed > 0) bucket.commitSeq++;
      await saveState();
      return pushed;
    },
  };
}

async function write(path: string, content: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, content);
}

const key = (name: string) => `data/test/${name}/raw`;

class Machine {
  constructor(readonly root: string, readonly type: string) {}

  get repoDir(): string {
    return join(this.root, "repo");
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    return withMockedEnv({
      SWAMP_HOME: join(this.root, "home"),
      SWAMP_DATASTORE: undefined,
    }, fn);
  }

  async config(): Promise<CustomDatastoreConfig> {
    const marker = await new RepoMarkerRepository().read(
      RepoPath.create(this.repoDir),
    );
    const config = await resolveDatastoreConfig(
      marker,
      undefined,
      this.repoDir,
    );
    assert(isCustomDatastoreConfig(config));
    return config;
  }

  async deps() {
    return await createDatastoreSyncDeps(
      this.repoDir,
      new DefaultDatastorePathResolver(this.repoDir, await this.config()),
    );
  }

  record(name: string): Promise<void> {
    return this.run(async () => {
      await write(join((await this.config()).cachePath!, key(name)), name);
      await (await this.deps()).pushSync();
    });
  }

  pull(): Promise<number> {
    return this.run(async () =>
      (await (await this.deps()).pullSync()).filesPulled
    );
  }

  records(cachePath?: string): Promise<string[]> {
    return this.run(async () => {
      const base = join(
        cachePath ?? (await this.config()).cachePath!,
        "data",
        "test",
      );
      const names: string[] = [];
      try {
        for await (const entry of Deno.readDir(base)) names.push(entry.name);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      return names.sort();
    });
  }

  setup(
    bucket: string,
    extra: { skipMigration?: boolean; deps?: Partial<DatastoreSetupDeps> } = {},
  ) {
    return this.run(async () => {
      const marker = await new RepoMarkerRepository().read(
        RepoPath.create(this.repoDir),
      );
      const current = await resolveDatastoreConfig(
        marker,
        undefined,
        this.repoDir,
      );
      const events = await collect(
        datastoreSetupExtension(
          createLibSwampContext(),
          {
            ...createDatastoreSetupDeps(
              this.repoDir,
              () => Promise.resolve(undefined),
              resolveSetupConfigExpressions,
            ),
            ...extra.deps,
          },
          {
            type: this.type,
            config: { bucket },
            repoDir: this.repoDir,
            repoId: marker?.repoId,
            skipMigration: extra.skipMigration ?? false,
            format: 2,
            ...outgoingBucket(current),
          },
        ),
      );
      const last = events.at(-1);
      assert(last?.kind === "completed", JSON.stringify(last));
      assertEquals(last.data.errors, []);
      return events;
    });
  }

  takeConfigOf(other: Machine): Promise<void> {
    return Deno.copyFile(
      join(other.repoDir, ".swamp.yaml"),
      join(this.repoDir, ".swamp.yaml"),
    );
  }
}

async function twoMachines(
  fn: (
    a: Machine,
    b: Machine,
    bucket: (name: string) => Bucket,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-second-machine-" }),
  );
  const type = `@test/counting-${crypto.randomUUID()}`;
  const buckets = new Map<string, Bucket>();
  const bucket = (name: string) => {
    const found = buckets.get(name) ?? { files: new Map(), commitSeq: 0 };
    buckets.set(name, found);
    return found;
  };
  datastoreTypeRegistry.register({
    type,
    name: type,
    description: "test",
    isBuiltIn: false,
    configSchema: z.object({ bucket: z.string() }),
    createProvider: (config) => ({
      createLock: () => ({
        acquire: () => Promise.resolve(),
        release: () => Promise.resolve(),
        withLock: <T>(run: () => Promise<T>) => run(),
        inspect: () => Promise.resolve(null),
        forceRelease: () => Promise.resolve(true),
      }),
      createVerifier: () => ({
        verify: () =>
          Promise.resolve({
            healthy: true,
            message: "ok",
            latencyMs: 1,
            datastoreType: type,
          }),
      }),
      resolveDatastorePath: (repoDir) => join(repoDir, ".swamp"),
      createSyncService: (_repoDir, cache) =>
        countingService(bucket(String(config.bucket)), cache),
    }),
  });
  try {
    const [a, b] = ["a", "b"].map((name) => new Machine(join(dir, name), type));
    for (const machine of [a, b]) {
      await Deno.mkdir(machine.repoDir, { recursive: true });
    }
    await new RepoService(VERSION, {
      homeDir: join(dir, "init-home"),
      configDir: join(dir, "init-home", "config"),
    }).init(RepoPath.create(a.repoDir), { tools: [] });
    await a.setup("old");
    await a.record("one");
    await a.record("two");
    await b.takeConfigOf(a);
    await b.pull();
    assertEquals(await b.records(), ["one", "two"]);
    await fn(a, b, bucket);
  } finally {
    datastoreTypeRegistry.invalidateType(type);
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

for (const counters of ["equal", "different"]) {
  Deno.test(`bucket move: a second machine that takes only the new config sees every record, commit counters ${counters}`, async () => {
    await twoMachines(async (a, b, bucket) => {
      await a.setup("new");
      await a.record("three");
      if (counters === "different") await a.record("four");
      const seen = await b.run(async () =>
        JSON.parse(
          await Deno.readTextFile(join((await b.config()).cachePath!, STATE)),
        ).seq
      );
      assertEquals(seen === bucket("new").commitSeq, counters === "equal");
      await b.takeConfigOf(a);
      assert(await b.pull() > 0);
      assertEquals(await b.records(), await a.records());
      assert((await b.records()).includes("three"));
    });
  });
}

Deno.test("bucket move: what the second machine still had of the old bucket stays in its old cache", async () => {
  await twoMachines(async (a, b) => {
    const old = (await b.run(() => b.config())).cachePath!;
    await a.setup("new");
    await b.record("late");
    await write(join(pendingPublishDir(old), "p.json"), "{}");
    await b.takeConfigOf(a);
    await b.pull();
    assertEquals(await b.records(), ["one", "two"]);
    const fresh = (await b.run(() => b.config())).cachePath!;
    assert(fresh !== old);
    assertEquals(await b.records(old), ["late", "one", "two"]);
    await Deno.stat(join(pendingPublishDir(old), "p.json"));
    assertEquals(
      await Deno.stat(pendingPublishDir(fresh)).catch(() => null),
      null,
    );
  });
});

Deno.test("bucket move: the second machine's catalog no longer claims to describe the old bucket", async () => {
  await twoMachines(async (a, b) => {
    const populated = (mark: boolean) =>
      b.run(async () => {
        const store = createCatalogStore(
          b.repoDir,
          new DefaultDatastorePathResolver(b.repoDir, await b.config()),
        );
        try {
          if (mark) store.markPopulated();
          return store.isPopulated();
        } finally {
          store.close();
        }
      });
    await Deno.mkdir(join(b.repoDir, ".swamp", "data"), { recursive: true });
    assertEquals(await populated(true), true);
    assertEquals(await populated(false), true);
    await a.setup("new");
    await b.takeConfigOf(a);
    assertEquals(await populated(false), false);
  });
});

Deno.test("bucket move: the machine that runs setup keeps its cache path, there and back", async () => {
  await twoMachines(async (a) => {
    const path = (await a.run(() => a.config())).cachePath;
    await a.setup("new");
    assertEquals((await a.run(() => a.config())).cachePath, path);
    await a.record("three");
    await a.setup("old");
    assertEquals((await a.run(() => a.config())).cachePath, path);
    assertEquals(await a.records(), ["one", "three", "two"]);
  });
});

Deno.test("bucket move: setup from a cache in its own directory carries the records and keeps that cache", async () => {
  await twoMachines(async (a, b, bucket) => {
    await a.setup("new");
    await b.takeConfigOf(a);
    await b.pull();
    const own = (await b.run(() => b.config())).cachePath!;
    const events = await b.setup("third");
    assertEquals(await b.records(), ["one", "two"]);
    assertEquals([...bucket("third").files.keys()].sort(), [
      key("one"),
      key("two"),
    ]);
    assertEquals(await b.records(own), ["one", "two"]);
    assert(
      events.some((e) =>
        e.kind === "warning" && e.data.code === "previous_cache_kept" &&
        e.data.path === own
      ),
    );
  });
});

Deno.test("bucket move: setup back to a bucket with an earlier cache here sets that cache aside and names it", async () => {
  await twoMachines(async (a, b, bucket) => {
    const old = (await b.run(() => b.config())).cachePath!;
    await write(join(old, key("unpushed")), "unpushed");
    await a.setup("new");
    await b.takeConfigOf(a);
    await b.pull();
    const events = await b.setup("old");
    assertEquals(await b.records(), ["one", "two"]);
    assertEquals(bucket("old").files.has(key("unpushed")), false);
    const kept = events.flatMap((e) =>
      e.kind === "warning" && e.data.code === "previous_cache_kept"
        ? [e.data.path]
        : []
    );
    assertEquals(kept.length, 2);
    assertEquals(await b.records(kept[1]), ["one", "two", "unpushed"]);
  });
});

Deno.test("bucket move: setup names the cache an earlier config change made for the same bucket", async () => {
  await twoMachines(async (a, b) => {
    const oldConfig = await Deno.readTextFile(join(b.repoDir, ".swamp.yaml"));
    await a.setup("new");
    const kept = async (m: Machine) =>
      (await m.setup("new")).flatMap((e) =>
        e.kind === "warning" && e.data.code === "previous_cache_kept"
          ? [e.data.path]
          : []
      );
    await b.takeConfigOf(a);
    await b.pull();
    const own = (await b.run(() => b.config())).cachePath!;
    await Deno.writeTextFile(join(b.repoDir, ".swamp.yaml"), oldConfig);
    assertEquals(await kept(b), [own]);
    assertEquals(await b.records(own), ["one", "two"]);
    assertEquals(await kept(b), []);
  });
});

Deno.test({
  name:
    "bucket move: an earlier cache setup cannot read is kept, never taken for empty",
  // reading a file as a directory reports differently there
  ignore: Deno.build.os === "windows",
  fn: () =>
    twoMachines(async (a, b) => {
      const old = (await b.run(() => b.config())).cachePath!;
      await a.setup("new");
      await b.takeConfigOf(a);
      await b.pull();
      await Deno.remove(old, { recursive: true });
      await Deno.writeTextFile(old, "unreadable as a directory");
      const kept = (await b.setup("old")).flatMap((e) =>
        e.kind === "warning" && e.data.code === "previous_cache_kept"
          ? [e.data.path]
          : []
      );
      assertEquals(kept.length, 2);
      assertEquals(
        await Deno.readTextFile(kept[1]),
        "unreadable as a directory",
      );
    }),
});

Deno.test("bucket move: setup that loses the cache directory it picked stages beside the one it got", async () => {
  await twoMachines(async (a, b, bucket) => {
    await a.setup("new");
    await b.takeConfigOf(a);
    await b.pull();
    const other = join(b.root, "home", "repos", "other");
    await b.setup("third", {
      deps: { claimCacheDirectory: () => Promise.resolve({ path: other }) },
    });
    assertEquals(await b.records(other), ["one", "two"]);
    assertEquals(bucket("third").files.size, 2);
  });
});

Deno.test("bucket move: setup that refuses claims no cache", async () => {
  await twoMachines(async (a, b) => {
    await a.setup("new");
    await b.takeConfigOf(a);
    await b.pull();
    let claims = 0;
    await assertRejects(() =>
      b.setup("third", {
        deps: {
          hydrateOutgoingCache: () => Promise.reject(new Error("offline")),
          claimCacheDirectory: () => {
            claims++;
            return Promise.reject(new Error("claimed"));
          },
        },
      })
    );
    assertEquals(claims, 0);
  });
});

Deno.test("bucket move: a config that cannot be written leaves the old bucket's cache in place and in use", async () => {
  await twoMachines(async (a) => {
    const path = (await a.run(() => a.config())).cachePath;
    await assertRejects(
      () =>
        a.setup("new", {
          deps: { updateRepoConfig: () => Promise.reject(new Error("full")) },
        }),
      Error,
      "full",
    );
    assertEquals((await a.run(() => a.config())).cachePath, path);
    assertEquals(await a.records(), ["one", "two"]);
    await a.setup("new");
    assertEquals(await a.records(), ["one", "two"]);
  });
});

Deno.test("bucket move: --skip-migration starts a cache of the new bucket's own", async () => {
  await twoMachines(async (a, _b, bucket) => {
    bucket("new").files.set(key("theirs"), "theirs");
    bucket("new").commitSeq = bucket("old").commitSeq;
    const old = (await a.run(() => a.config())).cachePath!;
    await a.setup("new", { skipMigration: true });
    assertEquals(await a.records(), ["theirs"]);
    assertEquals(await a.records(old), ["one", "two"]);
  });
});

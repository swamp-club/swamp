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

import { assertEquals, assertRejects } from "@std/assert";
import { DEFAULT_DATASTORE_SUBDIRS } from "../../domain/datastore/datastore_config.ts";
import { Command } from "@cliffy/command";
import { walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { parse } from "@std/yaml";
import {
  createInMemoryRemote,
  type InMemoryRemote,
} from "../../../packages/testing/in_memory_remote.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import { V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION } from "../../domain/datastore/v3_hosting.ts";
import { FileLock } from "../../infrastructure/persistence/file_lock.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import "../../domain/models/models.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { v2StoreFixture } from "../../infrastructure/datastore_v3/migration/v2_store_fixture.ts";
import { initializeV3BucketDatastore } from "../../infrastructure/datastore_v3/v3_bucket_setup.ts";
import type { PublishedV3 } from "../../infrastructure/datastore_v3/migration/bucket_switch.ts";
import type { seedV3BucketDatastore } from "../../infrastructure/datastore_v3/migration/v3_bucket_seed.ts";
import {
  createDatastoreMigrateV3Command,
  type MigrateV3Seams,
} from "./datastore_migrate_v3.ts";
import { resolveCustomProvider } from "../../infrastructure/persistence/datastore_global_lock.ts";

await initializeLogging({});

interface World {
  repoDir: string;
  typeName: string;
  /** the remote at each bucket and prefix */
  remotes: Map<string, InMemoryRemote>;
  v2: InMemoryRemote;
  /** what the stand-in restore of the published v3 shows */
  published: PublishedV3;
  seams: MigrateV3Seams;
  repoDatastore(): Promise<Record<string, unknown>>;
  /** the swamp namespace of each target the seed was given */
  seededNamespaces: (string | undefined)[];
  /** the sync timeout each seed was given */
  seedTimeouts: number[];
}

async function withWorld(
  fn: (w: World) => Promise<void>,
  options: {
    prefix?: string;
    namespace?: string;
    /** the code the root's index read refuses with, as a provider listing the namespace there does */
    rootReadRefusal?: string;
  } = {},
): Promise<void> {
  const typeName = `test-bucket-${crypto.randomUUID()}`;
  await using store = await v2StoreFixture([
    { kind: "save", model: 0, name: 0, bytes: 100, keep: 10 },
  ]);
  const lockRoot = await Deno.makeTempDir({ prefix: "swamp-mv3b-locks-" });
  const writerCache = await Deno.makeTempDir({ prefix: "swamp-mv3b-writer-" });
  const remotes = new Map<string, InMemoryRemote>();
  const remoteAt = (config: Record<string, unknown>) => {
    const key = `${config.bucket}/${config.prefix ?? ""}`;
    let remote = remotes.get(key);
    if (remote === undefined) {
      remote = createInMemoryRemote({
        controlPlane: true,
        storage: true,
        replicaTarget: {
          type: "s3",
          bucket: String(config.bucket),
          prefix: String(config.prefix ?? ""),
        },
        replicaPaths: true,
      });
      remotes.set(key, remote);
    }
    return remote;
  };
  const v2Config = {
    bucket: "test-bucket",
    ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
  };
  const v2 = remoteAt(v2Config);
  try {
    for await (const entry of walk(join(store.datastoreRoot, "data"))) {
      if (!entry.isFile || entry.name.startsWith("_catalog")) continue;
      const rel = relative(store.datastoreRoot, entry.path);
      const at = options.namespace === undefined
        ? join(writerCache, rel)
        : join(writerCache, options.namespace, rel);
      await Deno.mkdir(dirname(at), { recursive: true });
      await Deno.copyFile(entry.path, at);
    }
    const ns = options.namespace === undefined
      ? undefined
      : { namespace: options.namespace };
    // serve and a second command each write the catalog export beside the data
    await Deno.writeTextFile(
      options.namespace === undefined
        ? join(writerCache, ".catalog-export.json")
        : join(writerCache, options.namespace, ".catalog-export.json"),
      "{}",
    );
    const writer = v2.connect(writerCache);
    await writer.markDirty(ns);
    await writer.pushChanged(ns);
    datastoreTypeRegistry.register({
      type: typeName,
      name: "Test bucket",
      description: "In-memory buckets, one remote per bucket and prefix",
      isBuiltIn: false,
      createProvider: (config) => {
        const remote = remoteAt(config);
        return {
          createLock: (_path: string, lockOptions?: Record<string, unknown>) =>
            new FileLock(join(lockRoot, String(config.prefix ?? "root")), {
              ...lockOptions,
              sameHostPidCheck: false,
            }),
          createVerifier: () => ({
            verify: () =>
              Promise.resolve({
                healthy: true,
                message: "ok",
                latencyMs: 1,
                datastoreType: typeName,
              }),
          }),
          resolveDatastorePath: () => lockRoot,
          // as the pull below spells it: Windows expands an 8.3 temp path
          resolveCachePath: (repoDir: string) =>
            join(Deno.realPathSync(repoDir), ".bucket-cache"),
          createSyncService: (_repoDir: string, cachePath: string) => {
            const service = remote.connect(cachePath);
            const refusal = options.rootReadRefusal;
            if (refusal === undefined) return service;
            const read = service.readRemoteIndex!.bind(service);
            return Object.assign(service, {
              readRemoteIndex: (o?: { namespace?: string }) =>
                o?.namespace === undefined
                  ? Promise.reject(
                    Object.assign(new Error("no root index"), {
                      code: refusal,
                    }),
                  )
                  : read(o),
            });
          },
          datastoreControlPlaneStore: () =>
            remote.datastoreControlPlaneStore!(),
          datastoreWideLease: true,
          storage: () => remote.storage!(),
          replicaTarget: () => remote.replicaTarget!(),
          replicaPaths: () => remote.replicaPaths!(),
          listNamespaces: () =>
            Promise.resolve(
              options.namespace === undefined ? [] : [options.namespace],
            ),
        } as never;
      },
    });
    const repoDir = store.repoDir;
    await Deno.writeTextFile(
      join(repoDir, ".swamp.yaml"),
      [
        "swampVersion: test",
        'initializedAt: "1970-01-01T00:00:00.000Z"',
        "datastore:",
        `  type: '${typeName}'`,
        "  config:",
        "    bucket: test-bucket",
        ...(options.prefix !== undefined
          ? [`    prefix: ${options.prefix}`]
          : []),
        ...(options.namespace !== undefined
          ? [`  namespace: ${options.namespace}`]
          : []),
      ].join("\n") + "\n",
    );
    const cacheDir = join(await Deno.realPath(repoDir), ".bucket-cache");
    await Deno.mkdir(cacheDir, { recursive: true });
    await v2.connect(cacheDir).pullChanged(ns);
    const w = {} as World;
    Object.assign(w, {
      seededNamespaces: [],
      seedTimeouts: [],
      repoDir,
      typeName,
      remotes,
      v2,
      published: {
        restored: true,
        commitsPast: 0,
        liveServes: [],
        restoreMs: 5,
      },
      repoDatastore: async () =>
        (parse(await Deno.readTextFile(join(repoDir, ".swamp.yaml"))) as {
          datastore: Record<string, unknown>;
        }).datastore,
      seams: {
        scan: () => Promise.resolve([]),
        // cut-over logic is tested on every OS; hosting is tested apart
        platformForTesting: { os: "linux", arch: "x86_64" },
        extensionForTesting: {
          name: typeName,
          version: V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION,
        },
        seedForTesting: (async (input) => {
          w.seededNamespaces.push(
            (input.target as { namespace?: string }).namespace,
          );
          w.seedTimeouts.push(input.syncTimeoutMs);
          await initializeV3BucketDatastore(
            await resolveCustomProvider(input.target),
            input.target.type,
            "test",
            { seed: input.seedId },
          );
          await input.assertHeld("the seed");
          return {
            logId: "log-1",
            cursor: 3,
            commits: 3,
            chunks: { uploaded: 0, present: 0 },
            timingsMs: { chunks: 0, publish: 0, verify: 0 },
          };
        }) as typeof seedV3BucketDatastore,
        inspectV3ForTesting: () => Promise.resolve(w.published),
      },
    });
    await fn(w);
  } finally {
    datastoreTypeRegistry.invalidateType(typeName);
    await Deno.remove(writerCache, { recursive: true }).catch(() => {});
    await Deno.remove(lockRoot, { recursive: true }).catch(() => {});
  }
}

/** runs a migrate-v3 subcommand in JSON mode and returns what it printed */
async function migrateV3(w: World, args: string[]): Promise<unknown> {
  const root = new Command()
    .throwErrors()
    .globalOption("--json", "JSON output")
    .command("migrate-v3", createDatastoreMigrateV3Command(w.seams));
  const printed: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => printed.push(line);
  try {
    await root.parse([
      "migrate-v3",
      ...args,
      "--repo-dir",
      w.repoDir,
      "--run",
      "r1",
      "--json",
    ]);
  } finally {
    console.log = originalLog;
  }
  return printed.length === 0 ? undefined : JSON.parse(printed.join("\n"));
}

/** an upload over an indexed v2 key, after the freeze, whose commit never ran */
function lateWrite(w: World) {
  const [key] = [...w.v2.files().keys()].filter((k) => k.startsWith("data/"));
  w.v2.storeObject(key, new TextEncoder().encode("late"));
}

Deno.test("datastore migrate-v3: a bucket datastore cuts over to a sibling prefix and finishes through the command (swamp-club#5512)", async () => {
  await withWorld(async (w) => {
    await migrateV3(w, ["rehearse"]);
    const cutover = await migrateV3(w, ["cutover", "--to-prefix", "v3"]) as {
      bucket: { movedTo: string; locksKept: boolean; nextSteps: string[] };
      build?: { mode: string; reason?: string };
    };
    assertEquals(cutover.bucket.movedTo, "s3://test-bucket/v3");
    // the freeze's read is a fresh tree, but its bytes are the rehearsal's
    assertEquals(cutover.build, { mode: "incremental" });
    // the team's steps reach JSON callers too, not only the log
    assertEquals(cutover.bucket.nextSteps.length, 2);
    assertEquals(cutover.bucket.nextSteps[0].includes("finish --run r1"), true);
    assertEquals(
      cutover.bucket.nextSteps[1].includes("swamp datastore claim"),
      true,
    );
    const switched = await w.repoDatastore();
    assertEquals((switched.config as { prefix?: string }).prefix, "v3");
    assertEquals(switched.format, 3);
    const finished = await migrateV3(w, ["finish"]) as {
      outcome: string;
      cursor: number;
    };
    assertEquals(finished.outcome, "finished");
    assertEquals(finished.cursor, 3);
  }, { prefix: "v2" });
});

Deno.test("datastore migrate-v3: cutover --timeout gives the seed's first image that long to reach the replica, and without it the seed gets the sync timeout", async () => {
  await withWorld(async (w) => {
    await migrateV3(w, ["rehearse"]);
    await migrateV3(w, ["cutover", "--to-prefix", "v3", "--timeout", "900"]);
    assertEquals(w.seedTimeouts, [900_000]);
  }, { prefix: "v2" });
  await withWorld(async (w) => {
    await migrateV3(w, ["rehearse"]);
    await withMockedEnv(
      { SWAMP_DATASTORE_SYNC_TIMEOUT_MS: undefined },
      () => migrateV3(w, ["cutover", "--to-prefix", "v3"]),
    );
    assertEquals(w.seedTimeouts, [300_000]);
  }, { prefix: "v2" });
});

Deno.test("datastore migrate-v3: finish after a late v2 write switches back and exits non-zero when v3 holds nothing of its own, and refuses when it does (swamp-club#5512)", async () => {
  await withWorld(async (w) => {
    await migrateV3(w, ["rehearse"]);
    await migrateV3(w, ["cutover", "--to-prefix", "v3"]);
    lateWrite(w);
    w.published = { ...w.published, commitsPast: 2 };
    await assertRejects(
      () => migrateV3(w, ["finish"]),
      Error,
      "2 commit(s) of its own",
    );
    assertEquals(
      ((await w.repoDatastore()).config as { prefix?: string }).prefix,
      "v3",
    );
    w.published = { ...w.published, commitsPast: 0 };
    await assertRejects(
      () => migrateV3(w, ["finish"]),
      Error,
      "was not finished",
    );
    const back = await w.repoDatastore();
    assertEquals((back.config as { prefix?: string }).prefix, "v2");
    assertEquals(back.format, undefined);
  }, { prefix: "v2" });
});

Deno.test("datastore migrate-v3: a v2 datastore with no prefix moves only to another bucket, named with --to-bucket (swamp-club#5512)", async () => {
  await withWorld(async (w) => {
    await migrateV3(w, ["rehearse"]);
    await assertRejects(
      () => migrateV3(w, ["cutover", "--to-prefix", "v3"]),
      Error,
      "--to-bucket",
    );
    const cutover = await migrateV3(w, [
      "cutover",
      "--to-bucket",
      "new-bucket",
    ]) as { bucket: { movedTo: string } };
    assertEquals(cutover.bucket.movedTo, "s3://new-bucket");
    const config = (await w.repoDatastore()).config as Record<string, unknown>;
    assertEquals(config.bucket, "new-bucket");
  });
});

Deno.test("datastore migrate-v3: a SWAMP_DATASTORE override refuses a bucket cut-over before anything is frozen (swamp-club#5512)", async () => {
  await withWorld(async (w) => {
    await migrateV3(w, ["rehearse"]);
    await withMockedEnv({ SWAMP_DATASTORE: "s3://elsewhere" }, async () => {
      await assertRejects(
        () => migrateV3(w, ["cutover", "--to-prefix", "v3"]),
        Error,
        "SWAMP_DATASTORE",
      );
    });
    assertEquals(
      ((await w.repoDatastore()).config as { prefix?: string }).prefix,
      "v2",
    );
  }, { prefix: "v2" });
});

Deno.test("datastore migrate-v3: a bucket repo's own .swamp/_control, where a minted token's secrets live, is carried into the v3 build byte for byte, and a key the bucket holds otherwise refuses", async () => {
  await withWorld(async (w) => {
    const local = join(w.repoDir, ".swamp", "_control", "token-secrets");
    await Deno.mkdir(join(local, "values"), { recursive: true });
    await Deno.writeTextFile(join(local, "encryption-key"), "the-key");
    await Deno.writeTextFile(
      join(local, "values", "server-token-caller"),
      "the-value",
    );
    // a dead serve's active run stays behind, by the carry rule
    const activeRun = join(w.repoDir, ".swamp", "_control", "active-runs");
    await Deno.mkdir(activeRun, { recursive: true });
    await Deno.writeTextFile(join(activeRun, "run-9"), "owned-by-old-serve");
    await migrateV3(w, ["rehearse"]);
    const staged = new Map<string, string>();
    for await (
      const entry of walk(join(w.repoDir, ".swamp", "migrate-v3", "r1"), {
        includeDirs: false,
      })
    ) {
      if (entry.path.includes("token-secrets")) {
        staged.set(
          relative(w.repoDir, entry.path).split(/[\\/]/).slice(-2).join("/"),
          await Deno.readTextFile(entry.path),
        );
      }
    }
    assertEquals(staged.get("token-secrets/encryption-key"), "the-key");
    assertEquals(staged.get("values/server-token-caller"), "the-value");
    let activeStaged = false;
    for await (
      const entry of walk(join(w.repoDir, ".swamp", "migrate-v3", "r1"))
    ) {
      if (entry.path.includes("active-runs")) activeStaged = true;
    }
    assertEquals(activeStaged, false, "active-runs/ was carried");

    w.v2.seedControlPlane(
      "token-secrets/encryption-key",
      new TextEncoder().encode("another-key"),
    );
    await assertRejects(
      () => migrateV3(w, ["rehearse"]),
      Error,
      "token-secrets/encryption-key",
    );
  }, { prefix: "v2" });
});

Deno.test("datastore migrate-v3: a bucket datastore under swamp's own namespace cuts over solo to a sibling prefix and finishes, and .swamp.yaml keeps no namespace", async () => {
  await withWorld(async (w) => {
    await migrateV3(w, ["rehearse"]);
    await migrateV3(w, ["cutover", "--to", "prefix=v3"]);
    assertEquals(w.seededNamespaces, [undefined]);
    const switched = await w.repoDatastore();
    assertEquals(switched.namespace, undefined);
    assertEquals((switched.config as { prefix?: string }).prefix, "v3");
    const finished = await migrateV3(w, ["finish"]) as { outcome: string };
    assertEquals(finished.outcome, "finished");
  }, { prefix: "v2", namespace: "team" });
});

Deno.test("datastore migrate-v3: a bucket datastore whose directories list is an older default refuses, since that list kept some records in the checkout", async () => {
  await withWorld(async (w) => {
    const yaml = join(w.repoDir, ".swamp.yaml");
    await Deno.writeTextFile(
      yaml,
      (await Deno.readTextFile(yaml)).trimEnd() +
        "\n  directories:\n" +
        [
          "definitions-evaluated",
          "workflows-evaluated",
          "data",
          "outputs",
          "workflow-runs",
          "secrets",
          "bundles",
          "vault-bundles",
          "audit",
          "telemetry",
          "logs",
          "files",
        ].map((dir) => `    - ${dir}`).join("\n") + "\n",
    );
    await assertRejects(
      () => migrateV3(w, ["rehearse"]),
      Error,
      "an older default that keeps auto-definitions",
    );
  }, { prefix: "v2" });
});

Deno.test("datastore migrate-v3: a bucket datastore whose older default list already holds every current subdir rehearses", async () => {
  await withWorld(async (w) => {
    const yaml = join(w.repoDir, ".swamp.yaml");
    await Deno.writeTextFile(
      yaml,
      (await Deno.readTextFile(yaml)).trimEnd() +
        "\n  directories:\n" +
        [...DEFAULT_DATASTORE_SUBDIRS, "driver-bundles"].map((dir) =>
          `    - ${dir}`
        ).join("\n") + "\n",
    );
    await migrateV3(w, ["rehearse"]);
  }, { prefix: "v2" });
});

Deno.test("datastore migrate-v3: a namespace on a prefix whose root has no v2 index rehearses, and says the root holds no v2 data; another root read refusal still refuses", async () => {
  await withWorld(async (w) => {
    const report = await migrateV3(w, ["rehearse"]) as {
      bucketRead: { rootIndexAbsent?: boolean };
    };
    assertEquals(report.bucketRead.rootIndexAbsent, true);
  }, { prefix: "v2", namespace: "team", rootReadRefusal: "index_absent" });
  await withWorld(async (w) => {
    await assertRejects(
      () => migrateV3(w, ["rehearse"]),
      Error,
      "no root index",
    );
  }, { prefix: "v2", namespace: "team", rootReadRefusal: "index_moved" });
});

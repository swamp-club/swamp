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

import type { CustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { replicationPathsFor } from "../src/infrastructure/datastore_v3/litestream/replication_files.ts";
import { FileSystemStorage } from "../src/infrastructure/persistence/fs_datastore_storage.ts";
import { DatabaseSync } from "node:sqlite";
import { ProcessRuntime } from "../src/infrastructure/runtime/process_runtime.ts";
import { V3DatastoreBeingSeededError } from "../src/infrastructure/datastore_v3/v3_datastore_binding.ts";
import { UserError } from "../src/domain/errors.ts";
import { Command } from "@cliffy/command";
import { datastoreClaimCommand } from "../src/cli/commands/datastore_claim.ts";
import { V3CheckoutHoldsRecordsError } from "../src/infrastructure/datastore_v3/v3_checkout_join.ts";
import { repairPreV3CheckoutRecords } from "../src/cli/commands/doctor_datastores.ts";
import {
  inspectPublishedV3,
  readV3SeedProgress,
  seedProgressPath,
  V3SeedRefusedError,
  type V3SeedStep,
  V3SeedStoppedForTesting,
  V3SeedVerificationError,
} from "../src/infrastructure/datastore_v3/migration/v3_bucket_seed.ts";
import {
  commitCount,
  SIDECAR_TESTS_IGNORED,
} from "./datastore_v3_litestream_helpers.ts";
import { unixLitestreamControl } from "../src/infrastructure/datastore_v3/litestream/litestream_control_client.ts";
import {
  member,
  recordShas,
  restoredCopy,
  SEED_ID,
  withWorld,
  type World,
} from "./datastore_v3_bucket_seed_helpers.ts";

await initializeLogging({});

/** what a seed could have written: control-plane keys and stored chunks */
async function bucketState(
  world: {
    readonly remote: {
      controlPlaneRecords(): ReadonlyMap<string, Uint8Array>;
      storage?(): {
        list(
          ns: string,
          signal: AbortSignal,
        ): AsyncIterable<{ sha256: string }>;
      };
    };
  },
): Promise<{ control: string[]; chunks: string[] }> {
  const signal = AbortSignal.timeout(10_000);
  const chunks = (await Array.fromAsync(
    world.remote.storage!().list("_default", signal),
  )).map((c) => c.sha256).sort();
  return {
    control: [...world.remote.controlPlaneRecords().keys()].sort(),
    chunks,
  };
}

Deno.test({
  name:
    "seedV3BucketDatastore: a member's fresh checkout restores the seeded prefix and reads every migrated record (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const result = await world.seed();
      assertEquals(result.commits, commitCount(world.built.commitsDbPath));
      assert(result.lineageFence !== undefined);
      assert(result.chunks.uploaded > 0);
      await world.clearSeed();
      const copy = await restoredCopy(await member(world, "member"));
      assertEquals(commitCount(copy), result.commits);
      const expected = Object.fromEntries(
        world.records.map((r) => [r.key, r.sha256]),
      );
      assertEquals(await recordShas(copy, world), expected);
      assertEquals(
        (await readV3SeedProgress(join(world.root, "seed")))?.step,
        "verified",
      );
    });
  },
});

const STOPS: readonly V3SeedStep[] = [
  "marker",
  "chunks",
  "control_plane",
  "installed",
  "published",
];

for (const stop of STOPS) {
  Deno.test({
    name:
      `seedV3BucketDatastore: a run stopped after ${stop} resumes with the same seed id to a verified seed (swamp-club#5507)`,
    ignore: SIDECAR_TESTS_IGNORED,
    async fn() {
      await withWorld(async (world) => {
        await assertRejects(
          () => world.seed({ stopAfterForTesting: stop }),
          V3SeedStoppedForTesting,
        );
        await closeV3Datastores().catch(() => {});
        const result = await world.seed();
        assertEquals(result.commits, commitCount(world.built.commitsDbPath));
        await world.clearSeed();
        const copy = await restoredCopy(await member(world, "member"));
        assertEquals(commitCount(copy), result.commits);
      });
    },
  });
}

Deno.test({
  name:
    "seedV3BucketDatastore: a lineage claimed but never confirmed, as a killed process leaves it, is resumed by the same seed id to a confirmed, verified lineage (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      // what a process killed right after its claim leaves: the lineage's
      // start and the copy's lineage sidecar, but no head, no confirmation, no
      // copy state and nothing replicated
      let copyPath = "";
      await assertRejects(
        () =>
          new ProcessRuntime(`crashed-${crypto.randomUUID()}`).run(() =>
            world.seed({
              afterHoldForTesting: (copy) => {
                copyPath = copy;
                return Promise.reject(new Error("the seed process died"));
              },
            })
          ),
        Error,
        "the seed process died",
      );
      world.killSidecars();
      const plane = world.remote.datastoreControlPlaneStore!();
      for (const key of await plane.list("lineage/")) {
        if (!key.endsWith("/started.json")) await plane.delete(key);
      }
      const paths = await replicationPathsFor(
        copyPath,
        join(world.root, "priv"),
      );
      await Deno.remove(paths.copy);
      await Deno.stat(paths.lineage);
      await Deno.remove(join(world.root, "replica"), { recursive: true });
      const lineage = (await world.remote.datastoreControlPlaneStore!()
        .list("")).filter((key) => key.startsWith("lineage/"));
      assert(
        lineage.some((key) => key.endsWith("/started.json")),
        "the stopped seed claimed no lineage",
      );
      assertEquals(
        lineage.filter((key) => key.endsWith("/confirmed.json")),
        [],
        "the stopped seed's lineage was confirmed",
      );
      assertEquals(
        (await readV3SeedProgress(join(world.root, "seed")))?.step,
        "installed",
      );
      const result = await world.seed();
      assert(result.lineageFence !== undefined);
      assert(
        (await plane.list(`lineage/`)).some((key) =>
          key.endsWith("/confirmed.json")
        ),
        "the resumed seed confirmed no lineage",
      );
      await world.clearSeed();
      const copy = await restoredCopy(await member(world, "member"));
      assertEquals(commitCount(copy), result.commits);
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a target a reverted run of this repository seeded is refused naming that run, the target and both ways out",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const runs = join(world.root, "migrate-v3");
      await assertRejects(
        () =>
          world.seed({
            seedId: "first-1a2b3c4d",
            seedDir: join(runs, "first", "seed"),
            stopAfterForTesting: "chunks",
          }),
        V3SeedStoppedForTesting,
      );
      await Deno.writeTextFile(
        join(runs, "first", "run.json"),
        JSON.stringify({ runId: "first", state: "reverted" }),
      );
      const refused = await assertRejects(
        () =>
          world.seed({
            seedId: "second-5e6f7a8b",
            seedDir: join(runs, "second", "seed"),
          }),
        V3SeedRefusedError,
      );
      assertStringIncludes(
        refused.message,
        "Migration run first seeded",
      );
      assertStringIncludes(refused.message, "and was reverted");
      assertStringIncludes(refused.message, "Cut over to another place");
      assertStringIncludes(refused.message, "deliberately");
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: another seed id refuses a prefix a stopped seed marked, and changes nothing (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await assertRejects(
        () => world.seed({ stopAfterForTesting: "chunks" }),
        V3SeedStoppedForTesting,
      );
      const before = await bucketState(world);
      const refused = await assertRejects(
        () =>
          world.seed({ seedId: "run-0002", seedDir: join(world.root, "b") }),
        V3SeedRefusedError,
      );
      assertStringIncludes(refused.message, "run-0001");
      assertEquals(await bucketState(world), before);
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: with no bucket in either config, a target whose place overlaps v2's is refused before any write, and with no place at all it is refused too",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const at = (id: string) => ({ id, display: id });
      const unbucketed = (config: CustomDatastoreConfig) => ({
        ...config,
        config: { namespace: "x" },
      });
      for (
        const [source, target] of [
          ["mongodb:h/db/t/a", "mongodb:h/db/t/a"],
          ["mongodb:h/db/t", "mongodb:h/db/t/a"],
        ] as const
      ) {
        const refused = await assertRejects(
          () =>
            world.seed({
              source: unbucketed(world.source()),
              target: unbucketed(world.target("v3")),
              places: { source: at(source), target: at(target) },
            }),
          V3SeedRefusedError,
        );
        assertStringIncludes(refused.message, "overlap");
      }
      await assertRejects(
        () =>
          world.seed({
            source: unbucketed(world.source()),
            target: unbucketed(world.target("v3")),
          }),
        V3SeedRefusedError,
        "names no bucket",
      );
      assertEquals(await bucketState(world), { control: [], chunks: [] });
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a target that overlaps the v2 prefix, either way, or in a prefix-less v2 bucket, is refused before any write (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      for (
        const [source, target] of [
          ["v2", "v2/v3"],
          ["v2", "v2"],
          ["", "v3"],
          ["v2", ""],
          ["team/v2", "team"],
        ] as const
      ) {
        await assertRejects(
          () =>
            world.seed({
              source: {
                ...world.source(),
                config: { bucket: "team-bucket", prefix: source },
              },
              target: world.target(target),
            }),
          V3SeedRefusedError,
        );
      }
      assertEquals(await bucketState(world), { control: [], chunks: [] });
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a freeze lost before publish publishes no lineage (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await assertRejects(
        () =>
          world.seed({
            assertHeld: (step) =>
              step === "seed:publish"
                ? Promise.reject(new Error("the v2 lock was lost"))
                : Promise.resolve(),
          }),
        Error,
        "the v2 lock was lost",
      );
      const lineageKeys = (await world.remote.datastoreControlPlaneStore!()
        .list("")).filter((key) => key.includes("lineage"));
      assertEquals(lineageKeys, []);
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a chunk missing from the bucket fails verification (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await assertRejects(
        () => world.seed({ stopAfterForTesting: "published" }),
        V3SeedStoppedForTesting,
      );
      // a chunk the migrated log names but the built target lacks: the resume
      // cannot upload it, so only verification can catch it
      const storage = world.remote.storage!();
      const signal = AbortSignal.timeout(10_000);
      const first = await Array.fromAsync(storage.list("_default", signal));
      await storage.delete("_default", first[0].sha256, signal);
      const local = new FileSystemStorage(world.built.stagingDir);
      await local.delete("_default", first[0].sha256, signal);
      const refused = await assertRejects(
        () => world.seed(),
        V3SeedVerificationError,
      );
      assertStringIncludes(refused.message, first[0].sha256);
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a source with no records seeds an empty v3 datastore with no lineage (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const result = await world.seed();
      assertEquals(result.commits, 0);
      assertEquals(result.lineageFence, undefined);
    }, { empty: true });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a published log that differs from the migrated one fails verification (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await assertRejects(
        () => world.seed({ stopAfterForTesting: "published" }),
        V3SeedStoppedForTesting,
      );
      // the migrated log changes after it was published: the resume keeps
      // what was published, so only the comparison can see the difference
      const db = new DatabaseSync(world.built.commitsDbPath);
      try {
        db.exec(
          "UPDATE commits SET at = '2000-01-01T00:00:00.000Z' WHERE cursor = 1",
        );
      } finally {
        db.close();
      }
      const refused = await assertRejects(
        () => world.seed(),
        V3SeedVerificationError,
      );
      assertStringIncludes(refused.message, "commit 1 differs in at");
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a seed checkout copy holding another log is refused, not published (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      let copyPath = "";
      await assertRejects(
        () =>
          world.seed({
            afterHoldForTesting: (copy) => {
              copyPath = copy;
              return Promise.reject(new Error("stop"));
            },
          }),
        Error,
        "stop",
      );
      const db = new DatabaseSync(copyPath);
      try {
        db.exec("UPDATE log_identity SET log_id = 'another' WHERE id = 1");
      } finally {
        db.close();
      }
      const refused = await assertRejects(
        () => world.seed(),
        V3SeedRefusedError,
      );
      assertStringIncludes(refused.message, "another");
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a resume after the target's credentials changed goes on, since only the bucket and prefix name the target (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await assertRejects(
        () => world.seed({ stopAfterForTesting: "chunks" }),
        V3SeedStoppedForTesting,
      );
      const rotated = world.target();
      const result = await world.seed({
        target: {
          ...rotated,
          config: { ...rotated.config, secretAccessKey: "rotated" },
        },
      });
      assertEquals(result.commits > 0, true);
      const moved = world.target("elsewhere");
      await assertRejects(
        () => world.seed({ target: moved }),
        V3SeedRefusedError,
        "another target",
      );
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a seed that loses the race to mark an empty prefix refuses it, and writes nothing to it (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    // another seed marks the prefix after this one judged it empty
    await withWorld(async (world) => {
      const refused = await assertRejects(
        () => world.seed(),
        UserError,
      );
      assertStringIncludes(refused.message, "run-other");
      assertEquals(await bucketState(world), {
        control: ["_control/datastore-format"],
        chunks: [],
      });
    }, {
      wrapControlPlane: (store) => ({
        ...store,
        get: (key, options) => store.get(key, options),
        putIfAbsent: async (key, data) => {
          if (key === "datastore-format") {
            await store.putIfAbsent(
              key,
              new TextEncoder().encode(
                JSON.stringify({
                  format: 3,
                  minReaderFormat: 3,
                  seed: "run-other",
                }),
              ),
            );
          }
          return await store.putIfAbsent(key, data);
        },
        put: (key, data) => store.put(key, data),
        delete: (key) => store.delete(key),
        list: (prefix) => store.list(prefix),
      }),
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: an ordinary checkout cannot open the prefix while it is being seeded, or once seeded, until the switch clears the seed (swamp-club#5507)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await assertRejects(
        () => world.seed({ stopAfterForTesting: "installed" }),
        V3SeedStoppedForTesting,
      );
      const early = await member(world, "early");
      await assertRejects(
        () => restoredCopy(early),
        V3DatastoreBeingSeededError,
        "run-0001",
      );
      await world.seed();
      const afterSeed = await member(world, "after-seed");
      await assertRejects(
        () => restoredCopy(afterSeed),
        V3DatastoreBeingSeededError,
      );
      await assertRejects(
        () => world.clearSeed("run-other"),
        UserError,
        "not run-other",
      );
      assertEquals(await world.clearSeed(), "cleared");
      assertEquals(await world.clearSeed(), "already_clear");
      const copy = await restoredCopy(await member(world, "after-switch"));
      assertEquals(commitCount(copy) > 0, true);
    });
  },
});

for (const step of ["seed:published", "seed:verified"]) {
  Deno.test({
    name:
      `seedV3BucketDatastore: a freeze lost at ${step} never ends in a verified seed (swamp-club#5507)`,
    ignore: SIDECAR_TESTS_IGNORED,
    async fn() {
      await withWorld(async (world) => {
        await assertRejects(
          () =>
            world.seed({
              assertHeld: (at) =>
                at === step
                  ? Promise.reject(new Error("the v2 lock was lost"))
                  : Promise.resolve(),
            }),
          Error,
          "the v2 lock was lost",
        );
        assert(
          (await readV3SeedProgress(join(world.root, "seed")))?.step !==
            "verified",
        );
      });
    },
  });
}

Deno.test({
  name:
    "inspectPublishedV3: counts the published lineage's commits past a cursor from a fresh restore, sees no live serve, and times it (swamp-club#5512)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const result = await world.seed();
      await world.clearSeed();
      const signal = AbortSignal.timeout(60_000);
      const scratch = join(world.root, "count");
      const past = await inspectPublishedV3(
        world.target(),
        result.cursor,
        scratch,
        { signal },
      );
      assertEquals(past.restored, true);
      assertEquals(past.commitsPast, 0);
      assertEquals(past.liveServes, []);
      assert(past.restoreMs >= 0);
      assertEquals(
        (await inspectPublishedV3(world.target(), 0, scratch, { signal }))
          .commitsPast,
        result.commits,
      );
      assertEquals(
        (await inspectPublishedV3(
          world.target(),
          result.cursor - 1,
          scratch,
          { signal },
        )).commitsPast,
        1,
      );
    });
  },
});

Deno.test({
  name:
    "inspectPublishedV3: a prefix with nothing published restores no database, which the caller must treat as unknown (swamp-club#5512)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await world.seed();
      await world.clearSeed();
      const past = await inspectPublishedV3(
        world.target(),
        0,
        join(world.root, "count"),
        { signal: AbortSignal.timeout(60_000) },
      );
      assertEquals(past.restored, false);
    }, { empty: true });
  },
});

Deno.test({
  name:
    "inspectPublishedV3: with the run's own seed back on the prefix, as finish and revert leave it, the run reads it and nobody else does (swamp-club#5512)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const result = await world.seed();
      const scratch = join(world.root, "count");
      const signal = AbortSignal.timeout(60_000);
      const past = await inspectPublishedV3(world.target(), 0, scratch, {
        signal,
        seedId: SEED_ID,
      });
      assertEquals(past.restored, true);
      assertEquals(past.commitsPast, result.commits);
      await assertRejects(
        () => inspectPublishedV3(world.target(), 0, scratch, { signal }),
        V3DatastoreBeingSeededError,
      );
    });
  },
});

Deno.test({
  name:
    "inspectPublishedV3: with holdWriter it claims a new writer fence, fencing out any member's lease, and keeps it until release (swamp-club#5512)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await world.seed();
      const fences = () =>
        [...world.remote.controlPlaneRecords().keys()].filter((key) =>
          key.includes("writer/fence-")
        ).length;
      const before = fences();
      const held = await inspectPublishedV3(
        world.target(),
        0,
        join(world.root, "count"),
        {
          signal: AbortSignal.timeout(60_000),
          seedId: SEED_ID,
          holdWriter: true,
        },
      );
      assert(held.release !== undefined);
      assert(fences() > before, `fences ${before} -> ${fences()}`);
      await held.release!();
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a verified seed is not handed back for a build of another log, as a retry after a rebuild would ask (swamp-club#5512)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await world.seed();
      const path = seedProgressPath(join(world.root, "seed"));
      const progress = JSON.parse(await Deno.readTextFile(path));
      progress.result.logId = "another-log";
      await Deno.writeTextFile(path, JSON.stringify(progress));
      await assertRejects(
        () => world.seed(),
        V3SeedRefusedError,
        "another-log",
      );
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: after the switch, a member whose .swamp/ still holds v2 records sets them aside and joins with every record, and the datastore is claimed for serve (swamp-club#5567)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const result = await world.seed();
      await world.clearSeed();
      const repoDir = await member(world, "v2-member");
      const v2File = join(repoDir, ".swamp", "data", "@m", "x", "1", "raw");
      await Deno.mkdir(join(v2File, ".."), { recursive: true });
      await Deno.writeTextFile(v2File, "materialised by v2");
      const refusal = await assertRejects(
        () => restoredCopy(repoDir),
        V3CheckoutHoldsRecordsError,
        "doctor datastores --repair",
      );
      // the step `swamp doctor datastores --repair -y` runs
      assert(
        await repairPreV3CheckoutRecords(repoDir, refusal, "json", true) !==
          undefined,
      );
      const copy = await restoredCopy(repoDir);
      assertEquals(commitCount(copy), result.commits);
      assertEquals(
        await recordShas(copy, world),
        Object.fromEntries(world.records.map((r) => [r.key, r.sha256])),
      );
      const printed: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => printed.push(args.join(" "));
      try {
        await new Command()
          .globalOption("--json", "JSON output")
          .command("claim", datastoreClaimCommand)
          .parse([
            "claim",
            "--address",
            "http://serve.example:9090",
            "--repo-dir",
            repoDir,
            "--json",
          ]);
      } finally {
        console.log = originalLog;
        await closeV3Datastores().catch(() => {});
      }
      assertStringIncludes(printed.join("\n"), "http://serve.example:9090");
    });
  },
});

/**
 * a killed sidecar frees its lock before its pid is gone; the wait stays below
 * the tests' idleMs, past which a sidecar nothing stopped would exit by itself
 */
async function sidecarsGone(world: World, what: string): Promise<void> {
  await waitFor(() => world.liveSidecars().length === 0, what, {
    timeoutMs: 30_000,
  });
}

Deno.test({
  name:
    "seedV3BucketDatastore: no Litestream sidecar of the seed outlives it, so a revert or another cutover right after is not refused as another swamp",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await world.seed();
      await sidecarsGone(world, "the seed's sidecars to be gone");
    }, { idleMs: 60_000 });
  },
});

Deno.test({
  name:
    "inspectPublishedV3: releasing a held writer stops the inspected copy's sidecar, so a finish or revert right after is not refused as another swamp",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const result = await world.seed();
      await world.clearSeed();
      const held = await inspectPublishedV3(
        world.target(),
        result.cursor,
        join(world.root, "count"),
        { signal: AbortSignal.timeout(60_000), holdWriter: true },
      );
      assert(held.release !== undefined, "the writer lease was not kept");
      await held.release();
      await sidecarsGone(world, "the inspected copy's sidecar to be gone");
    }, { idleMs: 60_000 });
  },
});

async function stageControl(
  stagingDir: string,
  key: string,
  text: string,
): Promise<void> {
  const path = join(stagingDir, "_control", ...key.split("/"));
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function stageAudit(
  stagingDir: string,
  count: number,
): Promise<Map<string, string>> {
  const written = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    const key = `_audit/default/${i}.json`;
    await stageControl(stagingDir, key, `{"n":${i}}`);
    written.set(key, `{"n":${i}}`);
  }
  return written;
}

Deno.test({
  name:
    "seedV3BucketDatastore: a large staged _control is copied byte for byte, several keys at a time but never more than the seed's concurrency",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    const audit = { current: 0, peak: 0 };
    await withWorld(async (world) => {
      const written = await stageAudit(world.built.stagingDir, 60);
      await world.seed({ chunkConcurrency: 4 });
      const records = [...world.remote.controlPlaneRecords()];
      for (const [key, text] of written) {
        const held = records.find(([k]) => k.endsWith(key));
        assert(held !== undefined, key);
        assertEquals(new TextDecoder().decode(held[1]), text);
      }
      assert(audit.peak > 1 && audit.peak <= 4, `peak ${audit.peak}`);
    }, {
      wrapControlPlane: (store) => ({
        get: (key, options) => store.get(key, options),
        putIfAbsent: async (key, data) => {
          if (!key.includes("_audit/")) {
            return await store.putIfAbsent(key, data);
          }
          audit.current++;
          audit.peak = Math.max(audit.peak, audit.current);
          try {
            await new Promise((resolve) => setTimeout(resolve, 0));
            return await store.putIfAbsent(key, data);
          } finally {
            audit.current--;
          }
        },
        put: (key, data) => store.put(key, data),
        delete: (key) => store.delete(key),
        list: (prefix) => store.list(prefix),
      }),
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a staged control-plane key the target holds with other content still refuses, naming it",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await stageAudit(world.built.stagingDir, 40);
      const refused = await assertRejects(
        () => world.seed({ chunkConcurrency: 4 }),
        V3SeedRefusedError,
      );
      assertStringIncludes(
        refused.message,
        "already holds _audit/default/17.json with other content",
      );
    }, {
      wrapControlPlane: (store) => ({
        get: (key, options) => store.get(key, options),
        putIfAbsent: async (key, data) => {
          if (key.endsWith("_audit/default/17.json")) {
            await store.putIfAbsent(key, new TextEncoder().encode("other"));
          }
          return await store.putIfAbsent(key, data);
        },
        put: (key, data) => store.put(key, data),
        delete: (key) => store.delete(key),
        list: (prefix) => store.list(prefix),
      }),
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a target holding another token key refuses before any staged token value lands beside it",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const solo = "ns/_/token-secrets";
      await stageControl(world.built.stagingDir, `${solo}/encryption-key`, "k");
      for (let i = 0; i < 20; i++) {
        await stageControl(
          world.built.stagingDir,
          `${solo}/values/token-${i}`,
          `sealed-${i}`,
        );
      }
      const refused = await assertRejects(
        () => world.seed({ chunkConcurrency: 16 }),
        V3SeedRefusedError,
      );
      assertStringIncludes(refused.message, "token-secrets/encryption-key");
      const values = [...world.remote.controlPlaneRecords().keys()].filter((
        key,
      ) => key.includes("token-secrets/values/"));
      assertEquals(values, []);
    }, {
      wrapControlPlane: (store) => ({
        get: (key, options) => store.get(key, options),
        putIfAbsent: async (key, data) => {
          if (key.endsWith("token-secrets/encryption-key")) {
            await store.putIfAbsent(key, new TextEncoder().encode("other"));
            // holds the refused key open so values started beside it would land
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          return await store.putIfAbsent(key, data);
        },
        put: (key, data) => store.put(key, data),
        delete: (key) => store.delete(key),
        list: (prefix) => store.list(prefix),
      }),
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a control-plane write that fails for another reason surfaces that error, not a refusal",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      await stageAudit(world.built.stagingDir, 20);
      await assertRejects(
        () => world.seed({ chunkConcurrency: 4 }),
        Error,
        "bucket unreachable",
      ).then((error) => assert(!(error instanceof V3SeedRefusedError)));
    }, {
      wrapControlPlane: (store) => ({
        get: (key, options) => store.get(key, options),
        putIfAbsent: (key, data) =>
          key.endsWith("_audit/default/5.json")
            ? Promise.reject(new Error("bucket unreachable"))
            : store.putIfAbsent(key, data),
        put: (key, data) => store.put(key, data),
        delete: (key) => store.delete(key),
        list: (prefix) => store.list(prefix),
      }),
    });
  },
});

Deno.test({
  name:
    "seedV3BucketDatastore: a first image that does not reach the replica in time refuses with the timeout and a new run, prefix and --timeout as the way out",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withWorld(async (world) => {
      const refused = await assertRejects(
        () => world.seed({ syncTimeoutMs: 42_000 }),
        V3SeedRefusedError,
      );
      assertStringIncludes(refused.message, "did not reach");
      assertStringIncludes(refused.message, "within 42s");
      assertStringIncludes(refused.message, "a longer --timeout");
      assertEquals(
        (await readV3SeedProgress(join(world.root, "seed")))?.step,
        "installed",
      );
    }, {
      control: {
        info: unixLitestreamControl.info,
        sync: () => Promise.reject(new Error("the upload is still running")),
      },
    });
  },
});

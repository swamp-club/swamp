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

import { join } from "@std/path";
import "../src/domain/models/models.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  requireInitializedRepoReadOnly,
  resolveDatastoreForRepo,
} from "../src/cli/repo_context.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import type { WritableDatastoreControlPlaneStore } from "../src/domain/datastore/control_plane_store.ts";
import type { CustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import {
  createInMemoryRemote,
  type InMemoryRemote,
} from "../packages/testing/in_memory_remote.ts";
import { registerTestDatastoreType } from "../src/infrastructure/testing/test_datastore_type.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import { clearV3SeedMarker } from "../src/infrastructure/datastore_v3/v3_bucket_setup.ts";
import { resetV3BucketBindingsForTesting } from "../src/infrastructure/datastore_v3/v3_datastore_binding.ts";
import {
  closeV3Datastores,
  v3DatastoreConfigOf,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { v3CommitsDbPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { V3_REPLICA_ENV } from "../src/infrastructure/datastore_v3/litestream/replica_setting.ts";
import { setV3ReplicationForTesting } from "../src/infrastructure/datastore_v3/litestream/v3_replication.ts";
import { hostLitestreamProcesses } from "../src/infrastructure/datastore_v3/litestream/litestream_processes.ts";
import type { ReplicatorDeps } from "../src/infrastructure/datastore_v3/litestream/litestream_replicator.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { PartitionKey } from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import { v2StoreFixture } from "../src/infrastructure/datastore_v3/migration/v2_store_fixture.ts";
import { walkV2Datastore } from "../src/infrastructure/datastore_v3/migration/v2_filesystem_source.ts";
import { buildV3Target } from "../src/infrastructure/datastore_v3/migration/v3_target_builder.ts";
import {
  seedV3BucketDatastore,
  type V3SeedInput,
} from "../src/infrastructure/datastore_v3/migration/v3_bucket_seed.ts";
import {
  killSidecarAtTeardown,
  TEST_TIMINGS,
} from "./datastore_v3_litestream_helpers.ts";

export interface World {
  readonly root: string;
  readonly remote: InMemoryRemote;
  readonly typeName: string;
  /** SIGKILLs every Litestream sidecar started so far, as a crash would */
  killSidecars(): void;
  /** the Litestream sidecars started so far that are still running */
  liveSidecars(): number[];
  readonly built: { stagingDir: string; commitsDbPath: string };
  readonly records: readonly {
    partition: string;
    key: string;
    sha256: string;
  }[];
  source(): CustomDatastoreConfig;
  target(prefix?: string): CustomDatastoreConfig;
  /** what the migration's switch does: opens the prefix to ordinary use */
  clearSeed(seedId?: string): ReturnType<typeof clearV3SeedMarker>;
  seed(overrides?: Partial<V3SeedInput>): ReturnType<
    typeof seedV3BucketDatastore
  >;
}

export const SEED_ID = "run-0001";

/** a temp root under /tmp: a sidecar's socket path must stay short */
export async function withWorld(
  fn: (world: World) => Promise<void>,
  options: {
    readonly empty?: boolean;
    /** how long an unused sidecar lives; past a command, so only a stop ends it */
    readonly idleMs?: number;
    /** every datastore-wide control-plane store the provider hands out */
    readonly wrapControlPlane?: (
      store: WritableDatastoreControlPlaneStore,
    ) => WritableDatastoreControlPlaneStore;
    /** stands in for the sidecar's control socket */
    readonly control?: ReplicatorDeps["control"];
  } = {},
): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ dir: "/tmp", prefix: "swamp-v3-seed-" }),
  );
  const remote = createInMemoryRemote({
    controlPlane: true,
    storage: true,
    replicaTarget: { type: "s3", bucket: "team-bucket", prefix: "" },
    replicaPaths: true,
  });
  const wrap = options.wrapControlPlane;
  const type = registerTestDatastoreType(
    wrap === undefined ? remote : {
      connect: (...args) => remote.connect(...args),
      datastoreControlPlaneStore: () =>
        wrap(remote.datastoreControlPlaneStore!()),
      storage: () => remote.storage!(),
      replicaTarget: () => remote.replicaTarget!(),
      replicaPaths: () => remote.replicaPaths!(),
    },
    {
      datastoreWideLease: true,
      listNamespaces: () => Promise.resolve([]),
    },
  );
  const started = new Set<number>();
  setV3ReplicationForTesting({
    processes: {
      ...hostLitestreamProcesses,
      launch: (launch) => {
        const pid = hostLitestreamProcesses.launch(launch);
        started.add(pid);
        return pid;
      },
    },
    privateRoot: join(root, "priv"),
    ...(options.control !== undefined ? { control: options.control } : {}),
    timings: options.idleMs === undefined
      ? TEST_TIMINGS
      : { ...TEST_TIMINGS, idleMs: options.idleMs },
  }, { syncDeadlineMs: 10_000 });
  await using store = await v2StoreFixture(
    options.empty ? [] : [
      { kind: "save", model: 0, name: 0, bytes: 10, keep: 10 },
      { kind: "save", model: 0, name: 0, bytes: 70_000, keep: 10 },
      { kind: "save", model: 1, name: 2, bytes: 9000, keep: 10 },
      { kind: "append", model: 1, name: 2 },
    ],
  );
  try {
    const { manifest } = await walkV2Datastore(store.datastoreRoot);
    const built = await buildV3Target({
      v2Root: store.datastoreRoot,
      manifest,
      stagingDir: join(root, "staging"),
      signal: AbortSignal.timeout(60_000),
    });
    const records = manifest.moved().map((entry) => ({
      partition: entry.moved!.partition!,
      key: entry.moved!.key,
      sha256: entry.sha256!,
    }));
    const config = (prefix: string, format?: 3): CustomDatastoreConfig => ({
      type: type.typeName,
      config: { bucket: "team-bucket", prefix },
      datastorePath: join(root, "unused"),
      ...(format !== undefined ? { format } : {}),
    });
    const world: World = {
      root,
      remote,
      typeName: type.typeName,
      killSidecars: () => {
        for (const pid of started) {
          try {
            Deno.kill(pid, "SIGKILL");
          } catch {
            // already gone
          }
        }
      },
      liveSidecars: () =>
        [...started].filter((pid) => hostLitestreamProcesses.isAlive(pid)),
      built,
      records,
      source: () => config("v2"),
      target: (prefix = "v3") => config(prefix, 3),
      clearSeed: (seedId = SEED_ID) =>
        clearV3SeedMarker(
          datastoreTypeRegistry.get(type.typeName)!.createProvider!({}),
          type.typeName,
          seedId,
        ),
      seed: (overrides = {}) =>
        seedV3BucketDatastore({
          seedDir: join(root, "seed"),
          target: world.target(),
          source: world.source(),
          built,
          seedId: SEED_ID,
          writtenBy: "test",
          signal: AbortSignal.timeout(120_000),
          syncTimeoutMs: 60_000,
          ...overrides,
          assertHeld: overrides.assertHeld ?? (() => Promise.resolve()),
        }),
    };
    await withMockedEnv(
      {
        [V3_REPLICA_ENV]: JSON.stringify({
          type: "file",
          path: join(root, "replica"),
        }),
      },
      () => fn(world),
    );
  } finally {
    await closeV3Datastores().catch(() => {});
    setV3ReplicationForTesting(undefined);
    resetV3BucketBindingsForTesting();
    type.dispose();
    for (const pid of started) killSidecarAtTeardown(pid);
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

export async function member(world: World, name: string): Promise<string> {
  const repoDir = join(world.root, name);
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  const marker = join(repoDir, ".swamp.yaml");
  const current = await Deno.readTextFile(marker);
  const target = world.target();
  await Deno.writeTextFile(
    marker,
    current.replace(/^datastore:[\s\S]*?(?=^\S|$(?![\s\S]))/m, "") +
      `\ndatastore:\n  type: ${
        JSON.stringify(target.type)
      }\n  config:\n    bucket: team-bucket\n    prefix: v3\n  format: 3\n`,
  );
  return repoDir;
}

/** opens the member's checkout read-only, which restores the lineage */
export async function restoredCopy(repoDir: string): Promise<string> {
  await requireInitializedRepoReadOnly({ repoDir, outputMode: "json" });
  const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
  const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
  const path = v3CommitsDbPath(location.path, repoDir);
  await closeV3Datastores();
  return path;
}

export async function recordShas(
  commitsDb: string,
  world: World,
): Promise<Record<string, string | undefined>> {
  const store = SqliteCommitStore.open(commitsDb);
  try {
    const out: Record<string, string | undefined> = {};
    for (const r of world.records) {
      out[r.key] = await store.recordSha256(
        "",
        PartitionKey.parse(r.partition),
        RecordKey.create(r.key),
      );
    }
    return out;
  } finally {
    await store.close();
  }
}

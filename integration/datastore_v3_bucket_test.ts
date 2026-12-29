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
import { V3HostingUnsupportedError } from "../src/domain/datastore/v3_hosting.ts";
import { logBucketWriteRetriesAt } from "../src/infrastructure/datastore_v3/bucket_write_retry.ts";
import "../src/domain/models/models.ts";
import { readModelStateDir } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { CHECKOUT_VIEW_FILE } from "../src/infrastructure/datastore_v3/checkout_view.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import {
  createInMemoryRemote,
  type InMemoryMutationRateLimit,
  type InMemoryRemote,
} from "../packages/testing/in_memory_remote.ts";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { waitFor } from "@swamp-club/swamp-testing";
import { serveRunPublisher } from "../src/serve/run_publisher.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withSpan } from "../src/infrastructure/tracing/tracer.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
} from "../src/infrastructure/tracing/span_test_helpers.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import {
  createModelLock,
  requireInitializedRepo,
  requireInitializedRepoReadOnly,
  requireInitializedRepoUnlocked,
  resolveDatastoreForRepo,
} from "../src/cli/repo_context.ts";
import {
  resolveConfigTierPath,
  resolveSetupConfigExpressions,
} from "../src/cli/resolve_datastore.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import {
  DatastoreFormatMismatchError,
  UnreachableDatastoreFormatMarkerError,
} from "../src/domain/datastore/datastore_format.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import type { DatastoreProvider } from "../src/domain/datastore/datastore_provider.ts";
import type { WritableDatastoreControlPlaneStore } from "../src/domain/datastore/control_plane_store.ts";
import {
  type ControlPlaneRequest,
  countingControlPlane,
} from "../src/infrastructure/datastore_v3/counting_control_plane_test_helpers.ts";
import type { V3ReplicaTarget } from "../src/domain/datastore/replica_target.ts";
import { V3_HOSTING_MEMBERS } from "../src/domain/datastore/v3_hosting.ts";
import {
  V3_STORAGE_UNREACHABLE_CODE,
  WriterFencedError,
} from "../src/domain/datastore_v3/writer_lease.ts";
import {
  AutoDefinitionChanges,
  recordKeyOf,
} from "../src/domain/datastore_v3/repository_changes.ts";
import type {
  CommitLogUnitOfWork,
  TypedChange,
} from "../src/domain/datastore_v3/commit_log_unit_of_work.ts";
import type { FileAccess } from "../src/domain/datastore_v3/file_access.ts";
import { V3ReplicationError } from "../src/domain/datastore_v3/litestream_replication.ts";
import { V3_RESTORE_FAILED_CODE } from "../src/infrastructure/datastore_v3/litestream/litestream_restorer.ts";
import { UserError } from "../src/domain/errors.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  createDatastoreSetupDeps,
  type DatastoreSetupEvent,
  datastoreSetupExtension,
  type DatastoreSetupExtensionInput,
} from "../src/libswamp/datastores/setup.ts";
import { createDatastoreSyncDeps } from "../src/libswamp/datastores/sync.ts";
import { createMigrateIndexDeps } from "../src/libswamp/datastores/migrate_index.ts";
import { collect } from "../src/libswamp/testing.ts";
import { registerTestDatastoreType } from "../src/infrastructure/testing/test_datastore_type.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { ProcessRuntime } from "../src/infrastructure/runtime/process_runtime.ts";
import { RepoMarkerRepository } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { datastoreWriterLeaseStore } from "../src/infrastructure/datastore_v3/datastore_writer_lease_store.ts";
import {
  resetV3BucketBindingsForTesting,
  v3BucketBindingAt,
} from "../src/infrastructure/datastore_v3/v3_datastore_binding.ts";
import {
  closeV3Datastores,
  confirmV3CommandReplicated,
  confirmV3Replicated,
  holdV3Writer,
  v3DatastoreConfigOf,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import {
  v3WriterLease,
  v3WriterLockHandle,
} from "../src/infrastructure/datastore_v3/v3_writer_lock.ts";
import { v3CommitsDbPath } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  movePreV3CheckoutRecords,
  V3CheckoutHoldsRecordsError,
} from "../src/infrastructure/datastore_v3/v3_checkout_join.ts";
import {
  collectV3Lineages,
  lineageRegistryFor,
  prepareV3WriterLineage,
  publishV3Head,
  setV3RestoreDeadlineForTesting,
} from "../src/infrastructure/datastore_v3/litestream/v3_copy.ts";
import { setV3RestoreWatchForTesting } from "../src/infrastructure/datastore_v3/litestream/restore_watch.ts";
import { CATCH_UP_UNREACHABLE_CODE } from "../src/domain/datastore_v3/read_model.ts";
import { inspectV3KeptLineages } from "../src/infrastructure/datastore_v3/v3_content_inspection.ts";
import { V3_REPLICA_ENV } from "../src/infrastructure/datastore_v3/litestream/replica_setting.ts";
import {
  readEffectiveReplicaVerification,
  replicationPathsFor,
} from "../src/infrastructure/datastore_v3/litestream/replication_files.ts";
import type { ReplicatorTimings } from "../src/infrastructure/datastore_v3/litestream/litestream_replicator.ts";
import {
  localProcess,
  setLocalProcessForTesting,
} from "../src/infrastructure/datastore_v3/process_identity.ts";
import { setV3ReplicationForTesting } from "../src/infrastructure/datastore_v3/litestream/v3_replication.ts";
import { hostLitestreamProcesses } from "../src/infrastructure/datastore_v3/litestream/litestream_processes.ts";
import { hourStartOf } from "../src/infrastructure/persistence/control_plane_retention_watermark_repository.ts";
import { Command } from "@cliffy/command";
import { workflowApprovalsCommand } from "../src/cli/commands/workflow_approvals.ts";
import { runCommand } from "../src/cli/commands/run.ts";
import { datastoreLockCommand } from "../src/cli/commands/datastore_lock.ts";
import { vaultAuditTrailCommand } from "../src/cli/commands/vault_audit_trail.ts";
import { vaultReadSecretCommand } from "../src/cli/commands/vault_read_secret.ts";
import {
  commitCount,
  killSidecarAtTeardown,
  SIDECAR_TESTS_IGNORED,
  TEST_TIMINGS,
} from "./datastore_v3_litestream_helpers.ts";

await initializeLogging({});

const encode = (text: string) => new TextEncoder().encode(text);

const MARKER_RECORD = "_control/datastore-format";

interface Bucket {
  readonly remote: InMemoryRemote;
  readonly typeName: string;
  provider(): DatastoreProvider;
}

function createBucket(
  options: {
    readonly replicaPaths?: boolean;
    readonly namespaces?: () => string[];
    readonly replicaTarget?: V3ReplicaTarget;
    /** no replicaTarget() or replicaPaths(): core ships the replica through storage() */
    readonly bridged?: boolean;
    readonly holdsV2Data?: () => Promise<boolean>;
    readonly mutationRateLimit?: InMemoryMutationRateLimit;
    /** every datastore-wide control-plane store the provider hands out */
    readonly wrapControlPlane?: (
      store: WritableDatastoreControlPlaneStore,
    ) => WritableDatastoreControlPlaneStore;
  } = {},
): Bucket & { dispose(): void } {
  const remote = createInMemoryRemote({
    controlPlane: true,
    storage: true,
    ...(options.bridged === true ? {} : {
      replicaTarget: options.replicaTarget ??
        { type: "s3", bucket: "team-bucket", prefix: "" },
      replicaPaths: options.replicaPaths ?? true,
    }),
    ...(options.mutationRateLimit !== undefined
      ? { mutationRateLimit: options.mutationRateLimit }
      : {}),
  });
  const wrap = options.wrapControlPlane;
  const type = registerTestDatastoreType(
    wrap === undefined ? remote : {
      connect: (...args) => remote.connect(...args),
      datastoreControlPlaneStore: () =>
        wrap(remote.datastoreControlPlaneStore!()),
      storage: () => remote.storage!(),
      ...(remote.replicaTarget
        ? { replicaTarget: () => remote.replicaTarget!() }
        : {}),
      ...(remote.replicaPaths
        ? { replicaPaths: () => remote.replicaPaths!() }
        : {}),
    },
    {
      datastoreWideLease: true,
      listNamespaces: () => Promise.resolve(options.namespaces?.() ?? []),
      ...(options.holdsV2Data !== undefined
        ? { holdsV2Data: options.holdsV2Data }
        : {}),
    },
  );
  return {
    remote,
    typeName: type.typeName,
    provider: () =>
      datastoreTypeRegistry.get(type.typeName)!.createProvider!({}),
    dispose: () => type.dispose(),
  };
}

async function initRepo(repoDir: string): Promise<string> {
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return marker!.repoId!;
}

/** A temp root under /tmp: a sidecar's socket path must stay short. */
async function withRoot(
  fn: (root: string, bucket: Bucket) => Promise<void>,
  options: Parameters<typeof createBucket>[0] = {},
): Promise<void> {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ dir: "/tmp", prefix: "swamp-v3-bucket-" }),
  );
  const bucket = createBucket(options);
  try {
    await fn(root, bucket);
    assertEquals(v2SyncOps(bucket), [], "a v2 sync method was called");
  } finally {
    await closeV3Datastores().catch(() => {});
    resetV3BucketBindingsForTesting();
    bucket.dispose();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

function setupBucket(
  repoDir: string,
  bucket: Bucket,
  input: Partial<DatastoreSetupExtensionInput> = {},
): Promise<DatastoreSetupEvent[]> {
  return collect<DatastoreSetupEvent>(
    datastoreSetupExtension(
      createLibSwampContext(),
      createDatastoreSetupDeps(
        repoDir,
        resolveConfigTierPath,
        resolveSetupConfigExpressions,
        {
          swampVersion: "test-version",
        },
      ),
      {
        type: bucket.typeName,
        config: {},
        repoDir,
        skipMigration: false,
        format: 3,
        ...input,
      },
    ),
  );
}

/**
 * a v3 bucket datastore never calls a v2 sync operation; the extensions'
 * refusal of a format-3 bucket relies on that
 */
function v2SyncOps(bucket: Bucket): string[] {
  return bucket.remote.ops()
    .filter((op) =>
      ["markDirty", "push", "pull", "prepare", "commit"].includes(op.op)
    )
    .map((op) => `${op.instance}:${op.op}`);
}

function errorOf(events: DatastoreSetupEvent[]): string | undefined {
  const error = events.find((e) => e.kind === "error");
  return error?.kind === "error" ? error.error.message : undefined;
}

async function swampYaml(repoDir: string): Promise<Record<string, unknown>> {
  return parseYaml(
    await Deno.readTextFile(join(repoDir, ".swamp.yaml")),
  ) as Record<string, unknown>;
}

async function cloneRepo(
  from: string,
  to: string,
  edit: (datastore: Record<string, unknown>) => void = () => {},
): Promise<void> {
  await initRepo(to);
  const marker = await swampYaml(from);
  const datastore = { ...(marker.datastore as Record<string, unknown>) };
  edit(datastore);
  const current = await swampYaml(to);
  await Deno.writeTextFile(
    join(to, ".swamp.yaml"),
    JSON.stringify({ ...current, datastore }),
  );
}

Deno.test({
  name:
    "v3 bucket: setup writes only the marker, records format 3, and the repo opens as v3 (swamp-club#3534)",
  // A bucket datastore needs Litestream, which setup refuses on Windows,
  // and the temp root lives under /tmp.
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      const events = await setupBucket(repoDir, bucket);
      assertEquals(errorOf(events), undefined);
      const completed = events.at(-1);
      assertEquals(completed?.kind, "completed");
      if (completed?.kind === "completed") {
        assertEquals(completed.data.format, 3);
      }

      assertEquals([...bucket.remote.controlPlaneRecords().keys()], [
        MARKER_RECORD,
      ]);
      assertEquals(
        JSON.parse(
          new TextDecoder().decode(
            bucket.remote.controlPlaneRecords().get(MARKER_RECORD),
          ),
        ),
        { format: 3, minReaderFormat: 3, writtenBy: "test-version" },
      );
      assertEquals(
        bucket.remote.files().size,
        0,
        "nothing is synced the v2 way",
      );
      const datastore = (await swampYaml(repoDir)).datastore as Record<
        string,
        unknown
      >;
      assertEquals(datastore.type, bucket.typeName);
      assertEquals(datastore.format, 3);

      const { engine } = await resolveDatastoreForRepo(repoDir);
      assertEquals(engine, "v3");
      const { repoContext } = await requireInitializedRepoReadOnly({
        repoDir,
        outputMode: "json",
      });
      assert(repoContext.commitLog !== undefined, "the context commits on v3");
    });
  },
});

Deno.test({
  name:
    "v3 bucket: doctor's kept-lineage check reads the lineages the bucket's control plane records as kept (swamp-club#3801)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
      const kept = () => inspectV3KeptLineages({ repoDir, datastoreConfig });
      assertEquals(await kept(), []);
      const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
      const registry = lineageRegistryFor(location.path);
      await registry.start({
        fence: 4,
        holder: "ci@runner",
        replicaRoot: "s3:http://proxy:1:team-bucket:",
        startedAt: "2026-10-22T18:00:00.000Z",
      });
      await registry.keep(4);
      assertEquals(await kept(), [{
        fence: 4,
        replicaRoot: "s3:http://proxy:1:team-bucket:",
        holder: "ci@runner",
        startedAt: "2026-10-22T18:00:00.000Z",
      }]);
      assert(
        [...bucket.remote.controlPlaneRecords().keys()].includes(
          "_control/lineage/000000000004/kept.json",
        ),
        "the record is in the bucket's control plane",
      );
    });
  },
});

Deno.test({
  name:
    "v3 bucket: datastore lock release --force --behavior releases that behavior's lock on a direct checkout (swamp-club#4294)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
      await v3DatastoreConfigOf(repoDir, datastoreConfig);
      const held = await createModelLock(
        datastoreConfig,
        "aws-ec2",
        "my-server",
      );
      await held.acquire();
      try {
        const originalLog = console.log;
        console.log = () => {};
        try {
          await new Command()
            .globalOption("--json", "JSON output")
            .command(
              "datastore",
              new Command().command("lock", datastoreLockCommand),
            )
            .parse([
              "datastore",
              "lock",
              "release",
              "--force",
              "--behavior",
              "aws-ec2/my-server",
              "--repo-dir",
              repoDir,
              "--json",
            ]);
        } finally {
          console.log = originalLog;
        }
        assertEquals(await held.inspect(), null);
      } finally {
        await held.release().catch(() => {});
      }
    });
  },
});

async function runReadCommand(
  repoDir: string,
  args: string[],
): Promise<unknown> {
  const root = new Command()
    .globalOption("--json", "JSON output")
    .command(
      "workflow",
      new Command().command("approvals", workflowApprovalsCommand),
    )
    .command("run", runCommand)
    .command(
      "vault",
      new Command()
        .command("audit-trail", vaultAuditTrailCommand)
        .command("read-secret", vaultReadSecretCommand),
    );
  try {
    await root.parse([...args, "--json", "--repo-dir", repoDir]);
    return undefined;
  } catch (error) {
    return error;
  }
}

Deno.test({
  name:
    "v3 bucket: read-only commands on a fresh checkout take no lease and start no lineage (swamp-club#3801)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      for (
        const args of [
          ["workflow", "approvals"],
          ["run", "history"],
          ["vault", "audit-trail"],
          ["vault", "read-secret", "no-such-vault", "key", "--yes"],
        ]
      ) {
        const error = await runReadCommand(repoDir, args);
        if (args[1] === "read-secret") {
          assertStringIncludes(String(error), "no-such-vault");
        } else {
          assertEquals(error, undefined, args.join(" "));
        }
        await closeV3Datastores();
        assertEquals(
          [...bucket.remote.controlPlaneRecords().keys()],
          [MARKER_RECORD],
          `${args.join(" ")} wrote only what setup wrote`,
        );
      }
    });
  },
});

Deno.test({
  name:
    "v3 bucket: setup refuses an extension without the v3 capabilities, naming what v3 needs, and writes nothing (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      const before = await Deno.readTextFile(join(repoDir, ".swamp.yaml"));
      const message = errorOf(await setupBucket(repoDir, bucket)) ?? "";
      assertStringIncludes(message, "replicaPaths()");
      assertStringIncludes(message, V3_HOSTING_MEMBERS.join(", "));
      assertEquals(bucket.remote.controlPlaneRecords().size, 0);
      assertEquals(
        await Deno.readTextFile(join(repoDir, ".swamp.yaml")),
        before,
      );
    }, { replicaPaths: false });
  },
});

Deno.test({
  name:
    "v3 bucket: setup refuses a bucket that is not new and empty, and a repo that holds records, writing nothing (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    const cases: Array<
      [
        string,
        (bucket: Bucket, repoDir: string) => Promise<void>,
        string,
        { namespaces?: () => string[] }?,
      ]
    > = [
      [
        "a control-plane record",
        async (bucket) => {
          await bucket.remote.datastoreControlPlaneStore!().put(
            "heartbeats/serve-1",
            encode("{}"),
          );
        },
        "control plane already holds records",
      ],
      [
        "a content chunk",
        async (bucket) => {
          const sha = "a".repeat(64);
          await bucket.remote.storage!().put(
            "_default",
            sha,
            encode("x"),
            AbortSignal.timeout(5_000),
          );
        },
        "content chunks",
      ],
      [
        "a v2 namespace",
        () => Promise.resolve(),
        "v2 namespaces (old-team)",
        { namespaces: () => ["old-team"] },
      ],
      [
        "a format 2 marker",
        async (bucket) => {
          await bucket.remote.datastoreControlPlaneStore!().put(
            "datastore-format",
            encode('{"format":2}'),
          );
        },
        "format 2 datastore marker",
      ],
      [
        "records in the repo",
        async (_bucket, repoDir) => {
          const record = swampPath(repoDir, "data", "some", "record.yaml");
          await Deno.mkdir(dirname(record), { recursive: true });
          await Deno.writeTextFile(record, "x: 1\n");
        },
        "holds records",
      ],
    ];
    for (const [name, seed, message, options] of cases) {
      await withRoot(async (root, bucket) => {
        const repoDir = join(root, "repo");
        await initRepo(repoDir);
        await seed(bucket, repoDir);
        const records = [...bucket.remote.controlPlaneRecords().keys()];
        const before = await Deno.readTextFile(join(repoDir, ".swamp.yaml"));
        assertStringIncludes(
          errorOf(await setupBucket(repoDir, bucket)) ?? "",
          message,
          name,
        );
        assertEquals(
          [...bucket.remote.controlPlaneRecords().keys()],
          records,
          `${name}: setup wrote to the bucket`,
        );
        assertEquals(
          await Deno.readTextFile(join(repoDir, ".swamp.yaml")),
          before,
          `${name}: setup changed .swamp.yaml`,
        );
      }, options);
    }
  },
});

Deno.test({
  name:
    "v3 bucket: a setup that stopped after its marker resumes, and a marker another setup wrote is accepted (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      await bucket.remote.datastoreControlPlaneStore!().put(
        "datastore-format",
        encode('{"format":3,"minReaderFormat":3,"writtenBy":"earlier"}'),
      );
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      assertStringIncludes(
        new TextDecoder().decode(
          bucket.remote.controlPlaneRecords().get(MARKER_RECORD),
        ),
        "earlier",
      );
      assertEquals(
        ((await swampYaml(repoDir)).datastore as Record<string, unknown>)
          .format,
        3,
      );
    });
  },
});

Deno.test({
  name: "v3 bucket: a v2 setup of a v3 bucket is refused (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      await bucket.remote.datastoreControlPlaneStore!().put(
        "datastore-format",
        encode('{"format":3,"minReaderFormat":3}'),
      );
      assertStringIncludes(
        errorOf(await setupBucket(repoDir, bucket, { format: 2 })) ?? "",
        "is a v3 datastore",
      );
    });
  },
});

Deno.test({
  name:
    "v3 bucket: format 3 hand-written over a v2 bucket is refused before anything is written (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      const marker = await swampYaml(repoDir);
      await Deno.writeTextFile(
        join(repoDir, ".swamp.yaml"),
        JSON.stringify({
          ...marker,
          datastore: { type: bucket.typeName, config: {}, format: 3 },
        }),
      );
      await assertRejects(
        () => resolveDatastoreForRepo(repoDir),
        DatastoreFormatMismatchError,
      );
      // An unreadable marker opens provisionally; the lease confirms it first.
      bucket.remote.failNext("controlPlane", new Error("slow first request"), {
        instance: "datastore",
      });
      await assertRejects(
        () => requireInitializedRepoUnlocked({ repoDir, outputMode: "json" }),
        DatastoreFormatMismatchError,
      );
      assertEquals(
        [...bucket.remote.controlPlaneRecords().keys()],
        [],
        "no lease, lineage or marker was written",
      );
      assertEquals(bucket.remote.files().size, 0);
    });
  },
});

Deno.test({
  name:
    "v3 bucket: a v2 repo on a v3-capable extension keeps reading offline, while an override of the same bucket is refused (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      const marker = await swampYaml(repoDir);
      await Deno.writeTextFile(
        join(repoDir, ".swamp.yaml"),
        JSON.stringify({
          ...marker,
          datastore: { type: bucket.typeName, config: {} },
        }),
      );
      const markerReads = () =>
        bucket.remote.controlPlaneReads().filter((read) =>
          read.key === MARKER_RECORD
        ).length;
      bucket.remote.failNext("controlPlane", new Error("offline"), {
        instance: "datastore",
      });
      const persisted = await resolveDatastoreForRepo(repoDir);
      assertEquals(persisted.engine, "v2");
      assertEquals(markerReads(), 1, "one capped read, then the v2 skip");

      // The same bucket named by SWAMP_DATASTORE carries no format: it may be
      // v3, so a marker that cannot be read refuses it rather than open v2.
      await withMockedEnv(
        { SWAMP_DATASTORE: `${bucket.typeName}:{}` },
        async () => {
          bucket.remote.offline(true);
          try {
            await assertRejects(
              () => resolveDatastoreForRepo(repoDir),
              UnreachableDatastoreFormatMarkerError,
            );
          } finally {
            bucket.remote.offline(false);
          }
        },
      );
    });
  },
});

Deno.test({
  name:
    "v3 bucket: datastore sync and index migration are refused, as on a filesystem v3 datastore (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      const { datastoreResolver } = await requireInitializedRepoReadOnly({
        repoDir,
        outputMode: "json",
      });
      const sync = await createDatastoreSyncDeps(repoDir, datastoreResolver);
      assertEquals(await sync.validateSyncSupport(), {
        supported: false,
        type: bucket.typeName,
        errorMessage:
          "Datastore sync is only for format 2 datastores. This is " +
          "a format 3 (v3) datastore, which replicates to its bucket as it " +
          "commits, so there is nothing to sync.",
      });
      const migrate = await createMigrateIndexDeps(repoDir, datastoreResolver);
      const migration = await migrate.validateMigrationSupport();
      assertEquals(migration.supported, false);
      assertStringIncludes(
        migration.errorMessage ?? "",
        "only for format 2 datastores",
      );
    });
  },
});

Deno.test({
  name:
    "v3 bucket: namespaced records live under ns/ in the bucket's control plane, beside nothing of the lease (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const solo = join(root, "solo");
      await initRepo(solo);
      assertEquals(errorOf(await setupBucket(solo, bucket)), undefined);
      const writer = join(root, "writer");
      const lineage = join(root, "lineage");
      await cloneRepo(solo, writer, (ds) => ds.namespace = "writer");
      await cloneRepo(solo, lineage, (ds) => ds.namespace = "lineage");
      const hour = hourStartOf(new Date());
      for (const repoDir of [solo, writer, lineage]) {
        const { repoContext } = await requireInitializedRepoReadOnly({
          repoDir,
          outputMode: "json",
        });
        assertEquals(repoContext.signalWaits?.supported, true);
        if (repoContext.signalWaits?.supported) {
          assertEquals(
            await repoContext.signalWaits.store.listRegistrations(),
            [],
          );
        }
        assert(
          await repoContext.retentionWatermarks!.claimHourlyPass(
            hour,
            `test:${repoDir}`,
            "cli",
          ),
        );
      }
      const keys = [...bucket.remote.controlPlaneRecords().keys()].filter((
        key,
      ) => key !== MARKER_RECORD);
      assertEquals(keys.length, 3);
      for (const key of keys) {
        assert(key.startsWith("_control/ns/"), key);
      }
      assertEquals(
        keys.map((key) => key.split("/")[2]).sort(),
        ["_", "lineage", "writer"],
      );
      const store = datastoreWriterLeaseStore(
        bucket.provider(),
        bucket.typeName,
      );
      assertEquals(await store.list("writer/"), []);
      assertEquals(await store.list("lineage/"), []);
    });
  },
});

Deno.test({
  name:
    "v3 bucket: lock status and release act on the bucket's v3 writer lease (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
      const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
      const handle = v3WriterLockHandle(location.path);
      assertEquals(await handle.inspect(), null);
      const hold = await (await v3WriterLease(
        datastoreWriterLeaseStore(bucket.provider(), bucket.typeName),
        60_000,
      )).acquire({ maxWaitMs: 0 });
      const held = await handle.inspect();
      assertEquals(held?.pid, Deno.pid);
      assertEquals(held?.fence, hold.fence);
      assert(await handle.forceRelease(held!.nonce!));
      assertEquals(await handle.inspect(), null);
    });
  },
});

Deno.test({
  name:
    "v3 bucket: a takeover's old lineage path is collected through the provider's replica paths (swamp-club#3534)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
      const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
      const binding = v3BucketBindingAt(location.path)!;
      assertEquals(binding.replica.type, "s3");
      assertEquals(binding.replicaPaths?.root, "s3::team-bucket:");
      const copy = {
        datastorePath: location.path,
        repoDir,
        commitsDb: v3CommitsDbPath(location.path, repoDir),
      };
      for (const [fence, restored] of [[1, false], [2, true]] as const) {
        await prepareV3WriterLineage(copy, fence, { restored });
        await publishV3Head(copy, {
          lineageFence: fence,
          writerFence: fence,
          txid: `000000000000000${fence}`,
          mark: { cursor: fence },
        });
        bucket.remote.putReplicaObject!(
          `_litestream/00000000000${fence}/snapshot`,
          encode("x"),
        );
      }
      await collectV3Lineages(copy, 2, { replicaPaths: binding.replicaPaths! });
      assertEquals(
        await bucket.remote.objectExists("_litestream/000000000001/snapshot"),
        false,
      );
      assertEquals(
        await bucket.remote.objectExists("_litestream/000000000002/snapshot"),
        true,
      );
      assertEquals([...await lineageRegistryFor(location.path).fences()], [2]);
    });
  },
});

/** runs `body` as a swamp command of its own process would */
type AsCommand = <T>(body: () => Promise<T>) => Promise<T>;

async function withSidecar(
  root: string,
  fn: (asCommand: AsCommand) => Promise<void>,
  options: {
    readonly providerReplica?: boolean;
    readonly timings?: Partial<ReplicatorTimings>;
  } = {},
): Promise<void> {
  const started = new Set<number>();
  const replicate = () =>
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
      timings: { ...TEST_TIMINGS, ...options.timings },
    }, { syncDeadlineMs: 10_000 });
  replicate();
  const asCommand: AsCommand = (body) =>
    new ProcessRuntime(`command-${crypto.randomUUID()}`).run(async () => {
      replicate();
      try {
        return await body();
      } finally {
        await closeV3Datastores().catch(() => {});
        setV3ReplicationForTesting(undefined);
      }
    });
  try {
    await withMockedEnv(
      {
        [V3_REPLICA_ENV]: options.providerReplica === true
          ? undefined
          : JSON.stringify({ type: "file", path: join(root, "replica") }),
      },
      () => fn(asCommand),
    );
  } finally {
    await closeV3Datastores().catch(() => {});
    setV3ReplicationForTesting(undefined);
    for (const pid of started) killSidecarAtTeardown(pid);
  }
}

async function writeIn(repoDir: string, commits: number): Promise<void> {
  await requireInitializedRepo({ repoDir, outputMode: "json" });
  const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
  const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
  await commitThrough(repoDir, location, commits);
  await flushDatastoreSync();
  await closeV3Datastores();
}

async function commitThrough(
  repoDir: string,
  location: { readonly path: string },
  commits: number,
): Promise<void> {
  const engine = v3DatastoreFor(repoDir, location).engineFor(
    () => Promise.resolve(),
    () => {
      throw new Error("no run repository needed");
    },
  );
  for (let i = 0; i < commits; i++) {
    await engine.runRoot({}, async () => {
      const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
      // Large enough to be stored as a chunk, not inline.
      const content = new Uint8Array(256 * 1024);
      crypto.getRandomValues(content.subarray(0, 65536));
      await unit.stageOps([
        new AutoDefinitionChanges(crypto.randomUUID()).write(
          recordKeyOf(["auto-definitions", `${crypto.randomUUID()}.yaml`]),
          content,
        ),
      ]);
      await unit.commit();
    });
  }
}

async function writeWithAccess(
  repoDir: string,
  access: FileAccess,
  names: { readonly small: string; readonly large: string },
): Promise<void> {
  await requireInitializedRepo({ repoDir, outputMode: "json" });
  const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
  const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
  const engine = v3DatastoreFor(repoDir, location).engineFor(
    () => Promise.resolve(),
    () => {
      throw new Error("no run repository needed");
    },
  );
  await engine.runRoot({}, async () => {
    const unit = engine.openUnit() as unknown as CommitLogUnitOfWork;
    const change = (name: string, content: Uint8Array): TypedChange => {
      const written = new AutoDefinitionChanges(crypto.randomUUID()).write(
        recordKeyOf(["auto-definitions", name]),
        content,
      );
      if (!("put" in written)) throw new Error("expected a put");
      return { ...written, put: { ...written.put, access } };
    };
    await unit.stageOps([
      change(names.small, encode("#!/bin/sh\necho hi\n")),
      change(names.large, new Uint8Array(64 * 1024).fill(7)),
    ]);
    await unit.commit();
  });
  await flushDatastoreSync();
  await closeV3Datastores();
}

async function recordsIn(repoDir: string, subdir: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of Deno.readDir(swampPath(repoDir, subdir))) {
      names.push(entry.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return names.sort();
}

/** a command's control-plane requests, as "op key" lines in the order made */
function requestsOf(
  requests: readonly ControlPlaneRequest[],
  from: number,
): string[] {
  return requests.slice(from).map((request) => `${request.op} ${request.key}`);
}

Deno.test({
  name:
    "v3 bucket: a writing command's hold and a reading command each make a pinned set of control-plane requests (swamp-club#5213)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    const requests: ControlPlaneRequest[] = [];
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      await withSidecar(root, async (asCommand) => {
        await asCommand(() => writeIn(first, 1));
        await asCommand(() => writeIn(first, 1));
        const writeFrom = requests.length;
        await asCommand(() => writeIn(first, 1));
        const write = requestsOf(requests, writeFrom);
        const readFrom = requests.length;
        assertEquals(await asCommand(() => restoredCommits(first)), 3);
        const read = requestsOf(requests, readFrom);
        assertEquals(write, [
          // the marker and the waiter queue are read alongside the lease
          "get datastore-format",
          "list writer/",
          "list writer-queue/",
          "get writer/fence-000000000002",
          "get writer/released-000000000002",
          "putIfAbsent writer/fence-000000000003",
          "list writer/",
          "put writer/heartbeat-000000000003",
          // the prune deletes what the lease check listed
          "delete writer/fence-000000000001",
          "delete writer/released-000000000001",
          // the copy refresh reads the registry under the lease
          "list lineage/",
          "get lineage/000000000001/started.json",
          "get lineage/000000000001/confirmed.json",
          "get lineage/000000000001/head-000000000002.json",
          // the lineage step only lists it
          "list lineage/",
          "get datastore-format",
          // the confirmation the registry holds is not asked for again
          "put lineage/000000000001/head-000000000003.json",
          "list writer/",
          "putIfAbsent writer/released-000000000003",
          "delete writer/heartbeat-000000000003",
        ]);
        assertEquals(read, [
          "get datastore-format",
          "list lineage/",
          "get lineage/000000000001/started.json",
          "get lineage/000000000001/confirmed.json",
          "get lineage/000000000001/head-000000000003.json",
          "get datastore-format",
        ]);
      });
    }, {
      wrapControlPlane: (store) => countingControlPlane(store, requests).store,
    });
  },
});

async function restoredCommits(repoDir: string): Promise<number> {
  await requireInitializedRepoReadOnly({ repoDir, outputMode: "json" });
  const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
  const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
  const count = commitCount(v3CommitsDbPath(location.path, repoDir));
  await closeV3Datastores();
  return count;
}

Deno.test({
  name:
    "v3 bucket: a second checkout clones through .swamp.yaml, restores, takes over, and the first restores its commits (swamp-club#3534)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await writeIn(first, 2);
        assertEquals(await restoredCommits(second), 2);
        await writeIn(second, 1);
        assertEquals(await restoredCommits(first), 3);
        const chunks = [];
        for await (
          const chunk of bucket.remote.storage!().list(
            "_default",
            AbortSignal.timeout(5_000),
          )
        ) {
          chunks.push(chunk);
        }
        assert(chunks.length > 0, "the commits' chunks are in the bucket");
        const keys = [...bucket.remote.controlPlaneRecords().keys()];
        assert(keys.some((key) => key.startsWith("_control/writer/")));
        assert(keys.some((key) => key.startsWith("_control/lineage/")));
      });
    });
  },
});

Deno.test({
  name:
    "v3 bucket: a datastore with no replica target replicates through its storage: write, clone, restore, take over, and the first restores (swamp-club#5635)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await writeIn(first, 2);
        assertEquals(await restoredCommits(second), 2);
        await writeIn(second, 1);
        assertEquals(await restoredCommits(first), 3);
      }, { providerReplica: true });
      const keys = [...bucket.remote.controlPlaneRecords().keys()];
      assert(
        keys.some((key) => key.startsWith("_control/replica/lineages/")),
        "the replica's files are recorded in the control plane",
      );
      assert(keys.includes("_control/replica/identity"));
      const replicaChunks = [];
      for await (
        const chunk of bucket.remote.storage!().list(
          "_replica",
          AbortSignal.timeout(5_000),
        )
      ) {
        replicaChunks.push(chunk);
      }
      assert(replicaChunks.length > 0, "the replica's bytes are in storage");
      assertEquals(
        [...bucket.remote.files().keys()].filter((key) =>
          key.includes("_litestream/")
        ),
        [],
        "nothing wrote to the bucket directly",
      );
    }, { bridged: true });
  },
});

Deno.test({
  name:
    "v3 bucket: a write whose replica cannot be stored through the extension is unconfirmed, and its commits ship with the next write (swamp-club#5635)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    let refuse = false;
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await writeIn(first, 1);
        refuse = true;
        const error = await assertRejects(() => writeIn(first, 1));
        assertStringIncludes(
          String((error as Error).message),
          "could not be stored through the datastore extension",
        );
        refuse = false;
        await writeIn(first, 1);
        assertEquals(await restoredCommits(second), 3);
      }, { providerReplica: true });
    }, {
      bridged: true,
      wrapControlPlane: (store) => ({
        ...store,
        get: (key, options) => store.get(key, options),
        list: (prefix) => store.list(prefix),
        putIfAbsent: (key, data) => store.putIfAbsent(key, data),
        delete: (key) => store.delete(key),
        put: (key, data) =>
          refuse && key.startsWith("replica/lineages/")
            ? Promise.reject(new Error("the store is unavailable"))
            : store.put(key, data),
      }),
    });
  },
});

/**
 * a write that syncs while it still holds the datastore and keeps it until the
 * bridge's check has a verdict: a close stops a check still running
 */
async function writeUntilBridgeVerdict(root: string, repoDir: string) {
  await requireInitializedRepo({ repoDir, outputMode: "json" });
  try {
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
    await commitThrough(repoDir, location, 1);
    await flushDatastoreSync();
    const paths = await replicationPathsFor(
      v3CommitsDbPath(location.path, repoDir),
      join(root, "priv"),
    );
    await confirmV3CommandReplicated();
    let verdict: Awaited<ReturnType<typeof readEffectiveReplicaVerification>>;
    await waitFor(
      async () => {
        verdict = await readEffectiveReplicaVerification(paths);
        return verdict?.ok === false;
      },
      "the bridge's check to find the damage",
      { timeoutMs: 30_000 },
    );
    return verdict;
  } finally {
    await closeV3Datastores();
  }
}

for (
  const [damage, found] of [
    ["deleted", "missing chunks in storage"],
    ["corrupted", "missing or damaged in storage"],
  ] as const
) {
  Deno.test({
    name:
      `v3 bucket: a bridged replica chunk ${damage} in the extension's storage is found by the writer's own check, and the lineage restarts so a clone restores every commit (swamp-club#5658)`,
    ignore: SIDECAR_TESTS_IGNORED,
    async fn() {
      await withRoot(async (root, bucket) => {
        const first = join(root, "first");
        await initRepo(first);
        assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
        const second = join(root, "second");
        await cloneRepo(first, second);
        await withSidecar(root, async () => {
          await writeIn(first, 1);
          const storage = bucket.remote.storage!();
          const signal = AbortSignal.timeout(5_000);
          for await (const chunk of storage.list("_replica", signal)) {
            if (damage === "deleted") {
              await storage.delete("_replica", chunk.sha256, signal);
            } else {
              await storage.put(
                "_replica",
                chunk.sha256,
                new TextEncoder().encode("not these bytes"),
                signal,
              );
            }
            break;
          }
          const verdict = await writeUntilBridgeVerdict(root, first);
          assertEquals(verdict?.ok, false, JSON.stringify(verdict));
          assertStringIncludes(verdict?.error ?? "", found);
          await writeIn(first, 1);
          assertEquals(await restoredCommits(second), 3);
        }, {
          providerReplica: true,
          timings: { verifyIntervalMs: 0, bridgeFullVerifyIntervalMs: 0 },
        });
      }, { bridged: true });
    },
  });
}

Deno.test({
  name:
    "v3 bucket: a first clone's restore and catch-up are named spans, with what they listed, restored and fetched (swamp-club#3803)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await writeIn(first, 2);
        await withCapturedSpans(async (spans) => {
          await withSpan("test.clone", {}, async () => {
            assertEquals(await restoredCommits(second), 2);
          });
          const clone = findSpan(spans, "test.clone");
          const ensure = findSpan(spans, "swamp.datastore.v3.copy.ensure");
          assert(isChildOf(ensure, clone));
          const refresh = findSpan(spans, "swamp.datastore.v3.copy.refresh");
          assert(isChildOf(refresh, ensure));
          assertEquals(refresh.attributes["swamp.datastore.v3.restored"], true);
          assertEquals(
            refresh.attributes["swamp.datastore.v3.exact_txid"],
            true,
          );
          assert(
            isChildOf(
              findSpan(spans, "swamp.datastore.v3.marker.confirm"),
              refresh,
            ),
          );
          const reads = spans.filter((span) =>
            span.name === "swamp.datastore.v3.lineage.read"
          );
          assertEquals(reads.length, 2);
          for (const read of reads) {
            assert(isChildOf(read, refresh));
            assert(
              (read.attributes["swamp.datastore.v3.keys_listed"] as number) > 0,
            );
            assert((read.attributes["swamp.datastore.v3.gets"] as number) > 0);
          }
          const restore = findSpan(spans, "swamp.datastore.v3.restore");
          assert(isChildOf(restore, refresh));
          for (
            const name of [
              "swamp.datastore.v3.litestream.binary",
              "swamp.datastore.v3.restore.attempt",
              "swamp.datastore.v3.restore.integrity_check",
              "swamp.datastore.v3.restore.truncate",
              "swamp.datastore.v3.restore.install",
            ]
          ) {
            assert(isChildOf(findSpan(spans, name), restore), name);
          }
          assertEquals(
            findSpan(spans, "swamp.datastore.v3.restore.attempt")
              .attributes["swamp.datastore.v3.restore_outcome"],
            "ok",
          );
          const install = findSpan(spans, "swamp.datastore.v3.restore.install");
          assertEquals(
            install.attributes["swamp.datastore.v3.install_method"],
            "link",
          );
          assert(
            isChildOf(
              findSpan(spans, "swamp.datastore.v3.restore.compare"),
              install,
            ),
          );
          const catchUps = spans.filter((span) =>
            span.name === "swamp.datastore.v3.readmodel.catchup" &&
            (span.attributes["swamp.datastore.v3.commits"] as number) > 0
          );
          assertEquals(catchUps.length, 1);
          const catchUp = catchUps[0];
          assertEquals(catchUp.attributes["swamp.datastore.v3.commits"], 2);
          assertEquals(
            catchUp.attributes["swamp.datastore.v3.files_written"],
            2,
          );
          assertEquals(
            catchUp.attributes["swamp.datastore.v3.chunks_fetched"],
            2,
          );
          assertEquals(
            catchUp.attributes["swamp.datastore.v3.chunk_bytes"],
            2 * 256 * 1024,
          );
        });
      });
    });
  },
});

Deno.test({
  name:
    "v3 bucket: a put's file access travels through the replicated commit to another checkout (swamp-club#3693)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await writeWithAccess(first, "executable", {
          small: "x.sh",
          large: "x.bin",
        });
        await writeWithAccess(first, "private", {
          small: "p.key",
          large: "p.bin",
        });
        assertEquals(await restoredCommits(second), 4);
      });
      const modeOf = async (name: string) =>
        ((await Deno.stat(swampPath(second, "auto-definitions", name)))
          .mode! & 0o777).toString(8);
      const probe = join(root, "umask-probe");
      await Deno.writeFile(probe, new Uint8Array());
      const created = (await Deno.stat(probe)).mode! & 0o777;
      const executable = (created | ((created & 0o444) >> 2)).toString(8);
      assertEquals(await modeOf("x.sh"), executable);
      assertEquals(await modeOf("x.bin"), executable);
      assertEquals(await modeOf("p.key"), (created & 0o600).toString(8));
      assertEquals(await modeOf("p.bin"), (created & 0o600).toString(8));
    });
  },
});

Deno.test({
  name:
    "v3 bucket: a checkout holding v2 records is refused at its first open, restoring nothing, and joins once they are moved aside (swamp-club#3690)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      const v2Record = swampPath(second, "data", "m", "log", "1", "raw");
      await Deno.mkdir(dirname(v2Record), { recursive: true });
      await Deno.writeTextFile(v2Record, "B-pre-join");
      await withSidecar(root, async () => {
        await writeIn(first, 2);
        const before = await recordsIn(second, "data");
        const leaseRecords = [...bucket.remote.controlPlaneRecords().keys()];
        await assertRejects(
          () => restoredCommits(second),
          V3CheckoutHoldsRecordsError,
        );
        assertEquals(await recordsIn(second, "data"), before);
        assertEquals(await recordsIn(second, "_read_model_v3"), []);
        assertEquals(
          [...bucket.remote.controlPlaneRecords().keys()],
          leaseRecords,
        );
        const { moved } = await movePreV3CheckoutRecords(second);
        assertEquals([...moved], ["data"]);
        assertEquals(await restoredCommits(second), 2);
        assertEquals((await recordsIn(second, "auto-definitions")).length, 2);
        assertEquals(await recordsIn(second, "data"), []);
      });
    });
  },
});

Deno.test({
  name:
    "v3 bucket: a fresh checkout holding what the datastore extension's install wrote joins, commits, and is refused while a v2 record sits beside it (swamp-club#3696)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      // Auto-installing the datastore extension under managedConfig writes
      // the managed lockfile and the pulled sources before the first open.
      const lockfile = swampPath(second, "config", "upstream_extensions.json");
      const pulled = swampPath(
        second,
        "config",
        "pulled-extensions",
        "@swamp",
        "s3-datastore",
        "manifest.yaml",
      );
      await Deno.mkdir(dirname(pulled), { recursive: true });
      await Deno.writeTextFile(lockfile, "{}");
      await Deno.writeTextFile(pulled, "name: '@swamp/s3-datastore'");
      const v2Record = swampPath(second, "data", "m", "log", "1", "raw");
      await Deno.mkdir(dirname(v2Record), { recursive: true });
      await Deno.writeTextFile(v2Record, "B-pre-join");
      await withSidecar(root, async () => {
        await writeIn(first, 2);
        const error = await assertRejects(
          () => restoredCommits(second),
          V3CheckoutHoldsRecordsError,
        );
        assertEquals([...error.recordDirs], ["data"]);
        assertEquals(await recordsIn(second, "_read_model_v3"), []);

        await Deno.remove(swampPath(second, "data"), { recursive: true });
        assertEquals(await restoredCommits(second), 2);
        assertEquals((await recordsIn(second, "auto-definitions")).length, 2);
        await writeIn(second, 1);
        assertEquals(await restoredCommits(first), 3);
        assertEquals(await Deno.readTextFile(lockfile), "{}");
        await Deno.stat(pulled);
      });
    });
  },
});

Deno.test({
  name:
    "v3 bucket: a writer whose lease another checkout took is fenced, and its late commits never reach the published state (swamp-club#3534)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const zombie = join(root, "zombie");
      await initRepo(zombie);
      assertEquals(errorOf(await setupBucket(zombie, bucket)), undefined);
      const taker = join(root, "taker");
      await cloneRepo(zombie, taker);
      const reader = join(root, "reader");
      await cloneRepo(zombie, reader);
      await withSidecar(root, async () => {
        await writeIn(zombie, 1);
        const zombieLocation = await v3DatastoreConfigOf(
          zombie,
          (await resolveDatastoreForRepo(zombie)).datastoreConfig,
        );
        await holdV3Writer(zombieLocation, zombie);
        // The taker clears the zombie's lease, as `datastore lock release
        // --force` does, and writes.
        const takerLocation = await v3DatastoreConfigOf(
          taker,
          (await resolveDatastoreForRepo(taker)).datastoreConfig,
        );
        const lease = v3WriterLockHandle(takerLocation.path);
        const held = await lease.inspect();
        assert(await lease.forceRelease(held!.nonce!));
        await holdV3Writer(takerLocation, taker);
        await commitThrough(taker, takerLocation, 1);
        await commitThrough(zombie, zombieLocation, 2);
        const error = await assertRejects(() => closeV3Datastores());
        assert(
          error instanceof WriterFencedError ||
            error instanceof V3ReplicationError,
          `fenced, not ${error}`,
        );
        assertEquals(await restoredCommits(reader), 2);
        // the zombie's next command restores the published state and drops its
        // late records from its checkout, listing only what the datastore holds
        assertEquals(await restoredCommits(zombie), 2);
        assertEquals(
          await recordsIn(zombie, "auto-definitions"),
          await recordsIn(reader, "auto-definitions"),
        );
      });
    });
  },
});

const HEAD_KEY = /^_control\/lineage\/\d{12}\/head-\d{12}\.json$/;

// setup and teardown writes land hours apart, so only enforced writes are limited
function phasedClock() {
  let phase: "setup" | "enforce" | "after" = "setup";
  let past = -1e15;
  let future = 1e15;
  return {
    enforce: () => phase = "enforce",
    stop: () => phase = "after",
    now: () =>
      phase === "enforce"
        ? Date.now()
        : phase === "setup"
        ? (past += 7_200_000)
        : (future += 7_200_000),
  };
}

async function sustainedWrites(
  provider: "gcs" | "s3",
  durationMs: number,
): Promise<void> {
  const clock = phasedClock();
  await withRoot(async (root, bucket) => {
    const repoDir = join(root, "repo");
    await initRepo(repoDir);
    assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
    const follower = join(root, "follower");
    await cloneRepo(repoDir, follower);
    await withSidecar(root, async () => {
      await writeIn(repoDir, 1);
      await requireInitializedRepo({ repoDir, outputMode: "json" });
      const location = await v3DatastoreConfigOf(
        repoDir,
        (await resolveDatastoreForRepo(repoDir)).datastoreConfig,
      );
      await holdV3Writer(location, repoDir, { retakeLost: true });
      clock.enforce();
      const confirmed: number[] = [];
      const failed: string[] = [];
      const until = Date.now() + durationMs;
      await Promise.all([0, 1, 2].map(async () => {
        while (Date.now() < until) {
          await commitThrough(repoDir, location, 1);
          try {
            await confirmV3Replicated(location.path);
            confirmed.push(1);
          } catch (error) {
            failed.push(String(error));
          }
        }
      }));
      assertEquals(failed, []);
      assert(confirmed.length > 3, `only ${confirmed.length} confirms`);
      await closeV3Datastores();
      const heads = bucket.remote.mutations().filter((m) =>
        HEAD_KEY.test(m.key)
      );
      assert(heads.length > 1, "the head was published more than once");
      // the refusals that switch pacing on are retried; none follow them
      const refused = heads.filter((m) => m.refused);
      const late = refused.filter((m) => m.at - refused[0].at > 3_000);
      assertEquals(late, [], `${refused.length} refused head writes`);
      clock.stop();
      assertEquals(await restoredCommits(follower), 1 + confirmed.length);
    });
  }, { mutationRateLimit: { intervalMs: 1_000, provider, now: clock.now } });
}

const SUSTAINED_WRITE_MS = Number(
  Deno.env.get("SWAMP_TEST_SUSTAINED_WRITE_MS") ?? 6_000,
);

Deno.test({
  name:
    "v3 bucket: sustained concurrent writes stay inside GCS's per-object mutation rate, and every confirm succeeds (swamp-club#4522)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await sustainedWrites("gcs", SUSTAINED_WRITE_MS);
  },
});

Deno.test({
  name:
    "v3 bucket: sustained concurrent writes stay inside S3's per-object request rate, and every confirm succeeds (swamp-club#4522)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await sustainedWrites("s3", SUSTAINED_WRITE_MS);
  },
});

Deno.test({
  name:
    "v3 bucket: a head the bucket keeps refusing fails the confirm with the replication error it always gave, and the refusals are logged (swamp-club#4522)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    const clock = phasedClock();
    const captured: LogRecord[] = [];
    // the confirm is serve's, which logs each retry at info
    logBucketWriteRetriesAt("info");
    try {
      await headRefused(clock, captured);
    } finally {
      logBucketWriteRetriesAt("debug");
    }
  },
});

Deno.test({
  name:
    "v3 bucket: a run of short steps is slowed to GCS's per-object mutation rate, and every step's start is published (swamp-club#6492)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    const steps = 6;
    const clock = phasedClock();
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      const follower = join(root, "follower");
      await cloneRepo(repoDir, follower);
      await withSidecar(root, async () => {
        await writeIn(repoDir, 1);
        const { repoContext } = await requireInitializedRepo({
          repoDir,
          outputMode: "json",
        });
        const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
        const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
        await holdV3Writer(location, repoDir, { retakeLost: true });
        const publisher = await serveRunPublisher(
          repoDir,
          repoContext,
          datastoreConfig,
        );
        assert(publisher !== undefined, "a bucket datastore publishes");
        clock.enforce();
        for (let step = 0; step < steps; step++) {
          await commitThrough(repoDir, location, 1);
          await publisher.published();
        }
        const heads = bucket.remote.mutations().filter((m) =>
          HEAD_KEY.test(m.key)
        );
        const refused = heads.filter((m) => m.refused);
        assert(refused.length > 0, "the bucket refused no head write");
        const late = refused.filter((m) => m.at - refused[0].at > 3_000);
        assertEquals(late, [], `${refused.length} refused head writes`);
        await closeV3Datastores();
        clock.stop();
        assertEquals(await restoredCommits(follower), 1 + steps);
      });
    }, {
      mutationRateLimit: {
        intervalMs: 1_000,
        provider: "gcs",
        now: clock.now,
      },
    });
  },
});

async function headRefused(
  clock: ReturnType<typeof phasedClock>,
  captured: LogRecord[],
): Promise<void> {
  {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      await withSidecar(root, async () => {
        await writeIn(repoDir, 1);
        await requireInitializedRepo({ repoDir, outputMode: "json" });
        const location = await v3DatastoreConfigOf(
          repoDir,
          (await resolveDatastoreForRepo(repoDir)).datastoreConfig,
        );
        await holdV3Writer(location, repoDir, { retakeLost: true });
        clock.enforce();
        await commitThrough(repoDir, location, 1);
        await confirmV3Replicated(location.path);
        await configure({
          sinks: { capture: (record: LogRecord) => captured.push(record) },
          loggers: [
            {
              category: ["datastore", "v3", "bucket"],
              lowestLevel: "info",
              sinks: ["capture"],
            },
            { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
          ],
          reset: true,
        });
        try {
          await commitThrough(repoDir, location, 1);
          const error = await assertRejects(
            () => confirmV3Replicated(location.path),
            V3ReplicationError,
          );
          assertStringIncludes(
            error.message,
            "the replicated state could not be published",
          );
          assertStringIncludes(error.message, "HTTP 429 rateLimitExceeded");
        } finally {
          await reset();
          await initializeLogging({});
        }
        clock.stop();
      });
    }, { mutationRateLimit: { intervalMs: 3_600_000, now: clock.now } });
    const lines = captured.map((r) => [
      r.level,
      r.message.map((p) => String(p)).join(""),
    ]);
    const retries = lines.filter(([level]) => level === "info");
    const failures = lines.filter(([level]) => level === "warning");
    assert(retries.length > 0, "no retry was logged");
    // a round failed by a rate-limited head is tried once more
    assertEquals(failures.length, 2);
    assertStringIncludes(failures[0][1], "bucket_write_rate_limited");
    assertStringIncludes(failures[0][1], "head-");
  }
}

async function freshCheckoutRefusesUnreadableReplica(
  root: string,
  bucket: Bucket,
  hide: () => Promise<void>,
  options: { readonly providerReplica?: boolean } = {},
): Promise<void> {
  const first = join(root, "first");
  await initRepo(first);
  assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
  const second = join(root, "second");
  await cloneRepo(first, second);
  await withSidecar(root, () => writeIn(first, 2), options);
  await hide();
  await withSidecar(root, async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await assertRejects(
        () => restoredCommits(second),
        UserError,
      );
      assertEquals(refused.code, V3_RESTORE_FAILED_CODE);
      assertStringIncludes(
        refused.message,
        "Restoring the v3 datastore copy failed",
      );
    }
  }, options);
}

Deno.test({
  name:
    "v3 bucket: a fresh checkout whose restore fails refuses to read instead of reading an empty datastore (swamp-club#3642)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      await freshCheckoutRefusesUnreadableReplica(
        root,
        bucket,
        () =>
          Deno.rename(
            join(root, "replica", "_litestream"),
            join(root, "replica", "_litestream.hidden"),
          ),
      );
    });
  },
});

/**
 * how Litestream meets a replica listing the storage drops: on S3 it retries
 * until the watch stops the restore; on GCS it fails fast, before the watch
 * lists
 */
const CUT_RESTORES = {
  "retried": {
    script: "exec sleep 600",
    graceMs: 0,
    list: () => new Promise<string[]>(() => {}),
  },
  "failing fast": {
    script: "echo 'cannot calc restore plan' >&2; exit 1",
    // Over before the watch lists: only the listing after the failure
    // finds the replica unreachable.
    graceMs: 60_000,
    list: () =>
      Promise.reject(
        Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      ),
  },
} as const;

for (const [kind, cut] of Object.entries(CUT_RESTORES)) {
  Deno.test({
    name:
      `v3 bucket: a lagging checkout whose replica cannot be listed, its restore ${kind}, fails its read with catch_up_unreachable instead of reading on (swamp-club#3893)`,
    ignore: SIDECAR_TESTS_IGNORED,
    async fn() {
      await withRoot(async (root, bucket) => {
        const first = join(root, "first");
        await initRepo(first);
        assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
        const second = join(root, "second");
        await cloneRepo(first, second);
        await withSidecar(root, async () => {
          await writeIn(first, 2);
          assertEquals(await restoredCommits(second), 2);
          await writeIn(first, 1);
        });
        // Exec, so killing a restore that never ends ends the process
        // holding its stderr.
        const hung = join(root, "cut-litestream");
        await Deno.writeTextFile(hung, `#!/bin/sh\n${cut.script}\n`);
        await Deno.chmod(hung, 0o755);
        setV3ReplicationForTesting({
          privateRoot: join(root, "priv"),
          timings: TEST_TIMINGS,
          resolveBinary: () => Promise.resolve(hung),
        });
        // Bounds the case where nothing watches the restore: a released swamp
        // fails it at this deadline and reads its old copy as it is.
        setV3RestoreDeadlineForTesting(5_000);
        setV3RestoreWatchForTesting({
          timing: { graceMs: cut.graceMs, probeMs: 100, intervalMs: 0 },
          replicaPaths: {
            list: cut.list,
            removePath: () => Promise.reject(new Error("never removes")),
          },
        });
        try {
          await withMockedEnv(
            {
              [V3_REPLICA_ENV]: JSON.stringify({
                type: "file",
                path: join(root, "replica"),
              }),
            },
            async () => {
              const refused = await assertRejects(
                () => restoredCommits(second),
                UserError,
              );
              assertEquals(refused.code, CATCH_UP_UNREACHABLE_CODE);
              const cutOff = await assertRejects(
                () => writeIn(second, 1),
                UserError,
              );
              assertEquals(cutOff.code, V3_STORAGE_UNREACHABLE_CODE);
            },
          );
        } finally {
          setV3RestoreWatchForTesting(undefined);
          setV3RestoreDeadlineForTesting(undefined);
          await closeV3Datastores().catch(() => {});
          setV3ReplicationForTesting(undefined);
        }
      });
    },
  });
}

Deno.test({
  name:
    "v3 bucket: a restore that fails with a UserError keeps its own error, with no listing to call the replica unreachable (swamp-club#4092)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await writeIn(first, 2);
        assertEquals(await restoredCommits(second), 2);
        await writeIn(first, 1);
      });
      setV3ReplicationForTesting({
        privateRoot: join(root, "priv"),
        timings: TEST_TIMINGS,
        resolveBinary: () =>
          Promise.reject(new UserError("the Litestream binary was refused")),
      });
      let listings = 0;
      setV3RestoreWatchForTesting({
        // Over before the watch lists: only a listing after the failure
        // could name the replica unreachable.
        timing: { graceMs: 60_000, probeMs: 100, intervalMs: 0 },
        replicaPaths: {
          list: () => {
            listings++;
            return Promise.reject(
              Object.assign(new Error("socket hang up"), {
                code: "ECONNRESET",
              }),
            );
          },
          removePath: () => Promise.reject(new Error("never removes")),
        },
      });
      try {
        await withMockedEnv(
          {
            [V3_REPLICA_ENV]: JSON.stringify({
              type: "file",
              path: join(root, "replica"),
            }),
          },
          async () => {
            // A reader reads the copy it restored before, as for any
            // restore failure that is not the storage being cut off.
            assertEquals(await restoredCommits(second), 2);
            const refused = await assertRejects(
              () => writeIn(second, 1),
              UserError,
            );
            assertStringIncludes(
              refused.message,
              "the Litestream binary was refused",
            );
            assert(refused.code !== V3_STORAGE_UNREACHABLE_CODE);
          },
        );
        assertEquals(listings, 0);
      } finally {
        setV3RestoreWatchForTesting(undefined);
        await closeV3Datastores().catch(() => {});
        setV3ReplicationForTesting(undefined);
      }
    });
  },
});

const S3_ENDPOINT = Deno.env.get("SWAMP_TEST_LITESTREAM_S3_ENDPOINT");

Deno.test({
  name:
    "v3 bucket: an S3 datastore replicates to its provider's own target: write, clone, restore, take over (opt-in, swamp-club#3534)",
  // Needs the emulator's credentials in the environment Litestream inherits.
  ignore: SIDECAR_TESTS_IGNORED || S3_ENDPOINT === undefined,
  async fn() {
    const prefix = `v3-bucket-${crypto.randomUUID()}`;
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await writeIn(first, 1);
        assertEquals(await restoredCommits(second), 1);
        await writeIn(second, 1);
        assertEquals(await restoredCommits(first), 2);
      }, { providerReplica: true });
      const listing = await fetch(
        `${S3_ENDPOINT}/${
          Deno.env.get("SWAMP_TEST_LITESTREAM_S3_BUCKET") ?? "swamp-test"
        }?list-type=2&prefix=${prefix}/_litestream/`,
      );
      assertStringIncludes(await listing.text(), `${prefix}/_litestream/`);
    }, {
      replicaTarget: {
        type: "s3",
        bucket: Deno.env.get("SWAMP_TEST_LITESTREAM_S3_BUCKET") ?? "swamp-test",
        prefix,
        region: "us-east-1",
        endpoint: S3_ENDPOINT!,
        forcePathStyle: true,
      },
    });
  },
});

Deno.test({
  name:
    "v3 bucket: on S3, a fresh checkout whose restore fails refuses to read (opt-in, swamp-club#3642)",
  ignore: SIDECAR_TESTS_IGNORED || S3_ENDPOINT === undefined,
  async fn() {
    const prefix = `v3-bucket-${crypto.randomUUID()}`;
    const s3Bucket = Deno.env.get("SWAMP_TEST_LITESTREAM_S3_BUCKET") ??
      "swamp-test";
    await withRoot(async (root, bucket) => {
      await freshCheckoutRefusesUnreadableReplica(root, bucket, async () => {
        const listing = await (await fetch(
          `${S3_ENDPOINT}/${s3Bucket}?list-type=2&prefix=${prefix}/_litestream/`,
          { signal: AbortSignal.timeout(10_000) },
        )).text();
        const keys = [...listing.matchAll(/<Key>([^<]+)<\/Key>/g)].map((
          match,
        ) => match[1]);
        assert(keys.length > 0, "the lineage was replicated");
        for (const key of keys) {
          const removed = await fetch(`${S3_ENDPOINT}/${s3Bucket}/${key}`, {
            method: "DELETE",
            signal: AbortSignal.timeout(10_000),
          });
          await removed.body?.cancel();
          assert(removed.ok, `deleting ${key}: ${removed.status}`);
        }
      }, { providerReplica: true });
    }, {
      replicaTarget: {
        type: "s3",
        bucket: s3Bucket,
        prefix,
        region: "us-east-1",
        endpoint: S3_ENDPOINT!,
        forcePathStyle: true,
      },
    });
  },
});

Deno.test({
  name:
    "v3 bucket: two checkouts that spell the S3 endpoint differently replicate one datastore, on one lineage chain (opt-in, swamp-club#3801)",
  ignore: SIDECAR_TESTS_IGNORED || S3_ENDPOINT === undefined,
  async fn() {
    const prefix = `v3-bucket-${crypto.randomUUID()}`;
    const s3Bucket = Deno.env.get("SWAMP_TEST_LITESTREAM_S3_BUCKET") ??
      "swamp-test";
    // The writer reaches the service as configured; the clone through
    // another spelling of the same endpoint.
    const through = (endpoint: string) => ({
      [V3_REPLICA_ENV]: JSON.stringify({
        type: "s3",
        bucket: s3Bucket,
        path: prefix,
        endpoint,
        region: "us-east-1",
        forcePathStyle: true,
      }),
    });
    const direct = through(S3_ENDPOINT!);
    const slashed = through(`${S3_ENDPOINT!.replace(/\/$/, "")}/`);
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await withMockedEnv(direct, () => writeIn(first, 2));
        assertEquals(
          await withMockedEnv(slashed, () => restoredCommits(second)),
          2,
          "the clone sees the writer's datastore",
        );
        await withMockedEnv(slashed, () => writeIn(second, 1));
        assertEquals(
          await withMockedEnv(direct, () => restoredCommits(first)),
          3,
          "the writer sees the clone's write",
        );
      });
    });
  },
});

Deno.test({
  name:
    "v3 bucket: writes keep working across a hostname change, in the CLI and in a long-running process (swamp-club#3801)",
  ignore: SIDECAR_TESTS_IGNORED,
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
      await withSidecar(root, async () => {
        await writeIn(repoDir, 1);
        const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
        const location = await v3DatastoreConfigOf(repoDir, datastoreConfig);
        const paths = await replicationPathsFor(
          v3CommitsDbPath(location.path, repoDir),
          join(root, "priv"),
        );
        // A CLI command after the machine was renamed: the live sidecar
        // recorded the name it had then, on this boot.
        const record = JSON.parse(await Deno.readTextFile(paths.presence));
        const host: string | undefined = record.process?.host;
        const at = host?.indexOf("#") ?? -1;
        await Deno.writeTextFile(
          paths.presence,
          JSON.stringify({
            ...record,
            hostname: "Previous-Name.local",
            ...(host !== undefined
              ? {
                process: {
                  ...record.process,
                  host: "Previous-Name.local" +
                    (at === -1 ? "" : host.slice(at)),
                },
              }
              : {}),
          }),
        );
        await writeIn(repoDir, 1);
        const local = await localProcess();
        setLocalProcessForTesting({
          ...local,
          hostname: () => "Renamed.local",
        });
        try {
          await writeIn(repoDir, 1);
        } finally {
          setLocalProcessForTesting(undefined);
        }
        assertEquals(await restoredCommits(repoDir), 3);
      });
    });
  },
});

const GCS_EMULATOR = Deno.env.get("STORAGE_EMULATOR_HOST");
const GCS_BUCKET = Deno.env.get("SWAMP_TEST_LITESTREAM_GCS_BUCKET");

Deno.test({
  name:
    "v3 bucket: a GCS datastore replicates to its provider's own target through STORAGE_EMULATOR_HOST: write, clone, restore, take over (opt-in, swamp-club#3534)",
  // Litestream reaches fake-gcs-server only through STORAGE_EMULATOR_HOST,
  // which litestreamChildEnv passes to a gcs replica (rendered as type gs).
  ignore: SIDECAR_TESTS_IGNORED || GCS_EMULATOR === undefined ||
    GCS_BUCKET === undefined,
  async fn() {
    const prefix = `v3-bucket-${crypto.randomUUID()}`;
    await withRoot(async (root, bucket) => {
      const first = join(root, "first");
      await initRepo(first);
      assertEquals(errorOf(await setupBucket(first, bucket)), undefined);
      const second = join(root, "second");
      await cloneRepo(first, second);
      await withSidecar(root, async () => {
        await writeIn(first, 1);
        assertEquals(await restoredCommits(second), 1);
        await writeIn(second, 1);
        assertEquals(await restoredCommits(first), 2);
      }, { providerReplica: true });
      const listing = await fetch(
        `${GCS_EMULATOR}/storage/v1/b/${GCS_BUCKET}/o?prefix=${prefix}/_litestream/`,
      );
      assertStringIncludes(await listing.text(), `${prefix}/_litestream/`);
    }, {
      replicaTarget: { type: "gcs", bucket: GCS_BUCKET!, prefix },
    });
  },
});

async function openRecoverEntries(dir: string): Promise<unknown[]> {
  const entries: unknown[] = [];
  await withCapturedSpans(async (spans) => {
    await requireInitializedRepoReadOnly({ repoDir: dir, outputMode: "json" });
    await closeV3Datastores();
    for (const span of spans) {
      if (span.name === "swamp.datastore.v3.readmodel.recover") {
        entries.push(
          span.attributes["swamp.datastore.v3.readmodel.recover.entry"],
        );
      }
    }
  });
  return entries;
}

for (
  const recordedBy of ["this swamp", "a swamp from before repoIds were kept"]
) {
  Deno.test({
    name:
      `v3 bucket: a checkout moved after ${recordedBy} recorded its view keeps it, and rebuilds nothing (swamp-club#4702)`,
    ignore: Deno.build.os === "windows",
    async fn() {
      await withRoot(async (root, bucket) => {
        const repoDir = join(root, "repo");
        await initRepo(repoDir);
        assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
        await openRecoverEntries(repoDir);
        const viewFile = join(readModelStateDir(repoDir), CHECKOUT_VIEW_FILE);
        const recorded = JSON.parse(await Deno.readTextFile(viewFile)).view;
        if (recordedBy !== "this swamp") {
          await Deno.writeTextFile(
            viewFile,
            JSON.stringify({
              view: {
                kind: "solo",
                datastore: recorded.datastore,
                namespace: recorded.namespace,
              },
            }),
          );
        }
        const moved = join(root, "moved");
        await Deno.rename(repoDir, moved);
        const entries = await openRecoverEntries(moved);
        assert(!entries.includes("view_change"), JSON.stringify(entries));
        const after = JSON.parse(
          await Deno.readTextFile(
            join(readModelStateDir(moved), CHECKOUT_VIEW_FILE),
          ),
        ).view;
        assertEquals(after.location, recorded.location);
        assertEquals(after.repoId, recorded.repoId);
      });
    },
  });
}

Deno.test({
  name:
    "v3 bucket: setup leaves the repo's own .swamp/_control to serve's import, and refuses keys in an outside datastore's plane (swamp-club#5574)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      const own = swampPath(repoDir, "_control", "dashboard-sessions", "s1");
      await Deno.mkdir(dirname(own), { recursive: true });
      await Deno.writeTextFile(own, "{}");
      const outside = join(root, "outside");
      const key = join(outside, "_control", "waits", "w1.json");
      await Deno.mkdir(dirname(key), { recursive: true });
      await Deno.writeTextFile(key, "{}");
      assertStringIncludes(
        errorOf(
          await setupBucket(repoDir, bucket, {
            outgoingDatastorePath: outside,
          }),
        ) ?? "",
        "_control holds 1 control-plane keys (waits/w1.json)",
      );
    });
    await withRoot(async (root, bucket) => {
      const repoDir = join(root, "repo");
      await initRepo(repoDir);
      const own = swampPath(repoDir, "_control", "dashboard-sessions", "s1");
      await Deno.mkdir(dirname(own), { recursive: true });
      await Deno.writeTextFile(own, "{}");
      assertEquals(errorOf(await setupBucket(repoDir, bucket)), undefined);
    });
  },
});

Deno.test("v3 bucket: opening a datastore whose extension cannot host v3 refuses before anything is written to it, naming what v3 needs (swamp-club#5658)", async () => {
  // no sidecar runs here, so the system temp directory serves on every OS
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-v3-unhosted-" }),
  );
  // a control plane and a lease, but no storage(): not a v3 host
  const remote = createInMemoryRemote({ controlPlane: true });
  const type = registerTestDatastoreType(remote, { datastoreWideLease: true });
  try {
    const repoDir = join(root, "repo");
    await initRepo(repoDir);
    await assertRejects(
      () =>
        v3DatastoreConfigOf(repoDir, {
          type: type.typeName,
          config: {},
          format: 3,
        } as CustomDatastoreConfig),
      V3HostingUnsupportedError,
      "storage()",
    );
    assertEquals(
      [...remote.controlPlaneRecords().keys()].filter((key) =>
        key.includes("replica/")
      ),
      [],
      "no replica identity was written",
    );
  } finally {
    resetV3BucketBindingsForTesting();
    type.dispose();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test({
  name:
    "v3 bucket: with no --format, a bridged extension gets v3 for a repository with no data, v2 with the migrate-v3 warning for one with data, and v2 when it holds v2 data (swamp-club#5652)",
  ignore: SIDECAR_TESTS_IGNORED,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const cases: [
      string,
      Parameters<typeof createBucket>[0],
      ((repoDir: string) => Promise<void>) | undefined,
      2 | 3,
      string | undefined,
    ][] = [
      ["no data", { bridged: true }, undefined, 3, undefined],
      [
        "records in the repo",
        { bridged: true },
        async (repoDir) => {
          const record = swampPath(repoDir, "data", "some", "record.yaml");
          await Deno.mkdir(dirname(record), { recursive: true });
          await Deno.writeTextFile(record, "x: 1\n");
        },
        2,
        "swamp datastore migrate-v3",
      ],
      [
        "v2 data in the extension",
        { bridged: true, holdsV2Data: () => Promise.resolve(true) },
        undefined,
        2,
        undefined,
      ],
    ];
    for (const [name, options, seed, format, warning] of cases) {
      // a v2 setup pushes the repo's records, so withRoot's no-v2-sync check
      // does not apply
      const root = await Deno.realPath(
        await Deno.makeTempDir({ dir: "/tmp", prefix: "swamp-v3-default-" }),
      );
      const bucket = createBucket(options);
      try {
        const repoDir = join(root, "repo");
        await initRepo(repoDir);
        await seed?.(repoDir);
        const events = await setupBucket(repoDir, bucket, {
          format: undefined,
          defaultV3: true,
        });
        const last = events.at(-1);
        assertEquals(
          last?.kind,
          "completed",
          `${name}: ${JSON.stringify(last)}`,
        );
        assertEquals(
          last?.kind === "completed" ? last.data.format ?? 2 : undefined,
          format,
          name,
        );
        const warnings = events
          .filter((e) => e.kind === "warning")
          .map((e) => e.kind === "warning" ? e.data.message : "");
        if (warning === undefined) {
          assertEquals(
            warnings.filter((w) => w.includes("migrate-v3")),
            [],
            name,
          );
        } else {
          assert(
            warnings.some((w) => w.includes(warning)),
            `${name}: ${warnings}`,
          );
        }
        const marker = await bucket.remote.datastoreControlPlaneStore!().get(
          "datastore-format",
          { signal: AbortSignal.timeout(5_000) },
        );
        assertEquals(marker !== null, format === 3, `${name}: v3 marker`);
      } finally {
        await closeV3Datastores().catch(() => {});
        resetV3BucketBindingsForTesting();
        bucket.dispose();
        await Deno.remove(root, { recursive: true }).catch(() => {});
      }
    }
  },
});

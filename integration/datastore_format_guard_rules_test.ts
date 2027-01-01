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
import { fromFileUrl, join } from "@std/path";
import {
  assertPinnedSet,
  countedKeys,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  topLevelOwners,
} from "./arch_fitness_helpers.ts";

const ROOT = join(fromFileUrl(import.meta.url), "..", "..");
const SRC_DIR = join(ROOT, "src");

const DATASTORE_OPEN =
  /\.createSyncService(\?\.)?\s*\(|\.createLock\s*\(|\bcreateDatastoreLock\s*\(|\bcreateServerTokenLock\s*\(|\bresolveCustomProvider\s*\(|\.datastoreControlPlaneStore(\?\.)?\s*\(|\bopenV3Datastore\s*\(|\bv3DatastoreFor\s*\(|\bacquireV3WriterLock\s*\(|\bv3WriterLockHandle\s*\(|\bv3WriterLeaseHolder\s*\(/;

const DECLARATION = /^\s*(export\s+)?(async\s+)?function\b/;

const GUARD_CALL =
  /\bensureSupportedDatastoreFormat\s*\(|\bassertDatastoreFormat\s*\(/;

function opens(line: string): boolean {
  return !isCommentLine(line) && !DECLARATION.test(line) &&
    DATASTORE_OPEN.test(line);
}

Deno.test("opens: matches calls, not comments or declarations", () => {
  assertEquals(
    opens("  const s = provider.createSyncService?.(repo, c);"),
    true,
  );
  assertEquals(opens("    .createSyncService(repoDir, cachePath)"), true);
  assertEquals(
    opens("  const lock = await createDatastoreLock(config);"),
    true,
  );
  assertEquals(
    opens("    store = provider.datastoreControlPlaneStore();"),
    true,
  );
  assertEquals(opens("  // provider.createLock(path)"), false);
  assertEquals(
    opens("export async function createDatastoreLock(config: C) {"),
    false,
  );
});

async function openingOwners(): Promise<string[]> {
  const keys: string[] = [];
  for await (const filePath of productionSourceFiles(SRC_DIR)) {
    const lines = (await Deno.readTextFile(filePath)).split("\n");
    const owners = topLevelOwners(lines);
    lines.forEach((line, i) => {
      if (opens(line)) keys.push(`${repoRelative(filePath)}:${owners[i]}`);
    });
  }
  return countedKeys(keys);
}

/**
 * each owner that opens a datastore must run behind the format guard, so it
 * checks before its caller can lock, pull or write; entries are pinned so a new
 * call site must be classified
 */
const GUARDED_PINNED = [
  "src/cli/last_evaluated_trust.ts:realDeps",
  "src/cli/commands/datastore_catalog_pull.ts:datastoreCatalogPullCommand",
  "src/cli/commands/datastore_gc.ts:datastoreGcCommand",
  // the config comes from requireInitializedRepoReadOnly, format-checked
  "src/cli/commands/datastore_log.ts:datastoreLogCommand",
  // a revert lists the restored copy of a v3 target the seed formatted itself
  "src/infrastructure/datastore_v3/migration/v3_bucket_seed.ts:inspectPublishedV3",
  // serve's own datastore, format-checked when serve started
  "src/serve/handlers/admin_handlers.ts:handleDatastoreLog",
  // through serve it reads the checkout's copy, resolved and format-checked by
  // resolveDatastoreForRepo
  "src/cli/commands/datastore_status.ts:datastoreStatusCommand (x2)",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:anotherProcessWritesCheckout",
  "src/infrastructure/datastore_v3/datastore_writer_lease_store.ts:datastoreWriterLeaseStore",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:v3DatastoreConfigOf",
  "src/infrastructure/datastore_v3/v3_bucket_setup.ts:holdsV2RootData",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:takeV3WriterHold (x5)",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:holdV3Writer",
  // reached only through holdV3Writer, whose callers ran the format guard
  "src/infrastructure/datastore_v3/v3_repo_context.ts:takeCommitSection (x3)",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:outboxClean",
  // teardown of a writer that holdV3Writer let in
  "src/infrastructure/datastore_v3/v3_repo_context.ts:takeTeardownSections",
  "src/infrastructure/datastore_v3/serve_upstream_binding.ts:resetCopyForCaller",
  "src/infrastructure/datastore_v3/checkout_view.ts:leaseUnlessAligned",
  "src/infrastructure/datastore_v3/serve_catch_up.ts:ServeCatchUp",
  // runs only on a handle the command opened behind the guard
  "src/infrastructure/datastore_v3/serve_compaction_follow.ts:ServeCompactionFollower",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:ensureV3CopyCurrentNow",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:ensureV3BaseFilesOwnerIndexAt",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:startV3ReplicationUpkeep",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:recoverAndMarkTraced",
  // on the handle its read-only command already opened past the guard
  "src/infrastructure/datastore_v3/v3_repo_context.ts:landFinishedWhileReading",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:landFinishedOnReplica",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:refuseUnlessOwner",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:v3ClaimCommitLog",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:followV3Datastore",
  "src/infrastructure/datastore_v3/interrupted_writer_recovery.ts:lockHeldByLiveProcess",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:v3DatastoreFor",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:v3CommitFeedSource",
  "src/infrastructure/datastore_v3/serve_feed.ts:applyV3LeaderChanges",
  "src/infrastructure/datastore_v3/serve_feed.ts:v3FollowerCopyCursor",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:v3RepositoryFactoryConfig (x2)",
  "src/infrastructure/datastore_v3/v3_repo_context.ts:v3RetentionHistory",
  // datastore compact --history, after requireInitializedRepo's guard
  "src/infrastructure/datastore_v3/v3_repo_context.ts:compactV3HistoryNow",
  // the bucket migration's freeze: its caller resolved the v2 datastore behind
  // the guard, and the freeze's own marker refuses v2 clients
  "src/infrastructure/datastore_v3/migration/bucket_freeze.ts:refuseHeldModelLocks",
  // whether a bridged datastore's lock can be kept; the freeze opens it next
  "src/infrastructure/datastore_v3/migration/bucket_freeze.ts:refuseExtension",
  "src/infrastructure/datastore_v3/migration/bucket_freeze.ts:takeLock",
  // frees only the v2 locks a switch recorded under its own nonces
  "src/infrastructure/datastore_v3/migration/bucket_switch.ts:releaseRecorded",
  // reads only the format marker, inside a push the caller already guarded
  "src/infrastructure/persistence/v2_push_format_guard.ts:guardV2Pushes (x2)",
  "src/infrastructure/datastore_v3/v3_config_adoption.ts:planV3ConfigAdoption",
  "src/serve/handlers/admin_handlers.ts:handleDatastoreStatus",
  // catches up the handle serve opened past the guard
  "src/serve/handlers/admin_handlers.ts:handleDoctorDatastores (x2)",
  // reads the names; doctor opens the datastore past the guard first
  "src/infrastructure/datastore_v3/definition_name_inspection.ts:inspectBehaviorNames",
  // reads the lease holder of a config from resolveDatastoreForRepo; it takes no lock
  "src/cli/local_serve_deps.ts:datastoreLease",
  "src/cli/commands/datastore_lock.ts:datastoreLockReleaseCommand (x2)",
  "src/cli/commands/datastore_lock.ts:datastoreLockStatusCommand (x4)",
  "src/cli/commands/datastore_namespace.ts:buildMigrateDeps",
  "src/cli/commands/datastore_sync.ts:datastoreSyncCommand",
  "src/cli/commands/doctor_datastores.ts:createDoctorDatastoresDeps (x2)",
  "src/cli/commands/doctor_datastores.ts:createRepairDeps",
  "src/cli/commands/doctor_datastores.ts:createUnpushedRepairSetup",
  // builds a sync service to scan the remote index, and reads the format marker
  // before writing; writes go through requireInitializedRepoUnlocked
  "src/cli/commands/doctor_datastores.ts:createV2IndexDamageRepairDeps (x2)",
  "src/cli/commands/serve.ts:serveCommand (x10)",
  // serve and the token commands pass a config from resolveDatastoreForRepo or
  // requireInitializedRepoUnlocked; it only reads the root's control plane
  "src/cli/root_control_plane_store.ts:openRootControlPlaneStore",
  // its config comes from resolveDatastoreForRepo; it reads capabilities and
  // never locks, pulls or pushes
  "src/cli/commands/serve_fingerprint.ts:fingerprintDatastoreFacts",
  "src/cli/retention_teardown.ts:runRetentionAtCommandEnd",
  // its config comes from requireInitializedRepoReadOnly; it reads files and
  // never locks, pulls or pushes
  "src/cli/workspace_promote_run.ts:requireReachableDatastore (x2)",
  "src/cli/managed_config_sync.ts:coordinatedGlobalLock",
  "src/cli/repo_context.ts:acquireModelLocks (x5)",
  "src/cli/repo_context.ts:pullModelsUnlocked (x3)",
  "src/cli/repo_context.ts:createModelLock (x2)",
  "src/cli/repo_context.ts:createWorkflowRunLock (x2)",
  // calls ensureSupportedDatastoreFormat before the global lock it inspects
  "src/cli/repo_context.ts:tryAcquireModelLock",
  "src/cli/repo_context.ts:flushSinglePhasePush",
  "src/cli/repo_context.ts:flushTwoPhasePush",
  "src/cli/repo_context.ts:requireInitializedRepo (x3)",
  "src/cli/repo_context.ts:requireInitializedRepoReadOnly (x2)",
  "src/cli/repo_context.ts:requireInitializedRepoUnlocked (x2)",
  "src/domain/extensions/datastore_kind_adapter.ts:wrapExtensionProvider",
  "src/infrastructure/persistence/datastore_format_marker_reader.ts:readDatastoreFormatMarker (x3)",
  "src/infrastructure/persistence/datastore_global_lock.ts:createDatastoreLock (x2)",
  "src/infrastructure/persistence/datastore_global_lock.ts:datastoreGlobalLock",
  "src/infrastructure/persistence/server_token_lock.ts:createServerTokenLock (x2)",
  "src/infrastructure/persistence/server_token_lock.ts:withServerTokenLock",
  "src/libswamp/datastores/migrate_index.ts:createMigrateIndexDeps",
  "src/libswamp/datastores/lock.ts:scanCustomModelLocks",
  "src/libswamp/datastores/setup.ts:datastoreSetupExtension (x2)",
  "src/libswamp/datastores/sync.ts:createDatastoreSyncDeps",
  // reads the current datastore's plane, which setup has already checked is v2;
  // and locks the empty repo-local v3 log setup moves off, whose marker it read
  "src/libswamp/datastores/setup.ts:createDatastoreSetupDeps (x2)",
  // reads the target's marker first and goes on only for an empty prefix,
  // which it then marks format 3, or a prefix its own seed id marked
  "src/infrastructure/datastore_v3/migration/v3_bucket_seed.ts:seedV3BucketDatastore (x2)",
  // takes no lock and writes no datastore state; every read it makes runs the
  // strict format read first, and the freeze checks the marker before it writes
  "src/cli/commands/datastore_migrate_v3.ts:bucketContext (x3)",
  // an extension's place, for the scan; migrate-v3 resolved this config already
  "src/cli/migrate_v3_process_scope.ts:keysOf",
  // resolves the v3 target's provider for the seed and switch, which the
  // freeze guards; it opens nothing of its own
  "src/cli/commands/datastore_migrate_v3.ts:migrateCommand (x3)",
  // only inspects the lock a live freeze would hold; writes no more than the
  // marker its own run replaced or wrote
  "src/infrastructure/datastore_v3/migration/migration_runner.ts:revertBucketRun",
];

Deno.test("every production path that opens a datastore is behind the format guard", async () => {
  assertPinnedSet(
    await openingOwners(),
    GUARDED_PINNED,
    "datastore sync-service and lock call sites",
    "A new path that builds a datastore's sync service or takes its lock " +
      "must check the datastore's format first (swamp-club#3189): get the " +
      "config from resolveDatastoreForRepo or a requireInitializedRepo* " +
      "helper, or call ensureSupportedDatastoreFormat before the first " +
      "lock, pull, push or write. Then add the owner here with the reason.",
  );
});

const GUARD_CALLERS = [
  ["src/cli/repo_context.ts", "resolveDatastoreForRepo"],
  ["src/cli/repo_context.ts", "acquireModelLocks"],
  ["src/cli/repo_context.ts", "pullModelsUnlocked"],
  ["src/cli/commands/serve.ts", "serveCommand"],
  ["src/libswamp/datastores/setup.ts", "datastoreSetupFilesystem"],
  ["src/libswamp/datastores/setup.ts", "datastoreSetupExtension"],
  ["src/libswamp/datastores/setup.ts", "createDatastoreSetupDeps"],
] as const;

Deno.test("the guard is called where datastores are first opened", async () => {
  for (const [file, owner] of GUARD_CALLERS) {
    const lines = (await Deno.readTextFile(join(ROOT, file))).split("\n");
    const owners = topLevelOwners(lines);
    const calls = lines.some((line, i) =>
      owners[i] === owner && !isCommentLine(line) && GUARD_CALL.test(line)
    );
    assertEquals(calls, true, `${file}:${owner} must call the format guard`);
  }
});

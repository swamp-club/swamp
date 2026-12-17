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

import { isCarriedControlKey } from "../../../domain/datastore/control_plane_carry.ts";
import { FileSystemControlPlaneStore } from "../../persistence/fs_control_plane_store.ts";
import { swampPath } from "../../persistence/paths.ts";
import { basename, dirname, join, resolve, SEPARATOR } from "@std/path";
import { planFloorCarry, refuseDroppedFloors } from "./version_floors.ts";
import { exists } from "@std/fs";
import { markErrorPaths, UserError } from "../../../domain/errors.ts";
import { DEFAULT_DATASTORE_SUBDIRS } from "../../../domain/datastore/datastore_config.ts";
import { PartitionKey } from "../../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../../domain/datastore_v3/record_key.ts";
import {
  CONTROL_PLANE_DIR,
  V2Manifest,
  type V2ManifestCounts,
  type V2ManifestEntry,
} from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { RepoPath } from "../../../domain/repo/repo_path.ts";
import {
  parseLatestMarker,
  parseV2DataPath,
} from "../../../domain/datastore/v2_index_damage.ts";
import { readLocalMarker } from "../../persistence/v2_index_damage_scan.ts";
import { RepoMarkerRepository } from "../../persistence/repo_marker_repository.ts";
import { writeDatastoreFormatMarker } from "../../persistence/datastore_format_marker_writer.ts";
import {
  DATASTORE_FORMAT_MARKER_FILE,
  DATASTORE_FORMAT_MARKER_KEY,
  V3_DATASTORE_FORMAT,
} from "../../../domain/datastore/datastore_format.ts";
import { SqliteCommitStore } from "../sqlite_commit_store.ts";
import { v3SharedCommitsDbPath } from "../v3_datastore.ts";
import { readModelStateDir } from "../record_path_guard.ts";
import {
  type FollowedLink,
  type V2FingerprintTrust,
  walkV2Datastore,
} from "./v2_filesystem_source.ts";
import {
  applyEmptySetAside,
  type EmptySetAsideRecord,
  planEmptySetAside,
  recordEmptySetAside,
  restoreEmptySetAside,
} from "./empty_set_aside.ts";
import { readManifestFile, writeManifestFile } from "./manifest_file.ts";
import { freeBytesAt, SPACE_FACTOR } from "./disk_space.ts";
import {
  V3_BUCKET_NAMESPACED_PREFIX,
  V3_BUCKET_SOLO_SEGMENT,
} from "../v3_datastore_binding.ts";
import { sha256Hex } from "../../persistence/config_staging.ts";
import { syncDirectoryStrict } from "../../persistence/sync_directory.ts";
import { controlPlaneKeysOf, verifyMigration } from "./migration_verify.ts";
import {
  type CommitLogEntry,
  commitLogEntryOf,
} from "../../../domain/datastore_v3/commit_log_entry.ts";
import type { MigrationMismatch } from "../../../domain/datastore_v3/migration/migration_verifier.ts";
import { ChunkStore } from "../../../domain/datastore_v3/chunk_store.ts";
import { FileSystemStorage } from "../../persistence/fs_datastore_storage.ts";
import {
  buildV3Target,
  extendV3Target,
  stagedCommitsDbPath,
  type V3BuildCarry,
} from "./v3_target_builder.ts";
import { createHash } from "node:crypto";
import { VERSION } from "../../runtime/build_info.ts";
import { getSwampLogger } from "../../logging/logger.ts";
import {
  V2_DAMAGE_FILE,
  type V2DamageReport,
  v2DamageReport,
} from "./v2_damage_report.ts";
import {
  readV2BucketTree,
  type V2BucketFreezePoint,
  type V2BucketReadReport,
} from "./v2_bucket_reader.ts";
import {
  type BucketFreeze,
  type BucketFreezeDeps,
  type FreezeControlPlane,
  GLOBAL_LOCK_KEY,
  holdBucketFreeze,
  restoreMarker,
} from "./bucket_freeze.ts";
import type { DatastoreSyncService } from "../../../domain/datastore/datastore_sync_service.ts";
import type {
  DatastoreProvider,
  MigrationLocator,
} from "../../../domain/datastore/datastore_provider.ts";
import { V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION } from "../../../domain/datastore/v3_hosting.ts";
import {
  type BucketSwitchRecord,
  type BucketSwitchRevertContext,
  type BucketSwitchState,
  isBucketSwitchState,
  revertSwitchedBucketRunFor,
} from "./bucket_switch.ts";
import { CalVer } from "../../../domain/models/calver.ts";
import {
  describeProcesses,
  FreezeRefusedError,
  heldModelLocks,
  heldV2Locks,
  holdV2GlobalLock,
  scanForOtherSwampProcesses,
} from "./v2_freeze.ts";

const logger = getSwampLogger(["datastore", "v3", "migrate"]);

export const MIGRATION_RUNS_DIR = "migrate-v3";
export const REHEARSAL_MANIFEST = "rehearsal.jsonl";
export const FREEZE_MANIFEST = "freeze.jsonl";

const V3_SOLO_CONTROL = [V3_BUCKET_NAMESPACED_PREFIX, V3_BUCKET_SOLO_SEGMENT];

/** v2 records that live in the checkout's own .swamp move aside for v3's */
export type V2Layout = "checkout" | "external" | "bucket";

export interface MigrationSetup {
  readonly repoDir: string;
  readonly v2Root: string;
  readonly layout: V2Layout;
  readonly targetPath: string;
  readonly runId: string;
  /** v2's catalog; a bucket's tree is read with an empty one of its own */
  readonly catalogPath?: string;
  readonly source?: BucketSource;
  /** a full read's paths the bucket lost whose file the checkout's cache holds */
  readonly cacheHeldLost?: readonly string[];
  /** the version each such latest marker's cache copy names, by its path */
  readonly cacheHeldMarkers?: Readonly<Record<string, number>>;
}

/** what identifies a bucket source across commands; never credentials */
export interface BucketSourceIdentity {
  readonly datastoreType: string;
  readonly namespace?: string;
  readonly datastorePath: string;
  /** which bucket; a bucket extension's datastorePath is the checkout's, so it can't tell two apart */
  readonly locator?: BucketLocator;
  /** where any extension's datastore is, from its provider; compared before locator */
  readonly place?: MigrationLocator;
}

/** where a bucket is, from its provider config; never a credential */
export interface BucketLocator {
  readonly bucket: string;
  readonly prefix?: string;
  readonly endpoint?: string;
  readonly region?: string;
}

/** an allow-list: any other config field may be a secret */
export function bucketLocatorOf(
  config: Readonly<Record<string, unknown>>,
): BucketLocator | undefined {
  const text = (key: string) => {
    const value = config[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const bucket = text("bucket");
  if (bucket === undefined) return undefined;
  const prefix = text("prefix");
  const endpoint = text("endpoint");
  const region = text("region");
  return {
    bucket,
    ...(prefix !== undefined ? { prefix } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(region !== undefined ? { region } : {}),
  };
}

export interface BucketSource {
  readonly kind: "bucket";
  readonly identity: BucketSourceIdentity;
  /** the read the tree came from, so a later re-read can match it */
  readonly read: "cache" | "full-read";
  readonly cacheRoot?: string;
}

export type BucketRunState = "freezing" | "built" | BucketSwitchState;

export interface BucketRunRecord {
  /** written before the migration marker, so a crash can be reverted */
  nonce: string;
  /** the marker the freeze replaces, base64, or null for none; revert puts it back */
  readonly priorMarkerBase64: string | null;
  readonly freezePointFile: string;
  readReport?: V2BucketReadReport;
  /** the seed, switch and finish, each recorded before its change */
  seedAndSwitch?: BucketSwitchRecord;
}

export type MigrationState =
  /** a rehearse in progress, or one that ended before it passed or was recorded as refused */
  | "rehearsing"
  /** the rehearsal's build or verification refused */
  | "refused"
  | "rehearsed"
  | "setting_aside"
  | "switching"
  | "switched"
  | "reverted"
  | BucketRunState;

/** a cut-over step a test stops after, as if the process died there */
export type CutoverStep =
  | "set_aside"
  | "installed"
  | "moved"
  | "switched"
  | "marked";

export interface MovedPath {
  readonly from: string;
  readonly to: string;
}

export interface MigrationRunRecord {
  readonly v: 1;
  readonly runId: string;
  state: MigrationState;
  readonly v2Root: string;
  readonly layout: V2Layout;
  readonly targetPath: string;
  readonly stagingDir: string;
  rehearsal?: { readonly takenAtMs: number; readonly at: string };
  cutover?: {
    readonly at: string;
    readonly freezeMs: number;
    /** the target's last commit at the switch: later commits are v3's own */
    readonly cursor: number;
    readonly previousDatastore: unknown;
    readonly moved: readonly MovedPath[];
  };
  /** written before the first change, so a cut-over that died is recoverable */
  switching?: {
    readonly at: string;
    readonly previousDatastore: unknown;
    /** the built log's last commit; what lands after it was written on v3 */
    readonly cursor?: number;
  };
  /** v2's empty files moved aside under the freeze, recorded before the first move */
  setAside?: EmptySetAsideRecord;
  reverted?: { readonly at: string };
  source?: BucketSource;
  bucket?: BucketRunRecord;
}

/** the verifier, given by the caller; a mismatch list empty means equal */
export type MigrationVerify = (input: {
  readonly repoDir: string;
  /** a rehearsal also materialises the built log and compares the trees */
  readonly materialise: boolean;
  readonly manifest: V2Manifest;
  readonly v2Root: string;
  readonly commitsDbPath: string;
  readonly stagingDir: string;
  readonly signal: AbortSignal;
  readonly catalogPath?: string;
  readonly cacheHeldLost?: readonly string[];
  readonly cacheHeldMarkers?: Readonly<Record<string, number>>;
}) => Promise<{
  readonly ok: boolean;
  readonly mismatches: readonly string[];
  /** the same mismatches, structured, for mismatches.json and the repair hint */
  readonly findings?: readonly MigrationMismatch[];
  readonly unlisted?: number;
}>;

export class MigrationRefusedError extends UserError {
  constructor(
    message: string,
    readonly details: readonly string[] = [],
    footer?: string,
  ) {
    super(
      (details.length === 0
        ? message
        : `${message}\n  ${details.slice(0, 20).join("\n  ")}${
          details.length > 20 ? `\n  … and ${details.length - 20} more` : ""
        }`) + (footer === undefined ? "" : `\n${footer}`),
    );
    this.name = "MigrationRefusedError";
  }
}

/** a v2 file the migration leaves where it is, and why */
export interface ExcludedPath {
  readonly reason: string;
  readonly path: string;
  readonly detail?: string;
}

function excludedOf(manifest: V2Manifest): ExcludedPath[] {
  return manifest.excluded().map((entry) => ({
    reason: entry.excluded!.reason,
    path: entry.path,
    ...(entry.excluded!.detail ? { detail: entry.excluded!.detail } : {}),
  }));
}

export interface RehearsalReport {
  readonly runId: string;
  /** floors the cut-over refuses on unless --accept-dropped-floors */
  readonly droppedFloors: readonly string[];
  /** v2 paths whose every file is 0 bytes, which --set-aside-empty moves aside */
  readonly emptySetAside: readonly string[];
  readonly counts: V2ManifestCounts;
  readonly excluded: readonly ExcludedPath[];
  readonly refusals: readonly string[];
  readonly versions: number;
  readonly records: number;
  readonly filesRead: number;
  readonly bytesRead: number;
  readonly walkMs: number;
  readonly buildMs: number;
  readonly verifyMs: number;
  readonly damage: V2DamageReport;
  /** symbolic links followed as v2's reads would, never silently */
  readonly followedLinks: readonly FollowedLink[];
}

export interface CutoverReport {
  readonly runId: string;
  readonly counts: V2ManifestCounts;
  readonly excluded: readonly ExcludedPath[];
  readonly versions: number;
  readonly records: number;
  readonly changedSinceRehearsal: number;
  /** serve's control plane files copied into the target's _control */
  readonly controlPlaneFiles: number;
  readonly freezeMs: number;
  readonly targetPath: string;
  /** the migrated log's last cursor: later commits are v3's own */
  readonly switchCursor: number;
  readonly damage: V2DamageReport;
  readonly followedLinks: readonly FollowedLink[];
  /** how the freeze's walk reused the rehearsal's hashes, and checked them */
  readonly fingerprintTrust?: V2FingerprintTrust;
  readonly build?: {
    readonly mode: "incremental" | "full";
    readonly reason?: string;
  };
}

export interface RevertReport {
  readonly runId: string;
  readonly restored: readonly MovedPath[];
  readonly v3SetAside?: string;
  /** v3 could not be read back, so its commits after the switch were not counted */
  readonly commitsUncounted?: boolean;
  /** commits written on v3 after the switch, which do not come back to v2 */
  readonly commitsAfterSwitch?: number;
  readonly leftInV3?: LeftInV3Summary;
  /** why listing what stays in v3 failed; the revert went ahead without it */
  readonly leftInV3Unlisted?: string;
  /** a cut-over that died is undone, and the run can cut over again */
  readonly finishedCutover: boolean;
}

/** written into the run before a filesystem revert moves anything */
export const LEFT_IN_V3_FILE = "left-in-v3.json";

const LEFT_IN_V3_SHOWN = 20;
const LEFT_IN_V3_PAGE = 1000;
const LEFT_IN_V3_FLUSH_BYTES = 1 << 16;

export interface LeftInV3 {
  readonly runId: string;
  readonly targetPath: string;
  readonly switchCursor: number;
  readonly headCursor: number;
  /** commits after the switch already compacted into the base, so not listed */
  readonly folded: number;
  /** control plane keys written on v3 after the cut-over, by modification time */
  readonly controlPlaneKeys: readonly string[];
  /** the cut-over stopped before recording its time, so no key could be judged */
  readonly controlPlaneUnchecked?: true;
  readonly commits: readonly CommitLogEntry[];
}

export interface LeftInV3Summary {
  readonly file: string;
  readonly commits: number;
  readonly folded: number;
  readonly controlPlaneKeys: number;
  readonly controlPlaneUnchecked?: true;
  /** the first of each */
  readonly firstCommits: readonly CommitLogEntry[];
  readonly firstControlPlaneKeys: readonly string[];
}

async function changedControlPlaneKeys(
  run: MigrationRunRecord,
): Promise<string[] | undefined> {
  // the switching time predates the control plane copy, so it cannot judge
  const switchedAt = run.cutover?.at;
  if (switchedAt === undefined) return undefined;
  const keys: string[] = [];
  for await (
    const key of controlPlaneKeysOf(
      run.targetPath,
      Date.parse(switchedAt),
      new AbortController().signal,
    )
  ) {
    // v3's own records (leader, leases, writer) never go back to a v2 serve
    const carried = isCarriedControlKey(key.path.slice("_control/".length));
    if (key.changedAfterSwitch && carried) keys.push(key.path);
  }
  return keys;
}

/** streamed, since a busy v3 can hold a day of commits after the switch */
async function writeLeftInV3(
  repoDir: string,
  run: MigrationRunRecord,
  store: SqliteCommitStore,
  switchCursor: number,
): Promise<LeftInV3Summary> {
  const history = await store.history();
  const folded = Math.max(0, history.compactedThrough - switchCursor);
  const controlPlane = await changedControlPlaneKeys(run);
  const head: Omit<LeftInV3, "commits"> = {
    runId: run.runId,
    targetPath: run.targetPath,
    switchCursor,
    headCursor: history.headCursor,
    folded,
    controlPlaneKeys: controlPlane ?? [],
    ...(controlPlane === undefined
      ? { controlPlaneUnchecked: true as const }
      : {}),
  };
  const dir = runDirOf(repoDir, run.runId);
  await Deno.mkdir(dir, { recursive: true });
  const tmp = join(dir, `${LEFT_IN_V3_FILE}.${crypto.randomUUID()}.tmp`);
  const file = await Deno.open(tmp, { write: true, createNew: true });
  const encoder = new TextEncoder();
  let pending = "";
  const flush = async () => {
    const bytes = encoder.encode(pending);
    pending = "";
    for (let at = 0; at < bytes.length;) {
      at += await file.write(bytes.subarray(at));
    }
  };
  const firstCommits: CommitLogEntry[] = [];
  let commits = 0;
  try {
    pending = `${JSON.stringify(head).slice(0, -1)},"commits":[`;
    for (let after = Math.max(switchCursor, history.compactedThrough);;) {
      const page = await store.changesSince(after, LEFT_IN_V3_PAGE);
      for (const change of page) {
        const entry = commitLogEntryOf(change);
        pending += `${commits === 0 ? "" : ","}${JSON.stringify(entry)}`;
        if (firstCommits.length < LEFT_IN_V3_SHOWN) firstCommits.push(entry);
        commits++;
        if (pending.length >= LEFT_IN_V3_FLUSH_BYTES) await flush();
      }
      if (page.length < LEFT_IN_V3_PAGE) break;
      after = page[page.length - 1].cursor;
    }
    pending += "]}";
    await flush();
    await file.sync();
  } catch (error) {
    file.close();
    await Deno.remove(tmp).catch(() => {});
    throw error;
  }
  file.close();
  await Deno.rename(tmp, join(dir, LEFT_IN_V3_FILE));
  await syncDirectoryStrict(dir);
  return {
    file: join(dir, LEFT_IN_V3_FILE),
    commits,
    folded,
    controlPlaneKeys: head.controlPlaneKeys.length,
    ...(controlPlane === undefined
      ? { controlPlaneUnchecked: true as const }
      : {}),
    firstCommits,
    firstControlPlaneKeys: head.controlPlaneKeys.slice(0, LEFT_IN_V3_SHOWN),
  };
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** a run id names a directory under .swamp/migrate-v3, never a path */
export function assertRunId(runId: string): void {
  if (!RUN_ID.test(runId) || runId.includes("..")) {
    throw new MigrationRefusedError(
      `The run id must be letters, digits, dots, dashes or underscores, got ${
        JSON.stringify(runId)
      }.`,
    );
  }
}

export function runDirOf(repoDir: string, runId: string): string {
  return join(repoDir, ".swamp", MIGRATION_RUNS_DIR, runId);
}

function stagingDirOf(targetPath: string): string {
  return `${targetPath}.migrate-v3-staging`;
}

function rehearsable(state: MigrationState): boolean {
  return state === "rehearsed" || state === "rehearsing" ||
    state === "refused";
}

function unverifiedRehearsal(
  runId: string,
  state: MigrationState,
): string | undefined {
  if (state === "refused") {
    return `Migration run ${runId}'s last rehearsal was refused; fix what it reported and run rehearse again. Nothing was changed.`;
  }
  if (state === "rehearsing") {
    return `Migration run ${runId}'s last rehearsal did not finish; run rehearse again. Nothing was changed.`;
  }
  return undefined;
}

async function readRun(
  repoDir: string,
  runId: string,
): Promise<MigrationRunRecord | undefined> {
  try {
    return JSON.parse(
      await Deno.readTextFile(join(runDirOf(repoDir, runId), "run.json")),
    ) as MigrationRunRecord;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/**
 * on disk before it returns, file and directory both: a state written ahead of
 * a move must survive a power loss the move survives
 */
async function writeRun(repoDir: string, run: MigrationRunRecord) {
  const dir = runDirOf(repoDir, run.runId);
  await Deno.mkdir(dir, { recursive: true });
  const tmp = join(dir, `run.json.${crypto.randomUUID()}.tmp`);
  const file = await Deno.open(tmp, { write: true, createNew: true });
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(run, null, 2));
    for (let at = 0; at < bytes.length;) {
      at += await file.write(bytes.subarray(at));
    }
    await file.sync();
  } finally {
    file.close();
  }
  await Deno.rename(tmp, join(dir, "run.json"));
  await syncDirectoryStrict(dir);
}

/** persists the run record; the bucket switch, finish and revert write through it */
export function writeMigrationRun(
  repoDir: string,
  run: MigrationRunRecord,
): Promise<void> {
  return writeRun(repoDir, run);
}

async function readManifest(repoDir: string, runId: string, name: string) {
  return await readManifestFile(join(runDirOf(repoDir, runId), name));
}

async function writeManifest(
  repoDir: string,
  runId: string,
  name: string,
  manifest: V2Manifest,
) {
  await writeManifestFile(join(runDirOf(repoDir, runId), name), manifest);
}

/** names a staging copy holds; anything else means the directory is not ours */
const STAGING_NAMES = new Set([
  "_blobs",
  "_control",
  DATASTORE_FORMAT_MARKER_FILE,
]);

/** removed only when it holds nothing a v3 staging copy would not */
async function removeOwnStaging(stagingDir: string): Promise<void> {
  let names: string[];
  try {
    names = (await Array.fromAsync(Deno.readDir(stagingDir))).map((e) =>
      e.name
    );
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  // the commit log, its WAL files and its gate's files beside it
  const log = basename(v3SharedCommitsDbPath(stagingDir));
  const foreign = names.filter((name) =>
    !STAGING_NAMES.has(name) && !name.startsWith(log) &&
    !name.startsWith(`.${log}`)
  );
  if (foreign.length > 0) {
    throw markErrorPaths(
      new MigrationRefusedError(
        `${stagingDir} holds files a migration staging copy never has, so it is not removed. Move it away or choose another target. Nothing was changed.`,
        foreign,
      ),
      [stagingDir],
    );
  }
  await Deno.remove(stagingDir, { recursive: true });
}

async function rebuildStaging(
  stagingDir: string,
  build: () => Promise<void>,
): Promise<void> {
  await removeOwnStaging(stagingDir);
  await build();
}

/** the records of the manifest, compared with what landed, by digest */
async function selfCheck(
  manifest: V2Manifest,
  commitsDbPath: string,
): Promise<string[]> {
  const store = SqliteCommitStore.open(commitsDbPath);
  const mismatches: string[] = [];
  try {
    for (const entry of manifest.moved()) {
      if (entry.moved!.kind === "control_plane") continue;
      const sha = await store.recordSha256(
        "",
        PartitionKey.parse(entry.moved!.partition!),
        RecordKey.create(entry.moved!.key),
      );
      if (sha !== entry.sha256) {
        mismatches.push(
          `${entry.path}: v2 ${entry.sha256}, v3 ${sha ?? "absent"}`,
        );
      }
    }
  } finally {
    await store.close();
  }
  return mismatches;
}

/** a refusal's mismatches up to the verifier's list cap, beyond what its message shows */
export const MISMATCHES_FILE = "mismatches.json";

function mismatchLine(m: MigrationMismatch): string {
  return `${m.check}: ${m.detail}${m.path ? ` ${m.path}` : ""}`;
}

/** the independent verifier: v2 through its own repositories, v3 by its log */
export const defaultMigrationVerify: MigrationVerify = async (input) => {
  const commitStore = SqliteCommitStore.open(input.commitsDbPath);
  const scratchDir = input.materialise
    ? await Deno.makeTempDir({
      dir: dirname(input.stagingDir),
      prefix: ".migrate-v3-verify-",
    })
    : undefined;
  try {
    const verdict = await verifyMigration({
      v2: {
        repoDir: input.repoDir,
        datastoreRoot: input.v2Root,
        namespace: "",
        ...(input.catalogPath !== undefined
          ? { catalogPath: input.catalogPath }
          : {}),
      },
      manifest: input.manifest,
      v3: {
        commitStore,
        chunkStore: new ChunkStore(new FileSystemStorage(input.stagingDir)),
        namespace: "",
        // the control plane is copied into staging before this runs
        controlPlaneRoot: input.stagingDir,
      },
      ...(scratchDir !== undefined ? { materialise: { scratchDir } } : {}),
      signal: input.signal,
      ...(input.cacheHeldLost !== undefined
        ? { cacheHeldLost: new Set(input.cacheHeldLost) }
        : {}),
      ...(input.cacheHeldMarkers !== undefined
        ? { cacheHeldMarkers: new Map(Object.entries(input.cacheHeldMarkers)) }
        : {}),
    });
    return {
      ok: verdict.ok,
      mismatches: verdict.mismatches.map(mismatchLine),
      findings: verdict.mismatches,
      unlisted: verdict.unlisted,
    };
  } finally {
    await commitStore.close();
    if (scratchDir !== undefined) {
      await Deno.remove(scratchDir, { recursive: true }).catch(() => {});
    }
  }
};

async function buildAndVerify(
  setup: MigrationSetup,
  manifest: V2Manifest,
  stagingDir: string,
  verify: MigrationVerify,
  materialise: boolean,
  signal: AbortSignal,
  staging: {
    /** a rehearsal binds its build, so a cut-over can extend it */
    readonly bind?: true;
    /** a cut-over extends the rehearsal's build of this manifest when bound; null when it has none */
    readonly extendFrom?: V2Manifest | null;
  } = {},
) {
  let built: Awaited<ReturnType<typeof buildV3Target>> | undefined;
  let build: { mode: "incremental" | "full"; reason?: string } | undefined;
  const buildStarted = performance.now();
  // read, then gone: any build changes the staging, which then binds nothing
  const bound = await takeStagingBinding(setup);
  if (staging.extendFrom === null) {
    build = {
      mode: "full",
      reason: "the rehearsal left no manifest to extend",
    };
  } else if (staging.extendFrom !== undefined) {
    const reason = await bindingMismatch(
      bound,
      setup,
      stagingDir,
      staging.extendFrom,
    );
    if (reason === undefined) {
      const extended = await extendV3Target({
        v2Root: setup.v2Root,
        stagingDir,
        rehearsal: staging.extendFrom,
        freeze: manifest,
        carry: bound!.carry,
        signal,
      });
      if ("fallback" in extended) {
        build = { mode: "full", reason: extended.fallback };
      } else {
        built = extended;
        build = { mode: "incremental" };
      }
    } else {
      build = { mode: "full", reason };
    }
  }
  if (built === undefined) {
    await rebuildStaging(stagingDir, async () => {
      built = await buildV3Target({
        v2Root: setup.v2Root,
        manifest,
        stagingDir,
        signal,
      });
    });
  }
  // the rehearsal's control plane copy is replaced, never extended
  await Deno.remove(join(stagingDir, CONTROL_PLANE_DIR), { recursive: true })
    .catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  // the checkout's own plane moves too (a bucket keeps token secrets there);
  // a key both hold with other bytes refuses: picking one could break tokens
  const control = await copyControlPlane(
    [
      ...new Set([
        join(setup.v2Root, CONTROL_PLANE_DIR),
        join(setup.repoDir, ".swamp", CONTROL_PLANE_DIR),
      ]),
    ],
    stagingDir,
  );
  const buildMs = performance.now() - buildStarted;
  const verifyStarted = performance.now();
  const mismatches = await selfCheck(manifest, built!.commitsDbPath);
  const findings: MigrationMismatch[] = [];
  let unlisted = 0;
  {
    const verdict = await verify({
      repoDir: setup.repoDir,
      materialise,
      manifest,
      v2Root: setup.v2Root,
      commitsDbPath: built!.commitsDbPath,
      stagingDir,
      signal,
      ...(setup.catalogPath !== undefined
        ? { catalogPath: setup.catalogPath }
        : {}),
      ...(setup.cacheHeldLost !== undefined
        ? { cacheHeldLost: setup.cacheHeldLost }
        : {}),
      ...(setup.cacheHeldMarkers !== undefined
        ? { cacheHeldMarkers: setup.cacheHeldMarkers }
        : {}),
    });
    // a path the manifest already refuses is reported as a refusal: in a
    // rehearsal the verifier's word on it adds nothing, and the cut-over
    // refuses on it before it builds
    const refused = new Set(manifest.refusals().map((e) => e.path));
    if (!verdict.ok) {
      for (const m of verdict.mismatches) {
        const path = m.slice(m.lastIndexOf(" ") + 1);
        if (!refused.has(path)) mismatches.push(m);
      }
      for (const m of verdict.findings ?? []) {
        if (m.path === undefined || !refused.has(m.path)) findings.push(m);
      }
      unlisted = verdict.unlisted ?? 0;
    }
  }
  if (mismatches.length > 0) {
    const listed = new Set(findings.map(mismatchLine));
    const file = join(runDirOf(setup.repoDir, setup.runId), MISMATCHES_FILE);
    let written = true;
    // the refusal is what the operator needs: a failed write of the list must not replace it
    try {
      await writeJsonInRun(setup.repoDir, setup.runId, MISMATCHES_FILE, {
        mismatches: [
          ...mismatches.filter((m) => !listed.has(m)).map((detail) => ({
            detail,
          })),
          ...findings,
        ],
        unlisted,
      });
    } catch (writeError) {
      written = false;
      logger
        .warn`Could not write the mismatch list of migration run ${setup.runId}: ${writeError}`;
    }
    const repairable = findings.some((m) => m.repair === "v2_index_damage");
    const restorable = findings.some((m) => m.repair === "restore_from_cache");
    const where = !written
      ? ""
      : `${
        unlisted > 0
          ? `The first ${mismatches.length} mismatches are listed in`
          : "Every mismatch is listed in"
      } ${file}${
        unlisted > 0 ? `; ${unlisted} more were counted, not listed` : ""
      }.`;
    const hint = repairable
      ? "Some are v2 damage that 'swamp doctor datastores --repair' repairs: preview it, run it with -y while serve is stopped, then rehearse again. Add --salvage to copy each unreadable version whose raw survives aside, with a manifest, before it is removed."
      : "";
    const restore = restorable
      ? "Some are objects the bucket lost that this cache still holds: restore them to the bucket from the cache, then rehearse again ('swamp doctor datastores --repair' keeps these versions)."
      : "";
    const footer = [where, hint, restore].filter((part) => part !== "").join(
      " ",
    );
    throw new MigrationRefusedError(
      `The v3 copy does not match v2 (${mismatches.length} mismatches). Nothing was switched.`,
      mismatches,
      ...(footer === "" ? [] : [footer]),
    );
  }
  await Deno.remove(
    join(runDirOf(setup.repoDir, setup.runId), MISMATCHES_FILE),
  ).catch(() => {});
  if (staging.bind) {
    await writeStagingBinding(setup, stagingDir, manifest, built!.carry);
  }
  return {
    built: built!,
    control,
    buildMs,
    verifyMs: performance.now() - verifyStarted,
    ...(build !== undefined ? { build } : {}),
  };
}

/** what a rehearsal's staged build was made from: all must match to extend it */
interface StagingBinding {
  readonly runId: string;
  readonly source: string;
  readonly swampVersion: string;
  readonly stagingDir: string;
  readonly manifestSha256: string;
  readonly carry: V3BuildCarry;
}

const STAGING_BINDING_FILE = "staging-binding.json";

/** the datastore a run reads: a bucket by its identity, a directory by its real path */
async function sourceOf(setup: MigrationSetup): Promise<string> {
  if (setup.source !== undefined) {
    return `bucket:${JSON.stringify(setup.source.identity)}`;
  }
  return `fs:${await Deno.realPath(setup.v2Root).catch(() => setup.v2Root)}`;
}

function manifestSha256(manifest: V2Manifest): string {
  const hash = createHash("sha256");
  for (const entry of manifest.entries()) hash.update(JSON.stringify(entry));
  return hash.digest("hex");
}

async function writeStagingBinding(
  setup: MigrationSetup,
  stagingDir: string,
  manifest: V2Manifest,
  carry: V3BuildCarry,
): Promise<void> {
  const binding: StagingBinding = {
    runId: setup.runId,
    source: await sourceOf(setup),
    swampVersion: VERSION,
    stagingDir,
    manifestSha256: manifestSha256(manifest),
    carry,
  };
  await writeJsonInRun(
    setup.repoDir,
    setup.runId,
    STAGING_BINDING_FILE,
    binding,
  );
}

async function takeStagingBinding(
  setup: MigrationSetup,
): Promise<StagingBinding | undefined> {
  const path = join(runDirOf(setup.repoDir, setup.runId), STAGING_BINDING_FILE);
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  await Deno.remove(path);
  // a binding that does not parse to its shape binds nothing
  try {
    const binding = JSON.parse(text) as Partial<StagingBinding> | null;
    const carry = binding?.carry;
    const strings = [
      binding?.runId,
      binding?.source,
      binding?.swampVersion,
      binding?.stagingDir,
      binding?.manifestSha256,
      carry?.floors,
    ];
    return strings.every((s) => typeof s === "string") &&
        Array.isArray(carry?.backwardsLatest) && Array.isArray(carry?.overLimit)
      ? binding as StagingBinding
      : undefined;
  } catch {
    return undefined;
  }
}

async function bindingMismatch(
  bound: StagingBinding | undefined,
  setup: MigrationSetup,
  stagingDir: string,
  rehearsal: V2Manifest,
): Promise<string | undefined> {
  if (bound === undefined) return "the rehearsal left no staged copy to extend";
  if (bound.runId !== setup.runId) return "the staged copy is another run's";
  if (bound.source !== await sourceOf(setup)) {
    return "the staged copy was built from another datastore";
  }
  if (bound.swampVersion !== VERSION) {
    return "the staged copy was built by another swamp release";
  }
  if (bound.stagingDir !== stagingDir) {
    return "the staged copy is somewhere else";
  }
  if (!(await exists(stagedCommitsDbPath(stagingDir)))) {
    return "the staged copy is gone";
  }
  if (bound.manifestSha256 !== manifestSha256(rehearsal)) {
    return "the staged copy was not built from this run's rehearsal";
  }
  return undefined;
}

async function assertTargetFree(targetPath: string) {
  try {
    const entries = await Array.fromAsync(Deno.readDir(targetPath));
    if (entries.length > 0) {
      throw new MigrationRefusedError(
        `${targetPath} is not empty: a v3 datastore needs a new, empty directory. Nothing was changed.`,
      );
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/** a copied key is never readable wider than its source, nor than 0600 */
const CONTROL_FILE_MODE_CAP = 0o600;
/** a copied directory is never wider than its source, nor than 0700 */
const CONTROL_DIR_MODE_CAP = 0o700;

/**
 * serve's control plane, copied whole into the target: the target is new, so
 * its token secrets key is the one copied, as v3's own import would claim it
 */
async function copyControlPlane(
  sources: readonly string[],
  stagingDir: string,
): Promise<{ files: number; bytes: number }> {
  const dest = join(stagingDir, CONTROL_PLANE_DIR);
  const written = new Map<string, string>();
  // modes do not apply on Windows, where the target inherits its ACLs
  const keepModes = Deno.build.os !== "windows";
  const moded = new Set<string>();
  // each directory from _control down takes its source's mode, capped
  const modeDirsOf = async (source: string, key: string) => {
    if (!keepModes) return;
    const segments = key.split("/").slice(0, -1);
    for (let depth = 0; depth <= segments.length; depth++) {
      const relative = segments.slice(0, depth);
      const to = join(dest, ...V3_SOLO_CONTROL, ...relative);
      if (moded.has(to)) continue;
      const from = join(source, ...relative);
      const mode = ((await Deno.stat(from)).mode ?? CONTROL_DIR_MODE_CAP) &
        CONTROL_DIR_MODE_CAP;
      await Deno.chmod(to, mode);
      moded.add(to);
    }
  };
  let bytes = 0;
  for (const source of sources) {
    if (!(await exists(source))) continue;
    for await (const file of walkFiles(source)) {
      if (file.endsWith(".tmp")) continue;
      const key = file.slice(source.length + 1).split(SEPARATOR).join("/");
      if (!isCarriedControlKey(key)) continue;
      if ((await Deno.lstat(file)).isSymlink) {
        throw markErrorPaths(
          new MigrationRefusedError(
            `The control plane holds a symbolic link, ${key}; swamp writes none there. Nothing was changed.`,
          ),
          [file],
        );
      }
      const content = await Deno.readFile(file);
      const sha = await sha256Hex(content);
      const prior = written.get(key);
      if (prior !== undefined) {
        if (prior !== sha) {
          throw markErrorPaths(
            new MigrationRefusedError(
              `The control plane key ${key} has different bytes in the datastore and in this checkout (${file}), and swamp can't tell which is current. Move the stale copy aside and migrate again. Nothing was changed.`,
            ),
            [file],
          );
        }
        continue;
      }
      // serve on v3 reads the solo namespace's control plane under ns/_
      const to = join(dest, ...V3_SOLO_CONTROL, key);
      await Deno.mkdir(dirname(to), { recursive: true });
      if (keepModes && !moded.has(dest)) {
        const rootMode = ((await Deno.stat(source)).mode ??
          CONTROL_DIR_MODE_CAP) & CONTROL_DIR_MODE_CAP;
        for (
          const dir of [
            dest,
            join(dest, V3_SOLO_CONTROL[0]),
            join(dest, ...V3_SOLO_CONTROL),
          ]
        ) {
          await Deno.chmod(dir, rootMode);
          moded.add(dir);
        }
      }
      await modeDirsOf(source, key);
      if (keepModes) {
        const mode = ((await Deno.lstat(file)).mode ?? CONTROL_FILE_MODE_CAP) &
          CONTROL_FILE_MODE_CAP;
        await Deno.writeFile(to, content, { createNew: true, mode });
        // a mode given at create is filtered by the umask; this one is not
        await Deno.chmod(to, mode);
      } else {
        await Deno.writeFile(to, content, { createNew: true });
      }
      if (await sha256Hex(await Deno.readFile(to)) !== sha) {
        throw new MigrationRefusedError(
          `The copy of control plane key ${key} does not match its source. Nothing was changed.`,
        );
      }
      written.set(key, sha);
      bytes += content.length;
    }
  }
  return { files: written.size, bytes };
}

/**
 * the v2 datastore listed for the migration; with an external datastore, v2
 * serve keeps its control plane in the checkout, so that is listed too
 */
async function listV2(
  setup: MigrationSetup,
  options: {
    readonly v2Root?: string;
    readonly catalogPath?: string;
    readonly previous?: { manifest: V2Manifest; takenAtMs: number };
    readonly filesystemTypeOf?: (path: string) => Promise<string | undefined>;
    readonly signal: AbortSignal;
  },
) {
  const walk = await walkV2Datastore(options.v2Root ?? setup.v2Root, {
    catalogPath: options.catalogPath ?? setup.catalogPath ??
      join(setup.repoDir, ".swamp", "data", "_catalog.db"),
    directories: DEFAULT_DATASTORE_SUBDIRS,
    ...(options.previous !== undefined ? { previous: options.previous } : {}),
    ...trustDetector(options),
    signal: options.signal,
  });
  if (setup.layout === "checkout" || setup.layout === "bucket") return walk;
  const checkout = await walkV2Datastore(join(setup.repoDir, ".swamp"), {
    directories: [],
    signal: options.signal,
  });
  const own = new Map(walk.manifest.entries().map((e) => [e.path, e]));
  const entries: V2ManifestEntry[] = [...walk.manifest.entries()];
  for (const entry of checkout.manifest.entries()) {
    if (!entry.path.startsWith(`${CONTROL_PLANE_DIR}/`)) continue;
    const same = own.get(entry.path);
    if (same === undefined) {
      entries.push(entry);
    } else if (same.sha256 !== entry.sha256) {
      entries[entries.indexOf(same)] = {
        path: entry.path,
        excluded: {
          reason: "unrecognised",
          detail:
            "differs between the datastore's and the checkout's control plane",
        },
        fingerprint: entry.fingerprint,
      };
    }
  }
  return { ...walk, manifest: V2Manifest.fromEntries(entries) };
}

/**
 * the staging copy is renamed into place, so the target must be an ordinary
 * directory on its parent's filesystem, never a mount point
 */
async function assertTargetBesideStaging(targetPath: string): Promise<void> {
  let target: Deno.FileInfo;
  try {
    target = await Deno.stat(targetPath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  const parent = await Deno.stat(dirname(targetPath));
  if (target.dev !== null && parent.dev !== null && target.dev !== parent.dev) {
    throw markErrorPaths(
      new MigrationRefusedError(
        `${targetPath} is on a different filesystem from its parent (a mount point), so the staging copy built beside it cannot be moved into it. Give a new directory inside it instead. Nothing was changed.`,
      ),
      [targetPath],
    );
  }
}

/** builds and verifies a full v3 copy while v2 keeps serving; takes no v2 lock */
export async function rehearseMigration(
  setup: MigrationSetup,
  options: {
    readonly verify?: MigrationVerify;
    readonly signal: AbortSignal;
    readonly freeBytes?: (path: string) => Promise<number | undefined>;
    /** the filesystem type a walk reads to decide whether to trust stats; tests stand in */
    readonly filesystemTypeOf?: (path: string) => Promise<string | undefined>;
  },
): Promise<RehearsalReport> {
  assertRunId(setup.runId);
  // a died cut-over leaves the checkout part-moved: nothing starts over it
  const stopped = await switchingRunOf(setup.repoDir);
  if (stopped !== undefined) {
    throw new MigrationRefusedError(stoppedPartWay(stopped));
  }
  await assertTargetFree(setup.targetPath);
  await assertTargetBesideStaging(setup.targetPath);
  const prior = await readRun(setup.repoDir, setup.runId);
  if (prior !== undefined && !rehearsable(prior.state)) {
    throw new MigrationRefusedError(
      `Migration run ${setup.runId} is already ${prior.state}; start a new run.`,
    );
  }
  const stagingDir = stagingDirOf(setup.targetPath);
  // a bucket's tree is fetched afresh each read, so no stat of it can match;
  // a rehearse that died may have recorded its walk time beside an older manifest
  const previous = prior?.rehearsal !== undefined &&
      prior.state !== "rehearsing" && setup.layout !== "bucket"
    ? {
      manifest: await readManifest(
        setup.repoDir,
        setup.runId,
        REHEARSAL_MANIFEST,
      ),
      takenAtMs: prior.rehearsal.takenAtMs,
    }
    : undefined;
  const walkStarted = performance.now();
  const walk = await listV2(setup, {
    ...(previous !== undefined ? { previous } : {}),
    ...trustDetector(options),
    signal: options.signal,
  });
  const walkMs = performance.now() - walkStarted;
  // a previous rehearsal's staging copy is rebuilt from scratch, so its space
  // is freed before the check rather than counted against it
  await removeOwnStaging(stagingDir);
  const movedBytes = walk.manifest.moved().reduce(
    (sum, entry) => sum + entry.fingerprint.size,
    0,
  );
  // the copy is built beside the target, on the target's parent's filesystem
  const free = await (options.freeBytes ?? freeBytesAt)(dirname(stagingDir));
  if (free !== undefined && free < movedBytes * SPACE_FACTOR) {
    throw new MigrationRefusedError(
      `The target's disk has ${
        Math.floor(free / 1048576)
      } MB free; the migration needs about ${
        Math.ceil(movedBytes * SPACE_FACTOR / 1048576)
      } MB (${SPACE_FACTOR}× the ${
        Math.ceil(movedBytes / 1048576)
      } MB it moves). Free space and run rehearse again.`,
    );
  }
  const droppedFloors = (await planFloorCarry(setup.v2Root, walk.manifest))
    .dropped.map((floor) =>
      `${floor.type}/${floor.modelId}/${floor.name}: next version above ${floor.highWater}`
    );
  const refusals = walk.manifest.refusals().map((entry) =>
    `${entry.path}: ${entry.excluded!.reason}${
      entry.excluded!.detail ? ` (${entry.excluded!.detail})` : ""
    }`
  );
  const run: MigrationRunRecord = {
    v: 1,
    runId: setup.runId,
    state: "rehearsing",
    v2Root: setup.v2Root,
    layout: setup.layout,
    targetPath: setup.targetPath,
    stagingDir,
    rehearsal: { takenAtMs: walk.takenAtMs, at: new Date().toISOString() },
  };
  await writeRun(setup.repoDir, run);
  // cleared before the build, so a build or verification that refuses leaves no damage report
  await removeFromRun(setup.repoDir, setup.runId, V2_DAMAGE_FILE);
  await writeManifest(
    setup.repoDir,
    setup.runId,
    REHEARSAL_MANIFEST,
    walk.manifest,
  );
  let verified: Awaited<ReturnType<typeof buildAndVerify>>;
  try {
    verified = await buildAndVerify(
      setup,
      walk.manifest,
      stagingDir,
      options.verify ?? defaultMigrationVerify,
      true,
      options.signal,
      { bind: true },
    );
  } catch (error) {
    if (error instanceof MigrationRefusedError) {
      // the refusal is what the operator needs: a failed record write must not replace it
      try {
        await writeRun(setup.repoDir, { ...run, state: "refused" });
      } catch (recordError) {
        logger
          .warn`Could not record migration run ${setup.runId} as refused, so it stays rehearsing: ${recordError}`;
      }
    }
    throw error;
  }
  const { built, buildMs, verifyMs } = verified;
  const damage = v2DamageReport(built);
  await writeJsonInRun(setup.repoDir, setup.runId, V2_DAMAGE_FILE, damage);
  await writeRun(setup.repoDir, { ...run, state: "rehearsed" });
  return {
    runId: setup.runId,
    counts: walk.manifest.counts(),
    excluded: excludedOf(walk.manifest),
    droppedFloors,
    emptySetAside: (() => {
      const plan = planEmptySetAside(walk.manifest);
      return [...plan.versions, ...plan.records];
    })(),
    refusals,
    versions: built.versions,
    records: built.records,
    filesRead: walk.filesRead,
    bytesRead: walk.bytesRead,
    walkMs,
    buildMs,
    verifyMs,
    damage,
    followedLinks: walk.followedLinks,
  };
}

const CHECKOUT_RENAMED_DIRS = [
  "data",
  "definitions-evaluated",
  "workflows-evaluated",
  "auto-definitions",
];
/**
 * run logs and pulled extensions stay in the checkout, so these move record
 * by record
 */
const CHECKOUT_PER_FILE_DIRS = ["config", "outputs", "workflow-runs"];
const STAYS_LOCAL = /\.log$|^config\/pulled-extensions\//;

/** every move the checkout layout makes, derived from the freeze alone */
function plannedMoves(
  swampDir: string,
  asideDir: string,
  freeze: V2Manifest,
): MovedPath[] {
  const planned: MovedPath[] = CHECKOUT_RENAMED_DIRS.map((dir) => ({
    from: join(swampDir, dir),
    to: join(asideDir, dir),
  }));
  for (const entry of freeze.moved()) {
    if (!CHECKOUT_PER_FILE_DIRS.includes(entry.path.split("/")[0])) continue;
    planned.push({
      from: join(swampDir, entry.path),
      to: join(asideDir, entry.path),
    });
  }
  return planned;
}

/** each move is recorded as it lands, so a failure part-way rolls back exactly those */
async function moveCheckoutRecordsAside(
  swampDir: string,
  asideDir: string,
  freeze: V2Manifest,
  moved: MovedPath[],
): Promise<void> {
  await Deno.mkdir(asideDir, { recursive: true });
  for (const { from, to } of plannedMoves(swampDir, asideDir, freeze)) {
    if (!(await exists(from))) continue;
    await Deno.mkdir(dirname(to), { recursive: true });
    await Deno.rename(from, to);
    moved.push({ from, to });
  }
}

async function* walkFiles(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) yield* walkFiles(path);
    else yield path;
  }
}

/** re-runnable: a move already restored is skipped */
async function moveBack(moved: readonly MovedPath[]) {
  for (const { from, to } of [...moved].reverse()) {
    const back = await exists(from);
    if (!(await exists(to))) {
      if (back) continue;
      throw markErrorPaths(
        new Error(`${to} is missing, so ${from} cannot be restored`),
        [to, from],
      );
    }
    if (back) {
      throw markErrorPaths(
        new Error(`${from} exists again; it cannot be restored over`),
        [from],
      );
    }
    await Deno.mkdir(dirname(from), { recursive: true });
    await Deno.rename(to, from);
  }
}

/** a path written where a moved v2 path belongs, set aside so it can return */
async function setAsideCollisions(
  moved: readonly MovedPath[],
  swampDir: string,
  asideDir: string,
): Promise<number> {
  let count = 0;
  for (const { from, to } of moved) {
    if (!(await exists(to)) || !(await exists(from))) continue;
    const relative = from.slice(swampDir.length + 1);
    const dest = join(asideDir, relative);
    await Deno.mkdir(dirname(dest), { recursive: true });
    await Deno.rename(from, dest);
    count++;
  }
  return count;
}

async function switchRepoConfig(repoDir: string, targetPath: string) {
  const repo = new RepoMarkerRepository();
  const path = RepoPath.create(repoDir);
  const marker = await repo.read(path);
  if (marker === null) {
    throw markErrorPaths(
      new UserError(`${repoDir} is not a swamp repository`),
      [repoDir],
    );
  }
  const previous = marker.datastore ?? null;
  const kept = previous !== null && typeof previous === "object"
    ? Object.fromEntries(
      Object.entries(previous).filter(([key]) =>
        ["directories", "exclude", "managedConfig"].includes(key)
      ),
    )
    : {};
  marker.datastore = {
    ...kept,
    type: "filesystem",
    path: targetPath,
    format: V3_DATASTORE_FORMAT,
  } as typeof marker.datastore;
  await repo.write(path, marker);
  return previous;
}

async function restoreRepoConfig(repoDir: string, previous: unknown) {
  const repo = new RepoMarkerRepository();
  const path = RepoPath.create(repoDir);
  const marker = await repo.read(path);
  if (marker === null) {
    throw markErrorPaths(
      new UserError(`${repoDir} is not a swamp repository`),
      [repoDir],
    );
  }
  if (previous === null || previous === undefined) delete marker.datastore;
  else marker.datastore = previous as typeof marker.datastore;
  await repo.write(path, marker);
}

/**
 * under the freeze: re-list, rebuild, verify, switch, then the guard; any
 * failure after the first change rolls back before the lock is released
 */
export async function cutOverMigration(
  setup: MigrationSetup,
  options: {
    readonly verify?: MigrationVerify;
    readonly signal: AbortSignal;
    readonly scan?: typeof scanForOtherSwampProcesses;
    readonly stopAfterForTesting?: CutoverStep;
    /** stands in for a run record that cannot be written once v3 is marked */
    readonly failRecordingSwitchForTesting?: boolean;
    /** cut over though some version floors cannot be carried to v3 */
    readonly acceptDroppedFloors?: boolean;
    /** move v2's files that are all 0 bytes aside under the freeze */
    readonly setAsideEmpty?: boolean;
    /** the filesystem type a walk reads to decide whether to trust stats; tests stand in */
    readonly filesystemTypeOf?: (path: string) => Promise<string | undefined>;
  },
): Promise<CutoverReport> {
  assertRunId(setup.runId);
  if (setup.source?.kind === "bucket") {
    throw new Error(
      "Internal error: a bucket datastore cuts over through bucketCutOver",
    );
  }
  // any run's died cut-over leaves the checkout part-moved, not only this one's
  const stopped = await switchingRunOf(setup.repoDir);
  if (stopped !== undefined) {
    throw new MigrationRefusedError(stoppedPartWay(stopped));
  }
  const run = await readRun(setup.repoDir, setup.runId);
  const unverified = run && unverifiedRehearsal(setup.runId, run.state);
  if (unverified !== undefined) throw new MigrationRefusedError(unverified);
  if (run === undefined || run.state !== "rehearsed") {
    throw new MigrationRefusedError(
      `Migration run ${setup.runId} has no rehearsal to cut over from${
        run !== undefined ? ` (it is ${run.state})` : ""
      }. Run rehearse first.`,
    );
  }
  if (resolve(run.targetPath) !== resolve(setup.targetPath)) {
    throw new MigrationRefusedError(
      `Migration run ${setup.runId} was rehearsed for ${run.targetPath}; cut over to the same target, or rehearse a new run for ${setup.targetPath}.`,
    );
  }
  await assertTargetFree(setup.targetPath);
  // read before the lock is taken, so a missing manifest leaves no lock behind
  const rehearsal = await readManifest(
    setup.repoDir,
    setup.runId,
    REHEARSAL_MANIFEST,
  );
  const scan = options.scan ?? scanForOtherSwampProcesses;
  const others = await scan();
  if (others.length > 0) {
    throw new FreezeRefusedError(
      `Other swamp processes are running; stop them, then run cutover again. Nothing was changed: ${
        describeProcesses(others)
      }`,
    );
  }
  const started = performance.now();
  const lock = await holdV2GlobalLock(setup.v2Root, undefined);
  // derived, never read from the record, so a stale record cannot name a
  // directory that is not this target's staging copy
  const stagingDir = stagingDirOf(setup.targetPath);
  const swampDir = join(setup.repoDir, ".swamp");
  const asideDir = join(runDirOf(setup.repoDir, setup.runId), "v2");
  const moved: MovedPath[] = [];
  let previousDatastore: unknown = undefined;
  let installed = false;
  let switched = false;
  let done = false;
  try {
    if (options.setAsideEmpty) {
      const plan = planEmptySetAside(rehearsal);
      if (plan.versions.length + plan.records.length > 0) {
        // a model a writer holds is not touched: its lock is checked first
        const held = await heldModelLocks(setup.v2Root, plan.versions);
        if (held.length > 0) {
          throw new FreezeRefusedError(
            `v2 locks are held on models the set-aside would touch; stop their holders, then run cutover again. Nothing was changed: ${
              held.join(", ")
            }`,
          );
        }
        const record = await recordEmptySetAside(
          setup.v2Root,
          join(runDirOf(setup.repoDir, setup.runId), "torn-aside"),
          plan,
        );
        // on disk before the first move, so a crash is undone from it
        await writeRun(setup.repoDir, {
          ...run,
          state: "setting_aside",
          setAside: record,
        });
        run.state = "setting_aside";
        run.setAside = record;
        await applyEmptySetAside(record);
        if (options.stopAfterForTesting === "set_aside") {
          throw new CutoverStoppedForTesting();
        }
      }
    }
    const walk = await listV2(setup, {
      previous: { manifest: rehearsal, takenAtMs: run.rehearsal!.takenAtMs },
      ...trustDetector(options),
      signal: options.signal,
    });
    const freeze = walk.manifest;
    const locks = (await heldV2Locks(freeze, setup.v2Root)).filter((path) =>
      path !== ".datastore.lock"
    );
    if (locks.length > 0) {
      throw new FreezeRefusedError(
        `v2 locks are held; stop their holders (or release stale ones with swamp datastore lock release --force), then run cutover again. Nothing was changed: ${
          locks.join(", ")
        }`,
      );
    }
    const refusals = freeze.refusals();
    if (refusals.length > 0) {
      const empty = planEmptySetAside(freeze);
      throw new MigrationRefusedError(
        empty.versions.length + empty.records.length > 0
          ? "Some v2 records cannot be moved. Nothing was changed. Those whose every file is 0 bytes are set aside by cutover --set-aside-empty."
          : "Some v2 records cannot be moved. Nothing was changed.",
        refusals.map((e) =>
          `${e.path}: ${e.excluded!.reason}${
            e.excluded!.detail ? ` (${e.excluded!.detail})` : ""
          }`
        ),
      );
    }
    await refuseDroppedFloors(
      setup.v2Root,
      freeze,
      options.acceptDroppedFloors === true,
    );
    await writeManifest(setup.repoDir, setup.runId, FREEZE_MANIFEST, freeze);
    const delta = rehearsal.delta(freeze);
    const { built: builtTarget, control, build } = await buildAndVerify(
      setup,
      freeze,
      stagingDir,
      options.verify ?? defaultMigrationVerify,
      false,
      options.signal,
      { extendFrom: rehearsal },
    );
    const damage = v2DamageReport(builtTarget);
    await writeJsonInRun(setup.repoDir, setup.runId, V2_DAMAGE_FILE, damage);
    options.signal.throwIfAborted();
    const built = SqliteCommitStore.open(builtTarget.commitsDbPath);
    let cursor: number;
    try {
      cursor = built.lastCursor();
    } finally {
      await built.close();
    }

    const stopAfter = (step: CutoverStep) => {
      if (options.stopAfterForTesting === step) {
        throw new CutoverStoppedForTesting();
      }
    };
    const switching = {
      at: new Date().toISOString(),
      previousDatastore: await currentDatastoreBlock(setup.repoDir),
      cursor,
    };
    // held in memory only once on disk, so a failed write is no switch at all
    await writeRun(setup.repoDir, {
      ...run,
      state: "switching",
      switching,
    });
    run.state = "switching";
    run.switching = switching;

    // the first change: the target appears, still without its marker, so no
    // swamp can open it before the guard has passed
    await Deno.remove(join(stagingDir, DATASTORE_FORMAT_MARKER_FILE));
    const allowed = new Set(
      (await Array.fromAsync(Deno.readDir(stagingDir))).map((e) => e.name),
    );
    await Deno.mkdir(dirname(setup.targetPath), { recursive: true });
    await Deno.remove(setup.targetPath).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
    await Deno.rename(stagingDir, setup.targetPath);
    installed = true;
    stopAfter("installed");
    if (setup.layout === "checkout") {
      await moveCheckoutRecordsAside(swampDir, asideDir, freeze, moved);
    }
    stopAfter("moved");
    previousDatastore = await switchRepoConfig(setup.repoDir, setup.targetPath);
    switched = true;
    stopAfter("switched");

    // the guard: the scan first, then the re-list, so a writer gone by the
    // scan wrote before it and the re-list sees what it wrote
    const late = await scan();
    if (late.length > 0) {
      throw new FreezeRefusedError(
        `A swamp process started during the cut-over: ${
          describeProcesses(late)
        }`,
      );
    }
    // the freeze's hashes are reused, under the same trust rule and spot-check
    const sinceFreeze = { manifest: freeze, takenAtMs: walk.takenAtMs };
    // pending rows decide exclusions as at the freeze; the checkout's catalog
    // moved aside with data/
    const relist = setup.layout === "checkout"
      ? await walkV2Datastore(asideDir, {
        catalogPath: join(asideDir, "data", "_catalog.db"),
        directories: DEFAULT_DATASTORE_SUBDIRS,
        previous: sinceFreeze,
        ...trustDetector(options),
        signal: options.signal,
      })
      : await listV2(setup, {
        previous: sinceFreeze,
        ...trustDetector(options),
        signal: options.signal,
      });
    // with the checkout layout the control plane is copied, not moved aside, so
    // it is re-listed where it stays
    const here = setup.layout === "checkout"
      ? (await walkV2Datastore(swampDir, {
        directories: DEFAULT_DATASTORE_SUBDIRS,
        signal: options.signal,
      })).manifest
      : undefined;
    const changed = here === undefined
      ? movedDiffers(freeze, relist.manifest, () => true)
      : [
        ...movedDiffers(freeze, relist.manifest, (kind) => !isControl(kind)),
        ...movedDiffers(freeze, here, isControl),
      ];
    if (changed.length > 0) {
      throw new MigrationRefusedError(
        "v2 changed during the cut-over; it was rolled back.",
        changed,
      );
    }
    if (here !== undefined) {
      const strays = here.moved()
        .filter((e) => !isControl(e.moved!.kind))
        .map((e) => e.path);
      if (strays.length > 0 || await exists(readModelStateDir(setup.repoDir))) {
        throw new MigrationRefusedError(
          "Records were written into the checkout during the cut-over; it was rolled back.",
          strays,
        );
      }
    }
    const extra = (await Array.fromAsync(Deno.readDir(setup.targetPath)))
      .map((e) => e.name).filter((name) => !allowed.has(name));
    if (extra.length > 0) {
      throw new MigrationRefusedError(
        "Something was written into the v3 target during the cut-over; it was rolled back.",
        extra,
      );
    }
    // the last point a signal rolls back; past the marker the switch stands
    options.signal.throwIfAborted();
    await writeDatastoreFormatMarker(setup.targetPath, {
      format: V3_DATASTORE_FORMAT,
      minReaderFormat: V3_DATASTORE_FORMAT,
      writtenBy: "swamp datastore migrate-v3",
    });
    stopAfter("marked");
    const freezeMs = performance.now() - started;
    // held in memory only once written: a failed write still rolls back
    const switchedRun: MigrationRunRecord = {
      ...run,
      state: "switched",
      cutover: {
        at: new Date().toISOString(),
        freezeMs,
        cursor,
        previousDatastore,
        moved,
      },
    };
    if (options.failRecordingSwitchForTesting === true) {
      throw new Error("recording the switch failed for a test");
    }
    await writeRun(setup.repoDir, switchedRun);
    done = true;
    // the switch stands now; a lock v2 no longer serves is not worth failing for
    await lock.release().catch(() => {});
    return {
      runId: setup.runId,
      counts: freeze.counts(),
      excluded: excludedOf(freeze),
      versions: builtTarget.versions,
      records: builtTarget.records,
      changedSinceRehearsal: delta.added.length + delta.changed.length +
        delta.removed.length,
      controlPlaneFiles: control.files,
      freezeMs,
      targetPath: setup.targetPath,
      switchCursor: cursor,
      damage,
      followedLinks: walk.followedLinks,
      ...(walk.trust !== undefined ? { fingerprintTrust: walk.trust } : {}),
      ...(build !== undefined ? { build } : {}),
    };
  } catch (error) {
    if (done) throw error;
    if (error instanceof CutoverStoppedForTesting) {
      await lock.release();
      throw error;
    }
    if (run.state === "switching" || run.state === "setting_aside") {
      // any failure after the first change goes back to v2 before release
      try {
        if (installed) {
          await rollBack({
            setup,
            swampDir,
            moved,
            switched,
            previousDatastore,
            stagingDir,
          });
        }
        if (run.setAside !== undefined) {
          await restoreEmptySetAside(run.setAside);
          delete run.setAside;
        }
        run.state = "rehearsed";
        await writeRun(setup.repoDir, run);
      } catch (rollbackError) {
        await lock.release().catch(() => {});
        throw new MigrationRefusedError(
          `The cut-over failed and its rollback did not finish. Stop every swamp process, then run swamp datastore migrate-v3 revert --run ${setup.runId} to finish going back to v2.`,
          [
            `cut-over: ${errorText(error)}`,
            `rollback: ${errorText(rollbackError)}`,
          ],
        );
      }
    }
    await lock.release();
    throw error;
  }
}

function stoppedPartWay(runId: string): string {
  return `Migration run ${runId} stopped part-way through a cut-over. Stop every swamp process, then run swamp datastore migrate-v3 revert --run ${runId}; nothing else is safe until it has.`;
}

/** the id of a run whose cut-over died part-way, if there is one */
async function switchingRunOf(repoDir: string): Promise<string | undefined> {
  const root = dirname(runDirOf(repoDir, "x"));
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(root));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
    if (!entry.isDirectory) continue;
    let run: MigrationRunRecord | undefined;
    try {
      run = await readRun(repoDir, entry.name);
    } catch {
      // a record that cannot be read may be one a dying cut-over was writing
      return entry.name;
    }
    if (run?.state === "switching" || run?.state === "setting_aside") {
      return entry.name;
    }
  }
  return undefined;
}

/** thrown only by a test's stop point, standing in for a process that died */
export class CutoverStoppedForTesting extends Error {
  constructor() {
    super("cut-over stopped for a test");
    this.name = "CutoverStoppedForTesting";
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function currentDatastoreBlock(repoDir: string): Promise<unknown> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return marker?.datastore ?? null;
}

const isControl = (kind: string) => kind === "control_plane";

function movedDiffers(
  freeze: V2Manifest,
  relist: V2Manifest,
  include: (kind: string) => boolean,
): string[] {
  const a = new Map(
    freeze.moved().filter((e) => include(e.moved!.kind)).map((
      e,
    ) => [e.path, e]),
  );
  const b = new Map(
    relist.moved().filter((e) => include(e.moved!.kind)).map((
      e,
    ) => [e.path, e]),
  );
  const out: string[] = [];
  for (const [path, entry] of b) {
    const before = a.get(path);
    if (before === undefined) out.push(`${path}: added`);
    else if (before.sha256 !== entry.sha256) out.push(`${path}: changed`);
  }
  for (const path of a.keys()) if (!b.has(path)) out.push(`${path}: removed`);
  return out;
}

async function rollBack(input: {
  setup: MigrationSetup;
  swampDir: string;
  moved: readonly MovedPath[];
  switched: boolean;
  previousDatastore: unknown;
  stagingDir: string;
}) {
  const { setup, swampDir } = input;
  if (setup.layout === "checkout") {
    // a late write where a moved path belongs goes aside first, so moving v2
    // back never lands on it; v2 records never moved stay where they are
    await setAsideCollisions(
      input.moved,
      swampDir,
      join(runDirOf(setup.repoDir, setup.runId), `strays-${Date.now()}`),
    );
    // a read model v3 built in the checkout would refuse the next cut-over
    const state = readModelStateDir(setup.repoDir);
    if (await exists(state)) {
      await Deno.rename(
        state,
        join(
          runDirOf(setup.repoDir, setup.runId),
          `read-model-aside-${Date.now()}`,
        ),
      );
    }
    await moveBack(input.moved);
  }
  if (input.switched) {
    await restoreRepoConfig(setup.repoDir, input.previousDatastore);
  }
  await Deno.rename(setup.targetPath, input.stagingDir);
}

/**
 * back to v2: the saved config, and with the checkout layout the v2 records;
 * also finishes a cut-over that died or failed to roll back. Re-runnable
 */
export async function revertMigration(
  repoDir: string,
  runId: string,
  options: {
    readonly scan?: typeof scanForOtherSwampProcesses;
    readonly bucket?: BucketRevertDeps;
  } = {},
): Promise<RevertReport> {
  assertRunId(runId);
  const run = await readRun(repoDir, runId);
  if (run === undefined) {
    throw new MigrationRefusedError(`There is no migration run ${runId}.`);
  }
  if (run.source?.kind === "bucket") {
    if (options.bucket === undefined) {
      throw new MigrationRefusedError(
        `Migration run ${runId} migrated a bucket datastore; revert it from the repository whose datastore it froze.`,
      );
    }
    return await revertBucketRun(repoDir, run, options.bucket, options.scan);
  }
  if (
    run.state !== "switched" && run.state !== "switching" &&
    run.state !== "setting_aside"
  ) {
    throw new MigrationRefusedError(
      nothingToRevert(runId, run.state),
    );
  }
  const stopped = await switchingRunOf(repoDir);
  if (stopped !== undefined && stopped !== runId) {
    throw new MigrationRefusedError(stoppedPartWay(stopped));
  }
  const others = await (options.scan ?? scanForOtherSwampProcesses)();
  if (others.length > 0) {
    throw new FreezeRefusedError(
      `Other swamp processes are running; stop them, then run revert again. Nothing was changed: ${
        describeProcesses(others)
      }`,
    );
  }
  const lock = await holdV2GlobalLock(run.v2Root, undefined);
  try {
    if (run.state === "setting_aside") {
      // died before anything but the set-aside: putting it back is all
      await restoreEmptySetAside(run.setAside!);
      delete run.setAside;
      run.state = "rehearsed";
      await writeRun(repoDir, run);
      return { runId, restored: [], finishedCutover: true };
    }
    // past the marker v3 was live, though the run never recorded the switch
    const marked = run.state === "switching" &&
      await exists(join(run.targetPath, DATASTORE_FORMAT_MARKER_FILE));
    const finishing = run.state === "switching" && !marked;
    const swampDir = join(repoDir, ".swamp");
    const asideDir = join(runDirOf(repoDir, runId), "v2");
    // a died cut-over recorded no moves: every planned one whose copy is
    // aside is undone, and a path still in place is v2's own
    const freeze = await readManifest(repoDir, runId, FREEZE_MANIFEST);
    const candidates = run.state === "switching"
      ? plannedMoves(swampDir, asideDir, freeze)
      : run.cutover!.moved;
    // v2's own files the migration left where they were stay where they are
    const leftInPlace = new Set(freeze.excluded().map((e) => e.path));
    const moved: MovedPath[] = [];
    const movedFrom = new Set<string>();
    const inPlace = new Set<string>();
    for (const move of candidates) {
      if (await exists(move.to)) {
        moved.push(move);
        movedFrom.add(move.from);
      } else if (await exists(move.from)) inPlace.add(move.from);
    }
    let commitsAfterSwitch: number | undefined;
    let leftInV3: LeftInV3Summary | undefined;
    let leftInV3Unlisted: string | undefined;
    const targetDb = v3SharedCommitsDbPath(run.targetPath);
    const switchCursor = run.cutover?.cursor ?? run.switching?.cursor;
    if (!finishing && switchCursor !== undefined && await exists(targetDb)) {
      const store = SqliteCommitStore.open(targetDb);
      try {
        commitsAfterSwitch = Math.max(
          0,
          store.lastCursor() - switchCursor,
        );
        // written before anything moves, so a revert that stops part way and
        // runs again still finds the list; a list that fails never blocks it
        try {
          leftInV3 = await writeLeftInV3(repoDir, run, store, switchCursor);
        } catch (error) {
          leftInV3Unlisted = error instanceof Error
            ? error.message
            : String(error);
        }
      } finally {
        await store.close();
      }
    }
    let v3SetAside: string | undefined;
    if (run.layout === "checkout") {
      v3SetAside = join(runDirOf(repoDir, runId), `v3-aside-${Date.now()}`);
      await Deno.mkdir(v3SetAside, { recursive: true });
      for (const dir of [...CHECKOUT_RENAMED_DIRS, ...CHECKOUT_PER_FILE_DIRS]) {
        const from = join(swampDir, dir);
        if (!(await exists(from)) || inPlace.has(from)) continue;
        if (CHECKOUT_PER_FILE_DIRS.includes(dir)) {
          for await (const file of walkFiles(from)) {
            const relative = `${dir}/${
              file.slice(from.length + 1).split(SEPARATOR).join("/")
            }`;
            if (
              STAYS_LOCAL.test(relative) || inPlace.has(file) ||
              leftInPlace.has(relative)
            ) continue;
            if (finishing && !movedFrom.has(file)) continue;
            const to = join(v3SetAside, relative);
            await Deno.mkdir(dirname(to), { recursive: true });
            await Deno.rename(file, to);
          }
        } else {
          await Deno.rename(from, join(v3SetAside, dir));
        }
      }
      const state = readModelStateDir(repoDir);
      if (await exists(state)) {
        await Deno.rename(state, join(v3SetAside, "_read_model_v3"));
      }
      await moveBack(moved);
    }
    // v2's empty files go back last, into the record directories just restored
    if (run.setAside !== undefined) {
      await restoreEmptySetAside(run.setAside);
      if (finishing) delete run.setAside;
    }
    await restoreRepoConfig(
      repoDir,
      run.cutover?.previousDatastore ?? run.switching!.previousDatastore,
    );
    if (finishing) {
      // the target was never in use: it goes back to staging, so a later
      // cut-over of this run starts from an empty target again
      if (await exists(run.targetPath)) {
        const back = await exists(run.stagingDir)
          ? `${run.targetPath}.migrate-v3-aborted-${Date.now()}`
          : run.stagingDir;
        await Deno.rename(run.targetPath, back);
      }
      run.state = "rehearsed";
    } else {
      run.state = "reverted";
      run.reverted = { at: new Date().toISOString() };
    }
    await writeRun(repoDir, run);
    return {
      runId,
      restored: moved,
      ...(v3SetAside !== undefined ? { v3SetAside } : {}),
      ...(commitsAfterSwitch !== undefined ? { commitsAfterSwitch } : {}),
      ...(leftInV3 !== undefined ? { leftInV3 } : {}),
      ...(leftInV3Unlisted !== undefined ? { leftInV3Unlisted } : {}),
      finishedCutover: finishing,
    };
  } finally {
    await lock.release();
  }
}

/** the freeze point an authoritative bucket read recorded, beside run.json */
export const BUCKET_FREEZE_POINT_FILE = "freeze-point.json";
const REHEARSAL_FREEZE_POINT_FILE = "rehearsal-freeze-point.json";
const BUCKET_SCRATCH_CATALOG = "scratch-catalog.db";

export function freezePointPathOf(repoDir: string, runId: string): string {
  return join(runDirOf(repoDir, runId), BUCKET_FREEZE_POINT_FILE);
}

export async function readFreezePointFile(
  repoDir: string,
  runId: string,
): Promise<V2BucketFreezePoint> {
  return JSON.parse(
    await Deno.readTextFile(freezePointPathOf(repoDir, runId)),
  ) as V2BucketFreezePoint;
}

async function removeFromRun(
  repoDir: string,
  runId: string,
  name: string,
): Promise<void> {
  await Deno.remove(join(runDirOf(repoDir, runId), name)).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
}

async function writeJsonInRun(
  repoDir: string,
  runId: string,
  name: string,
  value: unknown,
): Promise<void> {
  const dir = runDirOf(repoDir, runId);
  await Deno.mkdir(dir, { recursive: true });
  const tmp = join(dir, `${name}.${crypto.randomUUID()}.tmp`);
  const file = await Deno.open(tmp, { write: true, createNew: true });
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    for (let at = 0; at < bytes.length;) {
      at += await file.write(bytes.subarray(at));
    }
    await file.sync();
  } finally {
    file.close();
  }
  await Deno.rename(tmp, join(dir, name));
  await syncDirectoryStrict(dir);
}

async function removeTree(path: string): Promise<void> {
  await Deno.remove(path, { recursive: true }).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
}

export interface BucketReadDeps {
  readonly service: DatastoreSyncService;
  readonly source: BucketSource;
  readonly fetchConcurrency?: number;
}

async function readBucketTree(
  setup: MigrationSetup,
  deps: BucketReadDeps,
  name: string,
  mode: "authoritative" | "rehearsal",
  signal: AbortSignal,
  migrationNonce?: string,
) {
  const runDir = runDirOf(setup.repoDir, setup.runId);
  await Deno.mkdir(runDir, { recursive: true });
  const scratchDir = join(runDir, name);
  await removeTree(scratchDir);
  const tree = await readV2BucketTree({
    service: deps.service,
    ...(deps.source.identity.namespace !== undefined
      ? { namespace: deps.source.identity.namespace }
      : {}),
    source: deps.source.read === "full-read" || !deps.source.cacheRoot
      ? "full-read"
      : { cacheRoot: deps.source.cacheRoot },
    scratchDir,
    mode,
    signal,
    ...(deps.fetchConcurrency !== undefined
      ? { fetchConcurrency: deps.fetchConcurrency }
      : {}),
    ...(migrationNonce !== undefined ? { migrationNonce } : {}),
  });
  await mergeCheckoutPlane(setup.repoDir, scratchDir);
  const namespace = deps.source.identity.namespace || undefined;
  // a full read never looked at the cache, so it is checked here
  const cacheDir = deps.source.read === "full-read" &&
      deps.source.cacheRoot !== undefined
    ? namespace === undefined
      ? deps.source.cacheRoot
      : join(deps.source.cacheRoot, namespace)
    : undefined;
  const cacheHeldLost = cacheDir === undefined
    ? []
    : await cacheHeldLostOf(cacheDir, tree.report.droppedNoObject, signal);
  const cacheHeldMarkers = cacheDir === undefined
    ? {}
    : await cacheHeldMarkersOf(
      cacheDir,
      cacheHeldLost,
      new Map(tree.freezePoint.entries.map((e) => [e.relPath, e.sha256])),
    );
  const treeSetup: MigrationSetup = {
    ...setup,
    v2Root: scratchDir,
    layout: "bucket",
    catalogPath: join(runDir, BUCKET_SCRATCH_CATALOG),
    source: deps.source,
    ...(cacheHeldLost.length > 0 ? { cacheHeldLost } : {}),
    ...(Object.keys(cacheHeldMarkers).length > 0 ? { cacheHeldMarkers } : {}),
  };
  return { tree, treeSetup, scratchDir };
}

/** a file or symlink counts, as doctor's v2 index damage scan reads one */
async function cacheHeldLostOf(
  cacheDir: string,
  lost: readonly string[],
  signal: AbortSignal,
): Promise<string[]> {
  const held: string[] = [];
  for (const relPath of lost) {
    signal.throwIfAborted();
    // the paths come from the bucket's index: only a data path is looked up
    if (parseV2DataPath(relPath) === undefined) continue;
    try {
      const info = await Deno.lstat(join(cacheDir, ...relPath.split("/")));
      if (info.isFile || info.isSymlink) held.push(relPath);
    } catch {
      // only the hint depends on it: a path that cannot be checked is not held
    }
  }
  return held;
}

/** a lost marker's version from its cache copy, used only when that copy is the indexed bytes, as doctor reads it */
async function cacheHeldMarkersOf(
  cacheDir: string,
  held: readonly string[],
  indexSha: ReadonlyMap<string, string | undefined>,
): Promise<Record<string, number>> {
  const markers: Record<string, number> = {};
  for (const relPath of held) {
    if (parseV2DataPath(relPath)?.kind !== "latest") continue;
    const bytes = await readLocalMarker(join(cacheDir, ...relPath.split("/")))
      .catch(() => null);
    const indexed = indexSha.get(relPath);
    if (
      bytes === null || indexed === undefined ||
      await sha256Hex(bytes) !== indexed
    ) continue;
    const version = parseLatestMarker(bytes);
    if (typeof version === "number") markers[relPath] = version;
  }
  return markers;
}

/**
 * the checkout's own plane joins the bucket's in the tree, so the build and
 * its manifest carry it; the freeze point, which a re-read compares with the
 * bucket, was taken before and never holds it
 */
async function mergeCheckoutPlane(
  repoDir: string,
  scratchDir: string,
): Promise<void> {
  const local = new FileSystemControlPlaneStore(swampPath(repoDir));
  const tree = new FileSystemControlPlaneStore(scratchDir);
  for (const key of await local.list("")) {
    if (key.endsWith(".tmp")) continue;
    const bytes = await local.get(key);
    // a key the bucket holds stays the bucket's; the build's copy refuses
    // when the two differ
    if (bytes !== null && await tree.get(key) === null) {
      await tree.put(key, bytes);
    }
  }
}

export interface BucketRehearsalReport extends RehearsalReport {
  readonly bucketRead: V2BucketReadReport;
}

/**
 * reads the bucket into a scratch tree with an advisory read and rehearses on
 * it; takes no lock and writes nothing remote
 */
export async function rehearseBucketMigration(
  setup: MigrationSetup,
  deps: BucketReadDeps,
  options: {
    readonly verify?: MigrationVerify;
    readonly signal: AbortSignal;
    readonly freeBytes?: (path: string) => Promise<number | undefined>;
  },
): Promise<BucketRehearsalReport> {
  assertRunId(setup.runId);
  const prior = await readRun(setup.repoDir, setup.runId);
  if (prior !== undefined && !rehearsable(prior.state)) {
    throw new MigrationRefusedError(
      `Migration run ${setup.runId} is already ${prior.state}; ${
        prior.state === "freezing" || prior.state === "built"
          ? "revert it first"
          : "start a new run"
      }.`,
    );
  }
  const { tree, treeSetup, scratchDir } = await readBucketTree(
    setup,
    deps,
    "scratch",
    "rehearsal",
    options.signal,
  );
  try {
    const report = await rehearseMigration(treeSetup, options);
    const run = (await readRun(setup.repoDir, setup.runId))!;
    run.source = deps.source;
    await writeRun(setup.repoDir, run);
    await writeJsonInRun(
      setup.repoDir,
      setup.runId,
      REHEARSAL_FREEZE_POINT_FILE,
      tree.freezePoint,
    );
    const damage = v2DamageReport(report.damage, tree.report);
    await writeJsonInRun(setup.repoDir, setup.runId, V2_DAMAGE_FILE, damage);
    return { ...report, damage, bucketRead: tree.report };
  } finally {
    // the tree can hold control-plane secrets
    await removeTree(scratchDir);
  }
}

export interface BucketCutOverDeps extends BucketReadDeps {
  readonly provider: DatastoreProvider;
  readonly datastorePath: string;
  /** the root plane, where the marker and a solo serve's heartbeats live */
  readonly markerStore: FreezeControlPlane;
  readonly extension: { readonly name?: string; readonly version?: string };
  readonly writtenBy: string;
  readonly verify?: MigrationVerify;
  readonly acceptDroppedFloors?: boolean;
  readonly scanProcesses?: BucketFreezeDeps["scanProcesses"];
  readonly ttlMs?: number;
}

export interface BucketBuilt {
  /** still held: the caller seeds and switches under it, then releases */
  readonly freeze: BucketFreeze;
  readonly stagingDir: string;
  readonly freezePoint: V2BucketFreezePoint;
  readonly readReport: V2BucketReadReport;
  readonly damage: V2DamageReport;
  readonly build?: {
    readonly mode: "incremental" | "full";
    readonly reason?: string;
  };
}

function modelLockKeyOf(
  namespace: string | undefined,
  modelType: string,
  modelId: string,
): string {
  const base = `data/${modelType}/${modelId}/.lock`;
  return namespace ? `${namespace}/${base}` : base;
}

/**
 * the namespace's own control plane as a read-only store for the freeze's
 * serve-heartbeat check; it never binds the service, and reads through the
 * marker with the nonce once onNonce has set it
 */
function namespaceHeartbeatStore(
  service: DatastoreSyncService,
  namespace: string,
  nonce: () => string | undefined,
): FreezeControlPlane {
  const snapshot = async () => {
    const migrationNonce = nonce();
    const read = await service.readControlPlane!({
      namespace,
      ...(migrationNonce !== undefined ? { migrationNonce } : {}),
    });
    const keys = new Map<string, Uint8Array>();
    for await (const entry of read.own) keys.set(entry.key, entry.bytes);
    return keys;
  };
  const readOnly = () =>
    Promise.reject(new Error("the namespace heartbeat view is read-only"));
  return {
    list: async (prefix: string) =>
      [...(await snapshot()).keys()].filter((key) => key.startsWith(prefix)),
    get: async (key: string) => (await snapshot()).get(key) ?? null,
    put: readOnly,
    delete: readOnly,
  };
}

async function refuseUnusableMarker(store: FreezeControlPlane): Promise<void> {
  const bytes = await store.get(DATASTORE_FORMAT_MARKER_KEY);
  if (bytes === null) return;
  let marker: { movedTo?: unknown; migrating?: unknown };
  try {
    marker = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return;
  }
  if (marker?.movedTo !== undefined) {
    throw new MigrationRefusedError(
      "This datastore has already moved to v3. Nothing was changed.",
    );
  }
  if (marker?.migrating !== undefined) {
    throw new MigrationRefusedError(
      "A migration's marker is already on this datastore, left by a cut-over that stopped part-way; run migrate-v3 revert for that run first. Nothing was changed.",
    );
  }
}

/**
 * the cut-over for a bucket source up to a verified build, under the freeze:
 * returns with the freeze held, so the seed and switch run in this process
 */
export async function bucketCutOverToBuilt(
  setup: MigrationSetup,
  deps: BucketCutOverDeps,
  options: { readonly signal: AbortSignal },
): Promise<BucketBuilt> {
  assertRunId(setup.runId);
  const run = await readRun(setup.repoDir, setup.runId);
  const unverified = run && unverifiedRehearsal(setup.runId, run.state);
  if (unverified !== undefined) throw new MigrationRefusedError(unverified);
  if (run === undefined || run.state !== "rehearsed") {
    throw new MigrationRefusedError(
      run === undefined
        ? `Migration run ${setup.runId} has not been rehearsed; run rehearse first.`
        : `Migration run ${setup.runId} is ${run.state}; it cannot cut over.`,
    );
  }
  if (run.targetPath !== setup.targetPath) {
    throw new MigrationRefusedError(
      `Migration run ${setup.runId} was rehearsed for ${run.targetPath}; cut over to the same target.`,
    );
  }
  assertMigrationExtension(deps);
  await refuseUnusableMarker(deps.markerStore);
  const namespace = deps.source.identity.namespace;
  const snapshot = await deps.service.readRemoteIndex!({
    ...(namespace !== undefined ? { namespace } : {}),
    signal: options.signal,
  });
  const models = new Set<string>();
  for await (const entry of snapshot.entries) {
    const [top, type, id] = entry.relPath.split("/");
    if (top === "data" && type && id) {
      models.add(modelLockKeyOf(namespace, type, id));
    }
  }
  let nonce: string | undefined;
  const heartbeatStores = namespace === undefined ? [deps.markerStore] : [
    deps.markerStore,
    namespaceHeartbeatStore(deps.service, namespace, () => nonce),
  ];
  let freeze: BucketFreeze;
  try {
    freeze = await holdBucketFreeze({
      provider: deps.provider,
      datastorePath: deps.datastorePath,
      ...(namespace !== undefined ? { namespace } : {}),
      markerStore: deps.markerStore,
      heartbeatStores,
      modelLockKeys: [...models].sort(),
      datastoreType: deps.source.identity.datastoreType,
      extension: deps.extension,
      writtenBy: deps.writtenBy,
      ...(deps.scanProcesses !== undefined
        ? { scanProcesses: deps.scanProcesses }
        : {}),
      ...(deps.ttlMs !== undefined ? { ttlMs: deps.ttlMs } : {}),
      signal: options.signal,
      // runs under the datastore lock, before the freeze reads the same marker
      // and replaces it, so the prior is on disk before any marker is written
      onNonce: async (given) => {
        nonce = given;
        const prior = await deps.markerStore.get(DATASTORE_FORMAT_MARKER_KEY);
        run.state = "freezing";
        run.source = deps.source;
        run.bucket = {
          nonce: given,
          priorMarkerBase64: prior === null ? null : encodeBase64(prior),
          freezePointFile: BUCKET_FREEZE_POINT_FILE,
        };
        await writeRun(setup.repoDir, run);
      },
    });
  } catch (error) {
    await settleFailedFreeze(setup.repoDir, run, deps.markerStore, nonce);
    throw error;
  }
  const signal = AbortSignal.any([options.signal, freeze.signal]);
  let scratch: string | undefined;
  try {
    await freeze.assertHeld("before the authoritative read");
    const { tree, treeSetup, scratchDir } = await readBucketTree(
      setup,
      deps,
      "cutover-scratch",
      "authoritative",
      signal,
      freeze.nonce,
    );
    scratch = scratchDir;
    await freeze.assertHeld("after the authoritative read");
    const walk = await listV2(treeSetup, { signal });
    await refuseDroppedFloors(
      treeSetup.v2Root,
      walk.manifest,
      deps.acceptDroppedFloors === true,
    );
    const stagingDir = stagingDirOf(setup.targetPath);
    const rehearsal = await readManifest(
      setup.repoDir,
      setup.runId,
      REHEARSAL_MANIFEST,
    ).catch((error) => {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    });
    const { built, build } = await buildAndVerify(
      treeSetup,
      walk.manifest,
      stagingDir,
      deps.verify ?? defaultMigrationVerify,
      false,
      signal,
      { extendFrom: rehearsal },
    );
    await freeze.assertHeld("after the build");
    await writeJsonInRun(
      setup.repoDir,
      setup.runId,
      BUCKET_FREEZE_POINT_FILE,
      tree.freezePoint,
    );
    const damage = v2DamageReport(built, tree.report);
    await writeJsonInRun(setup.repoDir, setup.runId, V2_DAMAGE_FILE, damage);
    run.state = "built";
    run.bucket = { ...run.bucket!, readReport: tree.report };
    await writeRun(setup.repoDir, run);
    return {
      freeze,
      stagingDir,
      freezePoint: tree.freezePoint,
      readReport: tree.report,
      damage,
      ...(build !== undefined ? { build } : {}),
    };
  } catch (error) {
    // nothing was switched: reopen v2 and return the run to rehearsed; a
    // release that fails leaves 'freezing' for revert to clear by the nonce
    try {
      await freeze.release();
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        `The cut-over stopped, and reopening v2 failed too; run migrate-v3 revert for run ${setup.runId}.`,
      );
    }
    run.state = "rehearsed";
    delete run.bucket;
    await writeRun(setup.repoDir, run);
    throw error;
  } finally {
    if (scratch !== undefined) await removeTree(scratch);
  }
}

/**
 * a freeze that failed to take hold has put its marker back; only a marker
 * that still names its nonce leaves the run 'freezing' for revert
 */
async function settleFailedFreeze(
  repoDir: string,
  run: MigrationRunRecord,
  markerStore: FreezeControlPlane,
  nonce: string | undefined,
): Promise<void> {
  if (run.state !== "freezing") return;
  const marker = await markerStore.get(DATASTORE_FORMAT_MARKER_KEY);
  if (nonce !== undefined && marker !== null) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(marker));
      if (parsed?.migrating?.nonce === nonce) return;
    } catch { /* not this run's marker */ }
  }
  run.state = "rehearsed";
  delete run.bucket;
  await writeRun(repoDir, run);
}

// a format marker is at most 64 KiB, so a binary string is fine to encode
const encodeBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
const decodeBase64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const bytesEqual = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * the floor is an @swamp/* release date, so another publisher's extension is
 * not held to it: one that can't read through the marker refuses at the re-read
 */
function assertMigrationExtension(deps: BucketCutOverDeps): void {
  const name = deps.extension.name ?? deps.source.identity.datastoreType;
  if (!name.startsWith("@swamp/")) return;
  const version = deps.extension.version;
  if (version === undefined || !CalVer.isValid(version)) {
    throw new MigrationRefusedError(
      `The ${deps.source.identity.datastoreType} datastore extension's version ${
        version === undefined ? "is unknown" : `${version} is not a CalVer`
      }; migrating needs ${V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION} or later. Update it and run cutover again. Nothing was changed.`,
    );
  }
  if (
    CalVer.compare(
      CalVer.create(version),
      CalVer.create(V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION),
    ) < 0
  ) {
    throw new MigrationRefusedError(
      `The ${deps.source.identity.datastoreType} datastore extension is ${version}; migrating needs ${V3_BUCKET_MIGRATION_MIN_EXTENSION_VERSION} or later, which reads through the migration's own marker. Update it and run cutover again. Nothing was changed.`,
    );
  }
}

export interface BucketRevertDeps {
  /** the root plane of the datastore the repository's config names now */
  readonly markerStore: FreezeControlPlane;
  readonly identity: BucketSourceIdentity;
  /** for the v2 global lock a live freeze holds */
  readonly provider: DatastoreProvider;
  readonly datastorePath: string;
  /** a seeded or switched run's revert needs these too */
  readonly switchContext?: BucketSwitchRevertContext;
}

/**
 * undoes a bucket run that froze but never switched: clears the migration's
 * marker by the run's nonce, on the datastore the run froze
 */
export async function revertBucketRun(
  repoDir: string,
  run: MigrationRunRecord,
  deps: BucketRevertDeps,
  scan: typeof scanForOtherSwampProcesses = scanForOtherSwampProcesses,
): Promise<RevertReport> {
  if (
    run.state !== "freezing" && run.state !== "built" &&
    !isBucketSwitchState(run.state)
  ) {
    throw new MigrationRefusedError(
      nothingToRevert(run.runId, run.state),
    );
  }
  const recorded = run.source!.identity;
  const byPlace = recorded.place !== undefined &&
    deps.identity.place !== undefined;
  if (
    !byPlace &&
    (recorded.locator === undefined || deps.identity.locator === undefined)
  ) {
    throw new MigrationRefusedError(
      `Migration run ${run.runId} can't tell which datastore it froze: ${
        recorded.locator === undefined && recorded.place === undefined
          ? "the run"
          : "this repository's config"
      } names no place. Nothing was changed.`,
    );
  }
  if (
    JSON.stringify(sortedIdentity(recorded, byPlace)) !==
      JSON.stringify(sortedIdentity(deps.identity, byPlace))
  ) {
    throw new MigrationRefusedError(
      `Migration run ${run.runId} froze ${
        describeIdentity(recorded)
      }, but this repository's datastore is now ${
        describeIdentity(deps.identity)
      }; point it back at the frozen datastore, then revert. Nothing was changed.`,
    );
  }
  const others = await scan();
  if (others.length > 0) {
    throw new FreezeRefusedError(
      `Other swamp processes are running; stop them, then run revert again. Nothing was changed: ${
        describeProcesses(others)
      }`,
    );
  }
  // a seeded or switched run keeps its lock for its nonce: that lock is no live freeze
  if (isBucketSwitchState(run.state)) {
    return await revertSwitchedBucketRunFor(repoDir, run, deps);
  }
  const nonce = run.bucket?.nonce;
  const held = await deps.provider.createLock(deps.datastorePath, {
    lockKey: GLOBAL_LOCK_KEY,
  }).inspect();
  if (
    held !== null && nonce !== undefined && held.nonce === nonce &&
    Date.now() - Date.parse(held.acquiredAt) <= held.ttlMs
  ) {
    throw new MigrationRefusedError(
      `Migration run ${run.runId} is still running in another process (${held.hostname}, pid ${held.pid}): it holds the v2 lock. Stop it, or wait for its lock to expire, then revert. Nothing was changed.`,
    );
  }
  const recordedPrior = run.bucket?.priorMarkerBase64 ?? null;
  const prior = recordedPrior === null ? null : decodeBase64(recordedPrior);
  const bytes = await deps.markerStore.get(DATASTORE_FORMAT_MARKER_KEY);
  // no marker is v2's own state; one equal to the prior means the freeze
  // never wrote its own
  if (bytes !== null && !(prior !== null && bytesEqual(bytes, prior))) {
    let marker: { movedTo?: unknown; migrating?: { nonce?: unknown } };
    try {
      marker = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      throw new MigrationRefusedError(
        `The datastore's format marker is not valid JSON, so revert can't tell whose it is. Nothing was changed.`,
      );
    }
    if (marker?.movedTo !== undefined) {
      throw new MigrationRefusedError(
        `The datastore's format marker says it moved to ${
          String(marker.movedTo)
        }; migration run ${run.runId} can't undo a switch. Nothing was changed.`,
      );
    }
    if (nonce === undefined || marker?.migrating?.nonce !== nonce) {
      throw new MigrationRefusedError(
        marker?.migrating !== undefined
          ? `The datastore's migration marker belongs to another run, not ${run.runId}; revert that run instead. Nothing was changed.`
          : `The datastore's format marker is neither the one migration run ${run.runId} replaced nor its own; something else rewrote it. Nothing was changed.`,
      );
    }
    const restored = await restoreMarker(deps.markerStore, nonce, prior);
    if (!restored) {
      throw new MigrationRefusedError(
        `The datastore's migration marker changed while revert ran; run revert again. Nothing was changed.`,
      );
    }
  }
  run.state = "reverted";
  run.reverted = { at: new Date().toISOString() };
  await writeRun(repoDir, run);
  return { runId: run.runId, restored: [], finishedCutover: true };
}

function sortedIdentity(identity: BucketSourceIdentity, byPlace: boolean) {
  if (byPlace) {
    return {
      datastoreType: identity.datastoreType,
      namespace: identity.namespace ?? null,
      datastorePath: identity.datastorePath,
      place: identity.place?.id ?? null,
    };
  }
  return {
    datastoreType: identity.datastoreType,
    namespace: identity.namespace ?? null,
    datastorePath: identity.datastorePath,
    bucket: identity.locator?.bucket ?? null,
    prefix: identity.locator?.prefix ?? null,
    endpoint: identity.locator?.endpoint ?? null,
    region: identity.locator?.region ?? null,
  };
}

function describeIdentity(identity: BucketSourceIdentity): string {
  return `${identity.datastoreType} ${
    identity.place !== undefined
      ? identity.place.display
      : identity.locator === undefined
      ? identity.datastorePath
      : `${identity.locator.bucket}${
        identity.locator.prefix ? `/${identity.locator.prefix}` : ""
      }`
  }${identity.namespace ? ` (namespace ${identity.namespace})` : ""}`;
}

export async function readMigrationRun(
  repoDir: string,
  runId: string,
): Promise<MigrationRunRecord | undefined> {
  assertRunId(runId);
  return await readRun(repoDir, runId);
}

/** a run in a state revert has nothing to undo for, said as a state, not a limit */
function nothingToRevert(runId: string, state: string): string {
  if (state === "rehearsed" || state === "rehearsing" || state === "refused") {
    return `Migration run ${runId} was only rehearsed, so there is nothing to revert. Nothing was changed.`;
  }
  if (state === "reverted") {
    return `Migration run ${runId} is already reverted. Nothing was changed.`;
  }
  return `Migration run ${runId} is ${state}, which revert does not undo. Nothing was changed.`;
}

function trustDetector(
  options: {
    readonly filesystemTypeOf?: (path: string) => Promise<string | undefined>;
  },
): { filesystemTypeOf?: (path: string) => Promise<string | undefined> } {
  return options.filesystemTypeOf !== undefined
    ? { filesystemTypeOf: options.filesystemTypeOf }
    : {};
}

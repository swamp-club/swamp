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
import type { CustomDatastoreConfig } from "../../../domain/datastore/datastore_config.ts";
import { V3_DATASTORE_FORMAT } from "../../../domain/datastore/datastore_format.ts";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import { RepoPath } from "../../../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../../persistence/repo_marker_repository.ts";
import { replicaRootOf } from "../litestream/replica_setting.ts";
import {
  assertV3BucketHost,
  V3_BUCKET_SOLO_SEGMENT,
  v3BridgedReplicaRoot,
  v3BucketLocalRoot,
  v3BucketReplicaOf,
} from "../v3_datastore_binding.ts";
import {
  v3BucketNamespacedStoreAt,
  type V3DatastoreConfig,
} from "../v3_repo_context.ts";
import {
  changedBucketControlPlaneKeys,
  type LeftInV3Summary,
  writeLeftInV3,
} from "./left_in_v3.ts";
import { datastoreWriterLeaseStore } from "../datastore_writer_lease_store.ts";
import { readReplicaIdentity } from "../litestream/replica_bridge.ts";
import {
  type MigrationLocator,
  migrationLocatorOf,
  migrationTargetConfig,
} from "./migration_locator.ts";
import {
  type BucketCutOverDeps,
  bucketCutOverToBuilt,
  type BucketRevertDeps,
  MigrationRefusedError,
  type MigrationRunRecord,
  type MigrationSetup,
  readFreezePointFile,
  readMigrationRun,
  type RevertReport,
  runDirOf,
  writeMigrationRun,
} from "./migration_runner.ts";
import {
  inspectPublishedV3,
  readV3SeedProgress,
  seedV3BucketDatastore,
} from "./v3_bucket_seed.ts";
import { readFreezePointOnly } from "./v2_bucket_reader.ts";
import { stagedCommitsDbPath } from "./v3_target_builder.ts";
import { MAX_RETAIN_TTL_MS } from "../../../domain/datastore/distributed_lock.ts";
import { markErrorPaths, UserError } from "../../../domain/errors.ts";
import { getSwampLogger } from "../../logging/logger.ts";
import { clearV3SeedMarker, restoreV3SeedMarker } from "../v3_bucket_setup.ts";
import {
  type BucketFreeze,
  type FreezeControlPlane,
  type FreezeReleaseOutcome,
  GLOBAL_LOCK_KEY,
  restoreMarker,
} from "./bucket_freeze.ts";
import {
  compareFreezePoint,
  type FreezePointChange,
} from "./freeze_point_compare.ts";
import type { V2BucketFreezePoint } from "./v2_bucket_reader.ts";
import type { V2DamageReport } from "./v2_damage_report.ts";

const logger = getSwampLogger(["datastore", "v3", "migration", "switch"]);

/** the states a bucket run passes through from its seed to its finish */
export type BucketSwitchState =
  | "seeding"
  | "seeded"
  | "bucket_switching"
  | "bucket_switched"
  | "finished";

export const BUCKET_SWITCH_STATES: readonly BucketSwitchState[] = [
  "seeding",
  "seeded",
  "bucket_switching",
  "bucket_switched",
  "finished",
];

export function isBucketSwitchState(state: string): state is BucketSwitchState {
  return (BUCKET_SWITCH_STATES as readonly string[]).includes(state);
}

export interface RetainedLock {
  /** absent for the root lock */
  readonly namespace?: string;
  readonly nonce: string;
  readonly retained: boolean;
  readonly notRetained?: string;
}

/** what a bucket run records from its seed on, each part before its change */
export interface BucketSwitchRecord {
  readonly seed?: {
    readonly seedId: string;
    readonly logId?: string;
    /** the migrated log's last commit: any later one was written on v3 */
    readonly cursor?: number;
    readonly lineageFence?: number;
    readonly writerFence?: number;
  };
  /** written before the switch's first change; its flags name intent, not completion */
  readonly switch?: {
    readonly at: string;
    readonly movedTo: string;
    readonly previousDatastore: unknown;
    readonly clearingSeed: boolean;
    readonly switchingConfig: boolean;
    /** every lock the freeze held, recorded before the release */
    readonly locks?: readonly RetainedLock[];
    readonly retainedUntil?: string;
  };
  /** where the run moves v2 to, recorded before the seed */
  readonly to?: BucketSwitchTarget;
  readonly markerState?: "migrating" | "moved" | "cleared";
  /** a finish found a late write and began going back: the seed is restored first */
  readonly finishReverting?: { readonly at: string };
  readonly finished?: { readonly at: string; readonly cursor: number };
  readonly lateWrites?: readonly FreezePointChange[];
}

/** the run as the switch, finish and revert read and write it */
export interface BucketRunAccess {
  load(): Promise<{
    readonly state: string;
    /** the freeze's nonce, recorded before its marker */
    readonly nonce: string;
    /** the exact bytes of the v2 marker the freeze replaced, recorded before it was; null for none */
    readonly priorMarker: Uint8Array | null;
    readonly bucket: BucketSwitchRecord;
  }>;
  /** persisted before the change it names is made */
  save(update: {
    readonly state?: BucketSwitchState | "reverted";
    readonly bucket?: Partial<BucketSwitchRecord>;
  }): Promise<void>;
}

export interface PublishedV3 {
  /** false when nothing was restored: then nothing can be ruled out */
  readonly restored: boolean;
  readonly commitsPast: number;
  readonly liveServes: readonly string[];
  readonly restoreMs: number;
  /** ends v3's writer lease the read took; until then no member can commit */
  readonly release?: () => Promise<void>;
  /** asked for by a revert: what stays in v3, listed from the restored copy */
  readonly leftInV3?: LeftInV3Summary;
  readonly leftInV3Unlisted?: string;
}

export interface BucketSwitchDeps {
  readonly run: BucketRunAccess;
  /** the v2 datastore being migrated */
  readonly v2: {
    readonly provider: DatastoreProvider;
    readonly datastorePath: string;
    readonly markerStore: FreezeControlPlane;
  };
  /** the v3 prefix the seed published */
  readonly v3: {
    readonly provider: DatastoreProvider;
    readonly datastoreType: string;
  };
  readonly frozen: V2BucketFreezePoint;
  /** a fresh read through the same members, with the same cache state */
  readonly readNow: () => Promise<V2BucketFreezePoint>;
  /** the repository's datastore config before the switch, to put back */
  readonly currentConfig: () => Promise<unknown>;
  readonly switchConfig: () => Promise<void>;
  /** idempotent: putting back a config already back changes nothing */
  readonly restoreConfig: (previous: unknown) => Promise<void>;
  /** moves the checkout's v3 copy aside, leaving the prefix inert */
  readonly setAsideV3Copy: () => Promise<void>;
  /** the published v3 lineage past `cursor`, by a fresh restore */
  readonly inspectV3: (
    cursor: number,
    options?: { readonly listLeftInV3?: boolean },
  ) => Promise<PublishedV3>;
  /** what the operator must read; loud, not logged at debug */
  readonly say: (line: string) => void;
  /** refuses while any other swamp process runs on this machine */
  readonly refuseOtherProcesses: () => Promise<void>;
  readonly now?: () => Date;
}

export class LateWriteError extends UserError {
  readonly changes: readonly FreezePointChange[];

  constructor(message: string, changes: readonly FreezePointChange[]) {
    super(
      `${message}\n  ${
        changes.slice(0, 20).map((c) => `${c.kind} ${c.key} (${c.detail})`)
          .join("\n  ")
      }${changes.length > 20 ? `\n  … and ${changes.length - 20} more` : ""}`,
    );
    this.name = "LateWriteError";
    this.changes = changes;
  }
}

/** the location the moved marker names, in the form v2 readers show */
export function movedToOf(
  provider: DatastoreProvider,
  datastoreType: string,
): string {
  const located = migrationLocatorOf(provider, datastoreType);
  if (located === undefined) {
    throw new UserError(
      `The ${datastoreType} datastore can't say where it keeps its data ` +
        "(no migrationLocator()), so v2 readers could not be told where it " +
        "moved. Nothing was changed.",
    );
  }
  return located.display;
}

/**
 * a re-read that fails proves nothing unchanged: before the switch it counts as
 * a late write; at finish, where a late write can revert, it refuses
 */
async function lateWrites(
  deps: BucketSwitchDeps,
  unreadable: "late_write" | "refuse",
): Promise<FreezePointChange[]> {
  let now: V2BucketFreezePoint;
  try {
    now = await deps.readNow();
  } catch (error) {
    if (unreadable === "refuse") {
      throw new UserError(
        `v2 could not be read again (${messageOf(error)}), so the migration ` +
          "was neither finished nor reverted. Run finish again. Nothing was " +
          "changed.",
      );
    }
    return [{
      kind: "fingerprint",
      key: "",
      detail: `the remote could not be read again: ${messageOf(error)}`,
    }];
  }
  return compareFreezePoint(deps.frozen, now);
}

/**
 * under the freeze: the late-write check, then the seed is cleared, then v2
 * goes from migrating to moved with its locks kept for the run's nonce, then
 * the repository points at v3. Any late write refuses with v2 still migrating.
 */
export async function switchBucketRun(
  freeze: BucketFreeze,
  deps: BucketSwitchDeps,
): Promise<FreezeReleaseOutcome> {
  const run = await deps.run.load();
  const seedId = run.bucket.seed?.seedId;
  if (run.state !== "seeded" || seedId === undefined) {
    throw new UserError(
      `This run is ${run.state}, not seeded, so it cannot switch. Nothing was changed.`,
    );
  }
  await freeze.assertHeld("the switch");
  const changes = await lateWrites(deps, "late_write");
  if (changes.length > 0) {
    await deps.run.save({ bucket: { lateWrites: changes } });
    throw new LateWriteError(
      "v2 changed after it was frozen, so nothing was switched and v2 is " +
        "live again. Migrate again:",
      changes,
    );
  }
  const movedTo = movedToOf(deps.v3.provider, deps.v3.datastoreType);
  const previousDatastore = await deps.currentConfig();
  await deps.run.save({
    state: "bucket_switching",
    bucket: {
      switch: {
        at: clock(deps).toISOString(),
        movedTo,
        previousDatastore,
        clearingSeed: true,
        switchingConfig: false,
        locks: freeze.heldLocks.map((lock) => ({ ...lock, retained: false })),
      },
    },
  });
  await clearV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId);
  await freeze.assertHeld("the moved marker");
  await deps.run.save({ bucket: { markerState: "moved" } });
  const outcome = await freeze.release({
    marker: "moved",
    movedTo,
    retainMs: MAX_RETAIN_TTL_MS,
  });
  // a lock gone before the release may have let another writer in after the check
  const lost = freeze.heldLocks.filter((held) =>
    !outcome.locks.some((lock) => lock.nonce === held.nonce)
  );
  if (lost.length > 0) {
    throw new UserError(
      `v2's lock ${
        lost.map(lockName).join(", ")
      } was lost before the moved marker, so another writer may have reached ` +
        "v2 after the late-write check; the switch is rolled back.",
    );
  }
  const kept = outcome.locks.length > 0 &&
    outcome.locks.every((lock) => lock.retained);
  await saveSwitch(deps, {
    locks: outcome.locks,
    ...(kept
      ? {
        retainedUntil: new Date(clock(deps).getTime() + MAX_RETAIN_TTL_MS)
          .toISOString(),
      }
      : {}),
    switchingConfig: true,
  });
  if (!kept) {
    for (const lock of outcome.locks.filter((l) => !l.retained)) {
      deps.say(
        `WARNING: v2's lock ${lockName(lock)} could not be kept ` +
          `(${lock.notRetained}). v2 is no longer locked against swamp ` +
          "binaries older than the format guard: finish this migration " +
          "promptly, as the late-write check is now the only guard.",
      );
    }
  }
  await deps.switchConfig();
  await deps.run.save({ state: "bucket_switched" });
  return outcome;
}

export type FinishOutcome =
  | { readonly kind: "finished"; readonly cursor: number }
  | {
    readonly kind: "reverted";
    readonly changes: readonly FreezePointChange[];
    readonly restoreMs: number;
  };

/** a late write refuses, and reverts itself only when v3 provably holds nothing of its own */
export async function finishBucketRun(
  deps: BucketSwitchDeps,
): Promise<FinishOutcome> {
  const run = await deps.run.load();
  if (run.state === "finished" && run.bucket.finished !== undefined) {
    return { kind: "finished", cursor: run.bucket.finished.cursor };
  }
  if (run.state !== "bucket_switched") {
    throw new UserError(
      `This run is ${run.state}, not switched, so it cannot finish. Nothing was changed.`,
    );
  }
  const cursor = run.bucket.seed?.cursor ?? 0;
  const changes = await lateWrites(deps, "refuse");
  if (changes.length === 0) {
    await deps.run.save({
      state: "finished",
      bucket: { finished: { at: clock(deps).toISOString(), cursor } },
    });
    return { kind: "finished", cursor };
  }
  await deps.run.save({ bucket: { lateWrites: changes } });
  // a local swamp that opened v3 before the seed returns could still commit
  await deps.refuseOtherProcesses();
  await deps.run.save({
    bucket: { finishReverting: { at: clock(deps).toISOString() } },
  });
  const seedId = run.bucket.seed!.seedId;
  await restoreV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId);
  let published: PublishedV3;
  try {
    published = await deps.inspectV3(cursor);
  } catch (error) {
    // a restore that fails rules nothing out: v3 reopens as it was
    await clearV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId);
    await deps.run.save({ bucket: { finishReverting: undefined } });
    throw error;
  }
  try {
    return await finishFromPublished(deps, run, changes, published);
  } finally {
    await published.release?.();
  }
}

async function finishFromPublished(
  deps: BucketSwitchDeps,
  run: Awaited<ReturnType<BucketRunAccess["load"]>>,
  changes: readonly FreezePointChange[],
  published: PublishedV3,
): Promise<FinishOutcome> {
  const cursor = run.bucket.seed?.cursor ?? 0;
  const seedId = run.bucket.seed!.seedId;
  deps.say(
    `Read the published v3 lineage again, to count its own commits, in ${published.restoreMs}ms.`,
  );
  const reason = !published.restored
    ? "the published v3 lineage could not be restored, so its commits can't be ruled out"
    : published.liveServes.length > 0
    ? `a v3 serve is running (${published.liveServes.join(", ")})`
    : published.commitsPast > 0
    ? `v3 already holds ${published.commitsPast} commit(s) of its own past ${cursor}`
    : undefined;
  if (reason !== undefined) {
    // v3 is reopened as it was: going back would drop its commits
    await clearV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId);
    await deps.run.save({ bucket: { finishReverting: undefined } });
    throw new LateWriteError(
      `v2 changed after it was frozen, and ${reason}, so nothing was ` +
        "reverted or finished. Carry the late v2 changes into v3, or revert " +
        "and re-enter the v3 commits:",
      changes,
    );
  }
  await revertSwitchedBucketRun(deps, { inspected: true });
  deps.say(
    "v2 changed after it was frozen, and v3 had no commits of its own, so " +
      "the migration was reverted: v2 is live again. Migrate again later.",
  );
  return { kind: "reverted", changes, restoreMs: published.restoreMs };
}

export interface BucketRevertOutcome {
  /** the switch had reached v3: the repository had pointed at it */
  readonly switched: boolean;
  /** v3's own commits past the switch, which stay in v3; absent when uncounted */
  readonly commitsAfterSwitch?: number;
  /** the published lineage could not be restored, so v3's own commits were not counted */
  readonly commitsUncounted?: boolean;
  readonly leftInV3?: LeftInV3Summary;
  readonly leftInV3Unlisted?: string;
}

/**
 * undoes a switch, or a run stopped part-way through one: the seed goes back
 * first, v3 is read for its own commits and refused while a v3 serve runs
 */
export async function revertSwitchedBucketRun(
  deps: BucketSwitchDeps,
  options: {
    readonly inspected?: boolean;
    /** go back even though v3 holds commits of its own, which stay in v3 */
    readonly discardV3Commits?: boolean;
  } = {},
): Promise<BucketRevertOutcome> {
  const run = await deps.run.load();
  if (run.state === "finished") {
    throw new UserError(
      "This migration finished, so it cannot be reverted. Nothing was changed.",
    );
  }
  const seedId = run.bucket.seed?.seedId;
  const switched = run.bucket.switch;
  const reached = run.state === "bucket_switched";
  let commitsAfterSwitch: number | undefined;
  let commitsUncounted = false;
  if (switched !== undefined && seedId !== undefined) {
    // a flag saved after its change could be missing, so the seed always returns
    await restoreV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId);
    if (switched.clearingSeed && options.inspected !== true) {
      // the config may name v3 before the state says so: intent decides
      const reopen = () =>
        reached || switched.switchingConfig
          ? clearV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId)
          : Promise.resolve("already_clear" as const);
      let published: PublishedV3;
      try {
        published = await deps.inspectV3(run.bucket.seed?.cursor ?? 0, {
          listLeftInV3: true,
        });
      } catch (error) {
        await reopen();
        throw error;
      }
      try {
        if (published.liveServes.length > 0) {
          await reopen();
          throw new UserError(
            `A v3 serve is running (${published.liveServes.join(", ")}) and ` +
              "would go on writing the abandoned v3 prefix; stop it, then " +
              "revert again. Nothing was changed.",
          );
        }
        if (published.restored) commitsAfterSwitch = published.commitsPast;
        else commitsUncounted = true;
        const stranded = commitsUncounted || (commitsAfterSwitch ?? 0) > 0;
        if (stranded && options.discardV3Commits !== true) {
          await reopen();
          const message = (commitsUncounted
            ? "v3's own commits since the switch could not be counted"
            : `v3 holds ${commitsAfterSwitch} commit(s) of its own since the switch`) +
            ", which a revert leaves behind in v3" +
            (published.leftInV3 !== undefined
              ? ` (listed in ${published.leftInV3.file})`
              : "") +
            ". Carry them into v2 first, " +
            "or revert again with --discard-v3-commits. Nothing was changed.";
          throw published.leftInV3 !== undefined
            ? markErrorPaths(new UserError(message), [published.leftInV3.file])
            : new UserError(message);
        }
        await finishRevert(deps, run, switched);
      } finally {
        await published.release?.();
      }
      return {
        switched: reached,
        ...(commitsAfterSwitch !== undefined ? { commitsAfterSwitch } : {}),
        ...(commitsUncounted ? { commitsUncounted: true } : {}),
        ...(published.leftInV3 !== undefined
          ? { leftInV3: published.leftInV3 }
          : {}),
        ...(published.leftInV3Unlisted !== undefined
          ? { leftInV3Unlisted: published.leftInV3Unlisted }
          : {}),
      };
    }
  }
  await finishRevert(deps, run, switched);
  return { switched: reached };
}

async function finishRevert(
  deps: BucketSwitchDeps,
  run: Awaited<ReturnType<BucketRunAccess["load"]>>,
  switched: BucketSwitchRecord["switch"],
): Promise<void> {
  // a retain may have landed before it failed, so every nonce is freed
  await releaseRecorded(deps, switched?.locks ?? []);
  if (switched !== undefined) {
    await deps.restoreConfig(switched.previousDatastore);
  }
  await deps.setAsideV3Copy();
  await deps.run.save({ bucket: { markerState: "cleared" } });
  // the marker returns last: until then every v2 client still refuses
  await restoreMarker(deps.v2.markerStore, run.nonce, run.priorMarker);
  await deps.run.save({ state: "reverted" });
}

/** a lock already gone, or now another holder's, is left as it is */
async function releaseRecorded(
  deps: BucketSwitchDeps,
  locks: readonly RetainedLock[],
): Promise<void> {
  for (const kept of locks) {
    const lock = deps.v2.provider.createLock(deps.v2.datastorePath, {
      lockKey: GLOBAL_LOCK_KEY,
      ...(kept.namespace === undefined ? {} : { namespace: kept.namespace }),
    });
    const released = await lock.forceRelease(kept.nonce);
    if (!released) {
      logger.debug`The v2 lock ${lockName(kept)} was already gone`;
    }
  }
}

async function saveSwitch(
  deps: BucketSwitchDeps,
  patch: Partial<NonNullable<BucketSwitchRecord["switch"]>>,
): Promise<void> {
  const current = (await deps.run.load()).bucket.switch;
  if (current === undefined) {
    throw new Error("Internal error: the switch was not recorded");
  }
  await deps.run.save({ bucket: { switch: { ...current, ...patch } } });
}

function clock(deps: BucketSwitchDeps): Date {
  return (deps.now ?? (() => new Date()))();
}

function lockName(lock: { readonly namespace?: string }): string {
  return lock.namespace === undefined
    ? GLOBAL_LOCK_KEY
    : `${lock.namespace}/${GLOBAL_LOCK_KEY}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** the --to pairs: a bucket's prefix and bucket, or another backend's own keys */
export type BucketSwitchTarget = Readonly<Record<string, string>>;

/**
 * refuses unless .swamp.yaml itself names the datastore the run froze, with no
 * override: the switch edits that file, so an override would leave v2 stranded
 */
export async function assertRepoNamesSource(
  repoDir: string,
  source: CustomDatastoreConfig,
  placeKeys: readonly string[] = [],
): Promise<void> {
  if (Deno.env.get("SWAMP_DATASTORE")) {
    throw new UserError(
      "SWAMP_DATASTORE is set and overrides .swamp.yaml, which the switch edits; unset it, then cut over. Nothing was changed.",
    );
  }
  const raw = (await new RepoMarkerRepository().read(RepoPath.create(repoDir)))
    ?.datastore as unknown as Record<string, unknown> | undefined;
  const fields = raw === undefined || raw === null
    ? undefined
    : (typeof raw.config === "object" && raw.config !== null
      ? raw.config
      : raw) as Record<string, unknown>;
  const config = source.config as Record<string, unknown>;
  const trim = (value: unknown) =>
    typeof value === "string" ? value.replace(/^\/+|\/+$/g, "") : "";
  if (
    raw === undefined || raw === null || fields === undefined ||
    raw.type !== source.type || fields.bucket !== config.bucket ||
    trim(fields.prefix) !== trim(config.prefix) ||
    placeKeys.some((key) =>
      key !== "bucket" && key !== "prefix" && key in fields &&
      JSON.stringify(fields[key]) !== JSON.stringify(config[key])
    )
  ) {
    throw new UserError(
      ".swamp.yaml does not itself name the datastore being migrated (an override, or a config the resolver changed), so the switch could not point it at v3. Nothing was changed.",
    );
  }
}

/**
 * points .swamp.yaml at v3, keeping every other key and its form; each --to key
 * takes the value the extension seeded, not the raw flag; returns what it replaced
 */
async function switchRepoToBucket(
  repoDir: string,
  to: BucketSwitchTarget,
  source: Readonly<Record<string, unknown>>,
  seeded: Readonly<Record<string, unknown>>,
): Promise<unknown> {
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
  if (previous === null) {
    throw new UserError(
      ".swamp.yaml names no datastore, so the switch has nothing to point at v3.",
    );
  }
  const current = previous as unknown as Record<string, unknown>;
  // every key --to moved, and any the move implied (a new bucket's empty prefix)
  const keys = new Set([
    ...Object.keys(to),
    ...Object.keys(seeded).filter((key) =>
      JSON.stringify(seeded[key]) !== JSON.stringify(source[key])
    ),
  ]);
  const located = Object.fromEntries(
    [...keys].map((key) => [key, seeded[key]]),
  );
  // swamp's own namespace stays with v2: the v3 log is built solo
  const { namespace: _namespace, ...kept } = current;
  // an older type keeps bucket and prefix beside type, not under config
  const nested = typeof kept.config === "object" && kept.config !== null;
  marker.datastore = (nested
    ? {
      ...kept,
      config: { ...(kept.config as Record<string, unknown>), ...located },
      format: V3_DATASTORE_FORMAT,
    }
    : {
      ...kept,
      ...located,
      format: V3_DATASTORE_FORMAT,
    }) as unknown as typeof marker.datastore;
  await repo.write(path, marker);
  return previous;
}

async function currentRepoDatastore(repoDir: string): Promise<unknown> {
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(repoDir),
  );
  return marker?.datastore ?? null;
}

async function restoreRepoDatastore(
  repoDir: string,
  previous: unknown,
): Promise<void> {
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

/** the run record as the switch, finish and revert read and write it */
function runAccessOf(repoDir: string, runId: string): BucketRunAccess {
  const read = async () => {
    const run = await readMigrationRun(repoDir, runId);
    if (run === undefined || run.bucket === undefined) {
      throw new MigrationRefusedError(
        `Migration run ${runId} has no bucket freeze recorded.`,
      );
    }
    return run;
  };
  return {
    load: async () => {
      const run = await read();
      const prior = run.bucket!.priorMarkerBase64;
      return {
        state: run.state,
        nonce: run.bucket!.nonce,
        priorMarker: prior === null
          ? null
          : Uint8Array.from(atob(prior), (c) => c.charCodeAt(0)),
        bucket: run.bucket!.seedAndSwitch ?? {},
      };
    },
    save: async (update) => {
      const run = await read();
      if (update.state !== undefined) run.state = update.state;
      if (update.state === "reverted") {
        run.reverted = { at: new Date().toISOString() };
      }
      run.bucket!.seedAndSwitch = {
        ...run.bucket!.seedAndSwitch,
        ...update.bucket,
      };
      await writeMigrationRun(repoDir, run);
    },
  };
}

/** what the CLI hands the switch, finish and revert for a bucket run */
export interface BucketRunContext {
  readonly repoDir: string;
  readonly runId: string;
  /** the v2 datastore's config, as the run froze it */
  readonly source: CustomDatastoreConfig;
  readonly v2: BucketSwitchDeps["v2"];
  /** the read the freeze point came from, for the re-read */
  readonly service: Parameters<typeof readFreezePointOnly>[0];
  readonly say: (line: string) => void;
  readonly signal: AbortSignal;
  /** refuses while any other swamp process runs on this machine */
  readonly refuseOtherProcesses: () => Promise<void>;
  /** stands in for the Litestream-backed restore of the published lineage */
  readonly inspectV3ForTesting?: BucketSwitchDeps["inspectV3"];
  /** the build the seed carried; its _control is a revert's control plane baseline */
  readonly stagingDir?: string;
  /** the cut-over's read found no control plane, so the build carried none */
  readonly carriedNoControlPlane?: boolean;
}

function switchDepsOf(
  context: BucketRunContext,
  to: BucketSwitchTarget,
  v3Provider: DatastoreProvider,
  frozen: V2BucketFreezePoint,
  nonce: string,
): BucketSwitchDeps {
  const target = migrationTargetConfig(context.source, to, context.v2.provider);
  const runDir = runDirOf(context.repoDir, context.runId);
  return {
    run: runAccessOf(context.repoDir, context.runId),
    v2: context.v2,
    v3: { provider: v3Provider, datastoreType: target.type },
    frozen,
    readNow: () =>
      readFreezePointOnly(context.service, {
        ...(context.source.namespace
          ? { namespace: context.source.namespace }
          : {}),
        signal: context.signal,
        migrationNonce: nonce,
      }),
    currentConfig: () => currentRepoDatastore(context.repoDir),
    switchConfig: async () => {
      await switchRepoToBucket(
        context.repoDir,
        to,
        context.source.config,
        target.config,
      );
    },
    restoreConfig: (previous) =>
      restoreRepoDatastore(context.repoDir, previous),
    setAsideV3Copy: () =>
      setAsideBucketCopy(context.repoDir, runDir, v3Provider, target.type),
    inspectV3: context.inspectV3ForTesting ??
      (async (cursor, options) =>
        inspectPublishedV3(target, cursor, join(runDir, "inspect"), {
          signal: context.signal,
          seedId: (await runAccessOf(context.repoDir, context.runId).load())
            .bucket.seed?.seedId,
          holdWriter: true,
          ...(options?.listLeftInV3 === true
            ? {
              list: async (store, location) =>
                writeLeftInV3({
                  runDir,
                  runId: context.runId,
                  targetPath: location.path,
                  store,
                  switchCursor: cursor,
                  controlPlaneKeys: await bucketControlPlaneKeys(
                    context,
                    location,
                  ),
                }),
            }
            : {}),
        })),
    say: context.say,
    refuseOtherProcesses: context.refuseOtherProcesses,
  };
}

/** undefined, so reported unchecked, without the seed's build or a bucket store */
async function bucketControlPlaneKeys(
  context: BucketRunContext,
  location: V3DatastoreConfig,
): Promise<string[] | undefined> {
  const store = v3BucketNamespacedStoreAt(location);
  if (context.stagingDir === undefined || store === undefined) return undefined;
  return await changedBucketControlPlaneKeys(
    store,
    context.stagingDir,
    location.namespace || V3_BUCKET_SOLO_SEGMENT,
    context.carriedNoControlPlane === true,
  );
}

/** the checkout's local copy of the v3 prefix, if one was made, goes into the run */
async function setAsideBucketCopy(
  repoDir: string,
  runDir: string,
  provider: DatastoreProvider,
  datastoreType: string,
): Promise<void> {
  // revert and rollback run here, so it must work where v3 cannot be hosted
  const direct = v3BucketReplicaOf(provider, datastoreType);
  let replicaRoot: string;
  if (direct !== undefined) {
    replicaRoot = replicaRootOf(direct).value;
  } else {
    // read, never minted: a target that never named itself has no local copy
    const identity = await readReplicaIdentity(
      datastoreWriterLeaseStore(provider, datastoreType),
    );
    if (identity === undefined) return;
    replicaRoot = v3BridgedReplicaRoot(datastoreType, identity);
  }
  const root = v3BucketLocalRoot(repoDir, replicaRoot);
  try {
    await Deno.stat(root);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  const aside = join(runDir, `v3-copy-${crypto.randomUUID()}`);
  await Deno.mkdir(runDir, { recursive: true });
  await Deno.rename(root, aside);
}

export interface BucketCutOverReport {
  readonly freezeMs: number;
  readonly seedId: string;
  readonly movedTo: string;
  readonly commits: number;
  readonly cursor: number;
  readonly locksKept: boolean;
  readonly warnings: readonly string[];
  readonly damage: V2DamageReport;
  readonly build?: {
    readonly mode: "incremental" | "full";
    readonly reason?: string;
  };
}

/** both places, or none: a bucket's nesting is read from its config */
function placesOf(
  v2Provider: DatastoreProvider,
  v3Provider: DatastoreProvider,
  source: CustomDatastoreConfig,
  target: CustomDatastoreConfig,
): { places?: { source: MigrationLocator; target: MigrationLocator } } {
  if (
    typeof source.config.bucket === "string" &&
    typeof target.config.bucket === "string"
  ) {
    return {};
  }
  const from = migrationLocatorOf(v2Provider, source.type);
  const to = migrationLocatorOf(v3Provider, target.type);
  return from !== undefined && to !== undefined
    ? { places: { source: from, target: to } }
    : {};
}

/** fails before the switch with v2 reopened, and after it with the switch rolled back */
export async function bucketCutOver(
  setup: MigrationSetup,
  deps: BucketCutOverDeps,
  input: {
    readonly context: Omit<
      BucketRunContext,
      "signal" | "say" | "refuseOtherProcesses"
    >;
    readonly to: BucketSwitchTarget;
    readonly v3Provider: DatastoreProvider;
    /** rehearse's scope checks again, under the freeze: reads pass the run's marker by nonce */
    readonly recheckScope: (migrationNonce: string) => Promise<void>;
    /** how long the seed's first image may take to reach the replica */
    readonly syncTimeoutMs: number;
    /** stands in for the Litestream-backed seed */
    readonly seedForTesting?: typeof seedV3BucketDatastore;
    /** the platform v3 must be hostable on; this machine's by default */
    readonly platform?: { readonly os: string; readonly arch: string };
  },
  options: { readonly signal: AbortSignal },
): Promise<BucketCutOverReport> {
  const target = migrationTargetConfig(
    input.context.source,
    input.to,
    input.context.v2.provider,
  );
  // before the freeze: a v3 that cannot be hosted here would leave v2 frozen
  try {
    assertV3BucketHost(input.v3Provider, target.type, input.platform);
  } catch (error) {
    throw new UserError(
      `${
        error instanceof Error ? error.message : String(error)
      }. Cut over from a machine that can host v3. Nothing was changed.`,
    );
  }
  await assertRepoNamesSource(
    setup.repoDir,
    input.context.source,
    Object.keys(input.to),
  );
  const seedDir = join(runDirOf(setup.repoDir, setup.runId), "seed");
  const prior = await readV3SeedProgress(seedDir);
  // before the freeze: the rebuild is another log, which the copy this seed
  // installed refuses
  if (prior?.step === "installed" || prior?.step === "published") {
    const why = prior.step === "installed"
      ? "that copy was never confirmed to reach the target, so this run cannot seed it again. Cut over with a new --run, a new --to prefix and a longer --timeout"
      : "it was published but its check failed, and a rebuild is another log, so this run cannot seed it again. Cut over with a new --run and a new --to prefix";
    throw markErrorPaths(
      new UserError(
        `Migration run ${setup.runId} already installed its v3 copy for ${
          JSON.stringify(input.to)
        }; ${why}. Nothing was changed.`,
      ),
      [seedDir],
    );
  }
  // a retry resumes its own seed; two clones' runs never share one
  const seedId = prior?.seedId ??
    `${setup.runId}-${crypto.randomUUID().slice(0, 8)}`;
  const started = performance.now();
  const warnings: string[] = [];
  const context: BucketRunContext = {
    ...input.context,
    say: (line) => warnings.push(line),
    signal: options.signal,
    // the cut-over scanned before its freeze, and only finish reverts by itself
    refuseOtherProcesses: () => Promise.resolve(),
  };
  const built = await bucketCutOverToBuilt(setup, deps, options);
  const access = runAccessOf(setup.repoDir, setup.runId);
  const switchDeps = switchDepsOf(
    context,
    input.to,
    input.v3Provider,
    built.freezePoint,
    built.freeze.nonce,
  );
  let seeded: Awaited<ReturnType<typeof seedV3BucketDatastore>>;
  try {
    await input.recheckScope(built.freeze.nonce);
    await built.freeze.assertHeld("after the scope was checked again");
    await access.save({
      state: "seeding",
      bucket: { seed: { seedId }, to: input.to },
    });
    seeded = await (input.seedForTesting ?? seedV3BucketDatastore)({
      seedDir,
      target,
      source: input.context.source,
      ...placesOf(
        input.context.v2.provider,
        input.v3Provider,
        input.context.source,
        target,
      ),
      built: {
        stagingDir: built.stagingDir,
        commitsDbPath: stagedCommitsDbPath(built.stagingDir),
      },
      seedId,
      writtenBy: deps.writtenBy,
      signal: options.signal,
      assertHeld: (step) => built.freeze.assertHeld(step),
      syncTimeoutMs: input.syncTimeoutMs,
    });
    await access.save({
      state: "seeded",
      bucket: {
        seed: {
          seedId,
          logId: seeded.logId,
          cursor: seeded.cursor,
          ...(seeded.lineageFence !== undefined
            ? { lineageFence: seeded.lineageFence }
            : {}),
          ...(seeded.writerFence !== undefined
            ? { writerFence: seeded.writerFence }
            : {}),
        },
      },
    });
  } catch (error) {
    // nothing switched: v2 reopens, and a retry resumes the seed by its id
    try {
      await built.freeze.release();
    } catch (released) {
      throw new AggregateError(
        [error, released],
        `The cut-over stopped before the switch, and reopening v2 failed too; run migrate-v3 revert --run ${setup.runId}.`,
      );
    }
    const run = await readMigrationRun(setup.repoDir, setup.runId);
    if (run !== undefined) {
      run.state = "rehearsed";
      await writeMigrationRun(setup.repoDir, run);
    }
    throw error;
  }
  let outcome: FreezeReleaseOutcome;
  try {
    outcome = await switchBucketRun(built.freeze, switchDeps);
  } catch (error) {
    const state = (await access.load()).state;
    if (state === "seeded") {
      // the late-write check refused before any change
      await built.freeze.release();
      throw error;
    }
    try {
      // straight after its own seed clear, under the freeze: v3 had no time to diverge
      await revertSwitchedBucketRun(switchDeps, { inspected: true });
    } catch (rollback) {
      throw new AggregateError(
        [error, rollback],
        `The switch stopped part-way and rolling it back failed too; run migrate-v3 revert --run ${setup.runId}.`,
      );
    }
    // the revert freed the locks and put the marker back; a release the switch
    // already tried may settle as its own failure, which changes nothing now
    await built.freeze.release().catch((released) => {
      logger.debug`The freeze's release after the rollback failed: ${released}`;
    });
    throw error;
  }
  return {
    freezeMs: Math.round(performance.now() - started),
    seedId,
    movedTo: movedToOf(input.v3Provider, target.type),
    commits: seeded.commits,
    cursor: seeded.cursor,
    locksKept: outcome.locks.length > 0 &&
      outcome.locks.every((lock) => lock.retained),
    warnings,
    damage: built.damage,
    ...(built.build !== undefined ? { build: built.build } : {}),
  };
}

/** finish for a run read from disk; the freeze point and nonce come from its record */
export async function finishMigration(
  context: BucketRunContext,
  v3Provider: DatastoreProvider,
): Promise<FinishOutcome> {
  const run = await readMigrationRun(context.repoDir, context.runId);
  const to = run?.bucket?.seedAndSwitch?.to;
  if (
    run === undefined || run.bucket === undefined || to === undefined ||
    run.bucket.seedAndSwitch?.switch === undefined
  ) {
    throw new MigrationRefusedError(
      `Migration run ${context.runId} has not switched a bucket datastore, so there is nothing to finish.`,
    );
  }
  return await finishBucketRun(
    switchDepsOf(
      context,
      to,
      v3Provider,
      await readFreezePointFile(context.repoDir, context.runId),
      run.bucket.nonce,
    ),
  );
}

/** what revert needs beyond S3's checks for a seeded or switched run */
export interface BucketSwitchRevertContext {
  /** the v2 datastore's config, as the run froze it */
  readonly source: CustomDatastoreConfig;
  readonly service: BucketRunContext["service"];
  /** the provider of the v3 prefix the run seeded */
  readonly v3Provider: DatastoreProvider;
  readonly inspectV3ForTesting?: BucketSwitchDeps["inspectV3"];
  /** go back even though v3 holds commits of its own */
  readonly discardV3Commits?: boolean;
}

/** revert for a seeded or switched run, reached through revertBucketRun's checks */
export async function revertSwitchedBucketRunFor(
  repoDir: string,
  run: MigrationRunRecord,
  deps: BucketRevertDeps,
): Promise<RevertReport> {
  const to = run.bucket?.seedAndSwitch?.to;
  const slice = deps.switchContext;
  if (to === undefined || slice === undefined || run.bucket === undefined) {
    throw new MigrationRefusedError(
      `Migration run ${run.runId} is ${run.state}, but its v3 target is not recorded; revert it by hand. Nothing was changed.`,
    );
  }
  const context: BucketRunContext = {
    repoDir,
    runId: run.runId,
    source: slice.source,
    v2: {
      provider: deps.provider,
      datastorePath: deps.datastorePath,
      markerStore: deps.markerStore,
    },
    service: slice.service,
    say: () => {},
    signal: AbortSignal.timeout(10 * 60 * 1000),
    // revertBucketRun scanned before it handed over
    refuseOtherProcesses: () => Promise.resolve(),
    ...(slice.inspectV3ForTesting !== undefined
      ? { inspectV3ForTesting: slice.inspectV3ForTesting }
      : {}),
    stagingDir: run.stagingDir,
    carriedNoControlPlane: run.bucket.readReport?.controlPlaneFiles === 0,
  };
  const outcome = await revertSwitchedBucketRun(
    switchDepsOf(
      context,
      to,
      slice.v3Provider,
      await readFreezePointFile(repoDir, run.runId),
      run.bucket.nonce,
    ),
    { discardV3Commits: slice.discardV3Commits === true },
  );
  return {
    runId: run.runId,
    restored: [],
    ...(outcome.commitsAfterSwitch !== undefined
      ? { commitsAfterSwitch: outcome.commitsAfterSwitch }
      : {}),
    ...(outcome.commitsUncounted ? { commitsUncounted: true } : {}),
    ...(outcome.leftInV3 !== undefined ? { leftInV3: outcome.leftInV3 } : {}),
    ...(outcome.leftInV3Unlisted !== undefined
      ? { leftInV3Unlisted: outcome.leftInV3Unlisted }
      : {}),
    // a run that never reached v3 can cut over again; a switched one went back
    finishedCutover: !outcome.switched,
  };
}

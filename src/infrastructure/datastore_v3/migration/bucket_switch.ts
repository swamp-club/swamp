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

import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import { MAX_RETAIN_TTL_MS } from "../../../domain/datastore/distributed_lock.ts";
import { UserError } from "../../../domain/errors.ts";
import { getSwampLogger } from "../../logging/logger.ts";
import { resolveV3ProviderReplica } from "../litestream/replica_target_resolver.ts";
import { clearV3SeedMarker, restoreV3SeedMarker } from "../v3_bucket_setup.ts";
import {
  type BucketFreeze,
  type FreezeControlPlane,
  type FreezeReleaseOutcome,
  restoreMarker,
} from "./bucket_freeze.ts";
import {
  compareFreezePoint,
  type FreezePointChange,
} from "./freeze_point_compare.ts";
import type { V2BucketFreezePoint } from "./v2_bucket_reader.ts";

const logger = getSwampLogger(["datastore", "v3", "migration", "switch"]);

const GLOBAL_LOCK_KEY = ".datastore.lock";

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

export function isSliceBState(state: string): state is BucketSwitchState {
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
    /** the v2 marker the freeze replaced, recorded before it was; null for none */
    readonly priorMarker: string | null;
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
  readonly inspectV3: (cursor: number) => Promise<PublishedV3>;
  /** what the operator must read; loud, not logged at debug */
  readonly say: (line: string) => void;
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
  const target = resolveV3ProviderReplica(provider, datastoreType);
  if (target.type === "file") {
    throw new UserError(
      `The ${datastoreType} datastore keeps its data in a directory, not a ` +
        "bucket, so v2 readers could not be told where it moved. Nothing " +
        "was changed.",
    );
  }
  const scheme = target.type === "s3" ? "s3" : "gs";
  const prefix = target.path.replace(/^\/+|\/+$/g, "");
  return `${scheme}://${target.bucket}${prefix === "" ? "" : `/${prefix}`}`;
}

/** a re-read that fails proves nothing unchanged, so it counts as a late write */
async function lateWrites(
  deps: BucketSwitchDeps,
): Promise<FreezePointChange[]> {
  let now: V2BucketFreezePoint;
  try {
    now = await deps.readNow();
  } catch (error) {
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
  const changes = await lateWrites(deps);
  if (changes.length > 0) {
    await deps.run.save({ bucket: { lateWrites: changes } });
    throw new LateWriteError(
      "v2 changed after it was frozen, so nothing was switched; v2 stays " +
        "migrating. Revert this run, then migrate again:",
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

/**
 * a late write since the freeze refuses. When v3 provably holds no commits of
 * its own, nothing is lost by going back, so the run reverts itself: the seed
 * goes back first so no new open can write, then the published lineage is read
 * again. The kept locks are left to lapse at their TTL: v2 stays moved.
 */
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
  const changes = await lateWrites(deps);
  if (changes.length === 0) {
    await deps.run.save({
      state: "finished",
      bucket: { finished: { at: clock(deps).toISOString(), cursor } },
    });
    return { kind: "finished", cursor };
  }
  await deps.run.save({
    bucket: {
      lateWrites: changes,
      finishReverting: { at: clock(deps).toISOString() },
    },
  });
  const seedId = run.bucket.seed!.seedId;
  await restoreV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId);
  const published = await deps.inspectV3(cursor);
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
  await revertSwitchedBucketRun(deps);
  deps.say(
    "v2 changed after it was frozen, and v3 had no commits of its own, so " +
      "the migration was reverted: v2 is live again. Migrate again later.",
  );
  return { kind: "reverted", changes, restoreMs: published.restoreMs };
}

/**
 * undoes a switch, or a run stopped part-way through one: every recorded lock
 * goes, the seed goes back so the prefix refuses ordinary opens, the
 * repository points at v2, and v2's own marker returns
 */
export async function revertSwitchedBucketRun(
  deps: BucketSwitchDeps,
): Promise<void> {
  const run = await deps.run.load();
  if (run.state === "finished") {
    throw new UserError(
      "This migration finished, so it cannot be reverted. Nothing was changed.",
    );
  }
  const seedId = run.bucket.seed?.seedId;
  const switched = run.bucket.switch;
  // a retain may have landed before it failed, so every nonce is freed
  await releaseRecorded(deps, switched?.locks ?? []);
  if (switched !== undefined) {
    // a flag saved after its change could be missing, so both are undone
    if (seedId !== undefined) {
      await restoreV3SeedMarker(
        deps.v3.provider,
        deps.v3.datastoreType,
        seedId,
      );
    }
    await deps.restoreConfig(switched.previousDatastore);
  }
  await deps.setAsideV3Copy();
  await deps.run.save({ bucket: { markerState: "cleared" } });
  // the marker returns last: until then every v2 client still refuses
  await restoreMarker(
    deps.v2.markerStore,
    run.nonce,
    run.priorMarker === null ? null : new TextEncoder().encode(run.priorMarker),
  );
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

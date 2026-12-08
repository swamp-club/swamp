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
  readonly switch?: {
    readonly at: string;
    readonly movedTo: string;
    readonly previousDatastore: unknown;
    /** the v2 marker the freeze replaced, a JSON text; null when there was none */
    readonly priorMarker: string | null;
    readonly seedCleared: boolean;
    readonly configSwitched: boolean;
    readonly locks?: readonly RetainedLock[];
    readonly retainedUntil?: string;
  };
  readonly markerState?: "migrating" | "moved" | "cleared";
  readonly finished?: { readonly at: string; readonly cursor: number };
  readonly lateWrites?: readonly FreezePointChange[];
}

/** the run as the switch, finish and revert read and write it */
export interface BucketRunAccess {
  load(): Promise<{
    readonly state: string;
    /** the freeze's nonce, recorded before its marker */
    readonly nonce: string;
    readonly bucket: BucketSwitchRecord;
  }>;
  /** persisted before the change it names is made */
  save(update: {
    readonly state?: BucketSwitchState | "reverted";
    readonly bucket?: Partial<BucketSwitchRecord>;
  }): Promise<void>;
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
  readonly restoreConfig: (previous: unknown) => Promise<void>;
  /** moves the checkout's v3 copy aside, leaving the prefix inert */
  readonly setAsideV3Copy: () => Promise<void>;
  /** commits on the published v3 lineage past `cursor`, by a fresh restore */
  readonly v3CommitsPast: (
    cursor: number,
  ) => Promise<{ readonly count: number; readonly restoreMs: number }>;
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
        at: (deps.now ?? (() => new Date()))().toISOString(),
        movedTo,
        previousDatastore,
        priorMarker: freeze.priorMarker === null
          ? null
          : new TextDecoder("utf-8", { fatal: true }).decode(
            freeze.priorMarker,
          ),
        seedCleared: false,
        configSwitched: false,
      },
    },
  });
  await clearV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId);
  await saveSwitch(deps, { seedCleared: true });
  await freeze.assertHeld("the moved marker");
  await deps.run.save({ bucket: { markerState: "moved" } });
  const outcome = await freeze.release({
    marker: "moved",
    movedTo,
    retainMs: MAX_RETAIN_TTL_MS,
  });
  const kept = outcome.locks.every((lock) => lock.retained);
  await saveSwitch(deps, {
    locks: outcome.locks,
    ...(kept
      ? {
        retainedUntil: new Date(
          (deps.now ?? (() => new Date()))().getTime() + MAX_RETAIN_TTL_MS,
        ).toISOString(),
      }
      : {}),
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
  await saveSwitch(deps, { configSwitched: true });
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
 * a late write since the freeze refuses; when v3 has no commits of its own
 * yet nothing is lost by going back, so the run reverts itself. Otherwise v2's
 * objects and the moved marker stay, and the kept locks go. A re-run after a
 * crash between the record and the release only releases.
 */
export async function finishBucketRun(
  deps: BucketSwitchDeps,
): Promise<FinishOutcome> {
  const run = await deps.run.load();
  if (run.state === "finished" && run.bucket.finished !== undefined) {
    await releaseKept(deps, run.bucket.switch?.locks ?? []);
    return { kind: "finished", cursor: run.bucket.finished.cursor };
  }
  if (run.state !== "bucket_switched") {
    throw new UserError(
      `This run is ${run.state}, not switched, so it cannot finish. Nothing was changed.`,
    );
  }
  const cursor = run.bucket.seed?.cursor ?? 0;
  const changes = await lateWrites(deps);
  if (changes.length > 0) {
    const past = await deps.v3CommitsPast(cursor);
    deps.say(
      `Read the published v3 lineage to count its own commits in ${past.restoreMs}ms.`,
    );
    await deps.run.save({ bucket: { lateWrites: changes } });
    if (past.count === 0) {
      await revertSwitchedBucketRun(deps);
      deps.say(
        "v2 changed after it was frozen, and v3 had no commits of its own, " +
          "so the migration was reverted: v2 is live again. Migrate again later.",
      );
      return { kind: "reverted", changes, restoreMs: past.restoreMs };
    }
    throw new LateWriteError(
      `v2 changed after it was frozen, and v3 already holds ${past.count} ` +
        `commit(s) of its own past ${cursor}, so nothing was reverted or ` +
        "finished. Carry the late v2 changes into v3, or revert and re-enter " +
        "the v3 commits:",
      changes,
    );
  }
  await deps.run.save({
    state: "finished",
    bucket: {
      finished: {
        at: (deps.now ?? (() => new Date()))().toISOString(),
        cursor,
      },
    },
  });
  await releaseKept(deps, run.bucket.switch?.locks ?? []);
  return { kind: "finished", cursor };
}

/**
 * undoes a switch, or a run stopped part-way through one: the kept locks go,
 * the marker is cleared by the run's nonce, the seed goes back so the prefix
 * refuses ordinary opens, and the repository points at v2 again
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
  await releaseKept(deps, switched?.locks ?? []);
  await deps.run.save({ bucket: { markerState: "cleared" } });
  // v2 goes back to exactly what was frozen; a marker no longer this run's is left
  const prior = switched?.priorMarker;
  await restoreMarker(
    deps.v2.markerStore,
    run.nonce,
    prior === undefined || prior === null
      ? null
      : new TextEncoder().encode(prior),
  );
  if (seedId !== undefined && switched?.seedCleared === true) {
    await restoreV3SeedMarker(deps.v3.provider, deps.v3.datastoreType, seedId);
    await saveSwitch(deps, { seedCleared: false });
  }
  if (switched?.configSwitched === true) {
    await deps.restoreConfig(switched.previousDatastore);
    await saveSwitch(deps, { configSwitched: false });
  }
  await deps.setAsideV3Copy();
  await deps.run.save({ state: "reverted" });
}

/** a lock already gone, or now another holder's, is left as it is */
async function releaseKept(
  deps: BucketSwitchDeps,
  locks: readonly RetainedLock[],
): Promise<void> {
  for (const kept of locks.filter((lock) => lock.retained)) {
    const lock = deps.v2.provider.createLock(deps.v2.datastorePath, {
      lockKey: GLOBAL_LOCK_KEY,
      ...(kept.namespace === undefined ? {} : { namespace: kept.namespace }),
    });
    const released = await lock.forceRelease(kept.nonce);
    if (!released) {
      logger.debug`The kept v2 lock ${lockName(kept)} was already gone`;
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

function lockName(lock: { readonly namespace?: string }): string {
  return lock.namespace === undefined
    ? GLOBAL_LOCK_KEY
    : `${lock.namespace}/${GLOBAL_LOCK_KEY}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

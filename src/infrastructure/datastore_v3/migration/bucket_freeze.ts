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

import type { ControlPlaneStore } from "../../../domain/datastore/control_plane_store.ts";
import { DATASTORE_FORMAT_MARKER_KEY } from "../../../domain/datastore/datastore_format.ts";
import type { DatastoreProvider } from "../../../domain/datastore/datastore_provider.ts";
import {
  type DistributedLock,
  type LockInfo,
  lockStillNames,
} from "../../../domain/datastore/distributed_lock.ts";
import {
  bridgesV3Replica,
  missingV3Capabilities,
} from "../../../domain/datastore/v3_hosting.ts";
import { getSwampLogger } from "../../logging/logger.ts";
import { hostnameOf, localProcess } from "../process_identity.ts";
import { assertV3BucketExtensionVersion } from "../../persistence/datastore_extension_version.ts";
import {
  describeProcesses,
  FreezeRefusedError,
  type ProcessRow,
  scanForOtherSwampProcesses,
} from "./v2_freeze.ts";

const logger = getSwampLogger(["datastore", "v3", "migration", "freeze"]);

/** long enough for a cut-over; waiters read it from the lock's body */
export const BUCKET_FREEZE_TTL_MS = 15 * 60 * 1000;

/** above any reader's format, so every guard-bearing v2 client refuses */
export const MIGRATING_MIN_READER_FORMAT = 1000;

/** v2 serve's own staleness for a heartbeat that names none */
export const SERVE_HEARTBEAT_STALE_MS = 90_000;

/** how far another host's clock may lag: a record is stale only past this too */
export const CLOCK_SKEW_MARGIN_MS = 5 * 60 * 1000;

export const GLOBAL_LOCK_KEY = ".datastore.lock";

/** a waiter for a lock another holder has gives up here, holding nothing */
const ACQUIRE_WAIT_MS = 5_000;

/** the control-plane store the marker and heartbeats are read through */
export type FreezeControlPlane = Pick<
  ControlPlaneStore,
  "get" | "put" | "delete" | "list"
>;

export interface BucketFreezeDeps {
  readonly provider: DatastoreProvider;
  readonly datastorePath: string;
  readonly namespace?: string;
  /**
   * the datastore-wide `_control/` store the format marker lives in: the
   * provider's own `datastoreControlPlaneStore()`, which core's push guard
   * leaves unwrapped so the freeze can write and restore its marker
   */
  readonly markerStore: FreezeControlPlane;
  /** every control-plane store a v2 serve's heartbeats may be in */
  readonly heartbeatStores: readonly FreezeControlPlane[];
  /** the per-model lock keys of the models being migrated */
  readonly modelLockKeys: readonly string[];
  readonly datastoreType: string;
  readonly extension: { readonly name?: string; readonly version?: string };
  readonly writtenBy: string;
  readonly host?: string;
  /** awaited before the marker is written, so a revert after a crash can find it */
  readonly onNonce?: (nonce: string) => Promise<void>;
  readonly scanProcesses?: () => Promise<ProcessRow[]>;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly signal?: AbortSignal;
}

interface HeldLock {
  readonly lock: DistributedLock;
  readonly taken: LockInfo;
  readonly key: string;
  readonly namespace: string | undefined;
}

/** each lock the freeze held, and whether it was kept past this process */
export interface FreezeReleaseOutcome {
  readonly locks: readonly {
    /** absent for the root lock */
    readonly namespace?: string;
    readonly nonce: string;
    readonly retained: boolean;
    /** why a lock asked to be kept was not: unsupported, or the retain's error */
    readonly notRetained?: string;
  }[];
}

/**
 * Freezes a v2 bucket datastore for its migration: its global lock is held and
 * a migration marker refuses every guard-bearing v2 client until release.
 */
export class BucketFreeze implements AsyncDisposable {
  readonly nonce: string;
  readonly startedAt: string;
  /** root `_control/` writes never take the v2 lock: the late-write check covers them */
  readonly coversRootControl = false as const;
  readonly #locks: readonly HeldLock[];
  readonly #deps: BucketFreezeDeps;
  readonly #prior: Uint8Array | null;
  readonly #lost = new AbortController();
  #watch: ReturnType<typeof setInterval> | undefined;
  #checking: Promise<void> | undefined;
  #released: Promise<FreezeReleaseOutcome> | undefined;
  #lockLost = false;

  constructor(
    deps: BucketFreezeDeps,
    locks: readonly HeldLock[],
    nonce: string,
    startedAt: string,
    prior: Uint8Array | null,
  ) {
    this.#deps = deps;
    this.#locks = locks;
    this.nonce = nonce;
    this.startedAt = startedAt;
    this.#prior = prior;
    const ttlMs = deps.ttlMs ?? BUCKET_FREEZE_TTL_MS;
    this.#watch = setInterval(() => this.#watchOnce(), Math.max(1, ttlMs / 6));
  }

  /** each global lock this freeze holds, by namespace and nonce, to record before release */
  get heldLocks(): readonly {
    readonly namespace?: string;
    readonly nonce: string;
  }[] {
    return this.#locks.map(({ taken, namespace }) => ({
      ...(namespace === undefined ? {} : { namespace }),
      nonce: taken.nonce!,
    }));
  }

  /** aborts once any check finds the hold lost or a v2 serve running */
  get signal(): AbortSignal {
    return this.#lost.signal;
  }

  /** refuses unless every lock still names this hold, the marker is ours and no v2 serve runs */
  async assertHeld(step: string): Promise<void> {
    if (this.#released !== undefined) {
      throw new FreezeRefusedError(
        `The migration freeze was released before ${step}. Nothing was changed.`,
      );
    }
    if (this.#lost.signal.aborted) throw this.#lost.signal.reason;
    try {
      await this.#check(step);
    } catch (error) {
      if (!this.#lost.signal.aborted) this.#lost.abort(error);
      throw error;
    }
  }

  async #check(step: string): Promise<void> {
    for (const { lock, taken, key } of this.#locks) {
      let current: LockInfo | null;
      try {
        current = await lock.inspect();
      } catch (error) {
        throw new FreezeRefusedError(
          `The v2 lock ${key} could not be read before ${step} (${
            messageOf(error)
          }), so the freeze can't be confirmed. Nothing was changed.`,
        );
      }
      if (!stillThisHold(current, taken)) {
        this.#lockLost = true;
        throw new FreezeRefusedError(
          `The v2 lock ${key} is no longer held by this migration before ${step}: ` +
            "another process took it, so v2 writes may have reopened. Nothing was changed.",
        );
      }
    }
    const marker = await readMarker(this.#deps.markerStore, this.#deps.signal);
    if (migratingNonceOf(marker) !== this.nonce) {
      throw new FreezeRefusedError(
        `The migration marker in _control/${DATASTORE_FORMAT_MARKER_KEY} is no longer this ` +
          `migration's before ${step}. Nothing was changed.`,
      );
    }
    await refuseRunningServe(this.#deps, step);
  }

  #watchOnce(): void {
    if (this.#checking !== undefined || this.#released !== undefined) return;
    // a check already failed has aborted the signal: nothing left to watch
    if (this.#lost.signal.aborted) return;
    this.#checking = this.#check("the periodic check")
      .catch((error) => {
        if (!this.#lost.signal.aborted) this.#lost.abort(error);
      })
      .finally(() => {
        this.#checking = undefined;
      });
  }

  /**
   * puts back the marker the freeze replaced, or with `moved` the moved marker,
   * so v2 goes from migrating to moved without opening; then the locks go, or
   * with `retainMs` are kept for their nonces where the lock can; idempotent
   */
  release(
    options: {
      readonly marker?: "moved";
      readonly movedTo?: string;
      readonly retainMs?: number;
    } = {},
  ): Promise<FreezeReleaseOutcome> {
    if (options.marker === "moved" && !options.movedTo) {
      return Promise.reject(
        new Error("Internal error: a moved marker needs movedTo"),
      );
    }
    if (options.retainMs !== undefined && options.marker !== "moved") {
      return Promise.reject(
        new Error("Internal error: only a moved release keeps its locks"),
      );
    }
    this.#released ??= this.#release(
      options.marker === "moved"
        ? new TextEncoder().encode(JSON.stringify({
          format: 2,
          minReaderFormat: MIGRATING_MIN_READER_FORMAT,
          writtenBy: this.#deps.writtenBy,
          movedTo: options.movedTo,
          nonce: this.nonce,
        }))
        : undefined,
      options.retainMs,
    );
    return this.#released;
  }

  async #release(
    replacement: Uint8Array | undefined,
    retainMs: number | undefined,
  ): Promise<FreezeReleaseOutcome> {
    if (this.#watch !== undefined) clearInterval(this.#watch);
    this.#watch = undefined;
    await this.#checking;
    const failures: unknown[] = [];
    try {
      const wrote = await restoreMarker(
        this.#deps.markerStore,
        this.nonce,
        replacement ?? this.#prior,
      );
      if (!wrote && replacement !== undefined) {
        failures.push(
          new FreezeRefusedError(
            "The migration marker no longer names this freeze, so the moved " +
              "marker was not written: v2 clients still open the old datastore.",
          ),
        );
      }
    } catch (error) {
      // the marker stays: every guard-bearing v2 client keeps refusing
      failures.push(error);
    }
    const outcome: FreezeReleaseOutcome["locks"][number][] = [];
    for (const { lock, taken, namespace } of [...this.#locks].reverse()) {
      const named = {
        ...(namespace === undefined ? {} : { namespace }),
        nonce: taken.nonce!,
      };
      try {
        // a lost lock is another holder's now: releasing it would remove theirs
        if (this.#lockLost || !stillThisHold(await lock.inspect(), taken)) {
          continue;
        }
        if (retainMs === undefined) {
          await lock.release();
          outcome.push({ ...named, retained: false });
        } else if (typeof lock.retain !== "function") {
          await lock.release();
          outcome.push({
            ...named,
            retained: false,
            notRetained: "the datastore extension's lock cannot be retained",
          });
        } else {
          try {
            await lock.retain(retainMs);
            outcome.push({ ...named, retained: true });
          } catch (error) {
            // the hold is given up and lapses at its TTL; the caller says so
            await lock.release().catch(() => {});
            outcome.push({
              ...named,
              retained: false,
              notRetained: messageOf(error),
            });
          }
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new FreezeReleaseError(failures);
    }
    return { locks: outcome };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.release();
  }
}

export class FreezeReleaseError extends Error {
  readonly failures: readonly unknown[];

  constructor(failures: readonly unknown[]) {
    super(
      `Releasing the migration freeze failed: ${
        failures.map(messageOf).join("; ")
      }. A marker left in _control/${DATASTORE_FORMAT_MARKER_KEY} keeps v2 clients refusing ` +
        "until `swamp datastore migrate-v3 revert` clears it.",
    );
    this.name = "FreezeReleaseError";
    this.failures = failures;
  }
}

/**
 * Refuses, before any lock, on an extension that can't take part, another swamp
 * on this machine or a running v2 serve; then holds the global lock(s), refuses
 * a held per-model lock and writes the migration marker.
 */
export async function holdBucketFreeze(
  deps: BucketFreezeDeps,
): Promise<BucketFreeze> {
  refuseExtension(deps);
  const others = await (deps.scanProcesses ?? scanForOtherSwampProcesses)();
  if (others.length > 0) {
    throw new FreezeRefusedError(
      `Other swamp processes are running on this machine: ${
        describeProcesses(others)
      }. Stop them and migrate again. Nothing was changed.`,
    );
  }
  await refuseRunningServe(deps, "the freeze");
  const ttlMs = deps.ttlMs ?? BUCKET_FREEZE_TTL_MS;
  const locks: HeldLock[] = [];
  let marking: { nonce: string; prior: Uint8Array | null } | undefined;
  let freeze: BucketFreeze | undefined;
  try {
    locks.push(await takeLock(deps, ttlMs, undefined));
    if (deps.namespace !== undefined && deps.namespace.length > 0) {
      locks.push(await takeLock(deps, ttlMs, deps.namespace));
    }
    await refuseHeldModelLocks(deps, ttlMs);
    const nonce = locks[0].taken.nonce!;
    await deps.onNonce?.(nonce);
    const prior = await readMarker(deps.markerStore, deps.signal);
    refuseMigratedPrior(prior);
    const startedAt = new Date((deps.now ?? Date.now)()).toISOString();
    marking = { nonce, prior };
    await deps.markerStore.put(
      DATASTORE_FORMAT_MARKER_KEY,
      new TextEncoder().encode(JSON.stringify({
        format: 2,
        minReaderFormat: MIGRATING_MIN_READER_FORMAT,
        writtenBy: deps.writtenBy,
        migrating: {
          startedAt,
          host: deps.host ?? hostnameOf(await localProcess()),
          nonce,
        },
      })),
    );
    freeze = new BucketFreeze(deps, locks, nonce, startedAt, prior);
    await freeze.assertHeld("the freeze");
    return freeze;
  } catch (error) {
    if (freeze !== undefined) {
      await freeze.release().catch((released) => {
        logger
          .warn`Releasing a freeze that failed its first check failed: ${released}`;
      });
    } else {
      if (marking !== undefined) {
        await restoreMarker(deps.markerStore, marking.nonce, marking.prior)
          .catch((restore) => {
            logger
              .warn`Restoring the datastore format marker after a refused freeze failed: ${restore}`;
          });
      }
      for (const { lock } of [...locks].reverse()) {
        await lock.release().catch((released) => {
          logger
            .warn`Releasing the v2 lock after a refused freeze failed: ${released}`;
        });
      }
    }
    throw error;
  }
}

/** the nonce too, and both defined: a lock with no nonce can't be told from another */
function stillThisHold(current: LockInfo | null, taken: LockInfo): boolean {
  return lockStillNames(current, taken) && current?.nonce !== undefined &&
    current.nonce === taken.nonce;
}

/** another run's migration, a moved datastore or a v3 one is never migrated over */
function refuseMigratedPrior(prior: Uint8Array | null): void {
  if (prior === null) return;
  let record;
  try {
    record = JSON.parse(new TextDecoder().decode(prior));
  } catch {
    throw new FreezeRefusedError(
      `The datastore format marker _control/${DATASTORE_FORMAT_MARKER_KEY} is not ` +
        "valid JSON, so the datastore's state can't be told. Nothing was changed.",
    );
  }
  if (record?.migrating !== undefined) {
    throw new FreezeRefusedError(
      `Another migration of this datastore started at ${
        String(record.migrating.startedAt)
      } on ${String(record.migrating.host)} and was never finished or ` +
        "reverted. Revert it first (`swamp datastore migrate-v3 revert`). " +
        "Nothing was changed.",
    );
  }
  if (typeof record?.movedTo === "string") {
    throw new FreezeRefusedError(
      `This datastore has already moved to ${record.movedTo}. Nothing was changed.`,
    );
  }
  const required = record?.minReaderFormat ?? record?.format;
  if (typeof required === "number" && required >= 3) {
    throw new FreezeRefusedError(
      `This datastore is already format ${required}, not v2. Nothing was changed.`,
    );
  }
}

/** for revert after a crash: removes a migrating or moved marker only while it carries `nonce` */
export async function clearMigrationMarker(
  store: FreezeControlPlane,
  nonce: string,
): Promise<boolean> {
  const marker = await readMarker(store);
  if (migratingNonceOf(marker) !== nonce) return false;
  await store.delete(DATASTORE_FORMAT_MARKER_KEY);
  return true;
}

function refuseExtension(deps: BucketFreezeDeps): void {
  const missing = missingV3Capabilities(deps.provider);
  // without a bucket replica, nothing but a kept v2 lock stops an old binary
  // writing v2 after the switch
  if (
    bridgesV3Replica(deps.provider) &&
    typeof deps.provider.createLock(deps.datastorePath, {
        lockKey: GLOBAL_LOCK_KEY,
      }).retain !== "function"
  ) {
    missing.push("a lock that can be retained (retain())");
  }
  if (missing.length > 0) {
    throw new FreezeRefusedError(
      `The ${deps.datastoreType} datastore extension can't be migrated: it lacks ${
        missing.join(", ")
      }. Update it and migrate again. Nothing was changed.`,
    );
  }
  try {
    assertV3BucketExtensionVersion(
      deps.extension.version,
      deps.datastoreType,
      undefined,
      deps.extension.name,
    );
  } catch (error) {
    throw new FreezeRefusedError(`${messageOf(error)} Nothing was changed.`);
  }
}

async function takeLock(
  deps: BucketFreezeDeps,
  ttlMs: number,
  namespace: string | undefined,
): Promise<HeldLock> {
  const key = namespace ? `${namespace}/${GLOBAL_LOCK_KEY}` : GLOBAL_LOCK_KEY;
  const lock = deps.provider.createLock(deps.datastorePath, {
    lockKey: GLOBAL_LOCK_KEY,
    ...(namespace ? { namespace } : {}),
    ttlMs,
    maxWaitMs: ACQUIRE_WAIT_MS,
  });
  try {
    await lock.acquire(deps.signal);
  } catch (error) {
    throw new FreezeRefusedError(
      `Another swamp holds the v2 datastore's lock ${key}: ${
        messageOf(error)
      }. Stop it and migrate again. Nothing was changed.`,
    );
  }
  let taken: LockInfo | null;
  try {
    taken = await lock.inspect();
  } catch (error) {
    await lock.release().catch((released) => {
      logger.warn`Releasing a v2 lock the freeze refused failed: ${released}`;
    });
    throw new FreezeRefusedError(
      `The v2 lock ${key} could not be read back after it was taken (${
        messageOf(error)
      }). Nothing was changed.`,
    );
  }
  if (taken === null || taken.nonce === undefined) {
    await lock.release().catch((released) => {
      logger.warn`Releasing a v2 lock the freeze refused failed: ${released}`;
    });
    throw new FreezeRefusedError(
      `The v2 lock ${key} carries no nonce, so a lost hold couldn't be told ` +
        "from a kept one. Update the datastore extension. Nothing was changed.",
    );
  }
  return { lock, taken, key, namespace };
}

async function refuseHeldModelLocks(
  deps: BucketFreezeDeps,
  ttlMs: number,
): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const held: string[] = [];
  for (const key of deps.modelLockKeys) {
    const info = await deps.provider.createLock(deps.datastorePath, {
      lockKey: key,
      ttlMs,
    }).inspect();
    if (info === null) continue;
    const acquired = new Date(info.acquiredAt).getTime();
    // a lock that doesn't say when it was taken, or by whom, is held, never assumed stale
    if (
      info.holderUnknown === true || !Number.isFinite(acquired) ||
      typeof info.ttlMs !== "number" || !Number.isFinite(info.ttlMs) ||
      now - acquired <= info.ttlMs + CLOCK_SKEW_MARGIN_MS
    ) {
      held.push(key);
    }
  }
  if (held.length > 0) {
    throw new FreezeRefusedError(
      `Per-model locks are held: ${
        held.join(", ")
      }. Wait for those runs to finish and migrate again. Nothing was changed.`,
    );
  }
}

/** any fresh heartbeat, or a store that can't be read, refuses */
async function refuseRunningServe(
  deps: BucketFreezeDeps,
  step: string,
): Promise<void> {
  const now = (deps.now ?? Date.now)();
  for (const store of deps.heartbeatStores) {
    let keys: string[];
    try {
      keys = await store.list("heartbeats/");
    } catch (error) {
      throw new FreezeRefusedError(
        `v2 serve heartbeats could not be read before ${step} (${
          messageOf(error)
        }), so a running serve can't be ruled out. Nothing was changed.`,
      );
    }
    for (const key of keys) {
      let bytes: Uint8Array | null;
      try {
        bytes = await store.get(key);
      } catch (error) {
        throw new FreezeRefusedError(
          `The v2 serve heartbeat ${key} could not be read before ${step} (${
            messageOf(error)
          }). Nothing was changed.`,
        );
      }
      if (bytes === null) continue;
      // judged as if this host's clock were behind theirs: refusing errs safe
      const fresh = serveHeartbeatFresh(bytes, now - CLOCK_SKEW_MARGIN_MS);
      if (fresh === undefined) {
        throw new FreezeRefusedError(
          `The v2 serve heartbeat ${key} is not readable, so a running serve can't be ` +
            "ruled out. Remove it once no serve runs and migrate again. Nothing was changed.",
        );
      }
      if (fresh) {
        throw new FreezeRefusedError(
          `A v2 serve is running (heartbeat ${key}). Stop it and migrate ` +
            "again. Nothing was changed.",
        );
      }
    }
  }
}

/**
 * serve's own rule for a heartbeat record: a stopped one is dead, any other is
 * live until its staleTtlMs (90 s when unnamed) passes; undefined when the
 * record can't be read, which refuses rather than assuming no serve
 */
export function serveHeartbeatFresh(
  bytes: Uint8Array,
  now: number,
): boolean | undefined {
  let record;
  try {
    record = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof record !== "object" || record === null) return undefined;
  if (typeof record.stoppedAt === "string") return false;
  const at = new Date(record.heartbeatAt).getTime();
  if (!Number.isFinite(at)) return undefined;
  const staleMs = typeof record.staleTtlMs === "number" && record.staleTtlMs > 0
    ? record.staleTtlMs
    : SERVE_HEARTBEAT_STALE_MS;
  return now - at <= staleMs;
}

async function readMarker(
  store: FreezeControlPlane,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  try {
    return await store.get(
      DATASTORE_FORMAT_MARKER_KEY,
      signal ? { signal } : undefined,
    );
  } catch (error) {
    throw new FreezeRefusedError(
      `The datastore format marker could not be read (${
        messageOf(error)
      }). Nothing was changed.`,
    );
  }
}

function migratingNonceOf(bytes: Uint8Array | null): string | undefined {
  if (bytes === null) return undefined;
  try {
    const record = JSON.parse(new TextDecoder().decode(bytes));
    const nonce = record?.migrating?.nonce ?? record?.nonce;
    return typeof nonce === "string" ? nonce : undefined;
  } catch {
    return undefined;
  }
}

/** puts back exactly what the freeze replaced, only while the marker is still this freeze's */
export async function restoreMarker(
  store: FreezeControlPlane,
  nonce: string,
  prior: Uint8Array | null,
): Promise<boolean> {
  const current = await readMarker(store);
  if (migratingNonceOf(current) !== nonce) return false;
  if (prior === null) await store.delete(DATASTORE_FORMAT_MARKER_KEY);
  else await store.put(DATASTORE_FORMAT_MARKER_KEY, prior);
  return true;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

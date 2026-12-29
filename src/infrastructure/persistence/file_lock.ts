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

import { lockHolderName } from "./lock_holder_name.ts";
import { hostname } from "node:os";
import { basename, dirname, join } from "@std/path";
import { ensureDir } from "@std/fs";
import type {
  DistributedLock,
  LockInfo,
  LockOptions,
} from "../../domain/datastore/distributed_lock.ts";
import { markErrorPaths } from "../../domain/errors.ts";
import {
  assertRetainTtl,
  LockTimeoutError,
  MAX_LOCK_SKIPPING,
} from "../../domain/datastore/distributed_lock.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";
import { makeDirectories } from "./make_directories.ts";
import { syncDirectoryStrict } from "./sync_directory.ts";
import { getSwampLogger } from "../logging/logger.ts";
import {
  parseProcessIdentity,
  type ProcessIdentity,
} from "../../domain/datastore_v3/process_liveness.ts";
import {
  judgeRecorded,
  localProcess,
} from "../datastore_v3/process_identity.ts";
import {
  defaultTicketTtlMs,
  fsLockQueueOps,
  LockQueue,
  lockQueueDir,
  type LockQueueOps,
} from "./lock_queue.ts";
import { currentRunProgress } from "../../domain/remote/run_progress.ts";
import {
  observeDiagnosticPhase,
  startDiagnosticPhase,
} from "../../domain/diagnostics/diagnostic_phase.ts";

// Nonces are used only to join diagnostics to a locally observed acquisition.
// A process ID alone cannot distinguish concurrent runs in one serve process.
const observedOwners = new Map<string, string>();

export const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_RETRY_INTERVAL_MS = 1_000;
const DEFAULT_MAX_WAIT_MS = 60_000;
const DEFAULT_LOCK_PATH = ".datastore.lock";
const DEFAULT_MAX_BACKOFF_MS = 8_000;
const JITTER_FACTOR = 0.25;
/** each level is reached only by a claimant crashing mid-reclaim */
const MAX_CLAIM_DEPTH = 4;

export interface FileLockOptions extends LockOptions {
  maxBackoffMs?: number;
  diagnosticKind?: "auto_definition" | "file";
  /**
   * create the lock directory one level at a time, syncing each created
   * directory's parent so its entry is durable; the per-model lock sets it on a
   * durable v2 datastore
   */
  syncCreatedDirectories?: boolean;
  /**
   * debug for a caller that retries on its own schedule and reports a timeout
   * itself, so waiting is not news on every attempt
   */
  contentionLogLevel?: "warn" | "debug";
  /**
   * waiters take the lock in arrival order through a ticket queue beside it;
   * only the queue's head tries the lock, so it alone polls at headMaxBackoffMs
   */
  fairQueue?: boolean;
  headMaxBackoffMs?: number;
  /** how long a queued ticket's heartbeat may stand still before it is dead */
  ticketTtlMs?: number;
  /**
   * called once when the file is found gone or naming another holder while this
   * lock is held; heldBy is that holder, undefined when the file is gone
   */
  onLost?: (heldBy: LockInfo | undefined) => void;
}

/**
 * jitter scales the backoff by plus or minus 25%; the sleep is clamped to the
 * remaining wait and the cap, and the next backoff doubles up to the cap
 */
export function nextBackoffSleep(
  currentBackoffMs: number,
  jitterSample: number,
  remainingMs: number,
  maxBackoffMs: number,
): { sleepMs: number; nextBackoffMs: number } {
  const jitter = 1 + (jitterSample * 2 - 1) * JITTER_FACTOR;
  const sleepMs = Math.min(
    currentBackoffMs * jitter,
    remainingMs,
    maxBackoffMs,
  );
  return {
    sleepMs,
    nextBackoffMs: Math.min(currentBackoffMs * 2, maxBackoffMs),
  };
}

function buildLockInfo(
  ttlMs: number,
  nonce: string,
  process: ProcessIdentity | undefined,
  skipping?: readonly string[],
): LockInfo {
  const host = hostname();
  return {
    holder: `${lockHolderName()}@${host}`,
    hostname: host,
    pid: Deno.pid,
    acquiredAt: new Date().toISOString(),
    ttlMs,
    nonce,
    ...(process !== undefined ? { process } : {}),
    ...(skipping && skipping.length > 0 ? { skipping: [...skipping] } : {}),
  };
}

export type LockFileState =
  | { kind: "absent" }
  | { kind: "readable"; info: LockInfo }
  | { kind: "unreadable"; fresh: boolean; mtimeMs: number };

/**
 * a live holder's file is briefly empty or partial around create and each
 * heartbeat rewrite, so an unreadable file counts as held until untouched for a
 * full ttl
 */
export async function readLockFileState(
  path: string,
  ttlMs: number,
): Promise<LockFileState> {
  try {
    const info: unknown = JSON.parse(await Deno.readTextFile(path));
    if (typeof info === "object" && info !== null) {
      return { kind: "readable", info: info as LockInfo };
    }
  } catch {
    // Fall through: missing, or present but unreadable
  }
  let mtimeMs: number;
  try {
    mtimeMs = (await Deno.stat(path)).mtime?.getTime() ?? 0;
  } catch {
    return { kind: "absent" };
  }
  return { kind: "unreadable", fresh: Date.now() - mtimeMs <= ttlMs, mtimeMs };
}

/**
 * on Windows, creating a file another process is deleting fails with Access
 * Denied, not AlreadyExists: contention while the file exists, one more create
 * once it is gone
 */
export async function classifyLockCreateError(
  error: unknown,
  lockPath: string,
  isWindows: boolean,
): Promise<"contention" | "retry" | "error"> {
  if (error instanceof Deno.errors.AlreadyExists) return "contention";
  if (!isWindows || !(error instanceof Deno.errors.PermissionDenied)) {
    return "error";
  }
  try {
    await Deno.stat(lockPath);
    return "contention";
  } catch (statError) {
    return statError instanceof Deno.errors.PermissionDenied
      ? "contention"
      : "retry";
  }
}

/**
 * a Windows Access Denied with no lock file left is retried once; a genuine
 * permission error fails the second create too and is thrown
 */
export async function createLockFileExclusive(
  lockPath: string,
  isWindows: boolean,
  open: (path: string, options: Deno.OpenOptions) => Promise<Deno.FsFile> =
    Deno.open,
): Promise<Deno.FsFile | null> {
  for (let attempt = 1;; attempt++) {
    try {
      return await open(lockPath, { createNew: true, write: true });
    } catch (error) {
      const outcome = await classifyLockCreateError(
        error,
        lockPath,
        isWindows,
      );
      if (outcome === "contention") return null;
      if (outcome === "retry" && attempt === 1) continue;
      throw error;
    }
  }
}

export interface LockFileHandle {
  write(bytes: Uint8Array): Promise<void>;
  close(): void;
}

/**
 * the file operations lock creation, stale reclaim and forceRelease go
 * through; create and write are separate so a just-created empty file can be
 * observed
 */
export interface LockFileOps {
  readState(path: string, ttlMs: number): Promise<LockFileState>;
  /** null when a file is already at the path */
  createExclusive(path: string): Promise<LockFileHandle | null>;
  remove(path: string): Promise<void>;
  /**
   * how long ago the file was written, by the clock of the filesystem that
   * stamped it; undefined when that cannot be told
   */
  msSinceWrite(path: string): Promise<number | undefined>;
}

export const fsLockFileOps: LockFileOps = {
  readState: readLockFileState,
  createExclusive: async (path) => {
    const file = await createLockFileExclusive(
      path,
      Deno.build.os === "windows",
    );
    if (!file) return null;
    return {
      write: async (bytes) => {
        await file.write(bytes);
      },
      close: () => file.close(),
    };
  },
  remove: (path) => Deno.remove(path),
  msSinceWrite: async (path) => {
    // named as an atomic write's temp file, which sync and sweeps ignore
    const probe = join(dirname(path), `.${crypto.randomUUID()}.tmp`);
    try {
      const written = (await Deno.stat(path)).mtime;
      await Deno.writeTextFile(probe, "", { createNew: true });
      const now = (await Deno.stat(probe)).mtime;
      return written === null || now === null
        ? undefined
        : now.getTime() - written.getTime();
    } catch {
      return undefined;
    } finally {
      await Deno.remove(probe).catch(() => {});
    }
  },
};

type PresentLockFileState = Exclude<LockFileState, { kind: "absent" }>;

/**
 * derived only from what one read returned, so every waiter that read the same
 * file derives the same identity
 */
function lockFileIdentity(state: PresentLockFileState): string {
  if (state.kind === "unreadable") return `unreadable:${state.mtimeMs}`;
  return state.info.nonce
    ? `nonce:${state.info.nonce}`
    : `record:${JSON.stringify(state.info)}`;
}

/**
 * shaped like an atomic-write temp file so the datastore's checkout-local rules
 * and temp sweeps already treat it as transient
 */
export async function reclaimClaimName(
  lockFileName: string,
  identity: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${lockFileName}\n${identity}`),
  );
  const hex = Array.from(
    new Uint8Array(digest).subarray(0, 16),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return `.${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${
    hex.slice(16, 20)
  }-${hex.slice(20, 32)}.tmp`;
}

/**
 * staleness: a holder that has not rewritten the file for ttlMs is assumed
 * crashed; the heartbeat rewrites it every ttlMs/3
 */
export class FileLock implements DistributedLock {
  private readonly lockPath: string;
  private readonly ttlMs: number;
  /**
   * readable so callers' lock policy can be asserted without timing the acquire
   * loop
   */
  readonly retryIntervalMs: number;
  readonly maxBackoffMs: number;
  private readonly maxWaitMs: number;
  private readonly diagnosticKind: "auto_definition" | "file";
  readonly syncCreatedDirectories: boolean;
  private readonly contentionLogLevel: "warn" | "debug";
  readonly fairQueue: boolean;
  readonly headMaxBackoffMs: number;
  private readonly ticketTtlMs: number;
  private readonly basePath: string;
  private readonly namespace: string | undefined;
  private readonly lockFile: string;
  private heartbeatId: ReturnType<typeof setInterval> | undefined;
  private held = false;
  private releasing = false;
  private nonce: string | undefined;
  /** kept from the create, so no rewrite awaits between its check and its write */
  private identity: ProcessIdentity | undefined;
  private skipping: readonly string[] | undefined;
  private lost = false;
  private readonly onLost: FileLockOptions["onLost"];
  private readonly observations = new Map<
    string,
    { readonly record: string; readonly writtenMs: number }
  >();
  private rewrites: Promise<unknown> = Promise.resolve();

  constructor(
    basePath: string,
    options?: FileLockOptions,
    private readonly ops: LockFileOps = fsLockFileOps,
    private readonly queueOps: LockQueueOps = fsLockQueueOps,
  ) {
    const lockFile = options?.lockKey ?? DEFAULT_LOCK_PATH;
    const ns = options?.namespace;
    this.basePath = basePath;
    this.namespace = ns;
    this.lockFile = lockFile;
    this.lockPath = ns
      ? join(basePath, ns, lockFile)
      : join(basePath, lockFile);
    this.ttlMs = options?.ttlMs ?? DEFAULT_LOCK_TTL_MS;
    this.retryIntervalMs = options?.retryIntervalMs ??
      DEFAULT_RETRY_INTERVAL_MS;
    this.maxBackoffMs = options?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.maxWaitMs = options?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.diagnosticKind = options?.diagnosticKind ?? "file";
    this.syncCreatedDirectories = options?.syncCreatedDirectories ?? false;
    this.contentionLogLevel = options?.contentionLogLevel ?? "warn";
    this.fairQueue = options?.fairQueue ?? false;
    this.headMaxBackoffMs = options?.headMaxBackoffMs ?? this.maxBackoffMs;
    this.ticketTtlMs = options?.ticketTtlMs ?? defaultTicketTtlMs();
    this.onLost = options?.onLost;
  }

  private async ensureLockDir(): Promise<void> {
    const dir = dirname(this.lockPath);
    if (this.syncCreatedDirectories) {
      await makeDirectories(dir, syncDirectoryStrict);
    } else {
      await ensureDir(dir);
    }
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    const details: { resource: string; holderRunId?: string } = {
      resource: this.lockPath,
    };
    const leave = currentRunProgress()?.enter("waiting_for_lock", details);
    const wait = startDiagnosticPhase("lock_wait", {
      "swamp.diagnostic.lock_kind": this.diagnosticKind,
    });
    const attempts = { retries: 0 };
    try {
      await wait.run(() => this.acquireObserved(details, attempts, signal));
      wait.attributes({
        "swamp.diagnostic.acquired": true,
        "swamp.diagnostic.retries": attempts.retries,
      });
      wait.end();
    } catch (error) {
      wait.attributes({
        "swamp.diagnostic.acquired": false,
        "swamp.diagnostic.retries": attempts.retries,
      });
      // Running out of wait is the lock's deadline, not a failure.
      if (error instanceof LockTimeoutError) wait.end("timeout");
      else wait.fail(error);
      throw error;
    } finally {
      leave?.();
    }
  }

  private async acquireObserved(
    details: { holderRunId?: string },
    attempts: { retries: number },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const startTime = Date.now();
    this.releasing = false;

    await this.ensureLockDir();

    const nonce = crypto.randomUUID();
    if (this.fairQueue) {
      const queue = new LockQueue(
        await lockQueueDir(this.basePath, this.namespace, this.lockFile),
        this.ticketTtlMs,
        this.queueOps,
      );
      if (await queue.isEmpty() && await this.tryCreate(nonce)) return;
      await this.acquireQueued(
        queue,
        nonce,
        startTime,
        details,
        attempts,
        signal,
      );
      return;
    }
    let contentionLogged = false;
    let retryCount = 0;
    let currentBackoff = this.retryIntervalMs;

    while (true) {
      signal?.throwIfAborted();
      // checked on every iteration, including retries after stale lock cleanup
      const elapsed = Date.now() - startTime;
      if (elapsed >= this.maxWaitMs) {
        const existing = await this.readLockFile();
        throw markErrorPaths(
          new LockTimeoutError(this.lockPath, existing, elapsed),
          [this.lockPath],
        );
      }

      if (await this.tryCreate(nonce)) {
        this.logAcquired(retryCount, startTime);
        return;
      }

      retryCount++;
      attempts.retries = retryCount;

      const holder = await this.clearStaleHolder();
      if (holder === "cleared") continue;
      details.holderRunId = holder !== "unreadable" && holder.nonce
        ? observedOwners.get(holder.nonce)
        : undefined;

      if (holder !== "unreadable" && !contentionLogged) {
        this.logWaiting(holder);
        contentionLogged = true;
      }

      const remaining = this.maxWaitMs - (Date.now() - startTime);
      const { sleepMs, nextBackoffMs } = nextBackoffSleep(
        currentBackoff,
        Math.random(),
        remaining,
        this.maxBackoffMs,
      );
      if (sleepMs > 0) await sleepUnlessAborted(sleepMs, signal);
      currentBackoff = nextBackoffMs;
    }
  }

  /**
   * the ticket is left only once the lock file exists, so a newcomer sees a
   * queue or a held lock, never a gap it can take the lock through first
   */
  private async acquireQueued(
    queue: LockQueue,
    nonce: string,
    startTime: number,
    details: { holderRunId?: string },
    attempts: { retries: number },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    let contentionLogged = false;
    let retryCount = 0;
    let currentBackoff = this.retryIntervalMs;
    let wasHead = false;
    await queue.enqueue();
    try {
      while (true) {
        signal?.throwIfAborted();
        const elapsed = Date.now() - startTime;
        if (elapsed >= this.maxWaitMs) {
          const existing = await this.readLockFile();
          throw markErrorPaths(
            new LockTimeoutError(this.lockPath, existing, elapsed),
            [this.lockPath],
          );
        }

        const position = await queue.headCheck();
        let holder: "cleared" | "unreadable" | LockInfo | null;
        if (position.head) {
          if (!wasHead) currentBackoff = this.retryIntervalMs;
          wasHead = true;
          if (await this.tryCreate(nonce)) {
            this.logAcquired(retryCount, startTime);
            return;
          }
          holder = await this.clearStaleHolder();
        } else {
          wasHead = false;
          const state = await this.ops.readState(this.lockPath, this.ttlMs);
          holder = state.kind === "readable" ? state.info : null;
        }
        retryCount++;
        attempts.retries = retryCount;
        if (holder === "cleared") continue;
        if (holder !== null && holder !== "unreadable") {
          details.holderRunId = holder.nonce
            ? observedOwners.get(holder.nonce)
            : undefined;
          if (!contentionLogged) {
            this.logWaiting(holder);
            contentionLogged = true;
          }
        }

        const remaining = this.maxWaitMs - (Date.now() - startTime);
        const { sleepMs, nextBackoffMs } = nextBackoffSleep(
          currentBackoff,
          Math.random(),
          remaining,
          position.head ? this.headMaxBackoffMs : this.maxBackoffMs,
        );
        if (sleepMs > 0) await sleepUnlessAborted(sleepMs, signal);
        currentBackoff = nextBackoffMs;
      }
    } finally {
      await queue.leave();
    }
  }

  private logAcquired(retryCount: number, startTime: number): void {
    if (retryCount === 0) return;
    const waitMs = Date.now() - startTime;
    const logger = getSwampLogger(["datastore", "lock"]);
    if (this.contentionLogLevel === "debug") {
      logger
        .debug`Acquired lock ${this.lockPath} after ${retryCount} retries (${waitMs}ms)`;
    } else {
      logger
        .info`Acquired lock ${this.lockPath} after ${retryCount} retries (${waitMs}ms)`;
    }
  }

  private logWaiting(holder: LockInfo): void {
    const ageMs = Date.now() - new Date(holder.acquiredAt).getTime();
    const logger = getSwampLogger(["datastore", "lock"]);
    if (this.contentionLogLevel === "debug") {
      logger
        .debug`Waiting for lock ${this.lockPath} held by ${holder.holder} (pid ${holder.pid}, acquired ${ageMs}ms ago)`;
    } else {
      logger
        .warn`Waiting for lock ${this.lockPath} held by ${holder.holder} (pid ${holder.pid}, acquired ${ageMs}ms ago)`;
    }
  }

  /** yieldToQueue: with a fair queue, a waiter already queued keeps its turn */
  async tryAcquire(options?: { yieldToQueue?: boolean }): Promise<boolean> {
    this.releasing = false;
    await this.ensureLockDir();
    if (options?.yieldToQueue === true && this.fairQueue) {
      const queue = new LockQueue(
        await lockQueueDir(this.basePath, this.namespace, this.lockFile),
        this.ticketTtlMs,
        this.queueOps,
      );
      if (!(await queue.isEmpty())) return false;
    }
    const nonce = crypto.randomUUID();
    if (await this.tryCreate(nonce)) return true;
    if (await this.clearStaleHolder() !== "cleared") return false;
    return await this.tryCreate(nonce);
  }

  async release(): Promise<void> {
    // set releasing before stopping the heartbeat so an in-flight extend sees
    // it and skips writing, which would orphan the lock file
    this.releasing = true;
    this.stopHeartbeat();
    // Let a rewrite already under way finish first. One that replaced the
    // file after this removed it could otherwise overwrite, and then
    // remove, a lock another process had taken in between.
    await this.rewrites;

    if (!this.held) return;
    // overtaken since the last heartbeat: the file is another holder's to remove
    const overtaken = this.nonce !== undefined &&
      (await this.readOwnership(this.nonce)).kind === "lost";
    this.held = false;
    if (this.nonce) observedOwners.delete(this.nonce);
    this.nonce = undefined;
    this.skipping = undefined;
    if (overtaken) return;

    try {
      await Deno.remove(this.lockPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        // NotFound is expected; other errors are logged so operators can
        // investigate
        const logger = getSwampLogger(["datastore", "lock"]);
        logger.warn(
          "Failed to delete lock {path} during release: {error}",
          {
            path: this.lockPath,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await observeDiagnosticPhase("lock_held", {
        "swamp.diagnostic.lock_kind": this.diagnosticKind,
      }, () => fn());
    } finally {
      await this.release();
    }
  }

  get heldNonce(): string | undefined {
    return this.held ? this.nonce : undefined;
  }

  /**
   * the file is replaced whole, never rewritten in place, since a reader
   * catching it mid-write would take the lock for absent
   */
  rekey(): Promise<string | undefined> {
    return this.rewriting(async () => {
      if (!await this.stillOwned()) return undefined;
      const retired = this.nonce!;
      const nonce = crypto.randomUUID();
      await this.replaceLockFile(
        buildLockInfo(this.ttlMs, nonce, this.identity, this.skipping),
      );
      if (!await this.keptAfterWrite()) return undefined;
      this.nonce = nonce;
      const owner = observedOwners.get(retired);
      observedOwners.delete(retired);
      if (owner) observedOwners.set(nonce, owner);
      return retired;
    });
  }

  async publishSkipping(nonces: readonly string[]): Promise<void> {
    await this.rewriting(async () => {
      if (!await this.stillOwned()) return;
      this.skipping = nonces.slice(0, MAX_LOCK_SKIPPING);
      await this.replaceLockFile(
        buildLockInfo(this.ttlMs, this.nonce!, this.identity, this.skipping),
      );
      await this.keptAfterWrite();
    });
  }

  /**
   * runs after any rewrite under way so the heartbeat never compares the file
   * against a nonce rekey is changing and revokes a lock this instance still
   * holds
   */
  private rewriting<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.rewrites.then(fn, fn);
    this.rewrites = run.catch(() => {});
    return run;
  }

  /**
   * reads the file again, so a loss since the last heartbeat is found before
   * the work under the lock is called done; a lock already released is not lost
   */
  confirmHeld(): Promise<"held" | "lost" | "unknown" | "released"> {
    return this.rewriting(async () => {
      if (this.lost) return "lost";
      if (!this.held || !this.nonce || this.releasing) return "released";
      if (await this.stillOwned()) return "held";
      if (this.releasing) return "released";
      return this.lost ? "lost" : "unknown";
    });
  }

  /** a file that is gone is lost; one that cannot be read, or holds no record, proves nothing */
  private async readOwnership(nonce: string): Promise<
    { kind: "ours" | "unknown" } | { kind: "lost"; heldBy?: LockInfo }
  > {
    let content: string;
    try {
      content = await Deno.readTextFile(this.lockPath);
    } catch (error) {
      return {
        kind: error instanceof Deno.errors.NotFound ? "lost" : "unknown",
      };
    }
    try {
      const info: unknown = JSON.parse(content);
      if (typeof info !== "object" || info === null) return { kind: "unknown" };
      const heldBy = info as LockInfo;
      return heldBy.nonce === nonce ? { kind: "ours" } : {
        kind: "lost",
        heldBy,
      };
    } catch {
      return { kind: "unknown" };
    }
  }

  private async stillOwned(): Promise<boolean> {
    if (!this.held || !this.nonce || this.releasing) return false;
    const owner = await this.readOwnership(this.nonce);
    if (this.releasing) return false;
    if (owner.kind === "lost") {
      observedOwners.delete(this.nonce);
      this.held = false;
      this.lost = true;
      this.stopHeartbeat();
      this.onLost?.(owner.heldBy);
    }
    return owner.kind === "ours";
  }

  /**
   * replaced through a temp file and rename so a reader never sees it partly
   * written; if Windows refuses the rename onto an open file, it is rewritten
   * in place
   */
  private async replaceLockFile(info: LockInfo): Promise<void> {
    const content = JSON.stringify(info, null, 2);
    try {
      await atomicWriteTextFile(this.lockPath, content);
    } catch (error) {
      if (Deno.build.os !== "windows") throw error;
      await Deno.writeTextFile(this.lockPath, content);
    }
  }

  private async keptAfterWrite(): Promise<boolean> {
    if (this.held) return true;
    try {
      await Deno.remove(this.lockPath);
    } catch {
      // Best-effort cleanup
    }
    return false;
  }

  /**
   * a lock file its holder is still writing cannot name that holder, so it is
   * reported as held by an unknown holder (holderUnknown, no nonce) rather than
   * as no lock
   */
  async inspect(): Promise<LockInfo | null> {
    const state = await readLockFileState(this.lockPath, this.ttlMs);
    if (state.kind === "readable") return state.info;
    if (state.kind === "absent" || !state.fresh) return null;
    return {
      holder: "unknown (lock file is being written)",
      hostname: "unknown",
      pid: 0,
      acquiredAt: new Date(state.mtimeMs).toISOString(),
      ttlMs: this.ttlMs,
      holderUnknown: true,
    };
  }

  /**
   * queued behind any heartbeat rewrite, so no tick can follow it with a
   * short TTL. A waiter on this kernel still takes the lock once this process
   * exits: the retain holds only against other kernels
   */
  async retain(ttlMs: number): Promise<void> {
    assertRetainTtl(ttlMs);
    await this.rewriting(async () => {
      if (!await this.stillOwned()) {
        throw markErrorPaths(
          new Error(
            `Lock ${this.lockPath} is not held, so it cannot be retained`,
          ),
          [this.lockPath],
        );
      }
      const nonce = this.nonce!;
      this.stopHeartbeat();
      this.held = false;
      this.nonce = undefined;
      observedOwners.delete(nonce);
      await this.replaceLockFile(
        buildLockInfo(ttlMs, nonce, this.identity, this.skipping),
      );
      this.skipping = undefined;
    });
  }

  async forceRelease(expectedNonce: string): Promise<boolean> {
    const state = await this.ops.readState(this.lockPath, this.ttlMs);
    if (state.kind !== "readable" || state.info.nonce !== expectedNonce) {
      return false;
    }
    const after = await this.removeUnderClaim(
      this.lockPath,
      state,
      () => Promise.resolve(true),
    );
    return after === "removed" || after.kind === "absent";
  }

  private async tryCreate(nonce: string): Promise<boolean> {
    this.identity = (await localProcess()).identity;
    const content = JSON.stringify(
      buildLockInfo(this.ttlMs, nonce, this.identity),
      null,
      2,
    );
    const file = await this.ops.createExclusive(this.lockPath);
    if (!file) return false;
    try {
      await file.write(new TextEncoder().encode(content));
    } catch (error) {
      // The file is ours and incomplete: remove it so no one waits on it.
      file.close();
      await this.ops.remove(this.lockPath).catch(() => {});
      throw error;
    }
    file.close();
    this.nonce = nonce;
    this.held = true;
    this.lost = false;
    const progress = currentRunProgress();
    if (progress) observedOwners.set(nonce, progress.identity.runId);
    this.startHeartbeat();
    return true;
  }

  private async clearStaleHolder(): Promise<
    "cleared" | "unreadable" | LockInfo
  > {
    const state = await this.ops.readState(this.lockPath, this.ttlMs);
    if (state.kind === "absent") return "cleared";
    if (!await this.isStale(this.lockPath, state)) {
      return state.kind === "readable" ? state.info : "unreadable";
    }
    let after: "removed" | LockFileState;
    try {
      after = await this.removeUnderClaim(
        this.lockPath,
        state,
        (current) => this.isStale(this.lockPath, current),
      );
    } catch {
      // A stale file that cannot be removed now is waited on like a holder.
      after = state;
    }
    if (after === "removed") {
      if (state.kind === "unreadable") {
        const logger = getSwampLogger(["datastore", "lock"]);
        logger.warn`Removed unreadable lock file ${this.lockPath}`;
      }
      return "cleared";
    }
    if (after.kind === "absent") return "cleared";
    return after.kind === "readable" ? after.info : "unreadable";
  }

  /**
   * an unreadable file may be a live holder mid-write, so only one untouched
   * for a full TTL is stale: removing a fresh one lets two holders in at once.
   * acquiredAt is compared with this clock only for a holder on this kernel.
   */
  private async isStale(path: string, state: LockFileState): Promise<boolean> {
    if (state.kind === "absent") return false;
    if (state.kind === "unreadable") return !state.fresh;
    const info = state.info;
    const process = parseProcessIdentity(info.process);
    const verdict = await judgeRecorded({
      pid: info.pid,
      ...(process !== undefined ? { process } : {}),
    });
    if (verdict === "gone") return true;
    if (verdict === "alive") {
      return Date.now() - new Date(info.acquiredAt).getTime() > info.ttlMs;
    }
    return await this.unwrittenForTtl(path, info);
  }

  /**
   * no two hosts' clocks are compared: the filesystem gives the file's age when
   * a record is first seen, and this process's monotonic clock counts on from it
   */
  private async unwrittenForTtl(
    path: string,
    info: LockInfo,
  ): Promise<boolean> {
    const record = JSON.stringify(info);
    let seen = this.observations.get(path);
    if (seen?.record !== record) {
      const ageMs = Math.max(0, await this.ops.msSinceWrite(path) ?? 0);
      seen = { record, writtenMs: performance.now() - ageMs };
      this.observations.set(path, seen);
    }
    return performance.now() - seen.writtenMs > info.ttlMs;
  }

  /**
   * Only the holder of a file's claim may remove that file. Every waiter that
   * read the same file derives the same claim and the holder re-reads under it,
   * so a waiter acting on an old read cannot remove a newer lock.
   */
  private async removeUnderClaim(
    path: string,
    observed: PresentLockFileState,
    shouldRemove: (current: PresentLockFileState) => Promise<boolean>,
    depth = 0,
  ): Promise<"removed" | LockFileState> {
    const claimPath = join(
      dirname(path),
      await reclaimClaimName(basename(path), lockFileIdentity(observed)),
    );
    const { identity } = await localProcess();
    let claim = await this.ops.createExclusive(claimPath);
    if (!claim) {
      if (depth >= MAX_CLAIM_DEPTH) return observed;
      const held = await this.ops.readState(claimPath, this.ttlMs);
      if (held.kind !== "absent") {
        if (!await this.isStale(claimPath, held)) return observed;
        await this.removeUnderClaim(
          claimPath,
          held,
          (current) => this.isStale(claimPath, current),
          depth + 1,
        );
      }
      claim = await this.ops.createExclusive(claimPath);
      if (!claim) return observed;
    }
    try {
      try {
        await claim.write(
          new TextEncoder().encode(
            JSON.stringify(
              buildLockInfo(this.ttlMs, crypto.randomUUID(), identity),
            ),
          ),
        );
      } finally {
        claim.close();
      }
      const current = await this.ops.readState(path, this.ttlMs);
      if (current.kind === "absent") return current;
      if (
        lockFileIdentity(current) !== lockFileIdentity(observed) ||
        !await shouldRemove(current)
      ) {
        return current;
      }
      try {
        await this.ops.remove(path);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return { kind: "absent" };
        throw error;
      }
      return "removed";
    } finally {
      await this.ops.remove(claimPath).catch(() => {});
    }
  }

  private extend(): Promise<void> {
    return this.rewriting(async () => {
      // fencing: if another process took the lock (e.g. after we were paused
      // past TTL) the nonce differs and we must self-revoke
      if (!await this.stillOwned()) return;

      // Replaced whole, like every rewrite of a held lock: a reader that
      // caught the file mid-write would take the lock for absent.
      await this.replaceLockFile(
        buildLockInfo(this.ttlMs, this.nonce!, this.identity, this.skipping),
      );

      // if release ran while the write was in flight, remove the lock just
      // written so it is not orphaned
      await this.keptAfterWrite();
    });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const intervalMs = Math.floor(this.ttlMs / 3);
    this.heartbeatId = setInterval(() => {
      this.extend().catch(() => {
        // Heartbeat failure is non-fatal — lock will expire via TTL
      });
    }, intervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatId !== undefined) {
      clearInterval(this.heartbeatId);
      this.heartbeatId = undefined;
    }
  }

  private async readLockFile(): Promise<LockInfo | null> {
    try {
      const content = await Deno.readTextFile(this.lockPath);
      return JSON.parse(content) as LockInfo;
    } catch {
      return null;
    }
  }
}

/** resolves early on abort; the caller's next check throws the reason */
function sleepUnlessAborted(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

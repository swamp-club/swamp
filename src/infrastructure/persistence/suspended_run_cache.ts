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

import { isUuid } from "../../domain/models/model_lookup.ts";
import { isEndedRunStatus } from "../../domain/workflows/signal_wait_cleanup.ts";
import {
  isRacyStamp,
  RUN_INDEX_CACHE_MAX_RUNS,
  type RunIndexStamp,
  sameStamp,
} from "./run_index_cache.ts";
import { mapBounded, SCAN_CONCURRENCY } from "./scan_permits.ts";
import {
  fingerprintMatches,
  isRacyStat,
  type RecordFingerprint,
  type RunIndexLine,
  type RunIndexPosition,
  type RunIndexTail,
  type WorkflowRunIndex,
  type WorkflowRunIndexEntry,
} from "./workflow_run_index.ts";

/** how long a changing index is followed before it is checked whole again */
export const SUSPENDED_RUNS_REVALIDATE_MS = 10 * 60 * 1000;

/** more removed runs than this cost less to check in one whole read */
export const MAX_REMOVED_RUN_CHECKS = 64;

/** record reads in one pass; the rest wait for the next */
export const MAX_RECORD_CHECKS = 64;

const SUSPENDED = "suspended";
const INTERRUPTED = "interrupted";

export interface LoadedSuspendedRuns {
  entries: WorkflowRunIndex;
  /** absent when the index read was not in step with its records */
  position?: RunIndexPosition;
}

export interface SuspendedRunSource {
  stamp(workflowId: string): Promise<RunIndexStamp | undefined>;
  /** the index checked against its records, or null when there is none to use */
  load(
    workflowId: string,
    signal?: AbortSignal,
  ): Promise<LoadedSuspendedRuns | null>;
  tail(
    workflowId: string,
    position: RunIndexPosition,
  ): Promise<RunIndexTail | null>;
  /** whether every writer of the records also writes this index */
  recordsBesideIndex: boolean;
  countRecords(workflowId: string, signal?: AbortSignal): Promise<number>;
  /** null when it is gone, undefined when it cannot be fingerprinted */
  statRecord(
    workflowId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<RecordFingerprint | undefined | null>;
  /** every run given is answered for, with its lines corrected together */
  correctLines(
    workflowId: string,
    lineStatuses: ReadonlyMap<string, string>,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, LineCorrection>>;
}

/** "failed" covers a record that could not be read and a line not written */
export type LineCorrection = "agrees" | "corrected" | "failed";

interface UnfinishedRun {
  entry: WorkflowRunIndexEntry;
  seen?: RecordFingerprint;
  checked?: RecordFingerprint;
  /** not tried again before the index is read whole, unless the record moves */
  failed?: RecordFingerprint;
}

interface RecordCheck {
  id: string;
  run: UnfinishedRun;
  stat: RecordFingerprint;
}

interface FollowedIndex {
  readonly ids: Set<string>;
  readonly suspended: Map<string, WorkflowRunIndexEntry>;
  readonly unfinished: Map<string, UnfinishedRun>;
  readonly position: RunIndexPosition;
  readonly stamp: RunIndexStamp;
  readonly racy: boolean;
  /** the stamp alone can show that nothing changed */
  readonly settled: boolean;
  readonly validatedAt: number;
  /** something may have changed since, which following cannot rule on */
  readonly unvalidated: boolean;
}

/**
 * a run left out here is one nothing continues, so any doubt reads the index
 * whole; a run listed wrongly is harmless, as callers read its record
 */
export class SuspendedRunCache {
  readonly #source: SuspendedRunSource;
  readonly #now: () => number;
  readonly #maxRuns: number;
  /** in least-recently-used order */
  readonly #followed = new Map<string, FollowedIndex>();
  #runs = 0;

  constructor(
    source: SuspendedRunSource,
    options: { now?: () => number; maxRuns?: number } = {},
  ) {
    this.#source = source;
    this.#now = options.now ?? Date.now;
    this.#maxRuns = options.maxRuns ?? RUN_INDEX_CACHE_MAX_RUNS;
  }

  get runs(): number {
    return this.#runs;
  }

  /** null when there is no index to use */
  async get(
    workflowId: string,
    signal?: AbortSignal,
  ): Promise<WorkflowRunIndex | null> {
    signal?.throwIfAborted();
    const stampedAt = this.#now();
    const stamp = await this.#source.stamp(workflowId);
    signal?.throwIfAborted();
    const racy = stamp !== undefined && isRacyStamp(stamp, stampedAt);
    const followed = this.#followed.get(workflowId);
    if (followed && stamp) {
      const due = followed.unvalidated && this.#revalidationDue(followed);
      if (!due && followed.settled && sameStamp(followed.stamp, stamp)) {
        this.#followed.delete(workflowId);
        this.#followed.set(workflowId, followed);
        return Object.fromEntries(followed.suspended);
      }
      const next = await this.#follow(
        workflowId,
        followed,
        stamp,
        racy,
        signal,
      );
      signal?.throwIfAborted();
      if (next) return Object.fromEntries(next.suspended);
    }
    return await this.#reload(workflowId, stamp, racy, signal);
  }

  delete(workflowId: string): void {
    const followed = this.#followed.get(workflowId);
    if (!followed) return;
    this.#followed.delete(workflowId);
    this.#runs -= followed.ids.size;
  }

  #revalidationDue(followed: FollowedIndex): boolean {
    const age = this.#now() - followed.validatedAt;
    return age < 0 || age >= SUSPENDED_RUNS_REVALIDATE_MS;
  }

  async #follow(
    workflowId: string,
    from: FollowedIndex,
    stamp: RunIndexStamp,
    racy: boolean,
    signal: AbortSignal | undefined,
  ): Promise<FollowedIndex | undefined> {
    if (this.#revalidationDue(from) || stamp.index === null) return undefined;

    const counted = !this.#source.recordsBesideIndex &&
        (from.racy || from.stamp.dirMtimeMs !== stamp.dirMtimeMs)
      ? await this.#source.countRecords(workflowId, signal)
      : undefined;
    const tail = await this.#source.tail(workflowId, from.position);
    signal?.throwIfAborted();
    if (!tail) return undefined;

    const changes = new Map(tail.lines.map((line) => [line.id, line]));
    if (await this.#dropsALiveRun(workflowId, changes, signal)) {
      return undefined;
    }
    const unfinished = new Map(
      [...from.unfinished].map(([id, run]) => [id, { ...run }]),
    );
    for (const [id, line] of changes) trackUnfinished(unfinished, id, line);
    const checks = await this.#checkUnfinished(workflowId, unfinished, signal);
    if (checks === "corrected") {
      // the reload keeps what these checks found
      if (this.#followed.get(workflowId) === from) {
        this.#followed.set(workflowId, { ...from, unfinished });
      }
      return undefined;
    }

    // what follows is synchronous: another read may have moved on meanwhile
    if (this.#followed.get(workflowId) !== from) return undefined;
    const { ids, suspended } = from;
    const sizeBefore = ids.size;
    for (const [id, line] of changes) {
      if ("removed" in line) {
        ids.delete(id);
        suspended.delete(id);
        continue;
      }
      ids.add(id);
      if (line.entry.status === SUSPENDED) suspended.set(id, line.entry);
      else suspended.delete(id);
    }
    this.#runs += ids.size - sizeBefore;
    if (counted !== undefined && counted !== ids.size) {
      this.#followed.set(workflowId, { ...from, unfinished });
      return undefined;
    }
    const next: FollowedIndex = {
      ids,
      suspended,
      unfinished,
      position: tail.position,
      stamp,
      racy,
      settled: !racy && checks === "done",
      validatedAt: from.validatedAt,
      unvalidated: from.unvalidated || from.racy ||
        !sameStamp(from.stamp, stamp) ||
        [...unfinished.values()].some((run) => run.failed !== undefined),
    };
    this.#followed.delete(workflowId);
    this.#followed.set(workflowId, next);
    this.#evict();
    return next;
  }

  /** a datastore pull drops the line of a record it wrote, so it is read again */
  async #dropsALiveRun(
    workflowId: string,
    changes: ReadonlyMap<string, RunIndexLine>,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const removed = [...changes.values()].filter((line) => "removed" in line);
    if (removed.length > MAX_REMOVED_RUN_CHECKS) return true;
    for (const { id } of removed) {
      signal?.throwIfAborted();
      // the index is not trusted, so no path is built from any other id
      if (!isUuid(id)) return true;
      if (await this.#statOf(workflowId, id, signal) !== null) return true;
    }
    return false;
  }

  /** undefined too when the stat fails, so one record never fails a listing */
  async #statOf(
    workflowId: string,
    runId: string,
    signal: AbortSignal | undefined,
  ): Promise<RecordFingerprint | undefined | null> {
    try {
      return await this.#source.statRecord(workflowId, runId, signal);
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }

  /**
   * a crash or an overtaken save can leave a line older than its record. A
   * record is read once it has held still for a pass, and once per change
   */
  async #checkUnfinished(
    workflowId: string,
    unfinished: ReadonlyMap<string, UnfinishedRun>,
    signal: AbortSignal | undefined,
  ): Promise<"done" | "pending" | "corrected"> {
    let pending = false;
    const heldStill: RecordCheck[] = [];
    const stats = await mapBounded(
      [...unfinished.keys()].filter(isUuid),
      SCAN_CONCURRENCY,
      async (id) => ({
        id,
        statAt: this.#now(),
        stat: await this.#statOf(workflowId, id, signal),
      }),
      signal,
    );
    for (const { id, statAt, stat } of stats) {
      const run = unfinished.get(id)!;
      if (stat === null) continue;
      if (stat === undefined) {
        pending = true;
        continue;
      }
      if (fingerprintMatches(run.checked, stat)) continue;
      if (fingerprintMatches(run.failed, stat)) continue;
      if (fingerprintMatches(run.entry.record, stat)) {
        run.checked = stat;
        continue;
      }
      const still = fingerprintMatches(run.seen, stat) &&
        !isRacyStat(stat, statAt);
      run.seen = stat;
      if (still) heldStill.push({ id, run, stat });
      else pending = true;
    }
    if (heldStill.length > MAX_RECORD_CHECKS) pending = true;
    const checks = heldStill.sort(byCheckOrder).slice(0, MAX_RECORD_CHECKS);
    if (checks.length === 0) return pending ? "pending" : "done";

    const answers = await this.#source.correctLines(
      workflowId,
      new Map(checks.map(({ id, run }) => [id, run.entry.status])),
      signal,
    );
    let corrected = false;
    for (const { id, run, stat } of checks) {
      const answer = answers.get(id);
      if (answer === "corrected") corrected = true;
      else if (answer === "agrees") run.checked = stat;
      else run.failed = stat;
    }
    if (corrected) return "corrected";
    return pending ? "pending" : "done";
  }

  async #reload(
    workflowId: string,
    stamp: RunIndexStamp | undefined,
    racy: boolean,
    signal: AbortSignal | undefined,
  ): Promise<WorkflowRunIndex | null> {
    const before = this.#followed.get(workflowId)?.unfinished;
    this.delete(workflowId);
    const validatedAt = this.#now();
    const loaded = await this.#source.load(workflowId, signal);
    signal?.throwIfAborted();
    if (!loaded) return null;
    const suspended = new Map<string, WorkflowRunIndexEntry>();
    const unfinished = new Map<string, UnfinishedRun>();
    const ids = new Set<string>();
    for (const [id, entry] of Object.entries(loaded.entries)) {
      ids.add(id);
      if (entry.status === SUSPENDED) suspended.set(id, entry);
      else if (isUnfinished(entry)) {
        const run = nextCheck(entry, before?.get(id));
        unfinished.set(id, { ...run, failed: undefined });
      }
    }
    if (stamp && loaded.position && ids.size <= this.#maxRuns) {
      this.delete(workflowId);
      this.#followed.set(workflowId, {
        ids,
        suspended,
        unfinished,
        position: loaded.position,
        stamp,
        racy,
        settled: !racy && unfinished.size === 0,
        validatedAt,
        unvalidated: false,
      });
      this.#runs += ids.size;
      this.#evict();
    }
    return Object.fromEntries(suspended);
  }

  #evict(): void {
    for (const workflowId of this.#followed.keys()) {
      if (this.#runs <= this.#maxRuns) return;
      this.delete(workflowId);
    }
  }
}

/** interrupted runs pile up, and may all be newer than a stale running line */
function byCheckOrder(a: RecordCheck, b: RecordCheck): number {
  return Number(a.run.entry.status === INTERRUPTED) -
      Number(b.run.entry.status === INTERRUPTED) ||
    b.stat.mtimeMs - a.stat.mtimeMs;
}

function isUnfinished(entry: WorkflowRunIndexEntry): boolean {
  return entry.status !== SUSPENDED && !isEndedRunStatus(entry.status);
}

function trackUnfinished(
  unfinished: Map<string, UnfinishedRun>,
  id: string,
  line: RunIndexLine,
): void {
  if ("removed" in line || !isUnfinished(line.entry)) {
    unfinished.delete(id);
    return;
  }
  unfinished.set(id, nextCheck(line.entry, unfinished.get(id)));
}

/** a record checked against a line of one status vouches for no other status */
function nextCheck(
  entry: WorkflowRunIndexEntry,
  before: UnfinishedRun | undefined,
): UnfinishedRun {
  return before?.entry.status === entry.status
    ? { ...before, entry }
    : { entry, seen: before?.seen };
}

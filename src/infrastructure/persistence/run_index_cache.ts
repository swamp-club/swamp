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

import type { RunIndexSnapshot } from "../../domain/workflows/run_index_snapshot.ts";
import { SharedIndexRead } from "./shared_index_read.ts";
import { type Span, withSpan } from "../tracing/mod.ts";
import {
  fingerprintMatches,
  isRacyStat,
  type RecordFingerprint,
  RUN_INDEX_RACY_WINDOW_MS,
  type RunIndexPosition,
} from "./workflow_run_index.ts";

export { RUN_INDEX_RACY_WINDOW_MS };

export const RUN_INDEX_CACHE_MAX_RUNS = 250_000;

/** how long a changing index is followed before it is read whole again */
export const RUN_INDEX_REVALIDATE_MS = 10 * 60 * 1000;

/**
 * creating, removing or renaming a record moves the directory's mtime, so an
 * unchanged one means an unchanged record count
 */
export interface RunIndexStamp {
  index: RecordFingerprint | null;
  dirMtimeMs: number | null;
}

export interface LoadedRunIndex {
  snapshot: RunIndexSnapshot;
  /**
   * only a snapshot listing exactly the run records (an index in step with
   * them, or none for a directory with no records) is cached; any other would
   * leave nothing on disk to move when its records change
   */
  fromIndex: boolean;
  /** where the read ended, when it may be followed from there */
  position?: RunIndexPosition;
}

export interface FollowedRunIndex {
  snapshot: RunIndexSnapshot;
  position: RunIndexPosition;
}

export interface RunIndexCacheOptions {
  /**
   * undefined when the platform gives no mtime to compare by, in which case
   * nothing is cached
   */
  stamp(
    workflowId: string,
    signal?: AbortSignal,
  ): Promise<RunIndexStamp | undefined>;
  /**
   * the snapshot with the lines appended since position applied, or null
   * when only a whole read can tell
   */
  follow?(
    workflowId: string,
    from: FollowedRunIndex,
    signal: AbortSignal,
  ): Promise<FollowedRunIndex | null>;
  maxRuns?: number;
  racyWindowMs?: number;
  now?: () => number;
}

interface CacheEntry {
  stamp: RunIndexStamp;
  snapshot: RunIndexSnapshot;
  position?: RunIndexPosition;
  /**
   * the position's file was stat'ed inside the racy window, so a rewrite in
   * place in the same tick would keep its fingerprint: only growth is trusted
   */
  positionRacy: boolean;
  /** the stamp alone can show that nothing changed */
  settled: boolean;
  validatedAt: number;
}

export function sameStamp(a: RunIndexStamp, b: RunIndexStamp): boolean {
  if (a.dirMtimeMs !== b.dirMtimeMs) return false;
  if (a.index === null || b.index === null) return a.index === b.index;
  return fingerprintMatches(a.index, b.index);
}

/**
 * a future time is never trusted; the index ctime counts too, since an
 * in-place rewrite that sets mtime back moves only ctime
 */
export function isRacyStamp(
  stamp: RunIndexStamp,
  nowMs: number,
  windowMs: number = RUN_INDEX_RACY_WINDOW_MS,
): boolean {
  if (stamp.dirMtimeMs !== null && stamp.dirMtimeMs > nowMs - windowMs) {
    return true;
  }
  return stamp.index !== null && isRacyStat(stamp.index, nowMs, windowMs);
}

/**
 * swamp's writes are seen on the next read without telling the cache; a
 * snapshot and its position come from one read, so any kept pair may be followed
 */
export class RunIndexCache {
  readonly #stamp: RunIndexCacheOptions["stamp"];
  readonly #follow: RunIndexCacheOptions["follow"];
  readonly #maxRuns: number;
  readonly #racyWindowMs: number;
  readonly #now: () => number;
  /** In least-recently-used order: the first entry goes first. */
  readonly #entries = new Map<string, CacheEntry>();
  readonly #loading = new Map<
    string,
    {
      stamp: RunIndexStamp;
      read: SharedIndexRead<RunIndexSnapshot>;
    }
  >();
  #runs = 0;

  constructor(options: RunIndexCacheOptions) {
    this.#stamp = options.stamp;
    this.#follow = options.follow;
    this.#maxRuns = options.maxRuns ?? RUN_INDEX_CACHE_MAX_RUNS;
    this.#racyWindowMs = options.racyWindowMs ?? RUN_INDEX_RACY_WINDOW_MS;
    this.#now = options.now ?? Date.now;
  }

  get runs(): number {
    return this.#runs;
  }

  /**
   * a miss joins an in-flight load from the same stamp; one from an older or
   * too recent stamp is not shared, as it may predate a write; a load is not
   * cancelled while another caller needs it
   */
  async get(
    workflowId: string,
    load: (signal: AbortSignal) => Promise<LoadedRunIndex>,
    signal?: AbortSignal,
  ): Promise<RunIndexSnapshot> {
    signal?.throwIfAborted();
    const before = await this.#stamp(workflowId, signal);
    signal?.throwIfAborted();
    const cached = this.#entries.get(workflowId);
    if (cached?.settled && before && sameStamp(cached.stamp, before)) {
      this.#entries.delete(workflowId);
      this.#entries.set(workflowId, cached);
      return cached.snapshot;
    }
    return await withSpan(
      "swamp.workflow_runs.index.load",
      { "workflow.id": workflowId },
      async (span) => {
        const snapshot = await this.#miss(
          workflowId,
          before,
          load,
          span,
          signal,
        );
        span.setAttribute("workflow_runs.records", snapshot.size);
        return snapshot;
      },
    );
  }

  async #miss(
    workflowId: string,
    before: RunIndexStamp | undefined,
    load: (signal: AbortSignal) => Promise<LoadedRunIndex>,
    span: Span,
    signal?: AbortSignal,
  ): Promise<RunIndexSnapshot> {
    span.setAttribute("run_index.joined_inflight", false);
    if (!before || this.#racy(before)) {
      return await new SharedIndexRead((sharedSignal) =>
        this.#load(workflowId, before, load, sharedSignal, span)
      ).get(signal);
    }

    const running = this.#loading.get(workflowId);
    if (
      running && !running.read.signal.aborted &&
      sameStamp(running.stamp, before)
    ) {
      span.setAttribute("run_index.joined_inflight", true);
      return await running.read.get(signal);
    }
    const read = new SharedIndexRead(
      (sharedSignal) =>
        this.#load(workflowId, before, load, sharedSignal, span),
      () => {
        if (this.#loading.get(workflowId)?.read === read) {
          this.#loading.delete(workflowId);
        }
      },
    );
    this.#loading.set(workflowId, { stamp: before, read });
    return await read.get(signal);
  }

  async #load(
    workflowId: string,
    before: RunIndexStamp | undefined,
    load: (signal: AbortSignal) => Promise<LoadedRunIndex>,
    signal: AbortSignal,
    span: Span,
  ): Promise<RunIndexSnapshot> {
    const from = this.#entries.get(workflowId);
    if (before && from?.position && this.#follow && !this.#due(from)) {
      const followed = await this.#follow(
        workflowId,
        { snapshot: from.snapshot, position: from.position },
        signal,
      );
      signal.throwIfAborted();
      const trusted = followed !== null &&
        (!from.positionRacy ||
          followed.position.offset > from.position.offset);
      span.setAttribute("run_index.followed", trusted);
      if (followed && trusted) {
        // stamped before the tail was read, so a later write moves the stamp
        if (this.#entries.get(workflowId) === from) {
          this.#keep(workflowId, {
            stamp: before,
            snapshot: followed.snapshot,
            position: followed.position,
            positionRacy: this.#racyFile(followed.position),
            settled: !this.#racy(before),
            validatedAt: from.validatedAt,
          });
        }
        return followed.snapshot;
      }
    }

    this.delete(workflowId);
    const loaded = await load(signal);
    signal.throwIfAborted();
    if (!loaded.fromIndex || !before) return loaded.snapshot;
    // A write during the load may or may not be in the snapshot: keep it
    // to answer from the stamp only when nothing moved.
    const after = await this.#stamp(workflowId, signal);
    signal.throwIfAborted();
    if (!after) return loaded.snapshot;
    const settled = sameStamp(before, after) && !this.#racy(after);
    const position = this.#follow ? loaded.position : undefined;
    if (!settled && !position) return loaded.snapshot;

    // Another read of the workflow may have kept its snapshot while this
    // one loaded: replace it, and its runs with it.
    this.#keep(workflowId, {
      stamp: settled ? after : before,
      snapshot: loaded.snapshot,
      ...(position ? { position } : {}),
      positionRacy: position !== undefined && this.#racyFile(position),
      settled,
      validatedAt: this.#now(),
    });
    return loaded.snapshot;
  }

  #keep(workflowId: string, entry: CacheEntry): void {
    this.delete(workflowId);
    if (entry.snapshot.size > this.#maxRuns) return;
    this.#entries.set(workflowId, entry);
    this.#runs += entry.snapshot.size;
    this.#evict();
  }

  #racyFile(position: RunIndexPosition): boolean {
    return isRacyStat(position.file, this.#now(), this.#racyWindowMs);
  }

  #due(entry: CacheEntry): boolean {
    const age = this.#now() - entry.validatedAt;
    return age < 0 || age >= RUN_INDEX_REVALIDATE_MS;
  }

  delete(workflowId: string): void {
    const entry = this.#entries.get(workflowId);
    if (!entry) return;
    this.#entries.delete(workflowId);
    this.#runs -= entry.snapshot.size;
  }

  #racy(stamp: RunIndexStamp): boolean {
    return isRacyStamp(stamp, this.#now(), this.#racyWindowMs);
  }

  #evict(): void {
    for (const workflowId of this.#entries.keys()) {
      if (this.#runs <= this.#maxRuns) return;
      this.delete(workflowId);
    }
  }
}

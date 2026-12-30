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

import { basename, join } from "@std/path";
import { getLogger } from "@logtape/logtape";
import type {
  DirectRun,
  DirectRunGroup,
  DirectRuns,
} from "../../domain/models/direct_run.ts";
import {
  isDirectRun,
  isSettledStatus,
} from "../../domain/models/model_output.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import type { OutputSummary } from "../../domain/models/output_summary.ts";
import { NameHashSet } from "./name_hash_set.ts";
import { TimeSlice } from "./scan_permits.ts";
import { RUN_INDEX_RACY_WINDOW_MS } from "./workflow_run_index.ts";

const logger = getLogger(["output-repo", "direct-runs"]);

/** how long a read waits for a refresh before answering with what is there */
export const DIRECT_RUNS_WAIT_MS = 250;

/** listing one directory takes at most a twentieth of the time */
const LISTING_REST_FACTOR = 19;

/** a listing this quick is never held back */
const LISTING_REST_FLOOR_MS = 50;

/** small at first, so the newest runs show at once, then doubling */
const FIRST_BATCH = 512;
const LAST_BATCH = 8192;

/** where a record's name, ending 2026-01-31T00-00-00-000Z.yaml, has its day */
const DAY_FROM = -29;
const DAY_TO = -19;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface DirectRunFile {
  readonly method: string;
  readonly name: string;
  readonly path: string;
}

export interface DirectRunIndexDeps {
  types(): Promise<readonly ModelType[]>;
  typeDir(type: ModelType): string;
  /** null without a clock on the platform, undefined when it does not exist */
  mtimeOf(dir: string, signal: AbortSignal): Promise<number | null | undefined>;
  /** the summaries of these files of one type, by path; unreadable ones absent */
  summariesOf(
    type: ModelType,
    files: readonly DirectRunFile[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, OutputSummary>>;
  /** moves when records may have been rewound under the names they had */
  generation(): Promise<string | undefined>;
  /** definitions whose runs are never shown, asked at every read */
  hidden?(): ReadonlySet<string> | undefined;
  now?: () => number;
  waitMs?: number;
}

interface Listed {
  mtimeMs: number | null | undefined;
  /** listed long enough after its mtime that an unchanged one means no change */
  settled: boolean;
}

interface MethodDir extends Listed {
  readonly type: ModelType;
  readonly method: string;
  readonly path: string;
  seen: NameHashSet;
  readonly rows: Map<string, DirectRun>;
  listAgainAt: number;
}

/** a changed directory's listing, not yet applied */
interface Listing {
  readonly dir: MethodDir;
  readonly mtimeMs: number | null;
  readonly at: number;
  readonly seen: NameHashSet;
  readonly fresh: readonly string[];
  unread: boolean;
}

interface FreshFile {
  readonly listing: Listing;
  readonly name: string;
}

interface TypeDir extends Listed {
  readonly methods: Map<string, MethodDir>;
}

function newestFirst(a: DirectRun, b: DirectRun): number {
  return b.startedMs - a.startedMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * direct runs of every behavior in memory. A record's file name never changes
 * and a finished record is never edited, so only names not seen before are read.
 */
export class DirectRunIndex {
  readonly #deps: DirectRunIndexDeps;
  readonly #now: () => number;
  readonly #waitMs: number;
  readonly #abort = new AbortController();
  readonly #types = new Map<string, TypeDir>();
  readonly #groups = new Map<string, DirectRunGroup>();
  #generation: string | undefined;
  #loaded = false;
  /** every run started at or after this has been read */
  #completeSinceMs = Infinity;
  readonly #waiting = new Set<{ sinceMs: number; resolve: () => void }>();
  #newest: readonly DirectRun[] = [];
  readonly #added = new Set<DirectRun>();
  readonly #removed = new Set<DirectRun>();
  /** saved while a refresh runs, whose listing may predate them */
  readonly #savedMeanwhile = new Set<string>();
  /** warned about once each */
  readonly #skipped = new Set<string>();
  #running: Promise<void> | undefined;
  #next: Promise<void> | undefined;

  constructor(deps: DirectRunIndexDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#waitMs = deps.waitMs ?? DIRECT_RUNS_WAIT_MS;
  }

  /** what is asked for from sinceMs on; older runs may still be loading */
  async read(
    signal?: AbortSignal,
    sinceMs: number = -Infinity,
  ): Promise<DirectRuns> {
    signal?.throwIfAborted();
    const done = await this.#within(this.refresh(), sinceMs, signal);
    const hidden = this.#deps.hidden?.();
    return {
      runs: hidden === undefined
        ? this.#newest
        : this.#newest.filter(({ group }) => !hidden.has(group.definitionId)),
      state: done
        ? "current"
        : this.#completeSinceMs <= sinceMs
        ? "refreshing"
        : "loading",
    };
  }

  /** a caller during a refresh gets the one after it, which sees its writes */
  refresh(): Promise<void> {
    if (this.#running === undefined) {
      const run = this.#refresh(this.#abort.signal).finally(() => {
        if (this.#running === run) this.#running = undefined;
      });
      this.#running = run;
      run.catch((error) => {
        if (this.#abort.signal.aborted) return;
        logger.debug`Direct runs could not be refreshed: ${error}`;
      });
      return run;
    }
    if (this.#next === undefined) {
      const next = this.#running.catch(() => {}).then(() => {
        this.#next = undefined;
        return this.refresh();
      });
      this.#next = next;
      next.catch(() => {});
    }
    return this.#next;
  }

  /** a run this process recorded, listed without waiting for a directory read */
  saved(type: ModelType, method: string, path: string, run: OutputSummary) {
    if (!isDirectRun(run.provenance.triggeredBy)) return;
    const name = basename(path);
    const typeDir = this.#types.get(type.normalized);
    if (typeDir === undefined) return;
    const dir = this.#methodDir(typeDir, type, method);
    this.#set(dir, name, run);
    if (this.#running !== undefined) this.#savedMeanwhile.add(path);
    this.#publish();
  }

  stop(): void {
    this.#abort.abort();
  }

  async settled(): Promise<void> {
    while (this.#running !== undefined) await this.#running.catch(() => {});
  }

  async #within(
    refresh: Promise<void>,
    sinceMs: number,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    // During the first load a window already read need not wait for the rest.
    if (!this.#loaded && this.#completeSinceMs <= sinceMs) return false;
    const covered = Promise.withResolvers<void>();
    const waiter = { sinceMs, resolve: covered.resolve };
    if (!this.#loaded) this.#waiting.add(waiter);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        // what was read before still stands, so a failure costs only the news
        refresh.then(() => true, (error) => {
          if (this.#abort.signal.aborted) throw error;
          return false;
        }),
        covered.promise.then(() => false),
        new Promise<boolean>((resolve, reject) => {
          timer = setTimeout(() => resolve(false), this.#waitMs);
          onAbort = () => reject(signal!.reason);
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.#waiting.delete(waiter);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  async #refresh(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.#savedMeanwhile.clear();
    const generation = await this.#deps.generation();
    if (generation !== this.#generation) {
      this.#generation = generation;
      for (const typeDir of this.#types.values()) this.#forget(typeDir);
      this.#types.clear();
      this.#loaded = false;
      this.#completeSinceMs = Infinity;
      this.#publish();
    }
    const types = await this.#deps.types();
    const wanted = new Set(types.map((type) => type.normalized));
    for (const [normalized, typeDir] of this.#types) {
      if (wanted.has(normalized)) continue;
      this.#forget(typeDir);
      this.#types.delete(normalized);
    }
    const typeTimes = await this.#timesOf(
      types.map((type) => this.#deps.typeDir(type)),
      signal,
    );
    const dirs: Array<[TypeDir, MethodDir]> = [];
    for (const [i, type] of types.entries()) {
      const typeDir = await this.#refreshType(
        type,
        typeTimes.of[i],
        typeTimes.at,
        signal,
      );
      for (const dir of typeDir.methods.values()) dirs.push([typeDir, dir]);
    }
    const times = await this.#timesOf(
      dirs.map(([, dir]) => dir.path),
      signal,
    );
    const listings: Listing[] = [];
    for (const [i, [typeDir, dir]] of dirs.entries()) {
      const listing = await this.#listMethod(
        typeDir,
        dir,
        times.of[i],
        times.at,
        signal,
      );
      if (listing !== undefined) listings.push(listing);
    }
    if (listings.length > 0) await this.#readFresh(listings, signal);
    this.#loaded = true;
    this.#publish();
    this.#completeFrom(-Infinity);
  }

  /** together: a network datastore takes a round trip for each */
  async #timesOf(dirs: readonly string[], signal: AbortSignal): Promise<{
    at: number;
    of: ReadonlyArray<number | null | undefined>;
  }> {
    const at = this.#now();
    const of = await Promise.all(
      dirs.map((dir) =>
        this.#deps.mtimeOf(dir, signal).catch((error) => {
          this.#skip(dir, error, signal);
          return null;
        })
      ),
    );
    return { at, of };
  }

  /** one unreadable directory hides its own runs, not everyone else's */
  #skip(dir: string, error: unknown, signal: AbortSignal): void {
    signal.throwIfAborted();
    if (error instanceof Deno.errors.NotFound || this.#skipped.has(dir)) return;
    this.#skipped.add(dir);
    logger.warn`Behavior runs in ${dir} could not be listed: ${error}`;
  }

  async #refreshType(
    type: ModelType,
    mtimeMs: number | null | undefined,
    at: number,
    signal: AbortSignal,
  ): Promise<TypeDir> {
    let typeDir = this.#types.get(type.normalized);
    if (typeDir === undefined) {
      typeDir = { mtimeMs: undefined, settled: false, methods: new Map() };
      this.#types.set(type.normalized, typeDir);
    }
    const path = this.#deps.typeDir(type);
    if (mtimeMs === undefined) {
      this.#forget(typeDir);
      typeDir.mtimeMs = undefined;
      return typeDir;
    }
    if (typeDir.settled && typeDir.mtimeMs === mtimeMs) return typeDir;
    try {
      for await (const entry of Deno.readDir(path)) {
        if (entry.isDirectory) this.#methodDir(typeDir, type, entry.name);
      }
    } catch (error) {
      this.#skip(path, error, signal);
      return typeDir;
    }
    this.#stamp(typeDir, mtimeMs, at);
    return typeDir;
  }

  async #listMethod(
    typeDir: TypeDir,
    dir: MethodDir,
    mtimeMs: number | null | undefined,
    at: number,
    signal: AbortSignal,
  ): Promise<Listing | undefined> {
    if (mtimeMs === undefined) {
      for (const name of [...dir.rows.keys()]) this.#drop(dir, name);
      typeDir.methods.delete(dir.method);
      return;
    }
    if (dir.settled && dir.mtimeMs === mtimeMs) return;
    if (at < dir.listAgainAt) return;

    const listingFrom = this.#now();
    const seen = new NameHashSet();
    const fresh: string[] = [];
    const slice = new TimeSlice(signal);
    try {
      for await (const entry of Deno.readDir(dir.path)) {
        if (slice.over) await slice.next();
        if (!entry.isFile || !entry.name.endsWith(".yaml")) continue;
        if (dir.seen.has(entry.name)) seen.add(entry.name);
        else fresh.push(entry.name);
      }
    } catch (error) {
      this.#skip(dir.path, error, signal);
      return;
    }
    const spent = this.#now() - listingFrom;
    if (spent > LISTING_REST_FLOOR_MS) {
      dir.listAgainAt = this.#now() + spent * LISTING_REST_FACTOR;
    }

    const unseen = new Set(fresh);
    for (const name of [...dir.rows.keys()]) {
      if (slice.over) await slice.next();
      if (seen.has(name) || unseen.has(name)) continue;
      if (this.#savedMeanwhile.has(join(dir.path, name))) continue;
      this.#drop(dir, name);
    }

    return { dir, mtimeMs, at, seen, fresh, unread: false };
  }

  #completeFrom(sinceMs: number): void {
    this.#completeSinceMs = sinceMs;
    for (const waiter of this.#waiting) {
      if (sinceMs <= waiter.sinceMs) waiter.resolve();
    }
  }

  /**
   * newest day first across every method, shown a batch at a time; whole days,
   * so each day's summary file is opened once
   */
  async #readFresh(
    listings: readonly Listing[],
    signal: AbortSignal,
  ): Promise<void> {
    const slice = new TimeSlice(signal);
    const days = new Map<string, FreshFile[]>();
    for (const listing of listings) {
      for (const name of listing.fresh) {
        if (slice.over) await slice.next();
        const day = name.slice(DAY_FROM, DAY_TO);
        const files = days.get(day);
        if (files === undefined) days.set(day, [{ listing, name }]);
        else files.push({ listing, name });
      }
    }
    // a name without a day is dated only by reading it, so those come first
    const undated = [...days.keys()].filter((day) => !DAY.test(day));
    const dated = [...days.keys()].filter((day) => DAY.test(day)).sort()
      .reverse();
    let batch: FreshFile[] = undated.flatMap((day) => days.get(day)!);
    let size = FIRST_BATCH;
    for (let i = 0; i < dated.length; i++) {
      batch = batch.concat(days.get(dated[i])!);
      if (batch.length < size) continue;
      await this.#readBatch(batch, slice, signal);
      this.#publish();
      if (!this.#loaded) this.#completeFrom(Date.parse(dated[i]));
      batch = [];
      size = Math.min(size * 2, LAST_BATCH);
    }
    if (batch.length > 0) await this.#readBatch(batch, slice, signal);
    for (const { dir, mtimeMs, at, seen, unread } of listings) {
      dir.seen = seen;
      this.#stamp(dir, mtimeMs, at);
      // a record edited in place leaves the directory's mtime where it was
      if (unread) dir.settled = false;
    }
  }

  async #readBatch(
    batch: readonly FreshFile[],
    slice: TimeSlice,
    signal: AbortSignal,
  ): Promise<void> {
    const byType = new Map<
      ModelType,
      Array<DirectRunFile & { listing: Listing }>
    >();
    for (const { listing, name } of batch) {
      const { type, method, path } = listing.dir;
      const files = byType.get(type) ?? [];
      files.push({ listing, name, method, path: join(path, name) });
      byType.set(type, files);
    }
    for (const [type, files] of byType) {
      const read = await this.#deps.summariesOf(type, files, signal);
      for (const { listing, name, path } of files) {
        if (slice.over) await slice.next();
        const summary = read.get(path);
        if (summary === undefined) {
          listing.unread = true;
          continue;
        }
        if (!isDirectRun(summary.provenance.triggeredBy)) {
          listing.seen.add(name);
          continue;
        }
        this.#set(listing.dir, name, summary);
        // a run still going is read again until its record is final
        if (isSettledStatus(summary.status)) listing.seen.add(name);
        else listing.unread = true;
      }
    }
  }

  #stamp(listed: Listed, mtimeMs: number | null, at: number): void {
    listed.mtimeMs = mtimeMs;
    listed.settled = mtimeMs !== null &&
      mtimeMs <= at - RUN_INDEX_RACY_WINDOW_MS;
  }

  #methodDir(typeDir: TypeDir, type: ModelType, method: string): MethodDir {
    let dir = typeDir.methods.get(method);
    if (dir === undefined) {
      dir = {
        type,
        method,
        path: join(this.#deps.typeDir(type), method),
        mtimeMs: undefined,
        settled: false,
        seen: new NameHashSet(),
        rows: new Map(),
        listAgainAt: 0,
      };
      typeDir.methods.set(method, dir);
    }
    return dir;
  }

  #groupOf(type: ModelType, run: OutputSummary): DirectRunGroup {
    const key = JSON.stringify([
      type.normalized,
      run.definitionId,
      run.methodName,
    ]);
    let group = this.#groups.get(key);
    if (group === undefined) {
      group = {
        type,
        definitionId: run.definitionId,
        methodName: run.methodName,
      };
      this.#groups.set(key, group);
    }
    return group;
  }

  #set(dir: MethodDir, name: string, summary: OutputSummary): void {
    this.#drop(dir, name);
    const run: DirectRun = {
      id: summary.id,
      group: this.#groupOf(dir.type, summary),
      status: summary.status,
      startedMs: summary.startedAt.getTime(),
      ...(summary.durationMs !== undefined
        ? { durationMs: summary.durationMs }
        : {}),
    };
    dir.rows.set(name, run);
    this.#added.add(run);
  }

  #drop(dir: MethodDir, name: string): void {
    const run = dir.rows.get(name);
    if (run === undefined) return;
    dir.rows.delete(name);
    if (!this.#added.delete(run)) this.#removed.add(run);
  }

  #forget(typeDir: TypeDir): void {
    for (const dir of typeDir.methods.values()) {
      for (const name of [...dir.rows.keys()]) this.#drop(dir, name);
    }
    typeDir.methods.clear();
  }

  #publish(): void {
    if (this.#added.size === 0 && this.#removed.size === 0) return;
    const added = [...this.#added].sort(newestFirst);
    const kept = this.#removed.size === 0
      ? this.#newest
      : this.#newest.filter((run) => !this.#removed.has(run));
    const merged = new Array<DirectRun>(kept.length + added.length);
    let k = 0;
    let a = 0;
    for (let i = 0; i < merged.length; i++) {
      merged[i] = a >= added.length ||
          (k < kept.length && newestFirst(kept[k], added[a]) <= 0)
        ? kept[k++]
        : added[a++];
    }
    this.#newest = merged;
    this.#added.clear();
    this.#removed.clear();
  }
}

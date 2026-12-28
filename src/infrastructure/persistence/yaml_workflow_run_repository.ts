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

import { ensureDir } from "@std/fs";
import { basename, join, resolve } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import {
  removeSignalled,
  stageTyped,
  typedStagingActive,
  withChangeSignalled,
} from "./unit_of_work_scope.ts";
import { keyUnder, unlessUnpartitionable } from "./config_staging.ts";
import { writeRunRecordYaml } from "./run_record_yaml.ts";
import {
  unreadableRecordsUnder,
  warnUnreadableLeftOut,
} from "./unreadable_records.ts";
import {
  RunChanges,
  RunStartChanges,
} from "../../domain/datastore_v3/repository_changes.ts";
import { MAX_COMMIT_OPS } from "../../domain/datastore_v3/commit.ts";
import { createHash } from "node:crypto";
import {
  committedOrFileOnly,
  forwardsToServe,
  storedVersionOf,
} from "./repo_unit_of_work.ts";
import type { TypedChange } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import {
  STEP_STARTS_DIR,
  StepStart,
} from "../../domain/workflows/step_start.ts";
import {
  atomicWriteTextFile,
  atomicWriteTextFileChunked,
} from "./atomic_write.ts";
import {
  type UnreadableRun,
  UnreadableRunRecordError,
} from "../../domain/workflows/unreadable_run_record.ts";
import { cleanupEmptyParentDirs } from "./directory_cleanup.ts";
import {
  type FollowedRunIndex,
  RunIndexCache,
  type RunIndexStamp,
} from "./run_index_cache.ts";
import { SharedIndexRead } from "./shared_index_read.ts";
import {
  type LineCorrection,
  SuspendedRunCache,
} from "./suspended_run_cache.ts";
import {
  appendRunIndexLines,
  countYamlRunFiles,
  deleteRunIndex,
  fingerprintMatches,
  getIndexPath,
  INDEX_SCHEMA_VERSION,
  indexQueueGeneration,
  isIndexStale,
  isRacyStat,
  isYamlRunFile,
  listDirEntries,
  listsEveryRecord,
  needsCompaction,
  type ReadIndexResult,
  readRunIndex,
  readRunIndexHeader,
  readRunIndexTail,
  type RecordFingerprint,
  removeRunIndexFiles,
  runIndexFilesExist,
  type RunIndexLine,
  type RunIndexPosition,
  statRecord,
  withIndexQueue,
  type WorkflowRunIndex,
  type WorkflowRunIndexEntry,
  writeRunIndex,
} from "./workflow_run_index.ts";
import type {
  RunSaveOptions,
  WorkflowRunRepository,
} from "../../domain/workflows/repositories.ts";
import type {
  MarkDirtyHook,
  UnreadableContentLookup,
} from "../../domain/datastore/datastore_sync_service.ts";
import {
  SWAMP_SUBDIRS,
  swampPath,
  toAbsolutePath,
  toRelativePath,
} from "./paths.ts";
import { assertSafePath, isSinglePathSegment } from "./safe_path.ts";
import { readDirSorted, sortDirEntriesByName } from "./sorted_dir_entries.ts";
import {
  mapBounded,
  SCAN_CONCURRENCY,
  withScanPermit,
} from "./scan_permits.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
  type WorkflowId,
  type WorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import {
  WorkflowRun,
  type WorkflowRunData,
} from "../../domain/workflows/workflow_run.ts";
import {
  boundIndexedInputs,
  boundSummaryInputs,
  parseWorkflowRunSummary,
  type WorkflowRunSummary,
} from "../../domain/workflows/workflow_run_summary.ts";
import {
  type RunIndexChange,
  RunIndexSnapshot,
} from "../../domain/workflows/run_index_snapshot.ts";
import type { EventBus } from "../../domain/events/event_bus.ts";
import { isUuid } from "../../domain/models/model_lookup.ts";
import {
  createWorkflowRunCompleted,
  createWorkflowRunFailed,
  createWorkflowRunStarted,
} from "../../domain/events/types.ts";
import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { type Span, withSpan, withSpanSince } from "../tracing/mod.ts";
import {
  NestedRunRefSchema,
  ParentRunRefSchema,
} from "../../domain/workflows/nested_run_ref.ts";

const logger = getLogger(["swamp", "persistence", "workflow-run-index"]);

/**
 * a run writes its log before first saving its record and the mtime moves per
 * line, so only a run silent this long could lose its log; matches the output
 * GC floor
 */
const ORPHAN_LOG_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * only a definite NotFound counts as absent, so an error reading the record
 * keeps the run's log
 */
async function recordMayExist(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    return !(error instanceof Deno.errors.NotFound);
  }
}

interface SinceCandidate {
  workflowId: WorkflowId;
  path: string;
  needsStat: boolean;
}

/**
 * a snapshot is cached only when the index file on disk holds exactly these
 * entries, one per run record, so entries repaired in memory but not written
 * back are never cached
 */
interface ValidatedIndex {
  entries: WorkflowRunIndex;
  inStep: boolean;
  /** set only for an index returned as it was read, not repaired or rebuilt */
  position?: RunIndexPosition;
}

/**
 * a started pass closes its cohort, since a later reader may have seen an
 * invalidation it missed; keyed by paths only, so instances with the same paths
 * share the first one's work
 */
const pendingIndexRepairs = new Map<
  string,
  {
    read: SharedIndexRead<ValidatedIndex | null>;
    generation: Promise<unknown> | undefined;
  }
>();

/**
 * bytesRead counts UTF-16 code units of text already read, not re-encoded
 * (bytes for ASCII YAML); each read counts on the one span that made it, never
 * an enclosing one
 */
interface RecordReadTally {
  records: number;
  bytesRead: number;
}

function tallyRead(tally: RecordReadTally | undefined, content: string): void {
  if (!tally) return;
  tally.records++;
  tally.bytesRead += content.length;
}

function withRecordReadSpan<T>(
  name: string,
  attributes: Record<string, string>,
  fn: (tally: RecordReadTally, span: Span) => Promise<T>,
  startTime?: number,
): Promise<T> {
  const traced = async (span: Span) => {
    const tally: RecordReadTally = { records: 0, bytesRead: 0 };
    try {
      return await fn(tally, span);
    } finally {
      span.setAttributes({
        "workflow_runs.records_read": tally.records,
        "workflow_runs.bytes_read": tally.bytesRead,
      });
    }
  };
  return startTime === undefined
    ? withSpan(name, attributes, traced)
    : withSpanSince(name, attributes, startTime, traced);
}

function withTimedIndexQueue<T>(
  span: Span,
  indexDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const queuedAt = performance.now();
  return withIndexQueue(indexDir, () => {
    span.setAttribute(
      "workflow_runs.index.queue_wait_ms",
      performance.now() - queuedAt,
    );
    return fn();
  });
}

/**
 * a scan passes openUnderSearchPermit so its opens count against the scan
 * permits every repository shares; every other caller opens directly
 */
type OpenFile = <T>(open: () => Promise<T>) => Promise<T>;

const SUSPENDED_STATUS = "suspended";

function isSuspendedOnly(statuses: ReadonlySet<string>): boolean {
  return statuses.size === 1 && statuses.has(SUSPENDED_STATUS);
}

/**
 * after swamp's own writes the snapshot holds what a whole read of the index
 * would, so a run left out of it is left out of a whole read too
 */
function suspendedIdsOf(
  snapshot: RunIndexSnapshot,
  sinceMs: number | undefined,
): string[] {
  const ids: string[] = [];
  for (const run of snapshot.runs) {
    if (run.summary.status !== SUSPENDED_STATUS) continue;
    if (
      sinceMs !== undefined &&
      (run.startMs === undefined || run.startMs < sinceMs)
    ) continue;
    ids.push(run.summary.id);
  }
  return ids;
}

const openDirectly: OpenFile = (open) => open();

const openUnderSearchPermit: OpenFile = (open) =>
  withScanPermit("search", open);

function workflowOfRunsDir(runsDir: string): Record<string, string> {
  return { "workflow.id": basename(runsDir) };
}

type DeleteOlderThanOptions = NonNullable<
  Parameters<WorkflowRunRepository["deleteOlderThan"]>[1]
>;

/** a workflow outside the scope, or with no cutoff, is left alone */
function directoryCutoff(
  cutoffMs: number,
  options: DeleteOlderThanOptions | undefined,
): (workflowId: string) => number | undefined {
  const scope = options?.workflowIds === undefined
    ? undefined
    : new Set([...options.workflowIds].map((id) => id.toLowerCase()));
  return (workflowId) => {
    if (scope !== undefined && !scope.has(workflowId.toLowerCase())) {
      return undefined;
    }
    const ms = options?.cutoffFor === undefined
      ? cutoffMs
      : options.cutoffFor(workflowId as WorkflowId)?.getTime();
    return ms !== undefined && Number.isFinite(ms) ? ms : undefined;
  };
}

export class YamlWorkflowRunRepository implements WorkflowRunRepository {
  private readonly baseDir: string;

  recordsAreForwarded = false;

  /**
   * runs before every save, for what must hold of every saved run but lives
   * outside its record; a failure stops the save, so a hook that must never
   * block one catches its own errors
   */
  beforeSave?: (run: WorkflowRun) => Promise<void>;

  private readonly runIndexCache: RunIndexCache;
  private readonly suspendedRunCache: SuspendedRunCache;
  private readonly now: () => number;

  // the status each run object's last landed save wrote, so save need not read the record back
  private readonly lastSavedStatus = new WeakMap<WorkflowRun, string>();

  /**
   * runIndexClock is a test seam (production gets Date.now): Deno.utime moves
   * ctime to now, so a test settling files with it runs this clock ahead
   */
  constructor(
    private readonly repoDir: string,
    private readonly eventBus?: EventBus,
    baseDir?: string,
    private readonly markDirty?: MarkDirtyHook,
    runIndexClock?: () => number,
    readonly unreadableContent?: UnreadableContentLookup,
  ) {
    this.baseDir = baseDir ?? swampPath(repoDir, SWAMP_SUBDIRS.workflowRuns);
    this.now = runIndexClock ?? Date.now;
    this.runIndexCache = new RunIndexCache({
      stamp: (workflowId, signal) =>
        withScanPermit(
          "search",
          () => this.stampRunIndex(workflowId as WorkflowId),
          signal,
        ),
      follow: (workflowId, from, signal) =>
        this.followRunIndex(workflowId as WorkflowId, from, signal),
      now: runIndexClock,
    });
    this.suspendedRunCache = new SuspendedRunCache({
      stamp: (workflowId) => this.stampRunIndex(workflowId as WorkflowId),
      load: (workflowId, signal) =>
        this.validateIndex(
          this.getRunsDir(workflowId as WorkflowId),
          this.getLocalIndexDir(workflowId as WorkflowId),
          signal,
        ),
      tail: (workflowId, position) =>
        readRunIndexTail(
          this.getLocalIndexDir(workflowId as WorkflowId),
          position,
        ),
      recordsBesideIndex: resolve(this.baseDir) ===
        resolve(this.getLocalRunsDir()),
      countRecords: (workflowId, signal) =>
        this.countRunRecords(workflowId as WorkflowId, signal),
      statRecord: (workflowId, runId, signal) =>
        withScanPermit(
          "bulk",
          () =>
            statRecord(this.getPath(
              workflowId as WorkflowId,
              runId as WorkflowRunId,
            )),
          signal,
        ),
      correctLines: (workflowId, lineStatuses, signal) =>
        this.correctIndexLines(
          workflowId as WorkflowId,
          lineStatuses,
          signal,
        ),
    }, { now: runIndexClock });
  }

  findById(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<WorkflowRun | null> {
    return this.readById(workflowId, runId, openDirectly);
  }

  private async readById(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
    open: OpenFile,
  ): Promise<WorkflowRun | null> {
    // every run id is a UUID, so checking before the path is built keeps a
    // caller-supplied id such as ../x from reaching outside the runs directory
    if (!isUuid(runId)) return null;

    // save() always writes getPath(workflowId, runId), so the run is read
    // from that one file: no directory listing, and no other run is parsed.
    const path = this.getPath(workflowId, runId);
    let content: string;
    try {
      content = await open(() => Deno.readTextFile(path));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        await this.throwIfUnreadable(path);
        return null;
      }
      throw error;
    }
    const data = decodeRunRecord(path, content);
    if (!data || data.id !== runId) return null;
    if (data.logFile) {
      data.logFile = toAbsolutePath(this.repoDir, data.logFile);
    }
    return runFromRecord(path, data);
  }

  async findAllByWorkflowId(workflowId: WorkflowId): Promise<WorkflowRun[]> {
    const runs = await this.readAllByWorkflowId(workflowId);
    await this.warnLeftOut(this.getRunsDir(workflowId));
    return runs;
  }

  private async readAllByWorkflowId(
    workflowId: WorkflowId,
    tally?: RecordReadTally,
  ): Promise<WorkflowRun[]> {
    const dir = this.getRunsDir(workflowId);
    const runs: WorkflowRun[] = [];

    try {
      for (const entry of await readDirSorted(dir)) {
        if (
          !entry.isFile || !entry.name.startsWith("workflow-run-") ||
          !entry.name.endsWith(".yaml")
        ) {
          continue;
        }
        const path = join(dir, entry.name);

        // per-file try/catch: a concurrent delete can remove the file after
        // listing; NotFound skips it rather than abandoning the rest of the
        // workflow
        try {
          const content = await Deno.readTextFile(path);
          tallyRead(tally, content);
          const data = decodeRunRecord(path, content);
          if (!data) continue;
          if (data.logFile) {
            data.logFile = toAbsolutePath(this.repoDir, data.logFile);
          }
          runs.push(runFromRecord(path, data));
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) continue;
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return [];
      }
      throw error;
    }

    return runs.sort((a, b) => {
      const aTime = a.startedAt?.getTime() ?? 0;
      const bTime = b.startedAt?.getTime() ?? 0;
      return bTime - aTime;
    });
  }

  /**
   * reads and parses one file at a time and releases each parsed tree, so
   * memory is one file plus small summaries, not total run size; deliberately
   * on the concrete class, not the port
   */
  async findAllSummariesByWorkflowId(
    workflowId: WorkflowId,
  ): Promise<WorkflowRunSummary[]> {
    const summaries = await this.readSummariesByWorkflowId(workflowId);
    await this.warnLeftOut(this.getRunsDir(workflowId));
    return summaries;
  }

  private async readSummariesByWorkflowId(
    workflowId: WorkflowId,
    open: OpenFile = openDirectly,
  ): Promise<WorkflowRunSummary[]> {
    // wall clock, as the SDK ends a span given a start time with Date.now();
    // taken here so the span covers the listing and any permit wait
    const startTime = Date.now();
    const dir = this.getRunsDir(workflowId);
    const traced = (
      fn: (tally: RecordReadTally) => Promise<WorkflowRunSummary[]>,
    ) =>
      withRecordReadSpan(
        "swamp.workflow_runs.read_summaries",
        { "workflow.id": workflowId },
        fn,
        startTime,
      );
    let records: Deno.DirEntry[];
    try {
      records = (await open(() => readDirSorted(dir))).filter(isYamlRunFile);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return [];
      // a failed listing still gets a span, carrying the error and workflow.id
      return await traced(() => Promise.reject(error));
    }
    // a directory can exist with no run records; a zero-record span says nothing
    if (records.length === 0) return [];
    return await traced((tally) =>
      this.readSummariesUntraced(dir, records, tally, open)
    );
  }

  private async readSummariesUntraced(
    dir: string,
    records: readonly Deno.DirEntry[],
    tally: RecordReadTally,
    open: OpenFile,
  ): Promise<WorkflowRunSummary[]> {
    const summaries: WorkflowRunSummary[] = [];

    for (const entry of records) {
      const path = join(dir, entry.name);

      try {
        const content = await open(() => Deno.readTextFile(path));
        tallyRead(tally, content);
        // parseWorkflowRunSummary keeps only the displayed fields; the heavy
        // jobs/output subtree in `parseYaml`'s result is dropped and GC'd.
        const summary = summaryFromRecord(path, content);
        if (!summary) continue;
        summaries.push(boundSummaryInputs(summary));
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
    }

    // Sort by startedAt descending (most recent first) — identical ordering to
    // findAllByWorkflowId so listing order is unchanged.
    return summaries.sort((a, b) => {
      const aTime = a.startedAt?.getTime() ?? 0;
      const bTime = b.startedAt?.getTime() ?? 0;
      return bTime - aTime;
    });
  }

  async findLatestByWorkflowId(
    workflowId: WorkflowId,
  ): Promise<WorkflowRun | null> {
    const runsDir = this.getRunsDir(workflowId);
    const indexDir = this.getLocalIndexDir(workflowId);
    const index = await this.getValidatedIndex(runsDir, indexDir);
    // a run id is random, so whether an unreadable run is later than the latest
    // readable one cannot be told: the latest readable run is the answer, with
    // a warning naming the unreadable ones
    await this.warnLeftOut(runsDir);

    if (index) {
      const latestId = this.findLatestRunIdFromIndex(index);
      if (latestId) {
        return this.findById(workflowId, latestId as WorkflowRunId);
      }
      return null;
    }

    const summaries = await this.readSummariesByWorkflowId(workflowId);
    if (summaries.length === 0) return null;
    return this.findById(
      workflowId,
      summaries[0].id as WorkflowRunId,
    );
  }

  private findLatestRunIdFromIndex(
    index: WorkflowRunIndex,
  ): string | null {
    let latestId: string | null = null;
    let latestTime = -1;
    for (const [id, entry] of Object.entries(index)) {
      const time = entry.startedAt ? new Date(entry.startedAt).getTime() : 0;
      if (time > latestTime) {
        latestTime = time;
        latestId = id;
      }
    }
    return latestId;
  }

  /**
   * save() writes to a deterministic path, so the owner is found with one stat
   * per workflow directory and only the winning file is parsed; deliberately on
   * the concrete class, not the port
   */
  async findGlobalById(
    runId: WorkflowRunId,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId } | null> {
    // As in findById: a non-UUID id names no run and must not become a path.
    if (!isUuid(runId)) return null;
    try {
      for await (const entry of Deno.readDir(this.baseDir)) {
        if (!entry.isDirectory) continue;
        const workflowId = entry.name as WorkflowId;

        try {
          await Deno.stat(this.getPath(workflowId, runId));
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) continue;
          throw error;
        }

        // A concurrent delete (GC, deleteOlderThan, deleteAllByWorkflowId) can
        // remove the file between the stat and the read. A null here means
        // "skip it" — never "abandon the rest of the search" — matching the
        // per-file NotFound handling in findAllByWorkflowId.
        const run = await this.findById(workflowId, runId);
        if (run) {
          await this.repairIndexEntry(workflowId, run);
          return { run, workflowId };
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await this.throwIfUnreadableRun(runId);
    return null;
  }

  /**
   * throws when the datastore holds the run as unreadable, so a lookup by id
   * alone fails loudly instead of finding no run; one query over the runs
   * directory, since such a workflow may have no directory to probe
   */
  private async throwIfUnreadableRun(runId: WorkflowRunId): Promise<void> {
    if (this.unreadableContent === undefined) return;
    if (this.unreadableContent.under !== undefined) {
      const fileName = `workflow-run-${runId}.yaml`;
      for (
        const entry of await unreadableRecordsUnder(
          this.unreadableContent,
          this.baseDir,
        )
      ) {
        if (basename(entry.path) === fileName) throw entry.error;
      }
      return;
    }
    let entries;
    try {
      entries = await readDirSorted(this.baseDir);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      await this.throwIfUnreadable(
        this.getPath(entry.name as WorkflowId, runId),
      );
    }
  }

  private async warnLeftOut(dir: string): Promise<void> {
    await warnUnreadableLeftOut(this.unreadableContent, dir);
  }

  /**
   * throws when the datastore recorded the missing run record as unreadable, so
   * the read fails loudly; a record that is simply absent returns
   */
  private async throwIfUnreadable(path: string): Promise<void> {
    const error = await this.unreadableContent?.(path);
    if (error !== undefined) throw error;
  }

  findAllGlobal(): Promise<
    { run: WorkflowRun; workflowId: WorkflowId }[]
  > {
    return withRecordReadSpan(
      "swamp.workflow_runs.scan_all",
      {},
      (tally) => this.scanAllGlobal(tally),
    );
  }

  private async scanAllGlobal(
    tally: RecordReadTally,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    const results: { run: WorkflowRun; workflowId: WorkflowId }[] = [];
    const workflowRunsDir = this.baseDir;

    try {
      for (const entry of await readDirSorted(workflowRunsDir)) {
        if (entry.isDirectory) {
          const workflowIdStr = entry.name;
          const workflowId = workflowIdStr as WorkflowId;
          const runs = await this.readAllByWorkflowId(workflowId, tally);
          for (const run of runs) {
            results.push({ run, workflowId });
          }
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await this.warnLeftOut(workflowRunsDir);

    return results.sort((a, b) => {
      const aTime = a.run.startedAt?.getTime() ?? 0;
      const bTime = b.run.startedAt?.getTime() ?? 0;
      return bTime - aTime;
    });
  }

  /**
   * stage A picks candidates by the index's startedAt or, failing that, an
   * mtime pre-filter (every status save rewrites the file); stage B re-checks
   * startedAt, so scrambled mtimes only cost speed
   */
  async findAllGlobalSince(
    cutoff: Date,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    const results = await withRecordReadSpan(
      "swamp.workflow_runs.scan_since",
      {},
      (tally) => this.scanAllGlobalSince(cutoff.getTime(), tally),
    );
    // An unreadable run's start is unknown: every one is named.
    await this.warnLeftOut(this.baseDir);

    return results.sort((a, b) => {
      const aTime = a.run.startedAt?.getTime() ?? 0;
      const bTime = b.run.startedAt?.getTime() ?? 0;
      return bTime - aTime;
    });
  }

  private async scanAllGlobalSince(
    cutoffMs: number,
    tally: RecordReadTally,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    const workflowIds = await this.scanWorkflowIds();
    const candidates = (await mapBounded(
      workflowIds,
      SCAN_CONCURRENCY,
      (workflowId) => this.sinceCandidates(workflowId, cutoffMs),
    )).flat();
    const found = await mapBounded(
      candidates,
      SCAN_CONCURRENCY,
      (candidate) => this.readSinceCandidate(candidate, cutoffMs, tally),
    );
    return found.filter((result) => result !== undefined);
  }

  private async scanWorkflowIds(
    open: OpenFile = openUnderSearchPermit,
  ): Promise<WorkflowId[]> {
    let entries: Deno.DirEntry[];
    try {
      entries = await open(() => readDirSorted(this.baseDir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isDirectory)
      .map((entry) => entry.name as WorkflowId);
  }

  private async sinceCandidates(
    workflowId: WorkflowId,
    cutoffMs: number,
  ): Promise<SinceCandidate[]> {
    const runsDir = this.getRunsDir(workflowId);
    const entries = sortDirEntriesByName(
      await openUnderSearchPermit(() => listDirEntries(runsDir)),
    );
    // Read, never repaired: a repair waits behind the workflow's queued
    // index writes and can read every record, so an index out of step with
    // the records only costs this scan the mtime pre-filter it always had.
    const read = await openUnderSearchPermit(() =>
      readRunIndex(this.getLocalIndexDir(workflowId))
    );
    const index = read && !isIndexStale(read, countYamlRunFiles(entries))
      ? read.entries
      : undefined;

    const candidates: SinceCandidate[] = [];
    for (const entry of entries) {
      if (!isYamlRunFile(entry)) continue;
      const path = join(runsDir, entry.name);
      // Only a UUID names a run (as in findById); any other name has no
      // entry, so its file gets the mtime pre-filter.
      const id = runIdFromFileName(entry.name);
      const startedAt = index && isUuid(id) && Object.hasOwn(index, id)
        ? index[id]?.startedAt
        : undefined;
      if (typeof startedAt !== "string") {
        candidates.push({ workflowId, path, needsStat: true });
      } else if (!(new Date(startedAt).getTime() < cutoffMs)) {
        candidates.push({ workflowId, path, needsStat: false });
      }
    }
    return candidates;
  }

  private async readSinceCandidate(
    { workflowId, path, needsStat }: SinceCandidate,
    cutoffMs: number,
    tally: RecordReadTally,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId } | undefined> {
    // per-file try/catch: a concurrent delete can remove the file before the
    // stat or read; NotFound skips it rather than abandoning the rest of the
    // scan
    try {
      if (needsStat) {
        const stat = await openUnderSearchPermit(() => Deno.stat(path));
        const mtimeMs = stat.mtime?.getTime();
        if (mtimeMs !== undefined && mtimeMs < cutoffMs) return undefined;
      }

      const content = await openUnderSearchPermit(() =>
        Deno.readTextFile(path)
      );
      tallyRead(tally, content);
      const data = decodeRunRecord(path, content);
      if (!data) return undefined;
      if (data.logFile) {
        data.logFile = toAbsolutePath(this.repoDir, data.logFile);
      }
      const run = runFromRecord(path, data);
      const startedAtMs = run.startedAt?.getTime();
      if (startedAtMs === undefined || startedAtMs < cutoffMs) return undefined;
      return { run, workflowId };
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
  }

  async findGlobalByStatus(
    status: string | string[],
    since?: Date,
    signal?: AbortSignal,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]> {
    const statuses = Array.isArray(status) ? status : [status];
    const statusSet = new Set(statuses);
    const sinceMs = since?.getTime();
    const open: OpenFile = signal === undefined
      ? openUnderSearchPermit
      : (opened) => withScanPermit("search", opened, signal);

    signal?.throwIfAborted();
    const workflowIds = await this.scanWorkflowIds(open);
    const matching = (await mapBounded(
      workflowIds,
      SCAN_CONCURRENCY,
      async (workflowId) => {
        try {
          const runIds = await this.findRunIdsByStatusFromIndex(
            workflowId,
            statusSet,
            sinceMs,
            open,
            signal,
          );
          return runIds.map((runId) => ({ workflowId, runId }));
        } catch (error) {
          // A workflow removed mid-scan has no runs to find.
          if (error instanceof Deno.errors.NotFound) return [];
          // The index cannot be repaired, but the workflow's other runs count.
          if (error instanceof UnreadableRunRecordError) {
            return (await this.findRunIdsByStatusFromRecords(
              workflowId,
              statusSet,
              sinceMs,
              open,
            )).map((runId) => ({ workflowId, runId }));
          }
          throw error;
        }
      },
      signal,
    )).flat();
    const found = await mapBounded(
      matching,
      SCAN_CONCURRENCY,
      async ({ workflowId, runId }) => {
        let run: WorkflowRun | null;
        try {
          run = await this.readById(
            workflowId,
            runId as WorkflowRunId,
            open,
          );
        } catch (error) {
          if (skipUnreadable(error)) return undefined;
          throw error;
        }
        if (!run) return undefined;
        // The index named the run under a status its record no longer has.
        if (!statusSet.has(run.status)) {
          await this.repairIndexEntry(workflowId, run);
          return undefined;
        }
        if (sinceMs !== undefined) {
          const startedAtMs = run.startedAt?.getTime();
          if (startedAtMs === undefined || startedAtMs < sinceMs) {
            return undefined;
          }
        }
        return { run, workflowId };
      },
      signal,
    );
    const results = found.filter((result) => result !== undefined);
    // An unreadable run's status is unknown: every one is named.
    await this.warnLeftOut(this.baseDir);

    return results.sort((a, b) => {
      const aTime = a.run.startedAt?.getTime() ?? 0;
      const bTime = b.run.startedAt?.getTime() ?? 0;
      return bTime - aTime;
    });
  }

  /** a record the index lists as finished is not read, so it is not found */
  async findUnreadableRuns(): Promise<UnreadableRun[]> {
    const workflowIds = await this.scanWorkflowIds();
    const found = await mapBounded(
      workflowIds,
      SCAN_CONCURRENCY,
      async (workflowId) => {
        const runsDir = this.getRunsDir(workflowId);
        // A rebuild reads every record, so it fails on the ones sought here.
        const index = await this.getValidatedIndex(
          runsDir,
          this.getLocalIndexDir(workflowId),
          undefined,
          openUnderSearchPermit,
        ).catch((error) => {
          if (
            error instanceof UnreadableRunRecordError ||
            error instanceof Deno.errors.NotFound
          ) {
            return null;
          }
          throw error;
        });
        const unreadable: UnreadableRun[] = [];
        let entries: Deno.DirEntry[];
        try {
          entries = await openUnderSearchPermit(() => readDirSorted(runsDir));
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) return unreadable;
          throw error;
        }
        for (const entry of entries) {
          if (
            !entry.isFile || !entry.name.startsWith("workflow-run-") ||
            !entry.name.endsWith(".yaml")
          ) {
            continue;
          }
          const runId = runIdFromFileName(entry.name);
          const indexed = index?.[runId];
          if (
            !isUuid(runId) ||
            (indexed && indexed.status !== "running" &&
              indexed.status !== "interrupted")
          ) {
            continue;
          }
          const path = join(runsDir, entry.name);
          try {
            const found = await readProblem(path);
            if (found === undefined) continue;
            unreadable.push({
              workflowId,
              runId,
              path,
              ...found,
              ...(indexed ? { workflowName: indexed.workflowName } : {}),
            });
          } catch (error) {
            if (error instanceof Deno.errors.NotFound) continue;
            throw error;
          }
        }
        return unreadable;
      },
    );
    return found.flat();
  }

  async isRunDamaged(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<boolean> {
    try {
      return (await readProblem(this.getPath(workflowId, runId)))?.damaged ===
        true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
  }

  private async findRunIdsByStatusFromRecords(
    workflowId: WorkflowId,
    statusSet: Set<string>,
    sinceMs: number | undefined,
    open: OpenFile = openUnderSearchPermit,
  ): Promise<string[]> {
    const runsDir = this.getRunsDir(workflowId);
    const ids: string[] = [];
    let entries: Deno.DirEntry[];
    try {
      entries = await open(() => readDirSorted(runsDir));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return ids;
      throw error;
    }
    for (const entry of entries) {
      if (
        !entry.isFile || !entry.name.startsWith("workflow-run-") ||
        !entry.name.endsWith(".yaml")
      ) {
        continue;
      }
      const path = join(runsDir, entry.name);
      try {
        const content = await open(() => Deno.readTextFile(path));
        const summary = summaryFromRecord(path, content);
        if (!summary || !statusSet.has(summary.status)) continue;
        const startedAtMs = summary.startedAt?.getTime();
        if (
          sinceMs !== undefined &&
          (startedAtMs === undefined || startedAtMs < sinceMs)
        ) {
          continue;
        }
        ids.push(runIdFromFileName(entry.name));
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        if (skipUnreadable(error)) continue;
        throw error;
      }
    }
    return ids;
  }

  private async findRunIdsByStatusFromIndex(
    workflowId: WorkflowId,
    statusSet: Set<string>,
    sinceMs: number | undefined,
    open: OpenFile,
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (isSuspendedOnly(statusSet)) {
      return suspendedIdsOf(
        await this.runIndexSnapshot(workflowId, signal),
        sinceMs,
      );
    }
    const runsDir = this.getRunsDir(workflowId);
    const indexDir = this.getLocalIndexDir(workflowId);
    const index = await this.getValidatedIndex(
      runsDir,
      indexDir,
      signal,
      open,
    );

    if (index) {
      const ids: string[] = [];
      for (const [id, entry] of Object.entries(index)) {
        if (!statusSet.has(entry.status)) continue;
        if (sinceMs !== undefined) {
          const startedAtMs = entry.startedAt
            ? new Date(entry.startedAt).getTime()
            : undefined;
          if (startedAtMs === undefined || startedAtMs < sinceMs) continue;
        }
        ids.push(id);
      }
      return ids;
    }

    const summaries = await this.readSummariesByWorkflowId(workflowId, open);
    return summaries
      .filter((s) => {
        if (!statusSet.has(s.status)) return false;
        if (sinceMs !== undefined) {
          const startedAtMs = s.startedAt?.getTime();
          if (startedAtMs === undefined || startedAtMs < sinceMs) return false;
        }
        return true;
      })
      .map((s) => s.id);
  }

  async save(
    workflowId: WorkflowId,
    run: WorkflowRun,
    options: RunSaveOptions = {},
  ): Promise<void> {
    const { fence } = options;
    await this.beforeSave?.(run);
    const path = this.getPath(workflowId, run.id);
    return await withChangeSignalled(this.markDirty, { kind: "write", path }, {
      typed: true,
    }, async () => {
      const dir = this.getRunsDir(workflowId);
      await assertSafePath(dir, this.baseDir);
      await ensureDir(dir);
      // On v3, whether the save creates the run's record or updates it.
      const created = typedStagingActive(this.markDirty) &&
        !(await fileExists(path));

      let previousStatus: string | undefined;
      if (this.eventBus && this.lastSavedStatus.has(run)) {
        previousStatus = this.lastSavedStatus.get(run);
      } else if (this.eventBus) {
        try {
          const existingRun = await this.findById(workflowId, run.id);
          previousStatus = existingRun?.status;
        } catch (error) {
          if (!(error instanceof UnreadableRunRecordError)) throw error;
          // The run in memory is the truth, so this write repairs the record.
          logger
            .warn`Replacing the unreadable record of workflow run ${run.id}: ${error.reason}`;
          previousStatus = UNREADABLE_PREVIOUS_STATUS;
        }
      }

      // The persisted form: sensitive values the run read through expressions
      // are written as the vault references they came from.
      const data = run.toPersistedData();
      // read with the data: saves of one run overlap and it changes between awaits
      const writtenStatus = run.status;
      if (data.logFile) {
        data.logFile = toRelativePath(this.repoDir, data.logFile);
      }
      const cleanData = JSON.parse(JSON.stringify(data));
      const content = writeRunRecordYaml(cleanData as Record<string, unknown>);
      // checked after every await above, any of which can outlast the wait of
      // the owner closing the fence
      if (fence?.isClosed(run.id)) {
        options.onRefused?.();
        return;
      }
      const unchanged = options.alreadyStaged === true &&
        typedStagingActive(this.markDirty) && !created &&
        await readTextIfExists(path) === content;
      let writtenFile: Deno.FileInfo | undefined;
      if (!unchanged) {
        writtenFile = await atomicWriteTextFileChunked(path, content);
        // A stream of the file just written: a later save of the run in the
        // same unit supersedes it before it is read.
        await stageTyped(this.markDirty, () => [
          new RunChanges(workflowId, run.id).write(
            created ? "run.create" : "run.update",
            this.keyOf(path),
            async () => (await Deno.open(path)).readable,
            fence === undefined ? undefined : () => fence.isTakenOver(run.id),
          ),
        ]);
      }
      if (this.eventBus) this.lastSavedStatus.set(run, writtenStatus);

      await this.updateIndexEntry(
        workflowId,
        run,
        path,
        content,
        writtenFile,
      );

      if (this.eventBus) {
        const currentStatus = run.status;

        if (previousStatus !== currentStatus) {
          if (
            currentStatus === "running" &&
            (previousStatus === "pending" || previousStatus === undefined)
          ) {
            const event = createWorkflowRunStarted(
              workflowId,
              run.workflowName,
              run.id,
            );
            await this.eventBus.publish(event);
          } else if (currentStatus === "succeeded") {
            const event = createWorkflowRunCompleted(
              workflowId,
              run.workflowName,
              run.id,
            );
            await this.eventBus.publish(event);
          } else if (currentStatus === "failed") {
            const event = createWorkflowRunFailed(
              workflowId,
              run.workflowName,
              run.id,
            );
            await this.eventBus.publish(event);
          }
        }
      }
    });
  }

  async isRunCommitted(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<boolean> {
    if (await this.findById(workflowId, runId) === null) return false;
    return await committedOrFileOnly(
      this.markDirty,
      new RunChanges(workflowId, runId).partition,
      this.keyOf(this.getPath(workflowId, runId)).toString(),
    );
  }

  nextId(): WorkflowRunId {
    return createWorkflowRunId(crypto.randomUUID());
  }

  getPath(workflowId: WorkflowId, runId: WorkflowRunId): string {
    return join(
      this.getRunsDir(workflowId),
      `workflow-run-${runId}.yaml`,
    );
  }

  private getRunsDir(workflowId: WorkflowId): string {
    return join(this.baseDir, workflowId);
  }

  private getLocalRunsDir(): string {
    return swampPath(this.repoDir, SWAMP_SUBDIRS.workflowRuns);
  }

  private keyOf(path: string) {
    return keyUnder(SWAMP_SUBDIRS.workflowRuns, this.baseDir, path);
  }

  /**
   * removals find runs by directory and file name, so a workflow or run id that
   * is not a UUID stages nothing (no repository put it) rather than abort the
   * removal
   */
  private async stageRunRemoval(
    workflowId: string,
    runId: string,
    dir: string,
    startFiles?: readonly string[],
    withRecord = true,
  ): Promise<void> {
    const starts = startFiles ??
      await this.removeStartFiles(dir, runId);
    if (withRecord) {
      await stageTyped(this.markDirty, () => {
        const change = unlessUnpartitionable(() =>
          new RunChanges(workflowId, runId).remove(
            this.keyOf(join(dir, `workflow-run-${runId}.yaml`)),
          )
        );
        return change === undefined ? [] : [change];
      });
    }
    // A batch never splits, so a run with more starts than one commit holds
    // removes them in several.
    for (let i = 0; i < starts.length; i += MAX_COMMIT_OPS) {
      const batch = starts.slice(i, i + MAX_COMMIT_OPS);
      await stageTyped(this.markDirty, () =>
        batch.flatMap((name) => {
          const change = unlessUnpartitionable(() =>
            new RunStartChanges(workflowId, runId).remove(
              this.keyOf(join(dir, STEP_STARTS_DIR, runId, name)),
            )
          );
          return change === undefined ? [] : [change];
        }));
    }
  }

  private async removeStartFiles(
    dir: string,
    runId: string,
  ): Promise<string[]> {
    if (!isSinglePathSegment(runId)) return [];
    const startsDir = join(dir, STEP_STARTS_DIR, runId);
    const names = await this.listStartFiles(startsDir);
    let present = true;
    try {
      await Deno.lstat(startsDir);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      present = false;
    }
    if (present) {
      await withChangeSignalled(
        this.markDirty,
        { kind: "remove", path: startsDir },
        { typed: true },
        async () => {
          try {
            await Deno.remove(startsDir, { recursive: true });
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        },
      );
    }
    await cleanupEmptyParentDirs(join(startsDir, "start.yaml"), dir);
    return names;
  }

  private async listStartFiles(startsDir: string): Promise<string[]> {
    const names: string[] = [];
    try {
      for (const entry of await readDirSorted(startsDir)) {
        if (entry.isFile && entry.name.endsWith(".yaml")) {
          names.push(entry.name);
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return names;
  }

  private getStartsDir(workflowId: WorkflowId, runId: WorkflowRunId): string {
    return join(this.getRunsDir(workflowId), STEP_STARTS_DIR, runId);
  }

  /**
   * the run's start journal as the checkout holds it; a start that does not
   * parse, or names another run, is skipped with a warning
   */
  async findStepStarts(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<StepStart[]> {
    if (!isUuid(runId)) return [];
    const dir = this.getStartsDir(workflowId, runId);
    const starts: StepStart[] = [];
    for (const name of await this.listStartFiles(dir)) {
      try {
        const start = StepStart.fromYaml(
          await Deno.readTextFile(join(dir, name)),
        );
        if (
          start.workflowId.toLowerCase() !== workflowId.toLowerCase() ||
          start.runId.toLowerCase() !== runId.toLowerCase() ||
          start.fileName !== name
        ) {
          logger
            .warn`Skipping step start ${name} of run ${runId}: it names another run or step`;
          continue;
        }
        starts.push(start);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        logger
          .warn`Skipping unreadable step start ${name} of run ${runId}: ${error}`;
      }
    }
    return starts;
  }

  /**
   * writes the start into the checkout and returns its typed change, which the
   * caller commits on its own rather than staging it into the open unit
   */
  async writeStepStart(start: StepStart): Promise<TypedChange> {
    const workflowId = createWorkflowId(start.workflowId);
    const runId = createWorkflowRunId(start.runId);
    if (!isUuid(runId)) {
      throw new Error(`Run id ${start.runId} is not a run id`);
    }
    const dir = this.getStartsDir(workflowId, runId);
    await assertSafePath(dir, this.baseDir);
    await ensureDir(dir);
    const path = join(dir, start.fileName);
    const content = start.toYaml();
    await atomicWriteTextFile(path, content);
    return new RunStartChanges(start.workflowId, start.runId).write(
      this.keyOf(path),
      new TextEncoder().encode(content),
    );
  }

  /** only once the run's record is committed, or a finished step looks cut off */
  async removeStepEnds(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
    append: (removals: readonly TypedChange[]) => Promise<unknown>,
  ): Promise<number> {
    const dir = this.getStartsDir(workflowId, runId);
    const ends = (await this.findStepStarts(workflowId, runId))
      .filter((start) => start.end !== undefined)
      .map((end) => join(dir, end.fileName));
    const change = new RunStartChanges(workflowId, runId);
    for (let at = 0; at < ends.length; at += MAX_COMMIT_OPS) {
      const batch = ends.slice(at, at + MAX_COMMIT_OPS);
      await append(batch.map((path) => change.remove(this.keyOf(path))));
      for (const path of batch) {
        await Deno.remove(path).catch((error) => {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        });
      }
    }
    return ends.length;
  }

  /**
   * the record as the checkout holds it now, for a caller committing it on its
   * own; undefined when the run has no record
   */
  async recordChange(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<TypedChange | undefined> {
    const path = this.getPath(workflowId, runId);
    let content: Uint8Array;
    try {
      content = await Deno.readFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
    return new RunChanges(workflowId, runId).write(
      "run.update",
      this.keyOf(path),
      content,
    );
  }

  /**
   * only when the committed record is the checkout's and shows the step settled;
   * a start left behind only makes a later recovery ask once more
   */
  async withdrawSettledStepStarts(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
    stepNames: readonly string[],
  ): Promise<void> {
    if (stepNames.length === 0 || !typedStagingActive(this.markDirty)) return;
    // a removal needs write on the workflow, which a member who may recover
    // the run with run alone need not hold
    if (forwardsToServe(this.markDirty)) return;
    const path = this.getPath(workflowId, runId);
    let content: Uint8Array;
    try {
      content = await Deno.readFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    const stored = await storedVersionOf(
      this.markDirty,
      new RunChanges(workflowId, runId).partition,
      this.keyOf(path).toString(),
    );
    const digest = createHash("sha256").update(content).digest("hex");
    if (
      stored === undefined || stored === "absent" || stored.sha256 !== digest
    ) {
      return;
    }
    const committed = WorkflowRun.fromData(
      parseYaml(new TextDecoder().decode(content)) as WorkflowRunData,
    );
    const settled = new Set(
      committed.jobs.flatMap((job) =>
        job.steps
          .filter((step) =>
            step.status !== "pending" && step.status !== "running" &&
            stepNames.includes(step.stepName)
          )
          .map((step) => JSON.stringify([job.jobName, step.stepName]))
      ),
    );
    const starts = (await this.findStepStarts(workflowId, runId)).filter(
      (start) => settled.has(JSON.stringify([start.jobName, start.stepName])),
    );
    await this.withdrawStepStarts(workflowId, runId, starts);
  }

  private async withdrawStepStarts(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
    starts: readonly StepStart[],
  ): Promise<void> {
    if (starts.length === 0) return;
    const dir = this.getStartsDir(workflowId, runId);
    for (const start of starts) {
      try {
        await removeSignalled(this.markDirty, join(dir, start.fileName));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    for (let i = 0; i < starts.length; i += MAX_COMMIT_OPS) {
      const batch = starts.slice(i, i + MAX_COMMIT_OPS);
      await stageTyped(
        this.markDirty,
        () =>
          batch.map((start) =>
            new RunStartChanges(workflowId, runId).remove(
              this.keyOf(join(dir, start.fileName)),
            )
          ),
      );
    }
  }

  private getLocalIndexDir(workflowId: WorkflowId): string {
    return join(this.getLocalRunsDir(), workflowId);
  }

  async deleteAllByWorkflowId(workflowId: WorkflowId): Promise<number> {
    const dir = this.getRunsDir(workflowId);
    this.runIndexCache.delete(workflowId);
    this.suspendedRunCache.delete(workflowId);

    const runs = await this.readAllByWorkflowId(workflowId);
    const count = runs.length;

    // a directory with no record can still hold starts that outlived theirs,
    // and its index, so only a missing directory has nothing to sweep
    if (count === 0 && (await listDirEntries(dir)).length === 0) {
      return 0;
    }

    const listed = await withChangeSignalled(
      this.markDirty,
      { kind: "remove", path: dir },
      { typed: true },
      async () => {
        // On v3, the runs the directory holds, listed before the removal:
        // each record's removal is its own run's tombstone.
        const ids = typedStagingActive(this.markDirty)
          ? await this.listRunIdsInDir(dir)
          : [];
        const starts = new Map<string, string[]>();
        // a run's starts can outlive its record, as a recovery puts back starts
        const runIds = new Set(ids);
        if (typedStagingActive(this.markDirty)) {
          for (
            const entry of await listDirEntries(join(dir, STEP_STARTS_DIR))
          ) {
            if (entry.isDirectory && isUuid(entry.name)) runIds.add(entry.name);
          }
        }
        for (const id of runIds) {
          starts.set(
            id,
            await this.listStartFiles(join(dir, STEP_STARTS_DIR, id)),
          );
        }
        try {
          await Deno.remove(dir, { recursive: true });
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) {
            throw error;
          }
        }
        return { ids, starts };
      },
    );

    for (const [runId, startFiles] of listed.starts) {
      await this.stageRunRemoval(
        workflowId,
        runId,
        dir,
        startFiles,
        listed.ids.includes(runId),
      );
    }

    const localDir = this.getLocalIndexDir(workflowId);
    if (localDir === dir) {
      await deleteRunIndex(localDir);
    } else {
      await withIndexQueue(localDir, () => removeRunIndexFiles(localDir));
    }

    // run logs are written repo-local whichever datastore holds the records, so
    // remove them here too when the records live elsewhere
    if (localDir !== dir) {
      for (const entry of await listDirEntries(localDir)) {
        if (
          !entry.isFile || !entry.name.startsWith("workflow-run-") ||
          !entry.name.endsWith(".log")
        ) {
          continue;
        }
        try {
          await Deno.remove(join(localDir, entry.name));
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
      }
      await cleanupEmptyParentDirs(
        join(localDir, "workflow-run.log"),
        this.getLocalRunsDir(),
      );
    }

    return count;
  }

  async deleteOlderThan(
    cutoff: Date,
    options?: DeleteOlderThanOptions,
  ): Promise<
    {
      deleted: number;
      bytesReclaimed: number;
      deletedRunIds: string[];
      more: boolean;
    }
  > {
    const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
    // a finished nested run is kept while its parent exists and is unfinished
    // (interrupted counts: it can be recovered), since resume reads the child's
    // outcome; an unreadable parent keeps it, as deletion is final
    const parentStatuses = new Map<string, string | null>();
    const keepForParent = async (data: unknown): Promise<boolean> => {
      const link = ParentRunRefSchema.safeParse(
        (data as { parentRun?: unknown }).parentRun,
      );
      if (!link.success) return false;
      const key = link.data.runId.toLowerCase();
      let status = parentStatuses.get(key);
      if (status === undefined) {
        const parent = await this.findById(
          createWorkflowId(link.data.workflowId),
          createWorkflowRunId(link.data.runId),
        ).catch(() => undefined);
        status = parent === undefined ? "unreadable" : parent?.status ?? null;
        parentStatuses.set(key, status);
      }
      return status !== null && !TERMINAL_STATUSES.has(status);
    };
    // a finished run is kept while a nested run started by one of its steps is
    // unfinished or unreadable: that child reads this record and refuses to
    // continue once it is gone
    const keepForChild = async (data: WorkflowRunData): Promise<boolean> => {
      for (const job of data.jobs ?? []) {
        for (const step of job.steps ?? []) {
          const link = NestedRunRefSchema.safeParse(step.nestedRun);
          if (!link.success) continue;
          const child = await this.findById(
            createWorkflowId(link.data.workflowId),
            createWorkflowRunId(link.data.runId),
          ).catch(() => undefined);
          if (child === undefined) return true;
          if (child === null || TERMINAL_STATUSES.has(child.status)) continue;
          const back = child.parentRun;
          if (
            back === undefined ||
            (back.kind === "valid" &&
              back.ref.runId.toLowerCase() === String(data.id).toLowerCase())
          ) return true;
        }
      }
      return false;
    };
    const cutoffMs = cutoff.getTime();
    const dirCutoff = directoryCutoff(cutoffMs, options);
    // An unrepresentable cutoff (a retention too long for a date) is NaN,
    // against which every age check fails: delete nothing rather than all.
    if (options?.cutoffFor === undefined && !Number.isFinite(cutoffMs)) {
      return { deleted: 0, bytesReclaimed: 0, deletedRunIds: [], more: false };
    }
    let deleted = 0;
    let bytesReclaimed = 0;
    const deletedRunIds: string[] = [];
    // the run ids removed from each records directory, whose index entries are
    // dropped once the scan is done
    const removedRuns = new Map<
      string,
      { workflowId: WorkflowId; runIds: string[] }
    >();
    const noteRemoved = (
      dir: string,
      workflowId: WorkflowId,
      runId: string,
    ): void => {
      const removed = removedRuns.get(dir);
      if (removed) removed.runIds.push(runId);
      else removedRuns.set(dir, { workflowId, runIds: [runId] });
    };
    // Repo-local workflow dirs a log was removed from, each with one removed
    // log path, so the dirs left empty can be removed once their index is.
    const localLogDirs = new Map<string, string>();
    // With a limit, the scan stops at the first collectible run past it, so
    // `more` is only set when another run is waiting to be collected.
    const limit = options?.limit;
    let more = false;
    const limitReached = (): boolean => {
      if (limit === undefined || deleted < limit) return false;
      more = true;
      return true;
    };

    try {
      // both listings are read in full before anything is deleted: a delete
      // tries to remove its directory, and on macOS a failed directory remove
      // makes a walk open on it skip entries
      scan: for (const entry of await listDirEntries(this.baseDir)) {
        if (!entry.isDirectory) continue;
        const workflowId = entry.name as WorkflowId;
        const dirCutoffMs = dirCutoff(workflowId);
        if (dirCutoffMs === undefined) continue;
        const dir = this.getRunsDir(workflowId);

        try {
          for (const fileEntry of await listDirEntries(dir)) {
            if (
              !fileEntry.isFile ||
              !fileEntry.name.startsWith("workflow-run-") ||
              !fileEntry.name.endsWith(".yaml")
            ) {
              continue;
            }
            const yamlPath = join(dir, fileEntry.name);

            try {
              const stat = await Deno.stat(yamlPath);
              const mtimeMs = stat.mtime?.getTime();
              if (mtimeMs !== undefined && mtimeMs >= dirCutoffMs) continue;

              const content = await Deno.readTextFile(yamlPath);
              const data = parseYaml(content) as WorkflowRunData | null;
              if (!data) {
                if (limitReached()) break scan;
                const fileRunId = runIdFromFileName(fileEntry.name);
                const fileBytes = (stat.size ?? 0) +
                  await this.removeRunFile(
                    workflowId,
                    dir,
                    yamlPath,
                    fileRunId,
                    options?.dryRun ?? false,
                    localLogDirs,
                  );
                if (!options?.dryRun) noteRemoved(dir, workflowId, fileRunId);
                deleted++;
                bytesReclaimed += fileBytes;
                if (isSinglePathSegment(fileRunId)) {
                  deletedRunIds.push(fileRunId);
                }
                continue;
              }
              if (!TERMINAL_STATUSES.has(data.status)) continue;

              const completedAt = data.completedAt
                ? new Date(data.completedAt).getTime()
                : undefined;
              const startedAt = data.startedAt
                ? new Date(data.startedAt).getTime()
                : undefined;
              const timestamp = completedAt ?? startedAt;
              if (
                timestamp === undefined || Number.isNaN(timestamp) ||
                timestamp >= dirCutoffMs
              ) continue;
              // Read a parent only for a child old enough to collect.
              if (await keepForParent(data)) continue;
              if (await keepForChild(data)) continue;
              if (limitReached()) break scan;

              // report the id of the file actually deleted (its name, as save()
              // writes it), not the body's id, which could name a live run;
              // only a single safe path segment may name a snapshot directory
              const runId = runIdFromFileName(fileEntry.name);
              const fileBytes = (stat.size ?? 0) +
                await this.removeRunFile(
                  workflowId,
                  dir,
                  yamlPath,
                  runId,
                  options?.dryRun ?? false,
                  localLogDirs,
                );
              if (!options?.dryRun) noteRemoved(dir, workflowId, runId);

              deleted++;
              bytesReclaimed += fileBytes;
              if (isSinglePathSegment(runId)) deletedRunIds.push(runId);
            } catch (error) {
              if (error instanceof Deno.errors.NotFound) continue;
              throw error;
            }
          }
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) continue;
          throw error;
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }

    // A batch that stopped at its limit leaves the orphaned-log sweep to the
    // final batch: it scans every repo-local log, and the logs of the runs
    // this batch deleted are already removed with them.
    if (!more) {
      bytesReclaimed += await this.sweepOrphanLogs(
        dirCutoff,
        options?.dryRun ?? false,
        localLogDirs,
      );
    }

    // keep the index and drop only the removed runs' entries, since a discarded
    // index makes the next read parse every survivor; a scan that threw updates
    // none, and the count check then drops them
    for (const [dir, { workflowId, runIds }] of removedRuns) {
      const indexDir = this.getLocalIndexDir(workflowId);
      // an index beside records kept outside the repo predates the repo-local
      // index; in the default layout it is this one
      if (resolve(dir) !== resolve(indexDir)) await deleteRunIndex(dir);
      await this.dropRemovedIndexEntries(workflowId, dir, runIds);
    }

    for (const logPath of localLogDirs.values()) {
      await cleanupEmptyParentDirs(logPath, this.getLocalRunsDir());
    }

    return { deleted, bytesReclaimed, deletedRunIds, more };
  }

  async deleteByIds(
    workflowId: WorkflowId,
    runIds: readonly string[],
  ): Promise<string[]> {
    const dir = this.getRunsDir(workflowId);
    const localLogDirs = new Map<string, string>();
    const removed: string[] = [];
    for (const runId of runIds) {
      if (!isSinglePathSegment(runId)) continue;
      const yamlPath = join(dir, `workflow-run-${runId}.yaml`);
      try {
        await Deno.lstat(yamlPath);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) continue;
        throw error;
      }
      await this.removeRunFile(
        workflowId,
        dir,
        yamlPath,
        runId,
        false,
        localLogDirs,
      );
      removed.push(runId);
    }
    if (removed.length > 0) {
      if (resolve(dir) !== resolve(this.getLocalIndexDir(workflowId))) {
        await deleteRunIndex(dir);
      }
      await this.dropRemovedIndexEntries(workflowId, dir, removed);
    }
    for (const logPath of localLogDirs.values()) {
      await cleanupEmptyParentDirs(logPath, this.getLocalRunsDir());
    }
    return removed;
  }

  /** removes one run's record, logs and starts, and stages its tombstones */
  private async removeRunFile(
    workflowId: WorkflowId,
    dir: string,
    yamlPath: string,
    runId: string,
    dryRun: boolean,
    localLogDirs: Map<string, string>,
  ): Promise<number> {
    if (!dryRun) {
      await withChangeSignalled(
        this.markDirty,
        { kind: "remove", path: yamlPath },
        { typed: true },
        async () => {
          try {
            await Deno.remove(yamlPath);
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        },
      );
    }
    const logBytes = await this.removeRunLogs(
      workflowId,
      yamlPath,
      dryRun,
      localLogDirs,
    );
    if (!dryRun) {
      await cleanupEmptyParentDirs(yamlPath, this.baseDir);
      await this.stageRunRemoval(workflowId, runId, dir);
    }
    return logBytes;
  }

  /**
   * the executor writes the log repo-local whichever datastore holds the record;
   * a log beside the record covers the default datastore and migrated logs. Paths
   * come from entry names, never logFile, which a peer could point anywhere
   */
  private async removeRunLogs(
    workflowId: WorkflowId,
    yamlPath: string,
    dryRun: boolean,
    localLogDirs: Map<string, string>,
  ): Promise<number> {
    const localDir = this.getLocalIndexDir(workflowId);
    const localLog = join(
      localDir,
      basename(yamlPath).replace(/\.yaml$/, ".log"),
    );
    const paths = new Set([localLog, yamlPath.replace(/\.yaml$/, ".log")]);
    let bytes = 0;
    for (const logPath of paths) {
      try {
        const logStat = await Deno.stat(logPath);
        bytes += logStat.size ?? 0;
      } catch {
        // log file may not exist
      }
      if (dryRun) continue;
      try {
        await Deno.remove(logPath);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    if (!dryRun) localLogDirs.set(localDir, localLog);
    return bytes;
  }

  /**
   * a log must be older than both the cutoff and ORPHAN_LOG_MIN_AGE_MS, since a
   * run writes its log before first saving its record; a record that cannot be
   * checked keeps its log
   */
  private async sweepOrphanLogs(
    dirCutoff: (workflowId: string) => number | undefined,
    dryRun: boolean,
    localLogDirs: Map<string, string>,
  ): Promise<number> {
    const localRoot = this.getLocalRunsDir();
    const minAgeMs = Date.now() - ORPHAN_LOG_MIN_AGE_MS;
    let bytes = 0;
    for (const entry of await listDirEntries(localRoot)) {
      if (!entry.isDirectory) continue;
      const dirCutoffMs = dirCutoff(entry.name);
      if (dirCutoffMs === undefined) continue;
      const thresholdMs = Math.min(dirCutoffMs, minAgeMs);
      const localDir = join(localRoot, entry.name);
      const storeDir = join(this.baseDir, entry.name);
      for (const fileEntry of await listDirEntries(localDir)) {
        if (
          !fileEntry.isFile ||
          !fileEntry.name.startsWith("workflow-run-") ||
          !fileEntry.name.endsWith(".log")
        ) {
          continue;
        }
        const recordName = fileEntry.name.replace(/\.log$/, ".yaml");
        if (
          await recordMayExist(join(storeDir, recordName)) ||
          await recordMayExist(join(localDir, recordName))
        ) {
          continue;
        }
        const logPath = join(localDir, fileEntry.name);
        let stat: Deno.FileInfo;
        try {
          stat = await Deno.stat(logPath);
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) continue;
          throw error;
        }
        const mtimeMs = stat.mtime?.getTime();
        if (mtimeMs === undefined || mtimeMs >= thresholdMs) continue;
        bytes += stat.size ?? 0;
        if (dryRun) continue;
        try {
          await Deno.remove(logPath);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        localLogDirs.set(localDir, logPath);
      }
    }
    return bytes;
  }

  async listRunIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    try {
      for await (const entry of Deno.readDir(this.baseDir)) {
        if (!entry.isDirectory) continue;
        for (
          const runId of await this.listRunIdsInDir(
            join(this.baseDir, entry.name),
          )
        ) {
          ids.add(runId);
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return ids;
  }

  async listWorkflowIds(): Promise<WorkflowId[]> {
    const ids: WorkflowId[] = [];
    try {
      for (const entry of await readDirSorted(this.baseDir)) {
        if (entry.isDirectory) ids.push(entry.name as WorkflowId);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return ids;
  }

  /**
   * read from filenames without parsing YAML, so empty or unparseable run files
   * are included and a record body's id is never used
   */
  async listRunIdsForWorkflow(workflowId: WorkflowId): Promise<string[]> {
    return await this.listRunIdsInDir(this.getRunsDir(workflowId));
  }

  private async listRunIdsInDir(dir: string): Promise<string[]> {
    const ids: string[] = [];
    try {
      for (const fileEntry of await readDirSorted(dir)) {
        if (
          fileEntry.isFile &&
          fileEntry.name.startsWith("workflow-run-") &&
          fileEntry.name.endsWith(".yaml")
        ) {
          const runId = runIdFromFileName(fileEntry.name);
          if (isSinglePathSegment(runId)) ids.push(runId);
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return ids;
  }

  async findAllSummariesFromIndex(
    workflowId: WorkflowId,
  ): Promise<WorkflowRunSummary[]> {
    const runsDir = this.getRunsDir(workflowId);
    const indexDir = this.getLocalIndexDir(workflowId);
    const index = await this.getValidatedIndex(runsDir, indexDir);
    await this.warnLeftOut(runsDir);
    if (!index) {
      return this.readSummariesByWorkflowId(workflowId);
    }
    return indexToSummaries(index);
  }

  /**
   * the persisted form (vault references, never values); undefined for a run
   * whose record is gone or cannot be read, so one bad record fails no search
   */
  async findPersistedInputs(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      const run = await this.findById(workflowId, runId);
      return run ? run.toPersistedData().inputs ?? {} : undefined;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger
        .warn`Could not read run ${runId} of workflow ${workflowId} to match its inputs: ${reason}`;
      return undefined;
    }
  }

  /**
   * reused while a stat of the index file and records directory shows no
   * change; an abort stops only this caller's wait, and a shared load stops
   * once no reader remains, without publishing a partial index
   */
  async runIndexSnapshot(
    workflowId: WorkflowId,
    signal?: AbortSignal,
  ): Promise<RunIndexSnapshot> {
    return await this.runIndexCache.get(workflowId, async (sharedSignal) => {
      const runsDir = this.getRunsDir(workflowId);
      const indexDir = this.getLocalIndexDir(workflowId);
      const index = await this.validateIndex(
        runsDir,
        indexDir,
        sharedSignal,
        (opened) => withScanPermit("search", opened, sharedSignal),
      );
      await this.warnLeftOut(runsDir);
      if (!index) return { snapshot: RunIndexSnapshot.of([]), fromIndex: true };
      return {
        snapshot: RunIndexSnapshot.of(indexToSummaries(index.entries)),
        fromIndex: index.inStep,
        ...(index.position ? { position: index.position } : {}),
      };
    }, signal);
  }

  /**
   * kept only when it lists exactly the run records by name, the check a whole
   * read makes before its snapshot is kept; follows only appends, as every
   * other writer replaces the index by rename and the tail reader then refuses
   */
  private async followRunIndex(
    workflowId: WorkflowId,
    from: FollowedRunIndex,
    signal: AbortSignal,
  ): Promise<FollowedRunIndex | null> {
    const records = await withScanPermit(
      "search",
      () => listDirEntries(this.getRunsDir(workflowId)),
      signal,
    );
    const tail = await withScanPermit(
      "search",
      () => readRunIndexTail(this.getLocalIndexDir(workflowId), from.position),
      signal,
    );
    signal.throwIfAborted();
    if (!tail) return null;
    const changes = tail.lines.map((line): RunIndexChange =>
      "removed" in line
        ? { removed: line.id }
        : { summary: indexToSummaries({ [line.id]: line.entry })[0] }
    );
    const snapshot = from.snapshot.applying(changes);
    const listed = new Set(snapshot.runs.map((run) => run.summary.id));
    let count = 0;
    for (const entry of records) {
      if (!isYamlRunFile(entry)) continue;
      count++;
      if (!listed.has(runIdFromFileName(entry.name))) return null;
    }
    if (count === 0 || count !== listed.size) return null;
    return { snapshot, position: tail.position };
  }

  /**
   * a listing of the records directory with no record or index read; with
   * signal, the listing stops once it aborts and the count rejects with its
   * reason
   */
  async countRunRecords(
    workflowId: WorkflowId,
    signal?: AbortSignal,
  ): Promise<number> {
    signal?.throwIfAborted();
    let count = 0;
    try {
      for await (const entry of Deno.readDir(this.getRunsDir(workflowId))) {
        signal?.throwIfAborted();
        if (isYamlRunFile(entry)) count++;
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return 0;
      throw error;
    }
    return count;
  }

  private async stampRunIndex(
    workflowId: WorkflowId,
  ): Promise<RunIndexStamp | undefined> {
    const index = await statRecord(
      getIndexPath(this.getLocalIndexDir(workflowId)),
    );
    if (index === undefined) return undefined;
    let dirMtimeMs: number | null;
    try {
      const mtime = (await Deno.stat(this.getRunsDir(workflowId))).mtime;
      if (!mtime) return undefined;
      dirMtimeMs = mtime.getTime();
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      dirMtimeMs = null;
    }
    return { index, dirMtimeMs };
  }

  findSummariesByStatus(
    workflowId: WorkflowId,
    status: string,
    signal?: AbortSignal,
  ): Promise<WorkflowRunSummary[]> {
    return status === "suspended"
      ? this.listSuspended(workflowId, signal)
      : this.listByStatus(workflowId, status, signal, openDirectly);
  }

  private async listSuspended(
    workflowId: WorkflowId,
    signal: AbortSignal | undefined,
  ): Promise<WorkflowRunSummary[]> {
    const index = await this.suspendedRunCache.get(workflowId, signal);
    await this.warnLeftOut(this.getRunsDir(workflowId));
    if (index) return indexToSummaries(index);
    const all = await this.readSummariesByWorkflowId(workflowId);
    return all.filter((s) => s.status === "suspended");
  }

  /**
   * the lines are appended in one queued change and no index is read: a save
   * writes its record before it queues its line, so a record read in the queue
   * is at least as new as every line already written
   */
  private async correctIndexLines(
    workflowId: WorkflowId,
    lineStatuses: ReadonlyMap<string, string>,
    signal: AbortSignal | undefined,
  ): Promise<Map<string, LineCorrection>> {
    const answers = new Map<string, LineCorrection>();
    const stale: WorkflowRunId[] = [];
    for (const [id, lineStatus] of lineStatuses) {
      signal?.throwIfAborted();
      const runId = id as WorkflowRunId;
      const run = await this.findForCorrection(workflowId, runId);
      if (run && run.status !== lineStatus) stale.push(runId);
      answers.set(id, run?.status === lineStatus ? "agrees" : "failed");
    }
    if (stale.length === 0) return answers;
    signal?.throwIfAborted();
    const indexDir = this.getLocalIndexDir(workflowId);
    try {
      await withIndexQueue(indexDir, async () => {
        const lines: RunIndexLine[] = [];
        for (const runId of stale) {
          signal?.throwIfAborted();
          const path = this.getPath(workflowId, runId);
          const statAt = this.now();
          const before = await statRecord(path);
          const run = await this.findForCorrection(workflowId, runId);
          const after = await statRecord(path);
          if (!run) continue;
          const summary = parseWorkflowRunSummary(run.toPersistedData());
          lines.push({
            id: runId,
            entry: indexEntryOf(
              summary,
              sameFingerprint(before, after, statAt),
            ),
          });
        }
        if (lines.length === 0) return;
        signal?.throwIfAborted();
        await this.appendIndexLines(
          this.getRunsDir(workflowId),
          indexDir,
          lines,
          false,
        );
        for (const { id } of lines) answers.set(id, "corrected");
      });
    } catch (error) {
      signal?.throwIfAborted();
      logger
        .warn`Failed to correct ${stale.length} run index lines of workflow ${workflowId}: ${error}`;
    }
    return answers;
  }

  /** a record that cannot be read is left to the reads that report it */
  private async findForCorrection(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<WorkflowRun | null> {
    try {
      return await this.findById(workflowId, runId);
    } catch (error) {
      logger
        .debug`Could not check the index line of run ${runId} of workflow ${workflowId}: ${error}`;
      return null;
    }
  }

  private async listByStatus(
    workflowId: WorkflowId,
    status: string,
    signal: AbortSignal | undefined,
    open: OpenFile,
  ): Promise<WorkflowRunSummary[]> {
    const runsDir = this.getRunsDir(workflowId);
    const indexDir = this.getLocalIndexDir(workflowId);
    const index = await this.getValidatedIndex(runsDir, indexDir, signal, open);
    await this.warnLeftOut(runsDir);
    if (!index) {
      const all = await this.readSummariesByWorkflowId(workflowId, open);
      return all.filter((s) => s.status === status);
    }
    return indexToSummaries(index).filter((s) => s.status === status);
  }

  /**
   * the status is the index's when listed, so a run resumed before its record
   * is read comes back with its new status and callers check it again; a run
   * deleted before it is read is left out
   */
  async findByStatus(
    workflowId: WorkflowId,
    status: string,
    signal?: AbortSignal,
  ): Promise<WorkflowRun[]> {
    const open: OpenFile = (opened) => withScanPermit("search", opened, signal);
    const summaries = await this.listByStatus(workflowId, status, signal, open);
    const runs = await mapBounded(
      summaries,
      SCAN_CONCURRENCY,
      (summary) => this.readById(workflowId, summary.id as WorkflowRunId, open),
      signal,
    );
    return runs.filter((run) => run !== null);
  }

  /**
   * runs whose listed tag holds a time, latest first; each record is read only
   * when reached, so a caller that stops at the first it accepts reads one. The
   * listing is not trusted: callers check the record they are handed
   */
  async *findByTimeTagLatestFirst(
    workflowId: WorkflowId,
    tag: string,
    signal: AbortSignal,
  ): AsyncGenerator<WorkflowRun> {
    const open: OpenFile = (opened) => withScanPermit("search", opened, signal);
    const runsDir = this.getRunsDir(workflowId);
    const indexDir = this.getLocalIndexDir(workflowId);
    const index = await this.getValidatedIndex(runsDir, indexDir, signal, open);
    await this.warnLeftOut(runsDir);
    const listed: Array<{ id: string; tags: Record<string, string> }> = index
      ? Object.entries(index).map(([id, entry]) => ({ id, tags: entry.tags }))
      : await this.readSummariesByWorkflowId(workflowId, open);
    const candidates = listed.flatMap(({ id, tags }) => {
      const at = Date.parse(tags?.[tag] ?? "");
      return Number.isNaN(at) ? [] : [{ id, at }];
    }).sort((a, b) => b.at - a.at);
    for (const { id } of candidates) {
      signal.throwIfAborted();
      const run = await this.readById(workflowId, id as WorkflowRunId, open);
      if (run) yield run;
    }
  }

  private async getValidatedIndex(
    runsDir: string,
    indexDir: string,
    signal?: AbortSignal,
    open: OpenFile = openDirectly,
  ): Promise<WorkflowRunIndex | null> {
    const validated = await this.validateIndex(runsDir, indexDir, signal, open);
    return validated?.entries ?? null;
  }

  /** null only when the runs directory holds no run records */
  private async validateIndex(
    runsDir: string,
    indexDir: string,
    signal?: AbortSignal,
    open: OpenFile = openDirectly,
  ): Promise<ValidatedIndex | null> {
    signal?.throwIfAborted();
    const entries = await open(() => listDirEntries(runsDir));
    const yamlCount = countYamlRunFiles(entries);
    if (yamlCount === 0) return null;

    const result = await open(() => readRunIndex(indexDir, signal));
    if (!result || isIndexStale(result, yamlCount)) {
      return await this.repairIndex(runsDir, indexDir, signal);
    }

    // not stale: a record named for another body id would repair every read
    if (!listsEveryRecord(result.entries, entries)) {
      return { entries: result.entries, inStep: false };
    }
    return {
      entries: result.entries,
      inStep: true,
      position: result.position,
    };
  }

  /**
   * stats are made even if the count agrees: a save writes its record before
   * its entry and other processes can overwrite an entry unqueued. Readers
   * share one pass until it starts; a later reader joins the next
   */
  private repairIndex(
    runsDir: string,
    indexDir: string,
    signal?: AbortSignal,
  ): Promise<ValidatedIndex | null> {
    signal?.throwIfAborted();
    const key = JSON.stringify([resolve(runsDir), resolve(indexDir)]);
    const pending = pendingIndexRepairs.get(key);
    const generation = indexQueueGeneration(indexDir);
    if (
      pending && !pending.read.signal.aborted &&
      pending.generation === generation
    ) return pending.read.get(signal);

    const forget = () => {
      if (pendingIndexRepairs.get(key)?.read === repair) {
        pendingIndexRepairs.delete(key);
      }
    };
    const repair = new SharedIndexRead((sharedSignal) =>
      withRecordReadSpan(
        "swamp.workflow_runs.index.repair",
        workflowOfRunsDir(runsDir),
        (tally, span) => {
          const queued = withTimedIndexQueue(span, indexDir, async () => {
            // Every member observed its mismatch before this pass. Never join
            // after it starts, even if the index count has come back into line.
            forget();
            sharedSignal.throwIfAborted();
            const files = await listDirEntries(runsDir);
            const count = countYamlRunFiles(files);
            if (count === 0) return null;
            const result = await readRunIndex(indexDir, sharedSignal);
            if (!result || result.version !== INDEX_SCHEMA_VERSION) {
              return await this.rebuildIndexUnqueued(
                runsDir,
                indexDir,
                sharedSignal,
              );
            }

            const entries = result.entries;
            const suspects = await this.findSuspectRecords(
              runsDir,
              entries,
              sharedSignal,
            );
            let written = true;
            const changed = await this.reconcileSuspects(
              runsDir,
              entries,
              suspects,
              sharedSignal,
              tally,
            );
            // A torn line is dropped only by rewriting the index, or every
            // read would repair it again.
            if (changed || result.damaged) {
              sharedSignal.throwIfAborted();
              try {
                await ensureDir(indexDir);
                sharedSignal.throwIfAborted();
                await writeRunIndex(indexDir, entries);
              } catch (error) {
                sharedSignal.throwIfAborted();
                written = false;
                logger
                  .warn`Failed to write repaired index, will retry next read: ${error}`;
              }
            }
            return {
              entries,
              inStep: written && Object.keys(entries).length === count,
            };
          });
          cohort.generation = indexQueueGeneration(indexDir);
          return queued;
        },
      ), forget);
    const cohort = { read: repair, generation };
    pendingIndexRepairs.set(key, cohort);
    return repair.get(signal);
  }

  /**
   * the index is trusted while it lists as many runs as there are records, so
   * an entry left stale by another process or a datastore pull stays wrong
   * until read; this stats every record and fixes them all
   */
  async verifyIndexes(): Promise<void> {
    let workflowIds: WorkflowId[];
    try {
      workflowIds = [];
      for await (const entry of Deno.readDir(this.baseDir)) {
        if (entry.isDirectory) workflowIds.push(entry.name as WorkflowId);
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    for (const workflowId of workflowIds) {
      // One workflow with a record that cannot be read must not stop the
      // rest from being checked: the caller is usually `run doctor`.
      try {
        await this.verifyIndex(
          this.getRunsDir(workflowId),
          this.getLocalIndexDir(workflowId),
        );
      } catch (error) {
        // The message only: a parser's stack trace says nothing to the
        // operator this reaches through `run doctor`.
        const reason = error instanceof Error ? error.message : String(error);
        logger
          .warn`Could not verify the run index of workflow ${workflowId}, which has a run record that cannot be read: ${reason}`;
      }
    }
  }

  private async verifyIndex(runsDir: string, indexDir: string): Promise<void> {
    const seen = await readRunIndex(indexDir);
    if (!seen || seen.version !== INDEX_SCHEMA_VERSION) {
      await this.rebuildIndex(runsDir, indexDir);
      return;
    }
    const suspects = await this.findSuspectRecords(runsDir, seen.entries);
    if (suspects.size === 0 && !seen.damaged) return;
    await withIndexQueue(indexDir, async () => {
      // Decided again from the index as it is now: a save queued ahead of
      // this has already written its own entry, which must be kept.
      const result = await readRunIndex(indexDir);
      if (!result || result.version !== INDEX_SCHEMA_VERSION) {
        await this.rebuildIndexUnqueued(runsDir, indexDir);
        return;
      }
      const entries = result.entries;
      const changed = await this.reconcileSuspects(runsDir, entries, suspects);
      if (!changed && !result.damaged) return;
      try {
        await writeRunIndex(indexDir, entries);
      } catch (error) {
        logger
          .warn`Failed to write verified index, will retry next read: ${error}`;
      }
    });
  }

  /**
   * runs inside the index queue, so an entry a save writes meanwhile is not
   * overwritten; a record whose stat matches its entry is left alone
   */
  private async reconcileSuspects(
    runsDir: string,
    entries: WorkflowRunIndex,
    suspects: Set<string>,
    signal?: AbortSignal,
    tally?: RecordReadTally,
  ): Promise<boolean> {
    // Ids that a record names in its body under another file name, which
    // a rebuild indexes by the body id: their entries are not gone.
    const bodyIds = new Set<string>();
    let changed = false;
    for (const runId of suspects) {
      signal?.throwIfAborted();
      const path = join(runsDir, `workflow-run-${runId}.yaml`);
      const current = await statRecord(path);
      if (current === null) {
        if (runId in entries && !bodyIds.has(runId)) {
          delete entries[runId];
          changed = true;
        }
        continue;
      }
      if (current && fingerprintMatches(entries[runId]?.record, current)) {
        continue;
      }
      const read = await readIndexedRecord(path, this.now(), tally);
      if (read === null) {
        if (runId in entries) {
          delete entries[runId];
          changed = true;
        }
        continue;
      }
      // A record whose body names another run is indexed as a rebuild
      // would, by the id in its body; it has no entry under its file name,
      // so it is read on every verify, and written only when it changed.
      const id = read.summary.id;
      if (id !== runId) bodyIds.add(id);
      const next = indexEntryOf(read.summary, read.record);
      // An entry that cannot be fingerprinted is read every time; it is
      // written only when it says something new.
      if (JSON.stringify(entries[id]) === JSON.stringify(next)) continue;
      entries[id] = next;
      changed = true;
    }
    return changed;
  }

  private async findSuspectRecords(
    runsDir: string,
    entries: WorkflowRunIndex,
    signal?: AbortSignal,
  ): Promise<Set<string>> {
    const suspects = new Set<string>();
    const onDisk = new Set<string>();
    try {
      for await (const entry of Deno.readDir(runsDir)) {
        signal?.throwIfAborted();
        if (
          !entry.isFile || !entry.name.startsWith("workflow-run-") ||
          !entry.name.endsWith(".yaml")
        ) {
          continue;
        }
        const runId = runIdFromFileName(entry.name);
        const current = await statRecord(join(runsDir, entry.name));
        if (current === null) continue;
        onDisk.add(runId);
        if (!current || !fingerprintMatches(entries[runId]?.record, current)) {
          suspects.add(runId);
        }
      }
    } catch (error) {
      // No runs directory: nothing to check, as a rebuild would leave it.
      if (error instanceof Deno.errors.NotFound) return suspects;
      throw error;
    }
    for (const runId of Object.keys(entries)) {
      if (!onDisk.has(runId)) suspects.add(runId);
    }
    return suspects;
  }

  /**
   * queued with the workflow's index updates, so an entry a save writes while
   * records are read is applied after the rebuild rather than overwritten by it
   */
  private rebuildIndex(
    runsDir: string,
    indexDir: string,
  ): Promise<ValidatedIndex | null> {
    return withRecordReadSpan(
      "swamp.workflow_runs.index.rebuild",
      workflowOfRunsDir(runsDir),
      (tally, span) =>
        withTimedIndexQueue(
          span,
          indexDir,
          () => this.rebuildFromRecords(runsDir, indexDir, undefined, tally),
        ),
    );
  }

  private rebuildIndexUnqueued(
    runsDir: string,
    indexDir: string,
    signal?: AbortSignal,
  ): Promise<ValidatedIndex | null> {
    return withRecordReadSpan(
      "swamp.workflow_runs.index.rebuild",
      workflowOfRunsDir(runsDir),
      (tally) => this.rebuildFromRecords(runsDir, indexDir, signal, tally),
    );
  }

  private async rebuildFromRecords(
    runsDir: string,
    indexDir: string,
    signal: AbortSignal | undefined,
    tally: RecordReadTally,
  ): Promise<ValidatedIndex | null> {
    const index: WorkflowRunIndex = {};
    let count = 0;
    try {
      for (const entry of await readDirSorted(runsDir)) {
        // Before each record: an aborted rebuild writes no index.
        signal?.throwIfAborted();
        if (
          !entry.isFile || !entry.name.startsWith("workflow-run-") ||
          !entry.name.endsWith(".yaml")
        ) {
          continue;
        }
        count++;
        const read = await readIndexedRecord(
          join(runsDir, entry.name),
          this.now(),
          tally,
        );
        if (!read) continue;
        index[read.summary.id] = indexEntryOf(read.summary, read.record);
      }
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw error;
    }

    signal?.throwIfAborted();
    let written = true;
    try {
      await ensureDir(indexDir);
      signal?.throwIfAborted();
      await writeRunIndex(indexDir, index);
    } catch (error) {
      signal?.throwIfAborted();
      written = false;
      logger
        .warn`Failed to write rebuilt index, will retry next read: ${error}`;
    }

    return {
      entries: index,
      inStep: written && Object.keys(index).length === count,
    };
  }

  /**
   * appends the run's line without reading the index, so a save costs the same
   * whatever the history; queued per index file so a compaction never drops a
   * line appended while it read
   */
  private async updateIndexEntry(
    workflowId: WorkflowId,
    run: WorkflowRun,
    path: string,
    written: string,
    writtenFile?: Deno.FileInfo,
  ): Promise<void> {
    const indexDir = this.getLocalIndexDir(workflowId);
    await withIndexQueue(indexDir, async () => {
      try {
        await ensureDir(indexDir);
        const summary = parseWorkflowRunSummary(run.toPersistedData());
        // Fingerprinted only while the file still holds what this save
        // wrote: another writer may have replaced it since, and an entry
        // with no fingerprint is read and corrected by verifyIndexes.
        const record = await fingerprintIfContent(
          path,
          written,
          writtenFile,
          this.now(),
        );
        await this.appendIndexLines(
          this.getRunsDir(workflowId),
          indexDir,
          [{ id: run.id, entry: indexEntryOf(summary, record) }],
          true,
        );
      } catch (error) {
        logger
          .warn`Failed to update run index, deleting for rebuild: ${error}`;
        await deleteRunIndex(indexDir);
      }
    });
  }

  /**
   * runs inside the index queue. An index of another schema is deleted rather
   * than appended to: its entries lack the fields this version writes
   */
  private async appendIndexLines(
    runsDir: string,
    indexDir: string,
    lines: RunIndexLine[],
    create: boolean,
  ): Promise<void> {
    const appended = await appendRunIndexLines(indexDir, lines, { create });
    if (appended.kind === "stale") {
      await deleteRunIndex(indexDir);
    } else if (appended.kind === "appended" && needsCompaction(appended)) {
      await this.compactIndexUnqueued(runsDir, indexDir);
    }
  }

  /**
   * a damaged index is checked against its records first, as the repair pass
   * does, so a torn line does not make every later save read it again
   */
  private async compactIndexUnqueued(
    runsDir: string,
    indexDir: string,
  ): Promise<void> {
    const result = await readRunIndex(indexDir);
    if (!result || result.version !== INDEX_SCHEMA_VERSION) return;
    if (result.damaged) {
      try {
        const suspects = await this.findSuspectRecords(runsDir, result.entries);
        await this.reconcileSuspects(runsDir, result.entries, suspects);
      } catch (error) {
        logger
          .warn`Not compacting the damaged run index ${indexDir}, which the next read repairs: ${error}`;
        return;
      }
    }
    await writeRunIndex(indexDir, result.entries);
  }

  /**
   * entries are looked up by the file name's run id while a rebuild keys by
   * body id; where a corrupt record makes them differ, the count mismatch makes
   * the next read's repair correct it
   */
  private async dropRemovedIndexEntries(
    workflowId: WorkflowId,
    runsDir: string,
    runIds: readonly string[],
  ): Promise<void> {
    const indexDir = this.getLocalIndexDir(workflowId);
    this.runIndexCache.delete(workflowId);
    this.suspendedRunCache.delete(workflowId);
    if (!await runIndexFilesExist(indexDir)) return;
    await withIndexQueue(indexDir, async () => {
      try {
        if (countYamlRunFiles(await listDirEntries(runsDir)) === 0) {
          await removeRunIndexFiles(indexDir);
          return;
        }
        const header = await readRunIndexHeader(indexDir);
        if (header === null) return;
        if (header.version !== INDEX_SCHEMA_VERSION) {
          await deleteRunIndex(indexDir);
          return;
        }
        const removed: RunIndexLine[] = [];
        for (const runId of runIds) {
          const path = join(runsDir, `workflow-run-${runId}.yaml`);
          if (await statRecord(path) !== null) continue;
          removed.push({ id: runId, removed: true });
        }
        // a removal line for a run never indexed replays as nothing
        if (removed.length > 0) {
          await this.appendIndexLines(runsDir, indexDir, removed, false);
        }
      } catch (error) {
        logger
          .warn`Failed to drop removed runs from run index, deleting for rebuild: ${error}`;
        await deleteRunIndex(indexDir);
      }
    });
  }

  /**
   * the entry is written from the record read again inside the index queue,
   * never from run: a save that landed after the caller's read has written its
   * own entry, which an older copy must not replace
   */
  private async repairIndexEntry(
    workflowId: WorkflowId,
    run: WorkflowRun,
  ): Promise<void> {
    const indexDir = this.getLocalIndexDir(workflowId);
    try {
      const seen = await readRunIndex(indexDir);
      if (!seen || !indexEntryDiffers(seen, run)) return;
      await withIndexQueue(indexDir, async () => {
        // save() writes the record before it queues its entry, so this read
        // is at least as new as every entry already written.
        const path = this.getPath(workflowId, run.id);
        const statAt = this.now();
        const before = await statRecord(path);
        const current = await this.findById(workflowId, run.id);
        const after = await statRecord(path);
        const result = await readRunIndex(indexDir);
        if (!current || !result || !indexEntryDiffers(result, current)) return;
        const summary = parseWorkflowRunSummary(current.toPersistedData());
        await this.appendIndexLines(this.getRunsDir(workflowId), indexDir, [{
          id: current.id,
          entry: indexEntryOf(
            summary,
            sameFingerprint(before, after, statAt),
          ),
        }], false);
      });
    } catch (error) {
      logger.warn`Failed to repair run index entry for ${run.id}: ${error}`;
    }
  }
}

function indexEntryDiffers(index: ReadIndexResult, run: WorkflowRun): boolean {
  const entry = index.entries[run.id];
  if (!entry || index.version !== INDEX_SCHEMA_VERSION) return false;
  return entry.status !== run.status ||
    (entry.awaitingResume ?? false) !== run.isAwaitingResume();
}

// Not a run status, so a save over an unreadable record never counts as a start.
const UNREADABLE_PREVIOUS_STATUS = "unreadable";

function unreadableRecord(path: string, reason: string) {
  return new UnreadableRunRecordError(
    runIdFromFileName(basename(path)),
    path,
    reason,
  );
}

function parseRecord(path: string, content: string): unknown {
  try {
    return parseYaml(content);
  } catch (error) {
    // The parser's first line only: the lines after it quote the record.
    const message = error instanceof Error ? error.message : String(error);
    throw unreadableRecord(path, message.split("\n")[0].replace(/:$/, ""));
  }
}

function checkRecordShape(path: string, parsed: unknown): WorkflowRunData {
  if (typeof parsed !== "object") {
    throw unreadableRecord(path, "it is not a run record");
  }
  const { logFile } = parsed as { logFile?: unknown };
  if (logFile !== undefined && typeof logFile !== "string") {
    throw unreadableRecord(path, "it does not match the run record schema");
  }
  return parsed as WorkflowRunData;
}

/** null for an empty record, which scans pass over */
function decodeRunRecord(
  path: string,
  content: string,
): WorkflowRunData | null {
  const parsed = parseRecord(path, content);
  return parsed ? checkRecordShape(path, parsed) : null;
}

function runFromRecord(path: string, data: WorkflowRunData): WorkflowRun {
  try {
    return WorkflowRun.fromData(data);
  } catch {
    // A schema error can quote field values, so none of it is repeated.
    throw unreadableRecord(path, "it does not match the run record schema");
  }
}

function summaryFromRecord(
  path: string,
  content: string,
): WorkflowRunSummary | null {
  const data = decodeRunRecord(path, content);
  if (!data) return null;
  try {
    return parseWorkflowRunSummary(data);
  } catch {
    throw unreadableRecord(path, "it does not match the run record schema");
  }
}

/** undefined when the record reads as a run; throws when it is gone */
async function readProblem(
  path: string,
): Promise<{ reason: string; damaged: boolean } | undefined> {
  const content = await openUnderSearchPermit(() => Deno.readTextFile(path));
  const empty = content.trim() === "";
  // A cut can leave valid YAML, but only a whole write ends in a newline.
  const damaged = empty || !content.endsWith("\n");
  try {
    const parsed = parseRecord(path, content);
    if (!parsed) {
      const reason = empty ? "it is empty" : "it is not a run record";
      return { reason, damaged };
    }
    runFromRecord(path, checkRecordShape(path, parsed));
    return undefined;
  } catch (error) {
    if (!(error instanceof UnreadableRunRecordError)) throw error;
    return { reason: error.reason, damaged };
  }
}

function skipUnreadable(error: unknown): boolean {
  if (!(error instanceof UnreadableRunRecordError)) return false;
  logger.warn`Skipping a workflow run: ${error.message}`;
  return true;
}

/**
 * fingerprints the version read only when the file did not change while it was
 * read; null for a record that is gone or empty, and an unreadable one throws
 */
async function readIndexedRecord(
  path: string,
  nowMs: number,
  tally?: RecordReadTally,
): Promise<{ summary: WorkflowRunSummary; record?: RecordFingerprint } | null> {
  const before = await statRecord(path);
  if (before === null) return null;
  let content: string;
  try {
    content = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  tallyRead(tally, content);
  const after = await statRecord(path);
  const summary = summaryFromRecord(path, content);
  if (!summary) return null;
  return { summary, record: sameFingerprint(before, after, nowMs) };
}

/**
 * a save that knows the file it wrote checks the path still names that file
 * rather than reading the record back; a platform with no inode reads it
 */
async function fingerprintIfContent(
  path: string,
  expected: string,
  writtenFile: Deno.FileInfo | undefined,
  nowMs: number,
): Promise<RecordFingerprint | undefined> {
  try {
    const before = await statRecord(path);
    const holdsWritten = writtenFile !== undefined && writtenFile.ino !== null
      ? sameFile(writtenFile, await Deno.stat(path))
      : await Deno.readTextFile(path) === expected;
    const after = await statRecord(path);
    return holdsWritten ? sameFingerprint(before, after, nowMs) : undefined;
  } catch {
    return undefined;
  }
}

/** ctime is left out: the rename after the write moves it on some platforms */
function sameFile(written: Deno.FileInfo, current: Deno.FileInfo): boolean {
  return written.ino !== null && current.ino === written.ino &&
    current.dev === written.dev && current.size === written.size &&
    current.mtime !== null &&
    current.mtime.getTime() === written.mtime?.getTime();
}

/**
 * a racy stat is left unfingerprinted, as git leaves racily clean entries: a
 * same-size rewrite later in the same ctime second would not move it
 */
function sameFingerprint(
  before: RecordFingerprint | undefined | null,
  after: RecordFingerprint | undefined | null,
  nowMs: number,
): RecordFingerprint | undefined {
  return before && after && fingerprintMatches(before, after) &&
      !isRacyStat(after, nowMs)
    ? after
    : undefined;
}

function indexEntryOf(
  summary: WorkflowRunSummary,
  record: RecordFingerprint | undefined,
): WorkflowRunIndexEntry {
  const entry = summaryToIndexEntry(summary);
  return record ? { ...entry, record } : entry;
}

function summaryToIndexEntry(
  summary: WorkflowRunSummary,
): WorkflowRunIndexEntry {
  const { inputs, omitted } = boundIndexedInputs(summary.inputs);
  return {
    status: summary.status,
    workflowId: summary.workflowId,
    workflowName: summary.workflowName,
    startedAt: summary.startedAt?.toISOString(),
    completedAt: summary.completedAt?.toISOString(),
    tags: summary.tags,
    inputs,
    ...(omitted.length > 0 ? { inputsOmitted: omitted } : {}),
    instanceId: summary.instanceId,
    triggerSource: summary.triggerSource,
    failedStep: summary.failedStep,
    failureReason: summary.failureReason,
    ...(summary.approvalRejected ? { approvalRejected: true } : {}),
    stepProgress: summary.stepProgress,
    awaitingResume: summary.awaitingResume,
    parentRun: summary.parentRun,
    waitingOnRun: summary.waitingOnRun,
    waitsOnlyOnNestedRuns: summary.waitsOnlyOnNestedRuns,
    startKeyLookup: summary.startKeyLookup,
  };
}

function indexEntryLinks(
  entry: WorkflowRunIndexEntry,
): Pick<
  WorkflowRunSummary,
  "parentRun" | "waitingOnRun" | "waitsOnlyOnNestedRuns"
> {
  const parentRun = entry.parentRun === undefined
    ? undefined
    : ParentRunRefSchema.safeParse(entry.parentRun);
  const waitingOnRun = entry.waitingOnRun === undefined
    ? undefined
    : z.array(NestedRunRefSchema).safeParse(entry.waitingOnRun);
  return {
    parentRun: parentRun?.success ? parentRun.data : undefined,
    waitingOnRun: waitingOnRun?.success && waitingOnRun.data.length > 0
      ? waitingOnRun.data
      : undefined,
    waitsOnlyOnNestedRuns: entry.waitsOnlyOnNestedRuns === true
      ? true
      : undefined,
  };
}

function indexedInputsOmitted(
  entry: WorkflowRunIndexEntry,
): string[] | undefined {
  const omitted = entry.inputsOmitted;
  return Array.isArray(omitted) && omitted.length > 0 &&
      omitted.every((key) => typeof key === "string")
    ? omitted
    : undefined;
}

function indexToSummaries(index: WorkflowRunIndex): WorkflowRunSummary[] {
  const summaries: WorkflowRunSummary[] = [];
  for (const [id, entry] of Object.entries(index)) {
    summaries.push({
      id,
      workflowId: entry.workflowId,
      workflowName: entry.workflowName,
      status: entry.status,
      startedAt: entry.startedAt ? new Date(entry.startedAt) : undefined,
      completedAt: entry.completedAt ? new Date(entry.completedAt) : undefined,
      tags: entry.tags,
      inputs: entry.inputs,
      instanceId: entry.instanceId,
      triggerSource: entry.triggerSource,
      failedStep: entry.failedStep,
      failureReason: entry.failureReason,
      approvalRejected: entry.approvalRejected === true ? true : undefined,
      stepProgress: entry.stepProgress,
      awaitingResume: entry.awaitingResume,
      ...indexEntryLinks(entry),
      inputsOmitted: indexedInputsOmitted(entry),
      startKeyLookup: typeof entry.startKeyLookup === "string"
        ? entry.startKeyLookup
        : undefined,
    });
  }
  return summaries.sort((a, b) => {
    const aTime = a.startedAt?.getTime() ?? 0;
    const bTime = b.startedAt?.getTime() ?? 0;
    return bTime - aTime;
  });
}

function runIdFromFileName(fileName: string): string {
  return fileName.slice("workflow-run-".length, -".yaml".length);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

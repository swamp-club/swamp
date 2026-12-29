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

import type { BaseIndexEntry } from "../../domain/datastore_v3/commit_store.ts";
import { getSwampLogger } from "../logging/logger.ts";
import { withSpan } from "../tracing/tracer.ts";
import type {
  PartitionBaseInstall,
  PartitionInstallOutcome,
  SqliteCommitStore,
} from "./sqlite_commit_store.ts";
import {
  MAX_BASE_PARTITIONS,
  type ServeDatastoreClient,
} from "./serve_datastore_client.ts";
import { acquireV3WriterLock, V3WriterBusyError } from "./v3_writer_lock.ts";
import {
  ServeReplyTooLargeError,
  ServeUpstreamError,
} from "./serve_upstream_errors.ts";

const logger = getSwampLogger(["datastore", "v3", "follow"]);

/** the most a command's exit waits on following serve's compaction */
export const FOLLOW_COMPACTION_BUDGET_MS = 1_000;

/**
 * serve's base index arrives through whatever fronts serve, often slower than
 * the install budget; that budget starts once the index is here
 */
export const BASE_INDEX_DEADLINE_MS = 5_000;

/** serve folds hourly: an index that showed nothing to do is not asked again sooner */
export const IDLE_RECHECK_MS = 10 * 60 * 1000;

/** a copy holding fewer foldable commits than serve keeps has nothing worth doing */
export const FOLLOW_COMPACTION_THRESHOLD = 2_500;

/** above it a partition is installed by difference, never whole at a command's tail */
export const WHOLE_INSTALL_MAX_ROWS = 1_000;

/** until this run has measured one, a partition is assumed to cost this much */
const FIRST_PARTITION_MS = 25;
const FIRST_ROW_MS = 0.05;
/** fits a swap to a budget; never decides a refusal, which MAX_SWAP_ROWS does */
const SWAP_MS_PER_ROW = 0.075;
/** larger stagings wait for the copy's next full base load instead of swapping */
const MAX_SWAP_ROWS = 333_333;
/** a page's first size; one that cannot arrive within a budget halves for next time */
export const STAGE_PAGE_ENTRIES = 2_000;
const MIN_STAGE_PAGE_ENTRIES = 50;
/** a page limit of 0 marks a partition whose swap no tail budget fits */
const TOO_BIG_TO_SWAP = 0;
const FIRST_PAGE_MS = 150;
/** a first batch only measures: a larger one could outrun the budget unseen */
const FIRST_BATCH_PARTITIONS = 4;

export interface ServeCompactionFollowerOptions {
  readonly client:
    & Pick<
      ServeDatastoreClient,
      | "baseIndex"
      | "basePartition"
      | "basePartitionPage"
      | "takesBaseDifference"
    >
    & Partial<
      Pick<ServeDatastoreClient, "basePartitions" | "takesBasePartitions">
    >;
  readonly commitStore:
    & Pick<
      SqliteCommitStore,
      | "basePositions"
      | "foldableCommits"
      | "installPartitionBase"
      | "stagedPartition"
      | "stagePartitionPage"
      | "clearStagedPartition"
      | "installStagedPartition"
      | "stagingPageLimit"
      | "setStagingPageLimit"
      | "followState"
      | "setFollowState"
      | "batchReadRefused"
      | "setBatchReadRefused"
    >
    & Partial<Pick<SqliteCommitStore, "installPartitionBases">>;
  readonly copyDir: string;
  readonly namespace: string;
  /** takes the copy's writer lock without waiting; throws V3WriterBusyError when held */
  readonly tryLockCopy?: () => Promise<() => Promise<void>>;
  readonly clock?: () => number;
  /** wall time, for when the index was last asked across commands */
  readonly now?: () => number;
  readonly baseIndexDeadlineMs?: number;
  /** a rebuild replaces the read model the installs are judged against */
  readonly readModelRebuilding: () => boolean;
  /** builds base_files' indexes when the copy lacks them; true when it built */
  readonly ensureOwnerIndex?: () => Promise<boolean>;
}

export interface FollowCompactionReport {
  readonly outcome:
    | "no-feature"
    | "below-threshold"
    | "recently-idle"
    | "busy"
    | "rebuilding"
    | "index-unavailable"
    | "indexing"
    | "followed";
  readonly installed: number;
  readonly deferred: number;
  readonly skipped: number;
  readonly refused: number;
  readonly rows: number;
  /** pages of a hot partition's whole base staged this command */
  readonly staged: number;
  /** hot partitions swapped in from their staging this command */
  readonly bootstrapped: number;
  /** contested, or too big to swap at a tail: they wait for a full base load */
  readonly waiting: number;
  readonly budgetUsedMs: number;
}

interface Candidate {
  readonly entry: BaseIndexEntry;
  readonly mode: "whole" | "difference";
  readonly since?: number;
}

/** stops only between partitions, and never starts one the budget cannot finish */
export class ServeCompactionFollower {
  readonly #client: ServeCompactionFollowerOptions["client"];
  readonly #commitStore: ServeCompactionFollowerOptions["commitStore"];
  readonly #namespace: string;
  readonly #tryLockCopy: () => Promise<() => Promise<void>>;
  readonly #clock: () => number;
  readonly #now: () => number;
  readonly #baseIndexDeadlineMs: number;
  readonly #readModelRebuilding: () => boolean;
  readonly #ensureOwnerIndex: (() => Promise<boolean>) | undefined;

  constructor(options: ServeCompactionFollowerOptions) {
    this.#client = options.client;
    this.#commitStore = options.commitStore;
    this.#namespace = options.namespace;
    this.#tryLockCopy = options.tryLockCopy ??
      (() => acquireV3WriterLock(options.copyDir, { maxWaitMs: 0 }));
    this.#clock = options.clock ?? (() => performance.now());
    this.#now = options.now ?? (() => Date.now());
    this.#baseIndexDeadlineMs = options.baseIndexDeadlineMs ??
      BASE_INDEX_DEADLINE_MS;
    this.#readModelRebuilding = options.readModelRebuilding;
    this.#ensureOwnerIndex = options.ensureOwnerIndex;
  }

  follow(
    budgetMs: number,
    readModelCursor: () => number,
  ): Promise<FollowCompactionReport> {
    return withSpan(
      "swamp.datastore.v3.follow_compaction",
      {},
      async (span) => {
        const report = await this.#follow(budgetMs, readModelCursor);
        span.setAttribute("swamp.datastore.v3.follow.outcome", report.outcome);
        span.setAttribute(
          "swamp.datastore.v3.follow.installed",
          report.installed,
        );
        span.setAttribute(
          "swamp.datastore.v3.follow.deferred",
          report.deferred,
        );
        span.setAttribute("swamp.datastore.v3.follow.refused", report.refused);
        span.setAttribute("swamp.datastore.v3.follow.skipped", report.skipped);
        span.setAttribute("swamp.datastore.v3.follow.waiting", report.waiting);
        span.setAttribute("swamp.datastore.v3.follow.rows", report.rows);
        span.setAttribute("swamp.datastore.v3.follow.staged", report.staged);
        span.setAttribute(
          "swamp.datastore.v3.follow.bootstrapped",
          report.bootstrapped,
        );
        span.setAttribute(
          "swamp.datastore.v3.follow.budget_used_ms",
          Math.round(report.budgetUsedMs),
        );
        return report;
      },
    );
  }

  async #follow(
    budgetMs: number,
    readModelCursor: () => number,
  ): Promise<FollowCompactionReport> {
    const started = this.#clock();
    const empty = (outcome: FollowCompactionReport["outcome"]) => ({
      outcome,
      installed: 0,
      deferred: 0,
      skipped: 0,
      refused: 0,
      rows: 0,
      staged: 0,
      bootstrapped: 0,
      waiting: 0,
      budgetUsedMs: this.#clock() - started,
    });
    if (!this.#client.takesBaseDifference()) return empty("no-feature");
    if (this.#readModelRebuilding()) return empty("rebuilding");
    if (
      await this.#commitStore.foldableCommits(FOLLOW_COMPACTION_THRESHOLD) <
        FOLLOW_COMPACTION_THRESHOLD
    ) {
      return empty("below-threshold");
    }
    const last = await this.#commitStore.followState(this.#namespace);
    if (
      last?.idle === true && this.#now() - last.checkedAt < IDLE_RECHECK_MS &&
      (await this.#commitStore.stagedPartition()) === undefined
    ) {
      return empty("recently-idle");
    }
    let release: () => Promise<void>;
    try {
      release = await this.#tryLockCopy();
    } catch (error) {
      if (error instanceof V3WriterBusyError) return empty("busy");
      throw error;
    }
    try {
      const report = await this.#install(budgetMs, readModelCursor) ??
        empty("index-unavailable");
      const idle = report.installed === 0 && report.deferred === 0 &&
        report.staged === 0 && report.refused === 0;
      await this.#commitStore.setFollowState(
        this.#namespace,
        this.#now(),
        idle,
      );
      return report;
    } finally {
      await release();
    }
  }

  /** undefined when serve's index did not arrive: recorded as checked, idle */
  async #install(
    budgetMs: number,
    readModelCursor: () => number,
  ): Promise<FollowCompactionReport | undefined> {
    let index;
    try {
      index = await this.#client.baseIndex(
        AbortSignal.timeout(Math.max(1, this.#baseIndexDeadlineMs)),
      );
    } catch (error) {
      logger
        .debug`Serve's base index did not arrive; the copy follows its compaction at a later check: ${error}`;
      return undefined;
    }
    const started = this.#clock();
    const signal = AbortSignal.timeout(Math.max(1, budgetMs));
    const positions = await this.#commitStore.basePositions(this.#namespace);
    const staging = await this.#commitStore.stagedPartition();
    const candidates: Candidate[] = [];
    const bootstrap: BaseIndexEntry[] = [];
    let deferred = 0;
    let waiting = 0;
    let rerouted = 0;
    // partitions to stage that a staging begun in the loop left untried
    let unstarted = 0;
    for (const entry of index.partitions) {
      const local = positions.get(entry.partition);
      if (entry.seq <= (local?.compacted ?? 0)) continue;
      if (entry.contested) {
        // such a partition is left to the full base load
        waiting++;
        continue;
      }
      const hasSource = local?.source !== undefined &&
        local.source === local.compacted && local.source >= entry.horizon;
      if (
        staging?.namespace === this.#namespace &&
        staging.partition === entry.partition
      ) {
        // once staging, it stays staged: a difference it fell back from would not fit again
        bootstrap.push(entry);
      } else if (entry.rows <= WHOLE_INSTALL_MAX_ROWS) {
        candidates.push({ entry, mode: "whole" });
      } else if (hasSource) {
        candidates.push({ entry, mode: "difference", since: local!.source });
      } else {
        // staged a page at a time, swapped in once whole
        bootstrap.push(entry);
      }
    }
    if (
      candidates.length + bootstrap.length > 0 &&
      await this.#ensureOwnerIndex?.() === true
    ) {
      // once per copy: this command's budget went on the index, so its work waits
      return {
        outcome: "indexing",
        installed: 0,
        deferred: candidates.length + bootstrap.length,
        skipped: 0,
        refused: 0,
        rows: 0,
        staged: 0,
        bootstrapped: 0,
        waiting,
        budgetUsedMs: this.#clock() - started,
      };
    }
    const left = () => budgetMs - (this.#clock() - started);
    // a staging under way goes first, so the reads after it cannot starve it;
    // its pages leave half the budget to the others, as a refold restarts it
    let first = staging !== undefined
      ? await this.#bootstrap(
        bootstrap,
        left,
        budgetMs,
        signal,
        readModelCursor,
        false,
        staging.complete || candidates.length === 0 ? 0 : budgetMs / 2,
        staging.complete,
      )
      : undefined;
    // small partitions first: most of them, cheapest each
    candidates.sort((a, b) => a.entry.rows - b.entry.rows);
    let msPerPartition = FIRST_PARTITION_MS;
    let msPerRow = FIRST_ROW_MS;
    let installed = 0;
    let skipped = 0;
    let refused = 0;
    let rows = 0;
    // a refused batch may have spent the last budget: read one at a time
    const singly = await this.#commitStore.batchReadRefused(this.#namespace);
    if (singly) {
      await this.#commitStore.setBatchReadRefused(this.#namespace, false);
    } else if (
      this.#client.takesBasePartitions?.() === true &&
      this.#commitStore.installPartitionBases !== undefined
    ) {
      const batched = await this.#installBatched(
        candidates.filter((candidate) => candidate.mode === "whole"),
        left,
        signal,
        readModelCursor,
      );
      installed += batched.installed;
      skipped += batched.skipped;
      refused += batched.refused;
      deferred += batched.deferred;
      rows += batched.rows;
      if (batched.readRefused) {
        await this.#commitStore.setBatchReadRefused(this.#namespace, true);
      }
      // what a failed batch left is tried one partition at a time
      const rest = candidates.filter((candidate) => candidate.mode !== "whole");
      candidates.length = 0;
      for (const candidate of batched.retry) candidates.push(candidate);
      for (const candidate of rest) candidates.push(candidate);
    }
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      if (
        left() <= 0 || signal.aborted || !this.#client.takesBaseDifference()
      ) {
        deferred += candidates.length - i;
        break;
      }
      if (
        candidate.mode === "whole" &&
          msPerPartition + candidate.entry.rows * msPerRow > left() ||
        candidate.mode === "difference" && msPerPartition > left()
      ) {
        deferred++;
        continue;
      }
      const t0 = this.#clock();
      let outcome:
        | PartitionInstallOutcome
        | "deferred"
        | "refused"
        | "staged-instead";
      try {
        outcome = await this.#installOne(
          candidate,
          { left, budgetMs },
          msPerPartition,
          msPerRow,
          signal,
          readModelCursor,
        );
      } catch (error) {
        if (signal.aborted) {
          deferred += candidates.length - i;
          break;
        }
        logger
          .debug`Left partition ${candidate.entry.partition} of the copy as it was: ${error}`;
        outcome = "refused";
      }
      const spent = this.#clock() - t0;
      if (outcome === "deferred" || outcome === "staged-instead") {
        msPerPartition = Math.max(msPerPartition, spent);
      }
      if (outcome === "deferred") {
        deferred++;
        continue;
      }
      if (outcome === "staged-instead") {
        if (first !== undefined) {
          rerouted++;
          continue;
        }
        // staged now: left to the end of the loop, its staging would get no budget
        first = await this.#bootstrap(
          [candidate.entry],
          left,
          budgetMs,
          signal,
          readModelCursor,
          true,
        );
        unstarted = bootstrap.length;
        continue;
      }
      if (outcome === "refused") {
        refused++;
        continue;
      }
      if (outcome.kind === "skipped") {
        skipped++;
        continue;
      }
      installed++;
      rows += outcome.rows;
      msPerPartition = Math.max(
        msPerPartition,
        spent - outcome.rows * msPerRow,
      );
      if (outcome.rows > 0) {
        msPerRow = Math.max(msPerRow, spent / outcome.rows / 2);
      }
    }
    const boot = first ?? await this.#bootstrap(
      bootstrap,
      left,
      budgetMs,
      signal,
      readModelCursor,
    );
    return {
      outcome: "followed",
      installed: installed + boot.bootstrapped,
      // one staging a command: what fell back to staging after it waits for the next
      deferred: deferred + boot.deferred +
        (first === undefined ? 0 : rerouted + unstarted),
      skipped,
      refused: refused + boot.refused,
      rows: rows + boot.rows,
      staged: boot.staged,
      bootstrapped: boot.bootstrapped,
      waiting: waiting + boot.waiting,
      budgetUsedMs: this.#clock() - started,
    };
  }

  /**
   * whole partitions read many to a request and installed in one transaction
   * each batch, sized by what the budget left fits at the cost measured so far
   */
  async #installBatched(
    whole: readonly Candidate[],
    left: () => number,
    signal: AbortSignal,
    readModelCursor: () => number,
  ): Promise<{
    installed: number;
    skipped: number;
    refused: number;
    deferred: number;
    rows: number;
    retry: Candidate[];
    readRefused: boolean;
  }> {
    const result = {
      installed: 0,
      skipped: 0,
      refused: 0,
      deferred: 0,
      rows: 0,
      retry: [] as Candidate[],
      readRefused: false,
    };
    // assumed until a batch is measured, then the dearest measured so far
    let measured = false;
    let msPerRequest = FIRST_PARTITION_MS;
    let msPerItem = FIRST_PARTITION_MS;
    let msPerRow = FIRST_ROW_MS;
    // a batch grows from what the last one measured, never past four times it
    let most = FIRST_BATCH_PARTITIONS;
    let i = 0;
    while (i < whole.length) {
      if (
        signal.aborted || this.#client.takesBasePartitions?.() !== true
      ) {
        result.deferred += whole.length - i;
        break;
      }
      // sized by rows, as one partition at a time is: an install cannot be cut
      // short, so a batch only takes what the budget left fits
      let cost = msPerRequest;
      const batch: Candidate[] = [];
      while (
        i + batch.length < whole.length && batch.length < most &&
        batch.length < MAX_BASE_PARTITIONS
      ) {
        const next = whole[i + batch.length];
        // the dearer of what an item and what its rows cost: a measure taken on
        // small partitions must not cheapen a large one
        const more = measured
          ? Math.max(msPerItem, next.entry.rows * msPerRow)
          : msPerItem + next.entry.rows * msPerRow;
        if (cost + more > left()) break;
        cost += more;
        batch.push(next);
      }
      if (batch.length === 0) {
        result.deferred += whole.length - i;
        break;
      }
      i += batch.length;
      const t0 = this.#clock();
      let reads;
      try {
        reads = await this.#client.basePartitions!(
          batch.map((candidate) => ({ partition: candidate.entry.partition })),
          this.#namespace,
          signal,
        );
      } catch (error) {
        if (signal.aborted) {
          result.deferred += whole.length - i + batch.length;
          break;
        }
        logger
          .debug`Reading ${batch.length} partitions' bases failed; the rest are read one at a time: ${error}`;
        // a refusing serve falls back to one partition at a time
        result.readRefused = true;
        for (const candidate of batch) result.retry.push(candidate);
        for (const candidate of whole.slice(i)) result.retry.push(candidate);
        break;
      }
      const t1 = this.#clock();
      msPerRequest = measured ? Math.max(msPerRequest, t1 - t0) : t1 - t0;
      const installs: {
        candidate: Candidate;
        install: PartitionBaseInstall;
      }[] = [];
      for (const [at, read] of reads.entries()) {
        if (read.outcome === "read") {
          installs.push({
            candidate: batch[at],
            install: {
              namespace: this.#namespace,
              partition: read.partition,
              seq: read.base.seq,
              entries: read.base.entries,
              removed: read.base.removed,
              mode: "whole",
              readModelCursor: readModelCursor(),
            },
          });
        } else if (read.outcome === "not-found") result.refused++;
        else result.deferred++;
      }
      most = batch.length * 4;
      if (installs.length === 0) continue;
      let outcomes: PartitionInstallOutcome[];
      try {
        outcomes = await withSpan("swamp.datastore.v3.follow.install_batch", {
          "swamp.datastore.v3.follow.partitions": installs.length,
        }, () =>
          this.#commitStore.installPartitionBases!(
            installs.map((one) => one.install),
          ));
      } catch (error) {
        logger
          .debug`Installing ${installs.length} partitions' bases together failed; they are installed one at a time: ${error}`;
        // from the reads already paid for: one partition refusing is refused alone
        for (const one of installs) {
          try {
            const outcome = await this.#commitStore.installPartitionBase(
              one.install,
            );
            if (outcome.kind === "skipped") result.skipped++;
            else {
              result.installed++;
              result.rows += outcome.rows;
            }
          } catch (alone) {
            logger
              .debug`Left partition ${one.install.partition} of the copy as it was: ${alone}`;
            result.refused++;
          }
        }
        continue;
      }
      const spent = this.#clock() - t1;
      const rows = installs.reduce(
        (sum, one) => sum + one.candidate.entry.rows,
        0,
      );
      const rowCost = rows > 0 ? spent / rows : msPerRow;
      const itemCost = spent / installs.length;
      msPerRow = measured ? Math.max(msPerRow, rowCost) : rowCost;
      msPerItem = measured ? Math.max(msPerItem, itemCost) : itemCost;
      measured = true;
      for (const outcome of outcomes) {
        if (outcome.kind === "skipped") result.skipped++;
        else {
          result.installed++;
          result.rows += outcome.rows;
        }
      }
    }
    return result;
  }

  /**
   * One hot partition at a time: its whole base is staged a page per step,
   * resumed by later commands, and swapped in once staged and the swap fits.
   */
  async #bootstrap(
    all: readonly BaseIndexEntry[],
    left: () => number,
    budgetMs: number,
    signal: AbortSignal,
    readModelCursor: () => number,
    startsAnyway = false,
    reserved = 0,
    swapsAnyway = false,
  ): Promise<
    {
      staged: number;
      bootstrapped: number;
      deferred: number;
      refused: number;
      rows: number;
      waiting: number;
    }
  > {
    const result = {
      staged: 0,
      bootstrapped: 0,
      deferred: 0,
      refused: 0,
      rows: 0,
      waiting: 0,
    };
    let staged = await this.#commitStore.stagedPartition();
    const needing: BaseIndexEntry[] = [];
    for (const entry of all) {
      const limit = await this.#commitStore.stagingPageLimit(
        this.#namespace,
        entry.partition,
      );
      // too big to swap at any tail: it waits for the copy's next full base load
      if (limit === TOO_BIG_TO_SWAP) result.waiting++;
      else needing.push(entry);
    }
    if (needing.length === 0) {
      // nothing needs it any more: a staging left behind is cleared, not kept
      if (staged !== undefined) await this.#commitStore.clearStagedPartition();
      return result;
    }
    const wanted = new Set(needing.map((entry) => entry.partition));
    if (
      staged !== undefined &&
      (staged.namespace !== this.#namespace || !wanted.has(staged.partition))
    ) {
      await this.#commitStore.clearStagedPartition();
      staged = undefined;
    }
    const target = staged?.partition ?? needing[0].partition;
    result.deferred += needing.length - 1;
    let after = staged?.complete === false ? staged.next : undefined;
    let seq = staged?.seq;
    let pageMs = FIRST_PAGE_MS;
    let fetchingPage = false;
    let pageStartLeft = 0;
    const pageEntries =
      await this.#commitStore.stagingPageLimit(this.#namespace, target) ??
        STAGE_PAGE_ENTRIES;
    try {
      while (staged?.complete !== true) {
        // a staging found only after its read spent the budget takes one page past it
        const overrun = startsAnyway && result.staged === 0;
        if (
          (!overrun && (left() - reserved < pageMs || signal.aborted)) ||
          !this.#client.takesBaseDifference()
        ) {
          result.deferred++;
          return result;
        }
        const t0 = this.#clock();
        fetchingPage = true;
        pageStartLeft = overrun ? budgetMs : left();
        const page = await this.#client.basePartitionPage(
          target,
          after,
          this.#namespace,
          overrun ? AbortSignal.timeout(Math.max(1, budgetMs)) : signal,
          pageEntries,
        );
        fetchingPage = false;
        if (seq !== undefined && page.seq !== seq && after !== undefined) {
          // serve moved on mid-staging: the token belongs to the old base
          await this.#commitStore.clearStagedPartition();
          after = undefined;
          seq = undefined;
          staged = undefined;
          continue;
        }
        await withSpan("swamp.datastore.v3.follow.stage_page", {
          "swamp.datastore.v3.follow.partition": target,
          "swamp.datastore.v3.follow.rows": page.entries.length,
        }, () =>
          this.#commitStore.stagePartitionPage({
            namespace: this.#namespace,
            partition: target,
            seq: page.seq,
            entries: page.entries,
            next: page.next,
          }));
        result.staged++;
        pageMs = Math.max(pageMs, this.#clock() - t0);
        seq = page.seq;
        after = page.next;
        staged = await this.#commitStore.stagedPartition();
      }
      if (staged.rows > MAX_SWAP_ROWS) {
        await this.#commitStore.clearStagedPartition();
        await this.#commitStore.setStagingPageLimit(
          this.#namespace,
          target,
          TOO_BIG_TO_SWAP,
        );
        result.refused++;
        return result;
      }
      const estimate = staged.rows * SWAP_MS_PER_ROW;
      // one no budget fits runs only as the first work of a command given a whole one
      const runsPastBudget = swapsAnyway &&
        estimate > FOLLOW_COMPACTION_BUDGET_MS &&
        budgetMs >= FOLLOW_COMPACTION_BUDGET_MS;
      if (estimate > left() && !runsPastBudget) {
        result.deferred++;
        return result;
      }
      let outcome;
      try {
        outcome = await withSpan("swamp.datastore.v3.follow.swap", {
          "swamp.datastore.v3.follow.partition": target,
          "swamp.datastore.v3.follow.rows": staged.rows,
        }, () => this.#commitStore.installStagedPartition(readModelCursor()));
      } catch (error) {
        // a swap refused once is refused again: start over rather than block the rest
        await this.#commitStore.clearStagedPartition();
        throw error;
      }
      if (outcome.kind === "installed") {
        await this.#commitStore.setStagingPageLimit(
          this.#namespace,
          target,
          undefined,
        );
        result.bootstrapped++;
        result.rows += outcome.rows;
      } else if (outcome.reason === "not-newer") {
        await this.#commitStore.clearStagedPartition();
      } else {
        result.deferred++;
      }
    } catch (error) {
      if (
        fetchingPage && error instanceof ServeUpstreamError &&
        error.status >= 400 && error.status < 500
      ) {
        // serve refused the page itself (a stale token, a lost grant): start over
        await this.#commitStore.clearStagedPartition();
        await this.#commitStore.setStagingPageLimit(
          this.#namespace,
          target,
          undefined,
        );
        result.refused++;
        return result;
      }
      if (fetchingPage) {
        // only a page that had most of a budget and still failed is too big
        // a full budget's half, not a small leftover's: a page cut short there says nothing
        if (pageStartLeft >= FOLLOW_COMPACTION_BUDGET_MS / 2) {
          await this.#commitStore.setStagingPageLimit(
            this.#namespace,
            target,
            Math.max(MIN_STAGE_PAGE_ENTRIES, Math.floor(pageEntries / 2)),
          );
        }
        result.deferred++;
        return result;
      }
      if (signal.aborted) {
        result.deferred++;
        return result;
      }
      logger
        .debug`Staging partition ${target} of the copy stopped; the next command resumes: ${error}`;
      result.refused++;
    }
    return result;
  }

  async #installOne(
    candidate: Candidate,
    budget: { left: () => number; budgetMs: number },
    msPerPartition: number,
    msPerRow: number,
    signal: AbortSignal,
    readModelCursor: () => number,
  ): Promise<
    PartitionInstallOutcome | "deferred" | "refused" | "staged-instead"
  > {
    const fits = (size: number, within: number) =>
      msPerPartition + size * msPerRow <= within;
    // serve answers 413 for a difference no command's budget could install
    const limit = candidate.mode === "difference"
      ? Math.max(
        1,
        Math.floor(
          (FOLLOW_COMPACTION_BUDGET_MS - msPerPartition) / msPerRow,
        ),
      )
      : undefined;
    let read;
    const leftAtStart = budget.left();
    try {
      read = await this.#client.basePartition(
        candidate.entry.partition,
        candidate.since,
        this.#namespace,
        signal,
        limit,
      );
    } catch (error) {
      // too many bytes for one budget, by size or by a read that had most of one
      const tooBig = error instanceof ServeReplyTooLargeError ||
        (signal.aborted && leftAtStart >= FOLLOW_COMPACTION_BUDGET_MS / 2);
      if (candidate.mode === "difference" && tooBig) return "staged-instead";
      // a passing failure keeps the difference path: the next command asks again
      if (signal.aborted) return "deferred";
      logger
        .debug`Reading the difference of partition ${candidate.entry.partition} failed; the next command asks again: ${error}`;
      return "refused";
    }
    if (read === "gone" || read === "too-large") {
      return candidate.mode === "difference" ? "staged-instead" : "deferred";
    }
    const size = read.entries.length + read.removed.length;
    if (
      candidate.mode === "difference" &&
      !fits(size, FOLLOW_COMPACTION_BUDGET_MS)
    ) {
      // never fits one command's budget: staged, it does
      return "staged-instead";
    }
    // a read already paid for is installed past the budget left: dropped, it is read again
    if (!fits(size, FOLLOW_COMPACTION_BUDGET_MS)) return "deferred";
    return await withSpan("swamp.datastore.v3.follow.install", {
      "swamp.datastore.v3.follow.partition": candidate.entry.partition,
      "swamp.datastore.v3.follow.mode": candidate.mode,
      "swamp.datastore.v3.follow.rows": size,
    }, () =>
      this.#commitStore.installPartitionBase({
        namespace: this.#namespace,
        partition: candidate.entry.partition,
        seq: read.seq,
        entries: read.entries,
        removed: read.removed,
        mode: candidate.mode,
        horizon: read.horizon,
        readModelCursor: readModelCursor(),
      }));
  }
}

export interface FollowingHandle {
  readonly datastorePath: string;
  followServeCompaction?(budgetMs: number): Promise<unknown>;
}

/**
 * Each serve-mode copy follows serve's compaction under one shared budget; a
 * failure leaves that copy for the next command and goes on to the others.
 */
export async function followEachWithin(
  handles: Iterable<FollowingHandle>,
  budgetMs: number,
  deps: {
    readonly followsServe: (datastorePath: string) => boolean;
    readonly offline: (datastorePath: string) => boolean;
    readonly clock?: () => number;
    readonly onError?: (datastorePath: string, error: unknown) => void;
  },
): Promise<void> {
  const clock = deps.clock ?? (() => performance.now());
  const started = clock();
  let followed = false;
  for (const handle of handles) {
    // the first copy followed gets the whole budget, as its first work may need it
    const left = followed ? budgetMs - (clock() - started) : budgetMs;
    if (left <= 0) return;
    if (
      handle.followServeCompaction === undefined ||
      !deps.followsServe(handle.datastorePath) ||
      deps.offline(handle.datastorePath)
    ) {
      continue;
    }
    followed = true;
    try {
      await handle.followServeCompaction(left);
    } catch (error) {
      deps.onError?.(handle.datastorePath, error);
    }
  }
}

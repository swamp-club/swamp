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

import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";
import type { RunTrackerRepository } from "../../domain/models/run_tracker_repository.ts";
import type { RunCheckpointer } from "../../domain/workflows/run_checkpointer.ts";
import type { RunPublisher } from "../../domain/workflows/run_publisher.ts";
import type {
  StepRunData,
  WorkflowRun,
} from "../../domain/workflows/workflow_run.ts";
import { getSwampLogger } from "../logging/logger.ts";
import {
  appendToOpenUnitOfWork,
  checkpointOpenUnitOfWork,
  commitsThroughCommitLog,
  lastOpenUnitCheckpointAt,
  type OpenUnitAppend,
  rootCommittedBeforeThrowing,
} from "./repo_unit_of_work.ts";
import {
  StepStart,
  StepStartUnrecordedError,
} from "../../domain/workflows/step_start.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";

import type { YamlWorkflowRunRepository } from "./yaml_workflow_run_repository.ts";
import type { RepositoryContext } from "./repository_factory.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";

const logger = getSwampLogger(["workflow", "checkpoint"]);

// well below a commit's op limit and serve's envelope size
const START_BATCH = 256;

/**
 * each checkpoint stores the whole run record, so one per save would store it
 * hundreds of times; a crash loses at most about this long of progress
 */
export const RUN_CHECKPOINT_INTERVAL_MS = 2_000;

const pacing = processRuntimeSlot(() => ({
  intervalMs: RUN_CHECKPOINT_INTERVAL_MS,
  armedTrailing: new Set<() => void>(),
}));

/** read when a checkpointer is constructed; an explicit `intervalMs` wins */
export function setRunCheckpointIntervalForTesting(
  ms: number | undefined,
): void {
  pacing().intervalMs = ms ?? RUN_CHECKPOINT_INTERVAL_MS;
}

/**
 * starts every armed trailing checkpoint now, in the context its save armed it
 * in, without waiting out a flush that landed meanwhile
 */
export function firePacedCheckpointsForTesting(): void {
  for (const fire of [...pacing().armedTrailing]) fire();
}

/**
 * a save checkpoints at once if none started within the interval or a
 * top-level run ends; otherwise one trailing checkpoint starts when the
 * interval ends. One in flight at a time
 */
export class WorkflowRunCheckpointer implements RunCheckpointer {
  readonly #repoContext: CheckpointerContext;
  #saves = 0;
  #committedThrough = 0;
  readonly #runs = new Map<
    string,
    {
      first: number;
      latest: number;
      unknownSteps: readonly string[];
      startedSteps: readonly string[];
    }
  >();
  readonly #checkpointedStarts = new Map<string, ReadonlySet<string>>();
  readonly #committedUnknownSteps = new Map<string, readonly string[]>();
  /** a run first seen already running, in a new process, counts as a move into running */
  readonly #statuses = new Map<string, string>();
  /** the starts this process committed, by run, with the save that made each */
  readonly #journal = new Map<
    string,
    { readonly start: StepStart; readonly save: number; ended?: true }[]
  >();
  readonly #appending = new Map<string, Promise<void>>();
  /** undefined where a commit needs no publishing, as on a local datastore */
  readonly #publisher: RunPublisher | undefined;
  /** the journalled starts no publish has covered yet, by run */
  readonly #unpublished = new Map<string, Set<string>>();
  #publishing: Promise<void> | undefined;
  /** the workflow of each run whose journalled ends may still be there */
  readonly #workflowOf = new Map<string, string>();
  /** the steps that ran a nested run here: the link goes once that run ends */
  readonly #nestingSteps = new Set<string>();
  /** serve does not take step starts: starts commit the whole record */
  #journalRefused = false;
  #current: Promise<void> | undefined;
  #next: Promise<void> | undefined;
  #refused = false;
  readonly #intervalMs: number;
  /** its runtime's, taken at construction: a timer disarms it with no context */
  readonly #armedTrailing: Set<() => void>;
  readonly #now: () => number;
  #lastStarted = Number.NEGATIVE_INFINITY;
  #trailingTimer: ReturnType<typeof setTimeout> | undefined;
  #fireTrailing: (() => void) | undefined;
  #trailing: Promise<void> | undefined;
  #closed = false;
  #warnedFailure = false;
  #onSaved: (() => void) | undefined;
  /** the top-level run; published: a publish that succeeded covers its record */
  #accepted:
    | { readonly runId: string; committed: boolean; published: boolean }
    | undefined;
  #letStepWork = false;

  constructor(
    repoContext: CheckpointerContext,
    options: {
      intervalMs?: number;
      now?: () => number;
      publisher?: RunPublisher;
      /**
       * called once, when a takeover finds the top-level run's record: a
       * publish covers it, or a commit where nothing is published. A failed or
       * refused commit never counts, even when the run goes on without it
       */
      onSaved?: () => void;
    } = {},
  ) {
    this.#publisher = options.publisher;
    this.#onSaved = options.onSaved;
    this.#repoContext = repoContext;
    const paced = pacing();
    this.#intervalMs = options.intervalMs ?? paced.intervalMs;
    this.#armedTrailing = paced.armedTrailing;
    this.#now = options.now ?? Date.now;
  }

  async checkpoint(run: WorkflowRun): Promise<void> {
    if (run.parentRun === undefined) {
      this.#accepted ??= { runId: run.id, committed: false, published: false };
    }
    await this.#checkpoint(run);
    if (runningStepsOf(run).length > 0) this.#letStepWork = true;
    this.#reportSaved();
  }

  /** true from when a step may do its work, whether or not the run is saved */
  letStepWork(): boolean {
    return this.#letStepWork;
  }

  /** false when the run failed before it had a record */
  hasRun(): boolean {
    return this.#accepted !== undefined;
  }

  /** a commit of this process holds the top-level run's record */
  #recordCommitted(): boolean {
    const accepted = this.#accepted;
    if (accepted === undefined) return false;
    const saves = this.#runs.get(accepted.runId);
    return accepted.committed ||
      (saves !== undefined && saves.first <= this.#committedThrough);
  }

  #reportSaved(): void {
    if (this.#onSaved === undefined) return;
    const saved = this.#publisher === undefined
      ? this.#recordCommitted() || !commitsThroughCommitLog(this.#repoContext)
      : this.#accepted?.published === true;
    if (!saved) return;
    const onSaved = this.#onSaved;
    this.#onSaved = undefined;
    onSaved();
  }

  async #checkpoint(run: WorkflowRun): Promise<void> {
    const save = ++this.#saves;
    const seen = this.#runs.get(run.id);
    const startedSteps = runningStepsOf(run);
    this.#runs.set(run.id, {
      first: seen?.first ?? save,
      latest: save,
      unknownSteps: run.unknownStepsIfOrphaned(this.#startsOf(run.id)),
      startedSteps,
    });
    const parent = run.parentRun;
    if (parent?.kind === "valid") {
      const { runId, jobName, stepName } = parent.ref;
      this.#nestingSteps.add(nestingKeyOf(runId, jobName, stepName));
    }
    this.#workflowOf.set(run.id, run.workflowId);
    const before = this.#statuses.get(run.id);
    this.#statuses.set(run.id, run.status);
    // starts commit on their own, so a refused batch does not hold them back,
    // and where they are published none may go unrecorded
    if (this.#closed || (this.#refused && this.#publisher === undefined)) {
      return;
    }
    const checkpointed = this.#checkpointedStarts.get(run.id);
    const newStart = startedSteps.some((step) => !checkpointed?.has(step));
    const journal = this.#usesJournal();
    if (journal) {
      if (run.status === "running" && before !== "running") {
        await this.#appendRecord(run);
      }
      if (!this.#journalRefused) {
        const ends = this.#publisher !== undefined;
        if (newStart || ends) {
          await this.#serialized(run.id, async () => {
            if (ends) await this.#appendEnds(run, newStart);
            if (newStart) await this.#appendStarts(run, save);
          });
        }
        await this.#publishStarts(run, startedSteps);
      }
    }
    if (this.#refused) return;
    // A step that ends while a sibling runs has no next start to carry its
    // end, so recovery would count it with the sibling as maybe-run; with a
    // journal that end is paced, and recovery asks about it.
    const endedBesideSibling = (!journal || this.#journalRefused) &&
      startedSteps.length > 0 &&
      [...checkpointed ?? []].some((step) => !startedSteps.includes(step));
    // a top-level run's last save commits at once, so whether its final record
    // landed is known before its root ends; a nested child's is covered by its
    // parent's
    const ended = run.status !== "pending" && run.status !== "running" &&
      run.parentRun === undefined;
    const atOnce = ended || endedBesideSibling ||
      (newStart && (!journal || this.#journalRefused));
    if (atOnce && this.#trailingTimer !== undefined) this.#disarm();
    if (!atOnce && this.#trailingTimer !== undefined) return;
    const wait = this.#dueIn();
    if (atOnce || wait <= 0) {
      await this.#schedule();
      if (ended && journal) await this.#dropSettledEnds();
      if (newStart && (!journal || this.#journalRefused)) {
        await this.#published(run, startedSteps);
      }
      return;
    }
    // Started inside the save's unit scope, so the timer's checkpoint finds
    // the run's open units as the save would.
    this.#armTrailing(wait);
  }

  /**
   * from the last commit of the run's record, by a checkpoint or by a flush
   * such as a step's batch; a step start alone does not carry the record
   */
  #dueIn(): number {
    const flushed = lastOpenUnitCheckpointAt(this.#repoContext) ??
      Number.NEGATIVE_INFINITY;
    return Math.max(this.#lastStarted, flushed) + this.#intervalMs -
      this.#now();
  }

  /** a flush that lands while it waits pushes the checkpoint back */
  #armTrailing(wait: number): void {
    const armedAfter = lastOpenUnitCheckpointAt(this.#repoContext);
    // the checkpoint finds the run's open units through the async context
    const inSaveContext = AsyncLocalStorage.snapshot();
    const fire = () => {
      this.#disarm();
      this.#trailing = inSaveContext(() => this.#schedule());
    };
    this.#fireTrailing = fire;
    this.#armedTrailing.add(fire);
    this.#trailingTimer = setTimeout(() => {
      this.#disarm();
      const flushed = lastOpenUnitCheckpointAt(this.#repoContext);
      const left = flushed !== undefined && flushed !== armedAfter
        ? flushed + this.#intervalMs - this.#now()
        : 0;
      if (left > 0 && !this.#closed) this.#armTrailing(left);
      else this.#trailing = this.#schedule();
    }, wait);
  }

  /** a run's appends wait on each other, so parallel steps never append one start twice */
  async #serialized(runId: string, fn: () => Promise<void>): Promise<void> {
    const before = this.#appending.get(runId) ?? Promise.resolve();
    const run = before.then(fn);
    const tail = run.catch(() => {});
    this.#appending.set(runId, tail);
    try {
      await run;
    } finally {
      if (this.#appending.get(runId) === tail) this.#appending.delete(runId);
    }
  }

  #usesJournal(): boolean {
    return this.#repoContext.workflowRunRepo !== undefined &&
      commitsThroughCommitLog(this.#repoContext);
  }

  #startsOf(runId: string): StepStart[] {
    return (this.#journal.get(runId) ?? []).map((entry) => entry.start);
  }

  /** the run's own record, so its starts never land before it */
  async #appendRecord(run: WorkflowRun): Promise<void> {
    const repo = this.#repoContext.workflowRunRepo!;
    try {
      const change = await repo.recordChange(
        createWorkflowId(run.workflowId),
        run.id,
      );
      if (change === undefined) return;
      // with what the run saved before it (its evaluated workflow and
      // snapshot), which serve authorizes as it does the record
      const outcome = await appendToOpenUnitOfWork(
        this.#repoContext,
        [change],
        { withStaged: true },
      );
      if (outcome === "unsupported") this.#journalRefused = true;
      if (outcome === "committed" && this.#accepted?.runId === run.id) {
        this.#accepted.committed = true;
      }
    } catch (error) {
      throw new StepStartUnrecordedError(error, {
        workflowId: run.workflowId,
        workflowName: run.workflowName,
        runId: run.id,
      });
    }
  }

  async #appendStarts(run: WorkflowRun, save: number): Promise<void> {
    const repo = this.#repoContext.workflowRunRepo!;
    const done = new Set(this.#checkpointedStarts.get(run.id) ?? []);
    const running = new Set(runningStepsOf(run));
    const pending: { key: string; start: StepStart }[] = [];
    for (const job of run.jobs) {
      for (const step of job.steps) {
        if (step.status !== "running") continue;
        const key = startKeyOf(job.jobName, step);
        if (done.has(key)) continue;
        pending.push({
          key,
          start: StepStart.create({
            workflowId: run.workflowId,
            runId: run.id,
            jobName: job.jobName,
            stepName: step.stepName,
            startedAt: step.startedAt?.getTime() ?? this.#now(),
          }),
        });
      }
    }
    // the starts of steps running together land in one commit, not one each
    for (let at = 0; at < pending.length; at += START_BATCH) {
      const batch = pending.slice(at, at + START_BATCH);
      let outcome: OpenUnitAppend;
      try {
        outcome = await appendToOpenUnitOfWork(
          this.#repoContext,
          await Promise.all(
            batch.map(({ start }) => repo.writeStepStart(start)),
          ),
        );
      } catch (error) {
        const { start } = batch[0];
        throw new StepStartUnrecordedError(error, {
          workflowId: run.workflowId,
          workflowName: run.workflowName,
          runId: run.id,
          stepName: start.stepName,
          jobName: start.jobName,
        });
      }
      if (outcome === "unsupported") {
        this.#journalRefused = true;
        return;
      }
      for (const { key, start } of batch) {
        // Only a committed start counts: one that failed is started again.
        done.add(key);
        // with no open unit nothing commits, a start no more than the rest
        if (outcome === "no-unit") continue;
        const journal = this.#journal.get(run.id) ?? [];
        journal.push({ start, save });
        if (this.#publisher !== undefined) {
          const unpublished = this.#unpublished.get(run.id) ?? new Set();
          this.#unpublished.set(run.id, unpublished.add(key));
        }
        this.#journal.set(run.id, journal);
        this.#committedUnknownSteps.set(run.id, [
          ...new Set([
            ...this.#committedUnknownSteps.get(run.id) ?? [],
            start.stepName,
          ]),
        ]);
      }
    }
    this.#checkpointedStarts.set(
      run.id,
      new Set([...done].filter((key) => running.has(key))),
    );
  }

  /**
   * before a later start is published, or a finished step would look cut off;
   * a failure stops that start, and with none waiting the next save tries again
   */
  async #appendEnds(run: WorkflowRun, beforeStart: boolean): Promise<void> {
    const repo = this.#repoContext.workflowRunRepo!;
    const open = (this.#journal.get(run.id) ?? []).filter((entry) =>
      !entry.ended
    );
    const ended = open.filter(({ start }) => {
      const step = run.getJob(start.jobName)?.getStep(start.stepName);
      return step !== undefined &&
        step.startedAt?.getTime() === start.startedAt &&
        (step.status === "succeeded" || step.status === "failed");
    });
    if (ended.length === 0) return;
    try {
      const nested = ended.some(({ start }) =>
        this.#nestingSteps.has(
          nestingKeyOf(run.id, start.jobName, start.stepName),
        )
      );
      // a nested run's own last record may still be staged, and goes with this
      const ends = nested
        ? undefined
        : journalledEndsOf(run, ended.map((entry) => entry.start));
      if (ends === undefined) {
        await this.#appendRecord(run);
      } else {
        for (let at = 0; at < ends.length; at += START_BATCH) {
          const outcome = await appendToOpenUnitOfWork(
            this.#repoContext,
            await Promise.all(
              ends.slice(at, at + START_BATCH).map((end) =>
                repo.writeStepStart(end)
              ),
            ),
          );
          if (outcome === "unsupported") this.#journalRefused = true;
        }
      }
    } catch (error) {
      if (beforeStart) {
        if (error instanceof StepStartUnrecordedError) throw error;
        const { start } = ended[0];
        throw new StepStartUnrecordedError(error, {
          workflowId: run.workflowId,
          workflowName: run.workflowName,
          runId: run.id,
          stepName: start.stepName,
          jobName: start.jobName,
        });
      }
      logger
        .debug`The end of a step of run ${run.id} could not be committed; the next save tries again: ${error}`;
      return;
    }
    for (const entry of ended) entry.ended = true;
    const names = new Set(ended.map((entry) => entry.start.stepName));
    this.#committedUnknownSteps.set(
      run.id,
      (this.#committedUnknownSteps.get(run.id) ?? [])
        .filter((name) => !names.has(name)),
    );
    if (!beforeStart) this.#publishSoon();
  }

  /** also those of a process that died; never fails the run, whose record says the same */
  async #dropSettledEnds(): Promise<void> {
    if (this.#publisher === undefined) return;
    const repo = this.#repoContext.workflowRunRepo!;
    for (const [runId, workflowId] of this.#workflowOf) {
      const status = this.#statuses.get(runId);
      if (status === "pending" || status === "running") continue;
      if (!this.committedLatest(runId)) continue;
      try {
        await repo.removeStepEnds(
          createWorkflowId(workflowId),
          createWorkflowRunId(runId),
          (removals) => appendToOpenUnitOfWork(this.#repoContext, removals),
        );
        this.#workflowOf.delete(runId);
      } catch (error) {
        logger
          .debug`The journalled step ends of run ${runId} were not removed: ${error}`;
      }
    }
  }

  /** a start another save committed is waited for too: its step may be next */
  async #publishStarts(
    run: WorkflowRun,
    startedSteps: readonly string[],
  ): Promise<void> {
    const unpublished = this.#unpublished.get(run.id);
    if (unpublished === undefined) return;
    if (!startedSteps.some((step) => unpublished.has(step))) return;
    await this.#published(run, startedSteps);
  }

  async #published(
    run: WorkflowRun,
    startedSteps: readonly string[],
  ): Promise<void> {
    if (this.#publisher === undefined) return;
    const covers = [...this.#unpublished.get(run.id) ?? []];
    const coversRecord = this.#recordCommitted();
    try {
      await this.#publisher.published();
      if (coversRecord) this.#accepted!.published = true;
    } catch (error) {
      const waiting = run.jobs.flatMap((job) =>
        job.steps
          .filter((step) =>
            startedSteps.includes(startKeyOf(job.jobName, step))
          )
          .map((step) => ({ jobName: job.jobName, stepName: step.stepName }))
      )[0];
      throw new StepStartUnrecordedError(error, {
        workflowId: run.workflowId,
        workflowName: run.workflowName,
        runId: run.id,
        ...waiting,
      });
    }
    const unpublished = this.#unpublished.get(run.id);
    for (const key of covers) unpublished?.delete(key);
  }

  /** for an end no start follows yet; one at a time, and never waited for */
  #publishSoon(): void {
    if (this.#publisher === undefined || this.#publishing !== undefined) return;
    this.#publishing = this.#publisher.published()
      .catch((error) => {
        logger.debug`A step's end is not published yet: ${error}`;
      })
      .finally(() => {
        this.#publishing = undefined;
      });
  }

  #disarm(): void {
    if (this.#trailingTimer !== undefined) clearTimeout(this.#trailingTimer);
    this.#trailingTimer = undefined;
    if (this.#fireTrailing !== undefined) {
      this.#armedTrailing.delete(this.#fireTrailing);
    }
    this.#fireTrailing = undefined;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#disarm();
    await this.#trailing;
    await this.#next;
    await this.#current;
  }

  /**
   * puts back to running the tracker rows of completed runs whose latest save
   * no checkpoint committed, so recovery and the reaper can settle them once
   * this process is gone; never rejects
   */
  async restoreUncommittedRuns(
    tracker: () => Pick<RunTrackerRepository, "reopenCompleted"> | undefined,
    rootError: unknown,
  ): Promise<string[]> {
    await this.close();
    // A refusal settled with onRefused is thrown after the root committed
    // each run's reconciled final record: nothing is left to reopen.
    if (rootCommittedBeforeThrowing(this.#repoContext, rootError)) return [];
    const restored: string[] = [];
    try {
      const uncommitted = [...this.#runs].filter(([, saves]) =>
        saves.first <= this.#committedThrough &&
        saves.latest > this.#committedThrough
      );
      const store = uncommitted.length === 0 ? undefined : tracker();
      for (const [runId] of store === undefined ? [] : uncommitted) {
        if (store!.reopenCompleted(runId, Deno.pid, hostname())) {
          restored.push(runId);
        }
      }
    } catch (error) {
      logger
        .warn`Could not mark the uncommitted workflow runs for swamp workflow recover: ${error}`;
    }
    if (restored.length > 0) {
      logger
        .warn`The final record of ${restored.length} workflow run(s) was not committed; run swamp workflow recover once this process has exited to settle them: ${
        restored.join(", ")
      }`;
    }
    return restored;
  }

  overlapsStarts(): boolean {
    return this.#usesJournal() && !this.#journalRefused;
  }

  committedLatest(runId: string): boolean {
    const saves = this.#runs.get(runId);
    return saves !== undefined && saves.latest <= this.#committedThrough;
  }

  /**
   * the steps a recovery would find in flight in the run's last committed
   * record, which it must be told to accept
   */
  committedUnknownSteps(runId: string): readonly string[] | undefined {
    return this.#committedUnknownSteps.get(runId);
  }

  #schedule(): Promise<void> {
    // Between a checkpoint's end and the start of the one queued after it,
    // a new save joins the queued one rather than starting a third.
    if (this.#next !== undefined) return this.#next;
    if (this.#current === undefined) {
      this.#current = this.#start();
      return this.#current;
    }
    this.#next ??= this.#current.then(() => {
      this.#next = undefined;
      this.#current = this.#start();
      return this.#current;
    });
    return this.#next;
  }

  #start(): Promise<void> {
    const covers = this.#saves;
    const unknownSteps = [...this.#runs].map(([runId, saves]) =>
      [runId, saves.unknownSteps] as const
    );
    const startedSteps = [...this.#runs].map(([runId, saves]) =>
      [runId, saves.startedSteps] as const
    );
    const wholeRecordStarts = !this.#usesJournal() || this.#journalRefused;
    this.#lastStarted = this.#now();
    const started = (async () => {
      if (this.#refused) return;
      try {
        const outcome = await checkpointOpenUnitOfWork(this.#repoContext);
        if (outcome === "committed") {
          // only a committed start counts: a failed one checkpoints again
          if (wholeRecordStarts) {
            for (const [runId, steps] of startedSteps) {
              this.#checkpointedStarts.set(runId, new Set(steps));
            }
          }
          if (covers > this.#committedThrough) {
            for (const [runId, steps] of unknownSteps) {
              // starts committed after the save this checkpoint covers are in
              // flight as far as a recovery reading it can tell
              const later = (this.#journal.get(runId) ?? [])
                .filter((entry) => entry.save > covers)
                .map((entry) => entry.start.stepName);
              this.#committedUnknownSteps.set(runId, [
                ...new Set([...steps, ...later]),
              ]);
            }
          }
          this.#committedThrough = Math.max(this.#committedThrough, covers);
        } else if (outcome === "refused") {
          this.#refused = true;
          logger
            .warn`A workflow run checkpoint was refused; the run's records are committed or discarded when it ends`;
        }
      } catch (error) {
        if (this.#warnedFailure) {
          logger
            .debug`A workflow run checkpoint failed again: ${error}`;
        } else {
          this.#warnedFailure = true;
          logger
            .warn`A workflow run checkpoint failed; the run goes on and its end commit tries again: ${error}`;
        }
      }
    })();
    const current: Promise<void> = started.finally(() => {
      if (this.#current === current) this.#current = undefined;
    });
    return current;
  }
}

/**
 * undefined when the run's whole record has to be committed instead: a value
 * written as a vault reference is told apart from the same text only there
 */
function journalledEndsOf(
  run: WorkflowRun,
  starts: readonly StepStart[],
): StepStart[] | undefined {
  const data = run.toPersistedData();
  const referenced = new Set(
    (data.writtenReferences ?? []).map(({ path }) =>
      path[0] === "jobs" && path[2] === "steps"
        ? `${path[1]}/${path[3]}`
        : undefined
    ),
  );
  const ends: StepStart[] = [];
  for (const start of starts) {
    const jobAt = data.jobs.findIndex((job) => job.jobName === start.jobName);
    const stepAt = data.jobs[jobAt]?.steps.findIndex((step) =>
      step.stepName === start.stepName
    ) ?? -1;
    const step: StepRunData | undefined = data.jobs[jobAt]?.steps[stepAt];
    if (
      step === undefined || step.nestedRun !== undefined ||
      step.wait !== undefined || referenced.has(`${jobAt}/${stepAt}`)
    ) {
      return undefined;
    }
    ends.push(StepStart.create({
      ...start.toData(),
      end: { attempt: run.attempt, step },
    }));
  }
  return ends;
}

function nestingKeyOf(
  runId: string,
  jobName: string,
  stepName: string,
): string {
  return JSON.stringify([runId.toLowerCase(), jobName, stepName]);
}

/** a step run again keeps its name but not its start time */
function runningStepsOf(run: WorkflowRun): string[] {
  return run.jobs.flatMap((job) =>
    job.steps
      .filter((step) => step.status === "running")
      .map((step) => startKeyOf(job.jobName, step))
  );
}

function startKeyOf(
  jobName: string,
  step: { readonly stepName: string; readonly startedAt?: Date },
): string {
  return `${jobName}/${step.stepName}@${step.startedAt?.getTime() ?? ""}`;
}

type CheckpointerContext =
  & Pick<RepositoryContext, "markDirty" | "commitLog">
  & {
    readonly workflowRunRepo?: Pick<
      YamlWorkflowRunRepository,
      "recordChange" | "writeStepStart" | "removeStepEnds"
    >;
  };

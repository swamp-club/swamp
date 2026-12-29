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

import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import type { SwampError } from "../errors.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import {
  bindGeneratorToDiagnosticArea,
  type DiagnosticPhaseHandle,
  type DiagnosticResult,
  observeDiagnosticPhase,
  withGeneratorDiagnosticPhase,
} from "../../domain/diagnostics/diagnostic_phase.ts";
import type { ModelMethodRunEvent } from "../models/run.ts";
import type { ModelDeleteEvent } from "../models/delete.ts";

export interface PrunableWorker {
  readonly name: string;
  readonly definitionName: string;
  /** the definition the record was written under, which a peer's pull can make differ from the named one */
  readonly definitionId: string;
  readonly status: string;
  readonly tokenName: string;
  readonly disconnectedAt: string | undefined;
  readonly lastSeenAt?: string;
}

export interface PrunableToken {
  readonly name: string;
  readonly bindings: ReadonlyArray<{ machineId: string }>;
}

export interface WorkerPruneResult {
  readonly workersDeleted: number;
  readonly workersFailed: number;
  readonly bindingsPruned: number;
  readonly tokensCleaned: number;
}

export type WorkerPruneEvent =
  | { kind: "previewing"; workers: PrunableWorker[]; dryRun: boolean }
  | { kind: "deleting_worker"; name: string }
  | { kind: "worker_deleted"; name: string }
  | {
    kind: "worker_delete_failed";
    name: string;
    error: string;
  }
  | {
    kind: "pruning_bindings";
    tokenName: string;
    machineIds: string[];
  }
  | { kind: "bindings_pruned"; tokenName: string; count: number }
  | {
    kind: "bindings_prune_failed";
    tokenName: string;
    error: string;
  }
  | { kind: "completed"; result: WorkerPruneResult }
  | { kind: "error"; error: SwampError };

export interface WorkerPruneInput {
  gracePeriodMs: number;
  dryRun: boolean;
  /**
   * The caller's cancellation, observed only: each diagnostic phase records
   * whether it had been seen by the time the phase ended. The prune does not
   * stop on it.
   */
  signal?: AbortSignal;
}

export interface WorkerPruneDeps {
  listWorkers(): Promise<PrunableWorker[]>;
  listTokens(): Promise<PrunableToken[]>;
  deleteWorker(
    definitionId: string,
    definitionName: string,
  ): AsyncIterable<ModelDeleteEvent>;
  /** a worker this process holds in its pool is never pruned, whatever its record says */
  isLive?(name: string): boolean;
  /** with deleteOrphanRecord, a record under another id than the named definition is removed alone */
  findDefinitionId?(definitionName: string): Promise<string | null>;
  deleteOrphanRecord?(definitionId: string): Promise<void>;
  pruneBindings(
    tokenName: string,
    machineIds: string[],
  ): AsyncIterable<ModelMethodRunEvent>;
  /**
   * serve-side hook that matches bindings to the remaining workers by
   * fleetMemberSuffix; null skips binding cleanup (CLI fallback)
   */
  resolveStaleBindings?(
    token: PrunableToken,
    remainingWorkerNames: string[],
  ): Promise<string[] | null>;
  now?: () => number;
}

type PruneSkipReason =
  | "live"
  | "not_disconnected"
  | "no_disconnect_time"
  | "within_grace"
  | "no_last_seen"
  | "named_unrecorded";

function pruneSkipReason(
  worker: PrunableWorker,
  gracePeriodMs: number,
  nowMs: number,
  isLive: ((name: string) => boolean) | undefined,
): PruneSkipReason | undefined {
  if (isLive?.(worker.name) === true) return "live";
  if (worker.status !== "disconnected") return "not_disconnected";
  if (!worker.disconnectedAt) return "no_disconnect_time";
  const disconnectedMs = Date.parse(worker.disconnectedAt);
  return (nowMs - disconnectedMs) >= gracePeriodMs ? undefined : "within_grace";
}

// a peer's orphan is never written again, so it goes once unseen for the grace
// period whatever it says, but only while the named definition holds a record
// of the name, so a live worker is never left without one
async function eligibility(
  deps: WorkerPruneDeps,
  worker: PrunableWorker,
  recordedDefinitionIds: ReadonlySet<string>,
  gracePeriodMs: number,
  nowMs: number,
): Promise<{ reason: PruneSkipReason | undefined; peer: boolean }> {
  let named: string | null | undefined;
  if (deps.findDefinitionId && deps.deleteOrphanRecord) {
    // a failed lookup leaves the record to the ordinary rules
    named = await deps.findDefinitionId(worker.definitionName).catch(() =>
      undefined
    );
  }
  const ordinary = pruneSkipReason(
    worker,
    gracePeriodMs,
    nowMs,
    deps.isLive?.bind(deps),
  );
  if (
    ordinary === undefined || named === undefined || named === null ||
    named === worker.definitionId
  ) {
    return { reason: ordinary, peer: false };
  }
  if (!recordedDefinitionIds.has(named)) {
    return { reason: "named_unrecorded", peer: true };
  }
  let seenMs: number | undefined;
  for (const at of [worker.lastSeenAt, worker.disconnectedAt]) {
    if (at === undefined) continue;
    const ms = Date.parse(at);
    if (seenMs === undefined || ms > seenMs) seenMs = ms;
  }
  if (seenMs === undefined) return { reason: "no_last_seen", peer: true };
  return {
    reason: nowMs - seenMs >= gracePeriodMs ? undefined : "within_grace",
    peer: true,
  };
}

export async function* workerPrune(
  ctx: LibSwampContext,
  deps: WorkerPruneDeps,
  input: WorkerPruneInput,
): AsyncGenerator<WorkerPruneEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.worker.prune",
      {
        "prune.grace_period_ms": input.gracePeriodMs,
        "prune.dry_run": input.dryRun,
      },
      bindGeneratorToDiagnosticArea(
        "worker_delete",
        withGeneratorDiagnosticPhase(
          "prune_pass",
          {},
          (pass) => pruneStages(deps, input, pass),
        ),
        input.signal,
      ),
    ));
}

async function* pruneStages(
  deps: WorkerPruneDeps,
  input: WorkerPruneInput,
  pass: DiagnosticPhaseHandle,
): AsyncGenerator<WorkerPruneEvent> {
  const nowMs = (deps.now ?? Date.now)();

  let allWorkers: PrunableWorker[];
  try {
    allWorkers = await observeDiagnosticPhase(
      "worker_listing",
      {},
      async (phase) => {
        const workers = await deps.listWorkers();
        phase.tally.add("workers", workers.length);
        return workers;
      },
    );
  } catch (error) {
    // Reported as an event, not thrown: end the pass as the failure it is.
    pass.end("error");
    yield {
      kind: "error" as const,
      error: {
        code: "worker_prune_list_failed",
        message: error instanceof Error ? error.message : String(error),
      },
    };
    return;
  }

  // a record let through only as a peer's orphan may be deleted only as one
  const eligibleAsPeer = new Set<PrunableWorker>();
  const prunable = await observeDiagnosticPhase(
    "eligibility",
    {},
    async ({ tally }) => {
      tally.add("considered", allWorkers.length);
      const eligible: PrunableWorker[] = [];
      const recorded = new Set(allWorkers.map((w) => w.definitionId));
      for (const w of allWorkers) {
        const { reason, peer } = await eligibility(
          deps,
          w,
          recorded,
          input.gracePeriodMs,
          nowMs,
        );
        tally.add(reason ? `skipped_${reason}` : "eligible");
        if (reason !== undefined) continue;
        eligible.push(w);
        if (peer) eligibleAsPeer.add(w);
      }
      return eligible;
    },
  );

  yield {
    kind: "previewing" as const,
    workers: prunable,
    dryRun: input.dryRun,
  };

  if (input.dryRun || prunable.length === 0) {
    const result = {
      workersDeleted: 0,
      workersFailed: 0,
      bindingsPruned: 0,
      tokensCleaned: 0,
    };
    recordPass(pass, result, input.dryRun ? "skipped" : "no_change");
    yield { kind: "completed" as const, result };
    return;
  }

  const deletion = yield* withGeneratorDiagnosticPhase(
    "delete_loop",
    {
      "swamp.diagnostic.sequential": true,
      "swamp.diagnostic.batch_size": prunable.length,
    },
    (phase) => deleteWorkers(deps, prunable, eligibleAsPeer, phase),
  );

  const cleanup = yield* withGeneratorDiagnosticPhase(
    "binding_cleanup",
    { "swamp.diagnostic.affected_tokens": deletion.affectedTokens.size },
    (phase) => cleanUpBindings(deps, deletion.affectedTokens, phase),
  );

  const result = {
    workersDeleted: deletion.workersDeleted,
    workersFailed: deletion.workersFailed,
    bindingsPruned: cleanup.bindingsPruned,
    tokensCleaned: cleanup.tokensCleaned,
  };
  recordPass(
    pass,
    result,
    deletion.workersFailed > 0 || cleanup.failed > 0 ? "partial" : "completed",
  );
  yield { kind: "completed" as const, result };
}

function recordPass(
  pass: DiagnosticPhaseHandle,
  result: WorkerPruneResult,
  outcome: DiagnosticResult,
): void {
  pass.attributes({
    "swamp.diagnostic.workers_deleted": result.workersDeleted,
    "swamp.diagnostic.workers_failed": result.workersFailed,
    "swamp.diagnostic.bindings_pruned": result.bindingsPruned,
    "swamp.diagnostic.tokens_cleaned": result.tokensCleaned,
  });
  pass.result(outcome);
}

async function* deleteWorkers(
  deps: WorkerPruneDeps,
  prunable: PrunableWorker[],
  eligibleAsPeer: ReadonlySet<PrunableWorker>,
  phase: DiagnosticPhaseHandle,
): AsyncGenerator<
  WorkerPruneEvent,
  { workersDeleted: number; workersFailed: number; affectedTokens: Set<string> }
> {
  let workersDeleted = 0;
  let workersFailed = 0;
  const affectedTokens = new Set<string>();

  for (const worker of prunable) {
    let orphan: "none" | "peer" | "unnamed" | undefined;
    let lookupError: unknown;
    try {
      orphan = await orphanRecord(deps, worker);
    } catch (error) {
      lookupError = error;
    }
    // the name moved since eligibility, so the ordinary rules never ran on it
    if (eligibleAsPeer.has(worker) && orphan !== "peer") {
      phase.tally.add("skipped_no_longer_peer");
      continue;
    }
    yield { kind: "deleting_worker" as const, name: worker.name };
    phase.tally.add("attempted");
    try {
      if (orphan === undefined) throw lookupError;
      if (orphan !== "none") {
        await deps.deleteOrphanRecord!(worker.definitionId);
        workersDeleted++;
        phase.tally.add("orphans_deleted");
        yield { kind: "worker_deleted" as const, name: worker.name };
        // with no definition holding the name, no other prune reaches its bindings
        if (orphan === "unnamed") affectedTokens.add(worker.tokenName);
        continue;
      }
      let deleteCompleted = false;
      for await (
        const event of deps.deleteWorker(
          worker.definitionId,
          worker.definitionName,
        )
      ) {
        if (event.kind === "completed") deleteCompleted = true;
        if (event.kind === "error") {
          throw new Error(event.error.message);
        }
      }
      if (!deleteCompleted) {
        throw new Error("delete stream ended without completing");
      }
      workersDeleted++;
      phase.tally.add("deleted");
      yield { kind: "worker_deleted" as const, name: worker.name };
      affectedTokens.add(worker.tokenName);
    } catch (error) {
      workersFailed++;
      phase.tally.add("failed");
      yield {
        kind: "worker_delete_failed" as const,
        name: worker.name,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  phase.result(workersFailed > 0 ? "partial" : "completed");
  return { workersDeleted, workersFailed, affectedTokens };
}

// a peer's definition holding the name owns its bindings, so they are left alone
async function orphanRecord(
  deps: WorkerPruneDeps,
  worker: PrunableWorker,
): Promise<"none" | "peer" | "unnamed"> {
  if (!deps.findDefinitionId || !deps.deleteOrphanRecord) return "none";
  const named = await deps.findDefinitionId(worker.definitionName);
  if (named === worker.definitionId) return "none";
  return named === null ? "unnamed" : "peer";
}

async function* cleanUpBindings(
  deps: WorkerPruneDeps,
  affectedTokens: Set<string>,
  phase: DiagnosticPhaseHandle,
): AsyncGenerator<
  WorkerPruneEvent,
  { bindingsPruned: number; tokensCleaned: number; failed: number }
> {
  const { tally } = phase;
  let bindingsPruned = 0;
  let tokensCleaned = 0;
  let failed = 0;
  const done = (result: DiagnosticResult) => {
    tally.add("bindings_pruned", bindingsPruned);
    tally.add("tokens_cleaned", tokensCleaned);
    tally.add("failed", failed);
    phase.result(result);
    return { bindingsPruned, tokensCleaned, failed };
  };

  if (affectedTokens.size === 0) return done("no_change");
  if (!deps.resolveStaleBindings) return done("skipped");

  let tokens: PrunableToken[];
  try {
    tokens = await tally.measure("token_list", () => deps.listTokens());
  } catch {
    tokens = [];
  }

  const tokensByName = new Map(tokens.map((t) => [t.name, t]));

  let remainingWorkers: PrunableWorker[] | null;
  try {
    remainingWorkers = await tally.measure(
      "worker_relist",
      () => deps.listWorkers(),
    );
  } catch {
    remainingWorkers = null;
  }

  if (remainingWorkers === null) {
    // Cannot determine which bindings are stale without the worker
    // list — skip binding cleanup to avoid over-pruning active bindings.
    return done("skipped");
  }

  for (const tokenName of affectedTokens) {
    const token = tokensByName.get(tokenName);
    if (!token || token.bindings.length === 0) continue;

    const remainingNames = remainingWorkers
      .filter((w) => w.tokenName === tokenName)
      .map((w) => w.name);

    tally.add("tokens_checked");
    const staleIds = await tally.measure(
      "stale_resolve",
      () => deps.resolveStaleBindings!(token, remainingNames),
    );
    if (!staleIds || staleIds.length === 0) continue;

    yield {
      kind: "pruning_bindings" as const,
      tokenName,
      machineIds: staleIds,
    };

    tally.add("attempted");
    try {
      const pruneCompleted = await tally.measure("binding_prune", async () => {
        let completed = false;
        for await (
          const event of deps.pruneBindings(tokenName, staleIds)
        ) {
          if (event.kind === "completed") completed = true;
          if (event.kind === "error") {
            throw new Error(event.error.message);
          }
        }
        return completed;
      });
      if (pruneCompleted) {
        bindingsPruned += staleIds.length;
        tokensCleaned++;
        yield {
          kind: "bindings_pruned" as const,
          tokenName,
          count: staleIds.length,
        };
      }
    } catch (error) {
      failed++;
      yield {
        kind: "bindings_prune_failed" as const,
        tokenName,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return done(
    failed > 0 ? "partial" : bindingsPruned > 0 ? "completed" : "no_change",
  );
}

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

import type { ActiveRun, ProcessHost } from "../domain/models/active_run.ts";
import { STALE_TTL_MS } from "../domain/models/active_run.ts";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import type { RunTrackerRepository } from "../domain/models/run_tracker_repository.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { runInRootUnitOfWork } from "../infrastructure/persistence/repo_unit_of_work.ts";
import type { WorkflowRunClaims } from "../domain/workflows/run_claim.ts";
import {
  type MethodRunOutputs,
  type OrphanedMethodRun,
  reapOrphanedWorkflowRuns,
  type RunRecordLookup,
  settleDeadOwnerMethodRuns,
  settleMethodRunRows,
} from "../domain/workflows/orphaned_run_reaper.ts";
import { localOwnerLiveness } from "../infrastructure/persistence/run_tracker_store.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import { InstanceHeartbeatService } from "./instance_heartbeat.ts";
import { PENDING_REPLAY_INTERVAL_MS } from "./pending_run_owner.ts";

const logger = getSwampLogger(["serve", "left-run-sweep"]);

export interface SettledLeftRun {
  readonly workflowId: string;
  readonly runId: string;
}

export interface LeftRunSweepDeps {
  readonly instanceId: string;
  readonly here: () => ProcessHost;
  readonly runTracker: Pick<
    RunTrackerRepository,
    "findUnsettled" | "interruptUnmoved" | "markSettled"
  >;
  /** undefined when the record was not this owner's to interrupt */
  readonly settleRun: (row: ActiveRun) => Promise<SettledLeftRun | undefined>;
  readonly settleMethodRuns: (rows: readonly ActiveRun[]) => Promise<void>;
  /** set where serve instances write heartbeats to the control plane */
  readonly instanceAlive?: (instanceId: string) => Promise<boolean>;
  readonly staleTtlMs?: number;
  readonly intervalMs?: number;
}

interface Sighting {
  readonly beat: number;
  readonly passes: number;
}

/**
 * a run settled here is continued, so a live one would do its work twice: its
 * owner is gone only once every row stayed still for the TTL while watched,
 * counted in passes, which waking from sleep or a clock change adds none to
 */
export class LeftRunSweep {
  readonly #deps: LeftRunSweepDeps;
  readonly #passesToGone: number;
  #sightings = new Map<string, Sighting>();

  constructor(deps: LeftRunSweepDeps) {
    this.#deps = deps;
    this.#passesToGone = Math.ceil(
      (deps.staleTtlMs ?? STALE_TTL_MS) /
        (deps.intervalMs ?? PENDING_REPLAY_INTERVAL_MS),
    );
  }

  async pass(): Promise<SettledLeftRun[]> {
    const settled: SettledLeftRun[] = [];
    for (const rows of this.#stillOwners()) {
      // seen afresh after an attempt, so a failed one is retried a TTL later
      for (const row of rows) this.#sightings.delete(row.id);
      if (await this.#ownerAlive(rows)) continue;
      if (!this.#deps.runTracker.interruptUnmoved(rows)) continue;
      for (const row of rows) {
        if (row.runKind !== "workflow") continue;
        try {
          const run = await this.#deps.settleRun(row);
          if (run) settled.push(run);
        } catch (error) {
          logger.warn(
            "Could not settle workflow run {runId}, whose owner is gone; trying again later: {error}",
            {
              runId: row.id,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }
      const methodRows = rows.filter((row) => row.runKind === "model_method");
      if (methodRows.length === 0) continue;
      try {
        await this.#deps.settleMethodRuns(methodRows);
      } catch (error) {
        logger.warn(
          "Could not settle {count} method run(s) whose owner is gone; trying again later: {error}",
          {
            count: methodRows.length,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }
    return settled;
  }

  /** the rows of each owner none of whose rows moved for long enough */
  #stillOwners(): ActiveRun[][] {
    const here = this.#deps.here();
    const rows = this.#deps.runTracker.findUnsettled().filter((row) =>
      row.instanceId !== this.#deps.instanceId &&
      row.placementFrom(here) !== "here"
    );
    const sightings = new Map<string, Sighting>();
    for (const row of rows) {
      const beat = row.heartbeatAt.getTime();
      const last = this.#sightings.get(row.id);
      sightings.set(row.id, {
        beat,
        passes: last !== undefined && last.beat === beat ? last.passes + 1 : 0,
      });
    }
    this.#sightings = sightings;

    const owners: ActiveRun[][] = [];
    for (const row of rows) {
      const owner = owners.find(([first]) => first.sharesOwnerWith(row));
      if (owner) owner.push(row);
      else owners.push([row]);
    }
    return owners.filter((owned) =>
      owned.every((row) => sightings.get(row.id)!.passes >= this.#passesToGone)
    );
  }

  async #ownerAlive(rows: readonly ActiveRun[]): Promise<boolean> {
    const { instanceAlive } = this.#deps;
    if (instanceAlive === undefined) return false;
    for (const id of new Set(rows.map((row) => row.instanceId))) {
      if (id !== undefined && await instanceAlive(id)) return true;
    }
    return false;
  }
}

/** a heartbeat that cannot be read leaves the instance's runs alone */
export function instanceHeartbeatAlive(
  store: Pick<ControlPlaneStore, "get">,
  staleTtlMs?: number,
): (instanceId: string) => Promise<boolean> {
  return async (instanceId) => {
    try {
      const data = await store.get(`heartbeats/${instanceId}`);
      if (data === null) return false;
      const record = InstanceHeartbeatService.parseRecord(data);
      return record === null ||
        !InstanceHeartbeatService.isStale(record, staleTtlMs);
    } catch {
      return true;
    }
  };
}

/**
 * steps go with their run: where boot settled a run record without checking a
 * pid (reaped on heartbeat age, or left by an instance that no longer leads),
 * its method runs are settled on the same grounds
 */
export async function settleMethodRunsLeftAtBoot(
  { outputRepo, runTracker, instanceId, reapedAtBoot, judgeForeignRows }: {
    readonly outputRepo: MethodRunOutputs;
    readonly runTracker: RunTrackerRepository;
    readonly instanceId: string;
    readonly reapedAtBoot: ReadonlySet<string>;
    /** as reapOrphanedWorkflowRuns: only the leader runs work */
    readonly judgeForeignRows: boolean;
  },
): Promise<OrphanedMethodRun[]> {
  const left = runTracker.findUnsettled().filter((row) =>
    row.runKind === "model_method" &&
    ((row.status === "interrupted" && reapedAtBoot.has(row.id)) ||
      (judgeForeignRows && row.isOtherInstanceThan(instanceId)))
  );
  let settled: OrphanedMethodRun[] = [];
  // one output that cannot be saved must not hold back the other owners' steps
  for (
    const settle of [
      () => settleMethodRunRows(outputRepo, runTracker, left),
      () =>
        settleDeadOwnerMethodRuns(
          outputRepo,
          runTracker,
          localOwnerLiveness(instanceId),
        ),
    ]
  ) {
    try {
      settled = settled.concat(await settle());
    } catch (error) {
      logger.warn(
        "Boot: could not settle method runs whose owning process is gone: {error}",
        { error: error instanceof Error ? error.message : String(error) },
      );
    }
  }
  return settled;
}

export interface LeftRunSettlementDeps {
  readonly repoContext:
    & Parameters<typeof runInRootUnitOfWork>[0]
    & Pick<RepositoryContext, "workflowRunRepo" | "outputRepo">;
  readonly runTracker: RunTrackerRepository;
  readonly runClaims: WorkflowRunClaims;
  readonly findRecord: RunRecordLookup;
}

/**
 * the claim is held outside the unit of work, so the save has landed before a
 * resume or another serve can take the run
 */
export function settleLeftWorkflowRun(
  { repoContext, runTracker, runClaims, findRecord }: LeftRunSettlementDeps,
  row: ActiveRun,
): Promise<SettledLeftRun | undefined> {
  return runClaims.withClaim(
    row.id,
    () =>
      runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
        const record = await findRecord(row);
        if (record === null || record.run.status !== "running") {
          runTracker.markSettled(
            row.id,
            record === null ? "record_missing" : "record_settled",
          );
          return undefined;
        }
        const { run, workflowId } = record;
        // another process took the run over since its owner stopped
        if (run.instanceId !== row.instanceId || run.pid !== row.pid) {
          runTracker.markSettled(row.id, "record_settled");
          return undefined;
        }
        await reapOrphanedWorkflowRuns(
          [record],
          async (id, reaped) => {
            await repoContext.workflowRunRepo.save(id, reaped);
            runTracker.markSettled(reaped.id, "server_crash");
          },
          (id, reaped) =>
            repoContext.workflowRunRepo.findStepStarts(id, reaped.id),
          () => ({ status: "interrupted" }),
          () => true,
        );
        return { workflowId, runId: run.id };
      }),
  );
}

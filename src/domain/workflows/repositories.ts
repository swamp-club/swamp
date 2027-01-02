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

import type { UnreadableRun } from "./unreadable_run_record.ts";
import type { WorkflowListing } from "./workflow_listing.ts";
import type { WorkflowId, WorkflowRunId } from "./workflow_id.ts";
import type { Workflow } from "./workflow.ts";
import type { WorkflowRun } from "./workflow_run.ts";
import type { RunWriteFence } from "./run_write_fence.ts";
import type { StepStart } from "./step_start.ts";

export interface OwnedWorkflowScan {
  workflows: Workflow[];
  /** id is what the file's text names, when it names one */
  unreadable: { path: string; id?: string }[];
}

export interface WorkflowRepository {
  findById(id: WorkflowId): Promise<Workflow | null>;

  findByName(name: string): Promise<Workflow | null>;

  findAll(): Promise<Workflow[]>;

  /**
   * ids are not unique, as a copied file keeps its id, so there can be more
   * than one. Optional: callers fall back to filtering findAll
   */
  findAllById?(id: WorkflowId): Promise<Workflow[]>;

  findAllListings?(): Promise<WorkflowListing[]>;

  /**
   * the repository's own workflows, without those pulled extensions supply, and
   * each unreadable file that may declare a garbageCollection; absent, findAll
   * returns only the repository's own and none was passed over
   */
  scanOwned?(): Promise<OwnedWorkflowScan>;

  findOwnedByName?(name: string): Promise<Workflow | null>;

  getWritePath?(workflow: Workflow): string;

  /**
   * promises reuse only, not a consistent point in time. Create one per reader
   * and drop it with the reader, so later readers see later changes
   */
  memoizedView?(): WorkflowRepository;

  save(workflow: Workflow): Promise<void>;

  /** never replaces: throws WorkflowNameTakenError when its file exists */
  create(workflow: Workflow): Promise<void>;

  delete(id: WorkflowId, name?: string): Promise<void>;

  nextId(): WorkflowId;

  getPath(id: WorkflowId): string;
}

export interface RunSaveOptions {
  /**
   * a save that finds the fence closed just before its write writes nothing, and
   * its commit is withdrawn if the run is taken over by the time it lands
   */
  readonly fence?: Pick<RunWriteFence, "isClosed" | "isTakenOver">;
  readonly onRefused?: () => void;
  /**
   * the caller had these bytes committed already, so the same bytes again
   * stage nothing; without it a save always stages, since a file can be ahead
   * of its last commit after a dropped unit
   */
  readonly alreadyStaged?: boolean;
}

export interface WorkflowRunRepository {
  findById(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<WorkflowRun | null>;

  findAllByWorkflowId(workflowId: WorkflowId): Promise<WorkflowRun[]>;

  findLatestByWorkflowId(workflowId: WorkflowId): Promise<WorkflowRun | null>;

  findAllGlobal(): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]>;

  findAllGlobalSince(
    cutoff: Date,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]>;

  findGlobalByStatus(
    status: string | string[],
    since?: Date,
    signal?: AbortSignal,
  ): Promise<{ run: WorkflowRun; workflowId: WorkflowId }[]>;

  /** the run's start journal, which recovery reads with its record */
  findStepStarts(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<StepStart[]>;

  /** before a recovery resets them, withdraws the starts of settled steps */
  withdrawSettledStepStarts?(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
    stepNames: readonly string[],
  ): Promise<void>;

  /**
   * a member can forward this repository's run records, so what a record says
   * is that member's report and its fields never stand in for a link a child
   * does not hold
   */
  recordsAreForwarded: boolean;

  verifyIndexes?(): Promise<void>;

  /** runs that may still be running but whose record cannot be parsed */
  findUnreadableRuns?(): Promise<UnreadableRun[]>;

  /** the record as it is now: false once it is gone, whole or reads as a run */
  isRunDamaged?(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<boolean>;

  /** the record is saved, and committed where the datastore keeps a commit log */
  isRunCommitted?(
    workflowId: WorkflowId,
    runId: WorkflowRunId,
  ): Promise<boolean>;

  save(
    workflowId: WorkflowId,
    run: WorkflowRun,
    options?: RunSaveOptions,
  ): Promise<void>;

  nextId(): WorkflowRunId;

  getPath(workflowId: WorkflowId, runId: WorkflowRunId): string;

  deleteAllByWorkflowId(workflowId: WorkflowId): Promise<number>;

  /** returns the ids it removed; an id with no record is skipped */
  deleteByIds(
    workflowId: WorkflowId,
    runIds: readonly string[],
  ): Promise<string[]>;

  /**
   * running and suspended runs are never deleted regardless of age; cutoffFor
   * replaces cutoff for each workflow, and undefined from it keeps that
   * workflow's runs
   */
  deleteOlderThan(
    cutoff: Date,
    options?: {
      dryRun?: boolean;
      limit?: number;
      cutoffFor?: (workflowId: WorkflowId) => Date | undefined;
      workflowIds?: ReadonlySet<string>;
    },
  ): Promise<
    {
      deleted: number;
      bytesReclaimed: number;
      deletedRunIds?: string[];
      more?: boolean;
    }
  >;
}

export interface RunSnapshotInfo {
  runId: string;
  modifiedAt: Date;
  sizeBytes: number;
}

/**
 * a snapshot of a run that has not finished is kept, since cancel, reject and
 * orphan settlement read it
 */
export interface RunSnapshotRepository {
  listRunSnapshots(): Promise<RunSnapshotInfo[]>;

  deleteForRun(runId: string): Promise<void>;
}

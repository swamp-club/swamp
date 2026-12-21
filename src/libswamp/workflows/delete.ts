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

import {
  type ContinuationClaimStore,
  removeClaimsOfRuns,
} from "../../domain/workflows/continuation_claim.ts";
import type { SignalWaitSupport } from "../../domain/workflows/signal_wait_store.ts";
import { removeWaitRecordsOfRuns } from "../../domain/workflows/signal_wait_cleanup.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import {
  findWorkflowById,
  findWorkflowByIdOrName,
} from "../../domain/workflows/workflow_lookup.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import { YamlEvaluatedWorkflowRepository } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import { isSinglePathSegment } from "../../infrastructure/persistence/safe_path.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { MarkDirtyHook } from "../../domain/datastore/datastore_sync_service.ts";
import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import type { SwampError } from "../errors.ts";
import { notFound, validationFailed } from "../errors.ts";

import {
  setActiveSpanAttributes,
  withGeneratorSpan,
} from "../../infrastructure/tracing/mod.ts";

export interface WorkflowDeletePreview {
  id: string;
  name: string;
  workflowPath: string;
  runCount: number;
}

export interface WorkflowDeleteData {
  id: string;
  name: string;
  workflowPath: string;
  runsDeleted: number;
}

export type WorkflowDeleteEvent =
  | { kind: "deleting" }
  | { kind: "runs_deleted"; deleted: number; total: number }
  | { kind: "completed"; data: WorkflowDeleteData }
  | { kind: "error"; error: SwampError };

export interface WorkflowDeleteInput {
  workflowIdOrName: string;
  /**
   * looks up by id only, so the delete acts on the workflow the caller
   * authorized
   */
  byId?: boolean;
  /**
   * With `byId`, the name the caller authorized: ids are not guaranteed
   * unique, so only a workflow with this name and the id is accepted.
   */
  expectedName?: string;
  /**
   * The principal that sent the request, as `kind:id`. It is recorded on the
   * span as `auth.principal.id` and is never used to authorize the delete.
   */
  principalId?: string;
  /** checked between run batches; an abort keeps the workflow */
  signal?: AbortSignal;
}

/** the runs one batch removes, each its own v3 partition and commit */
export const WORKFLOW_DELETE_RUN_BATCH = 50;

export interface WorkflowDeleteDeps {
  findById: (id: WorkflowId) => Promise<Workflow | null>;
  findByName: (name: string) => Promise<Workflow | null>;
  getPath: (id: WorkflowId) => string;
  pathExists: (path: string) => Promise<boolean>;
  countRuns: (workflowId: WorkflowId) => Promise<number>;
  deleteRuns: (workflowId: WorkflowId) => Promise<number>;
  deleteRunsByIds: (
    workflowId: WorkflowId,
    runIds: readonly string[],
  ) => Promise<string[]>;
  listRunIds: (workflowId: WorkflowId) => Promise<string[]>;
  deleteRunSnapshots: (runIds: readonly string[]) => Promise<void>;
  /**
   * Removes the signal wait records of the given runs, so an outcome never
   * outlives its run, and the key records of the workflow. Absent where
   * the datastore holds no wait records.
   */
  deleteWaitRecords?: (
    runIds: readonly string[],
    workflowId: WorkflowId,
  ) => Promise<void>;
  /** the given runs' wait records and claims, never the workflow's key records */
  deleteRunWaitRecords?: (
    runIds: readonly string[],
    workflowId: string,
  ) => Promise<void>;
  deleteEvaluated: (workflowId: WorkflowId) => Promise<void>;
  deleteWorkflow: (workflowId: WorkflowId, name?: string) => Promise<void>;
  /**
   * Runs one batch of the delete; each batch commits before the next starts.
   * Absent, a batch runs inline in the caller's unit of work.
   */
  runBatch?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** throws when a run the batch is about to remove may not be deleted */
  assertRunsDeletable?: (
    workflowId: WorkflowId,
    runIds: readonly string[],
  ) => Promise<void>;
  batchSize?: number;
}

export function createWorkflowDeleteDeps(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  markDirty?: MarkDirtyHook,
  injectedWorkflowRepo?: WorkflowRepository,
  signalWaits?: SignalWaitSupport,
  continuationClaims?: Pick<ContinuationClaimStore, "removeForRun">,
): WorkflowDeleteDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const workflowRepo = injectedWorkflowRepo ??
    new YamlWorkflowRepository(
      repoDir,
      undefined,
      undefined,
      markDirty,
    );
  const workflowRunRepo = new YamlWorkflowRunRepository(
    repoDir,
    undefined,
    dsPath(SWAMP_SUBDIRS.workflowRuns),
    markDirty,
  );
  const evaluatedWorkflowRepo = new YamlEvaluatedWorkflowRepository(
    repoDir,
    dsPath(SWAMP_SUBDIRS.workflowsEvaluated),
    markDirty,
  );
  return {
    findById: (id) => workflowRepo.findById(id),
    findByName: (name) => workflowRepo.findByName(name),
    getPath: (id) => workflowRepo.getPath(id),
    pathExists: async (path) => {
      try {
        await Deno.stat(path);
        return true;
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return false;
        throw error;
      }
    },
    countRuns: async (workflowId) => {
      const runs = await workflowRunRepo.findAllByWorkflowId(workflowId);
      return runs.length;
    },
    deleteRuns: (workflowId) =>
      workflowRunRepo.deleteAllByWorkflowId(workflowId),
    listRunIds: (workflowId) =>
      workflowRunRepo.listRunIdsForWorkflow(workflowId),
    deleteRunsByIds: (workflowId, runIds) =>
      workflowRunRepo.deleteByIds(workflowId, runIds),
    deleteRunWaitRecords: signalWaits?.supported || continuationClaims
      ? async (runIds, workflowId) => {
        if (signalWaits?.supported) {
          await removeWaitRecordsOfRuns(
            signalWaits.store,
            new Set(runIds),
            new Date(),
            workflowId,
          );
        }
        await removeClaimsOfRuns(
          continuationClaims,
          runIds.filter((runId) => isSinglePathSegment(runId)),
        );
      }
      : undefined,
    deleteWaitRecords: signalWaits?.supported || continuationClaims
      ? async (runIds, workflowId) => {
        if (signalWaits?.supported) {
          try {
            await removeWaitRecordsOfRuns(
              signalWaits.store,
              new Set(runIds),
              new Date(),
              workflowId,
            );
          } finally {
            // every key record of the workflow goes with it, including release
            // records left by its last claims, even when the runs' records
            // could not be removed: no sweep removes a key's highest record
            await signalWaits.store.removeKeyRecordsOfWorkflow(workflowId);
            await signalWaits.store.removePendingRecordsOfWorkflow(
              workflowId,
            );
            await signalWaits.store.removeSignalStartRecordsOfWorkflow(
              workflowId,
            );
          }
        }
        await removeClaimsOfRuns(
          continuationClaims,
          runIds.filter((runId) => isSinglePathSegment(runId)),
        );
      }
      : undefined,
    deleteRunSnapshots: async (runIds) => {
      for (const runId of runIds) {
        // listRunIds already filters, but the IDs come from the filesystem;
        // skip any that cannot name a snapshot directory.
        if (!isSinglePathSegment(runId)) continue;
        await evaluatedWorkflowRepo.deleteForRun(runId);
      }
    },
    deleteEvaluated: (workflowId) => evaluatedWorkflowRepo.delete(workflowId),
    deleteWorkflow: (workflowId, name) => workflowRepo.delete(workflowId, name),
  };
}

function findWorkflow(
  deps: WorkflowDeleteDeps,
  input: WorkflowDeleteInput,
): Promise<Workflow | null> {
  return input.byId
    ? findWorkflowById(deps, input.workflowIdOrName, input.expectedName)
    : findWorkflowByIdOrName(deps, input.workflowIdOrName);
}

export async function workflowDeletePreview(
  ctx: LibSwampContext,
  deps: WorkflowDeleteDeps,
  input: WorkflowDeleteInput,
): Promise<WorkflowDeletePreview> {
  ctx.logger.debug`Looking up workflow: ${input.workflowIdOrName}`;
  const workflow = await findWorkflow(deps, input);
  if (!workflow) {
    throw notFound("Workflow", input.workflowIdOrName);
  }

  const workflowPath = deps.getPath(workflow.id);

  const exists = await deps.pathExists(workflowPath);
  if (!exists) {
    throw validationFailed(
      `Cannot delete extension workflow '${workflow.name}'. Extension workflows are read-only. To remove it, delete the source file directly.`,
    );
  }

  const runCount = await deps.countRuns(workflow.id);

  return {
    id: workflow.id,
    name: workflow.name,
    workflowPath,
    runCount,
  };
}

export async function* workflowDelete(
  ctx: LibSwampContext,
  deps: WorkflowDeleteDeps,
  input: WorkflowDeleteInput,
): AsyncIterable<WorkflowDeleteEvent> {
  const run = (): AsyncIterable<WorkflowDeleteEvent> =>
    withGeneratorSpan(
      "swamp.workflow.delete",
      {
        "workflow.id_or_name": input.workflowIdOrName,
        ...(input.principalId
          ? { "auth.principal.id": input.principalId }
          : {}),
      },
      (async function* (): AsyncGenerator<WorkflowDeleteEvent> {
        yield { kind: "deleting" };

        const workflow = await findWorkflow(deps, input);
        if (!workflow) {
          yield {
            kind: "error",
            error: notFound("Workflow", input.workflowIdOrName),
          };
          return;
        }
        setActiveSpanAttributes({
          "workflow.name": workflow.name,
          "workflow.id": workflow.id,
        });

        const workflowPath = deps.getPath(workflow.id);
        const runBatch = deps.runBatch ?? (<T>(fn: () => Promise<T>) => fn());
        const batchSize = deps.batchSize ?? WORKFLOW_DELETE_RUN_BATCH;

        // runs go a committed batch at a time and the definition last, so a
        // stopped delete keeps a working workflow; countRuns loads every
        // record, so one that does not load fails before anything is removed
        await deps.countRuns(workflow.id);
        const runIds = await deps.listRunIds(workflow.id);
        const total = runIds.length;
        let runsDeleted = 0;
        for (let start = 0; start < total; start += batchSize) {
          if (input.signal?.aborted) {
            yield {
              kind: "error",
              error: incomplete(workflow.name, runsDeleted, total),
            };
            return;
          }
          const batch = runIds.slice(start, start + batchSize);
          try {
            runsDeleted += await runBatch(async () => {
              await deps.assertRunsDeletable?.(workflow.id, batch);
              const removed = await deps.deleteRunsByIds(workflow.id, batch);
              // only removed runs lose their snapshots, so no run outlives its own
              await deps.deleteRunSnapshots(removed);
              if (deps.deleteRunWaitRecords) {
                await removeRecordsQuietly(
                  ctx,
                  () => deps.deleteRunWaitRecords!(removed, workflow.id),
                );
              }
              return removed.length;
            });
          } catch (error) {
            yield {
              kind: "error",
              error: incomplete(workflow.name, runsDeleted, total, error),
            };
            return;
          }
          yield { kind: "runs_deleted", deleted: runsDeleted, total };
        }
        if (input.signal?.aborted) {
          yield {
            kind: "error",
            error: incomplete(workflow.name, runsDeleted, total),
          };
          return;
        }

        try {
          runsDeleted += await runBatch(async () => {
            // runs started since the listing, and starts that outlived their
            // record, go with the definition
            const current = await deps.findById(workflow.id);
            if (current?.name !== workflow.name) {
              throw new Error(
                "the workflow was renamed or removed while its runs were deleted",
              );
            }
            const lateIds = await deps.listRunIds(workflow.id);
            await deps.assertRunsDeletable?.(workflow.id, lateIds);
            ctx.logger.debug`Deleting workflow runs`;
            const late = await deps.deleteRuns(workflow.id);
            ctx.logger.debug`Deleting run snapshots`;
            await deps.deleteRunSnapshots(lateIds);
            // After the runs, like the snapshots: records a failure leaves
            // behind are swept later, and no run is left without its records.
            if (deps.deleteWaitRecords) {
              ctx.logger.debug`Deleting signal wait records`;
              await removeRecordsQuietly(
                ctx,
                () => deps.deleteWaitRecords!(lateIds, workflow.id),
              );
            }
            ctx.logger.debug`Deleting evaluated workflow`;
            await deps.deleteEvaluated(workflow.id);
            ctx.logger.debug`Deleting workflow: ${workflow.id}`;
            await deps.deleteWorkflow(workflow.id, workflow.name);
            return late;
          });
        } catch (error) {
          yield {
            kind: "error",
            error: incomplete(workflow.name, runsDeleted, total, error),
          };
          return;
        }

        yield {
          kind: "completed",
          data: {
            id: workflow.id,
            name: workflow.name,
            workflowPath,
            runsDeleted,
          },
        };
      })(),
    );
  // with runBatch each batch is a root of its own, so no unit spans them
  if (deps.runBatch !== undefined) {
    yield* run();
    return;
  }
  yield* withUnitOfWork(ctx, run);
}

/** a store that cannot be reached must not leave the workflow half deleted */
async function removeRecordsQuietly(
  ctx: LibSwampContext,
  remove: () => Promise<void>,
): Promise<void> {
  try {
    await remove();
  } catch (error) {
    ctx.logger
      .warn`Could not remove the signal wait records and continuation claims of the deleted runs: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
}

function incomplete(
  name: string,
  deleted: number,
  total: number,
  cause?: unknown,
): SwampError {
  const reason = cause === undefined
    ? "it was cancelled"
    : `it failed: ${cause instanceof Error ? cause.message : String(cause)}`;
  return {
    code: "workflow_delete_incomplete",
    message:
      `Deleting workflow '${name}' stopped after ${deleted} of ${total} runs, because ${reason}. ` +
      `The workflow and its remaining runs are kept; run the command again to finish the delete.`,
    ...(cause instanceof Error ? { cause } : {}),
  };
}

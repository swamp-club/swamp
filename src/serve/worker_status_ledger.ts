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
  createResourceReader,
  createResourceWriter,
} from "../domain/models/data_writer.ts";
import {
  enrolledWorkerState,
  nextWorkerState,
  type ReassertDecision,
  reassertDecision,
  type SetStatusArgs,
  statusWriteBase,
  WORKER_MODEL_TYPE,
  WORKER_STATE_DATA_NAME,
  workerDefinitionName,
  type WorkerEnrollment,
  workerModel,
  WorkerStateSchema,
} from "../domain/models/worker/worker_model.ts";
import type { OrchestratorOwner } from "../domain/models/worker/orchestrator_owner.ts";
import { runInRootUnitOfWork } from "../infrastructure/persistence/repo_unit_of_work.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { withSpan } from "../infrastructure/tracing/mod.ts";
import type { ModelMethodRunner } from "./worker_gateway.ts";

export interface WorkerStatusStore {
  /** the first record of an enrollment, replacing whatever the name held */
  recordEnrollment(
    workerName: string,
    enrollment: WorkerEnrollment,
  ): Promise<void>;
  /** `live` is the enrollment of the connection this serve holds, when it holds one */
  recordStatus(
    workerName: string,
    args: SetStatusArgs,
    live?: WorkerEnrollment,
  ): Promise<void>;
  reassert?(
    workerName: string,
    args: SetStatusArgs,
    live: WorkerEnrollment,
  ): Promise<ReassertDecision>;
}

export function methodRunnerWorkerStatusStore(
  runModelMethod: ModelMethodRunner,
): WorkerStatusStore {
  return {
    recordEnrollment: (workerName, enrollment) =>
      runModelMethod({
        typeArg: WORKER_MODEL_TYPE.normalized,
        definitionName: workerDefinitionName(workerName),
        methodName: "enroll",
        inputs: { ...enrollment },
      }),
    recordStatus: (workerName, args) =>
      runModelMethod({
        typeArg: WORKER_MODEL_TYPE.normalized,
        definitionName: workerDefinitionName(workerName),
        methodName: "set_status",
        inputs: { ...args },
      }),
  };
}

// bypasses the method run so a status change records no output, run log or evaluated definition
export class WorkerStatusLedger implements WorkerStatusStore {
  readonly #repoContext: Pick<
    RepositoryContext,
    "definitionRepo" | "unifiedDataRepo" | "markDirty" | "commitLog"
  >;
  readonly #fallback: WorkerStatusStore;
  readonly #ensureDefinition?: (workerName: string) => Promise<void>;
  readonly #ownerAlive?: (owner: OrchestratorOwner) => Promise<boolean>;

  constructor(
    repoContext: Pick<
      RepositoryContext,
      "definitionRepo" | "unifiedDataRepo" | "markDirty" | "commitLog"
    >,
    fallback: WorkerStatusStore,
    ensureDefinition?: (workerName: string) => Promise<void>,
    ownerAlive?: (owner: OrchestratorOwner) => Promise<boolean>,
  ) {
    this.#repoContext = repoContext;
    this.#fallback = fallback;
    this.#ensureDefinition = ensureDefinition;
    this.#ownerAlive = ownerAlive;
  }

  recordEnrollment(
    workerName: string,
    enrollment: WorkerEnrollment,
  ): Promise<void> {
    return withSpan(
      "swamp.serve.worker_enrollment.write",
      {},
      async () => {
        // most of a burst's workers are new, so create first, then read by name
        await this.#ensureDefinition?.(workerName);
        const definition = await this.#repoContext.definitionRepo.findByName(
          WORKER_MODEL_TYPE,
          workerDefinitionName(workerName),
        );
        if (definition === null) {
          await this.#fallback.recordEnrollment(workerName, enrollment);
          return;
        }
        const found = definition;
        await runInRootUnitOfWork(
          this.#repoContext,
          { flush: undefined },
          async () => {
            const { writeResource } = createResourceWriter(
              this.#repoContext.unifiedDataRepo,
              WORKER_MODEL_TYPE,
              found.id,
              workerModel.resources!,
              undefined,
              undefined,
              found.tags,
              undefined,
              found.name,
            );
            await writeResource(
              "state",
              WORKER_STATE_DATA_NAME,
              enrolledWorkerState(enrollment, new Date()),
            );
          },
        );
      },
    );
  }

  // read-then-write with no compare-and-swap: the gateway orders a worker's changes
  recordStatus(
    workerName: string,
    args: SetStatusArgs,
    live?: WorkerEnrollment,
  ): Promise<void> {
    return withSpan(
      "swamp.serve.worker_status.write",
      { "swamp.worker.status": args.status },
      async () => {
        await this.#write(workerName, args, live, () => true);
      },
    );
  }

  /** rewrites a connected worker's record only when it says the worker is gone or names other sources */
  reassert(
    workerName: string,
    args: SetStatusArgs,
    live: WorkerEnrollment,
  ): Promise<ReassertDecision> {
    return withSpan(
      "swamp.serve.worker_status.reassert",
      { "swamp.worker.status": args.status },
      async () => {
        const decided: { value: ReassertDecision } = { value: "keep" };
        const wrote = await this.#write(
          workerName,
          args,
          live,
          (stored, storedOwnerAlive) => {
            const parsed = stored === null
              ? null
              : WorkerStateSchema.safeParse(stored);
            // a malformed record says nothing about the worker, so it is rewritten
            decided.value = reassertDecision(
              parsed?.success === true ? parsed.data : null,
              live,
              storedOwnerAlive,
              args.eventSources,
            );
            return decided.value === "rewrite";
          },
        );
        // a departure over another instance's record is skipped, so nothing was restored
        return decided.value === "rewrite" && !wrote ? "keep" : decided.value;
      },
    );
  }

  async #write(
    workerName: string,
    args: SetStatusArgs,
    live: WorkerEnrollment | undefined,
    shouldWrite: (
      stored: Record<string, unknown> | null,
      storedOwnerAlive: boolean,
    ) => boolean,
  ): Promise<boolean> {
    const definitionName = workerDefinitionName(workerName);
    let definition = await this.#repoContext.definitionRepo.findByName(
      WORKER_MODEL_TYPE,
      definitionName,
    );
    if (definition === null && live !== undefined) {
      // nothing to mark departing
      if (args.status === "disconnected" || args.status === "draining") {
        return false;
      }
      if (!shouldWrite(null, true)) return false;
      if (this.#ensureDefinition !== undefined) {
        await this.#ensureDefinition(workerName);
        definition = await this.#repoContext.definitionRepo.findByName(
          WORKER_MODEL_TYPE,
          definitionName,
        );
      }
    }
    // the method run resolves a definition that does not exist yet
    if (definition === null) {
      await this.#fallback.recordStatus(workerName, args, live);
      return true;
    }
    const found = definition;
    const repo = this.#repoContext.unifiedDataRepo;
    const resources = workerModel.resources!;
    // no push of its own, matching the method run's unit: a dispatching
    // run's root carries the write, and outside one it goes to the hook
    let wrote = false;
    await runInRootUnitOfWork(
      this.#repoContext,
      { flush: undefined },
      async () => {
        const read = createResourceReader(
          repo,
          WORKER_MODEL_TYPE,
          found.id,
          undefined,
          undefined,
          resources,
        );
        const stored = await read(WORKER_STATE_DATA_NAME);
        const storedOwnerAlive = await this.#storedOwnerAlive(stored, live);
        if (!shouldWrite(stored, storedOwnerAlive)) return;
        const base = statusWriteBase(
          definitionName,
          stored,
          args,
          live,
          new Date(),
          storedOwnerAlive,
        );
        if (base.kind === "skip") return;
        const { writeResource } = createResourceWriter(
          repo,
          WORKER_MODEL_TYPE,
          found.id,
          resources,
          undefined,
          undefined,
          found.tags,
          undefined,
          found.name,
        );
        await writeResource(
          "state",
          WORKER_STATE_DATA_NAME,
          nextWorkerState(base.base, args, new Date()),
        );
        wrote = true;
      },
    );
    return wrote;
  }

  /** an owner that cannot be judged counts as alive, so its record is left alone */
  async #storedOwnerAlive(
    stored: Record<string, unknown> | null,
    live: WorkerEnrollment | undefined,
  ): Promise<boolean> {
    const ownerAlive = this.#ownerAlive;
    if (ownerAlive === undefined || stored === null) return true;
    const parsed = WorkerStateSchema.safeParse(stored);
    const owner = parsed.success ? parsed.data.owner : undefined;
    if (owner === undefined || live?.owner === undefined) return true;
    if (owner.instanceId === live.owner.instanceId) return true;
    try {
      return await ownerAlive(owner);
    } catch {
      return true;
    }
  }
}

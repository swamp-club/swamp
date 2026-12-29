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

import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import { assertRunCommitted } from "../domain/workflows/accepted_run.ts";
import { withDeadline } from "../infrastructure/persistence/datastore_format_marker_reader.ts";
import type {
  PendingRunEntry,
  RunTrackerStore,
} from "../infrastructure/persistence/run_tracker_store.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "pending-runs"]);

/** below the 10 s after which common webhook senders stop waiting */
export const PENDING_RUN_WRITE_TIMEOUT_MS = 5_000;

export const PENDING_RUNS_PREFIX = "pending-runs/";

export interface PendingRunEntriesDeps {
  readonly runTracker?: Pick<
    RunTrackerStore,
    "enqueuePendingRun" | "deletePendingRun"
  >;
  readonly controlPlaneStore?: Pick<ControlPlaneStore, "put" | "delete">;
  readonly writeTimeoutMs?: number;
}

/**
 * for one pass: each record read is confirmed on its own, since an earlier
 * confirmation does not cover a later commit. Once one fails the rest fail with
 * it, so a bucket that is away costs the pass one deadline
 */
export function confirmingOncePerPass(
  confirm: (() => Promise<void>) | undefined,
): () => Promise<void> {
  let failed: { readonly error: unknown } | undefined;
  return async () => {
    if (failed !== undefined) throw failed.error;
    try {
      await confirm?.();
    } catch (error) {
      failed = { error };
      throw error;
    }
  };
}

/** rejects for a record no commit holds, so its entry is kept and judged again */
export function entryRunRecorded(
  findRecord: (
    row: { id: string; workflowName: string },
  ) => Promise<{ readonly workflowId: string } | null>,
  runs: Parameters<typeof assertRunCommitted>[0],
): (entry: PendingRunEntry) => Promise<boolean> {
  return async ({ id, workflowIdOrName }) => {
    const found = await findRecord({ id, workflowName: workflowIdOrName });
    if (found === null) return false;
    await assertRunCommitted(runs, { workflowId: found.workflowId, runId: id });
    return true;
  };
}

/**
 * the queued entries of the runs this process accepted. One set per process:
 * every trigger source and the replay share it, so an entry is started once
 */
export class PendingRunEntries {
  readonly #deps: PendingRunEntriesDeps;
  /** queued, in flight or being written here, by run id */
  readonly held = new Set<string>();
  /** no longer wanted, and not known to be deleted everywhere */
  readonly #owed = new Set<string>();
  /** being judged and queued by a replay pass */
  readonly #judging = new Set<string>();
  /** writes and withdrawals under way */
  readonly #underWay = new Set<Promise<unknown>>();

  constructor(deps: PendingRunEntriesDeps) {
    this.#deps = deps;
  }

  /**
   * undefined once it is written; otherwise it is withdrawn, because the write
   * failed or outlasted its limit (rejects) or refuses() names a reason by then
   */
  write(
    entry: PendingRunEntry,
    refuses: () => string | undefined = () => undefined,
  ): Promise<string | undefined> {
    this.held.add(entry.id);
    return this.#track(this.#write(entry, refuses));
  }

  async #write(
    entry: PendingRunEntry,
    refuses: () => string | undefined,
  ): Promise<string | undefined> {
    const store = this.#deps.controlPlaneStore;
    let put = Promise.resolve();
    try {
      this.#deps.runTracker?.enqueuePendingRun(entry);
      if (store !== undefined) {
        put = store.put(
          `${PENDING_RUNS_PREFIX}${entry.id}`,
          new TextEncoder().encode(JSON.stringify(entry)),
        );
        await withDeadline(() => put, this.#timeoutMs);
      }
    } catch (error) {
      this.#withdraw(entry.id, put);
      throw error;
    }
    const refusal = refuses();
    if (refusal !== undefined) this.#withdraw(entry.id, put);
    return refusal;
  }

  /** held until it is gone, so no replay starts it meanwhile */
  #withdraw(id: string, put: Promise<void>): void {
    this.#track((async () => {
      try {
        // now, so a crash while the write settles leaves no local copy to run
        this.#deps.runTracker?.deletePendingRun(id);
      } catch {
        // forget tries again
      }
      // a failed write may have landed too
      await put.catch(() => {});
      await this.forget(id);
      this.held.delete(id);
    })());
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.then(() => {}, () => {}).finally(() => {
      this.#underWay.delete(tracked);
    });
    this.#underWay.add(tracked);
    return work;
  }

  /** never rejects: a delete that fails is tried again by a replay pass */
  async forget(id: string, key = `${PENDING_RUNS_PREFIX}${id}`): Promise<void> {
    const store = this.#deps.controlPlaneStore;
    this.#owed.add(id);
    let deletedHere = true;
    try {
      this.#deps.runTracker?.deletePendingRun(id);
    } catch (error) {
      deletedHere = false;
      logger.warn("Local delete failed for pending run {id}: {error}", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      if (store !== undefined) {
        await withDeadline(() => store.delete(key), this.#timeoutMs);
      }
      if (deletedHere) this.#owed.delete(id);
    } catch (error) {
      logger.warn(
        "Control-plane delete failed for pending run {id}: {error}",
        { id, error: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  get #timeoutMs(): number {
    return this.#deps.writeTimeoutMs ?? PENDING_RUN_WRITE_TIMEOUT_MS;
  }

  /**
   * claims an entry for one replay pass, from its first check until it is
   * queued; undefined when it is held or another pass has it. A claim in the
   * control plane tells processes apart, not the passes of one
   */
  judge(id: string): Disposable | undefined {
    if (this.held.has(id) || this.#judging.has(id)) return undefined;
    this.#judging.add(id);
    return { [Symbol.dispose]: () => this.#judging.delete(id) };
  }

  /** forgotten here, so it is not to be started even while it is listed */
  isOwed(id: string): boolean {
    return this.#owed.has(id);
  }

  /** so a shutdown leaves no refused entry for the next serve to run */
  async settled(): Promise<void> {
    const deadline = Date.now() + this.#timeoutMs;
    while (this.#underWay.size > 0) {
      const left = deadline - Date.now();
      const done = left > 0 && await withDeadline(
        () => Promise.allSettled([...this.#underWay]),
        left,
      ).then(() => true, () => false);
      if (done) continue;
      logger
        .warn`${this.#underWay.size} pending run writes or deletes did not finish; the next serve may run an entry whose sender was refused`;
      return;
    }
  }
}

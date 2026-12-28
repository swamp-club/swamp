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

import { resolve } from "@std/path";
import type { DatastoreConfig } from "../domain/datastore/datastore_config.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { commitsThroughCommitLog } from "../infrastructure/persistence/repo_unit_of_work.ts";
import {
  confirmV3Replicated,
  v3DatastoreConfigOf,
  v3ReplicatesAt,
} from "../infrastructure/datastore_v3/v3_repo_context.ts";
import {
  onV3LeaseLost,
  v3WriterFence,
} from "../infrastructure/datastore_v3/v3_writer_lock.ts";
import { WriterFencedError } from "../domain/datastore_v3/writer_lease.ts";
import type { RunPublisher } from "../domain/workflows/run_publisher.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";

const logger = getSwampLogger(["serve", "run-publisher"]);

const FIRST_RETRY_MS = 250;
const LONGEST_RETRY_MS = 5_000;
export const SLOW_PUBLISH_NOTICE_MS = 10_000;

export interface ServeRunPublisherDeps {
  /** resolves once a published head covers everything committed so far */
  readonly confirm: () => Promise<void>;
  /** the run's own: a cancel or serve's shutdown ends the wait */
  readonly signal?: AbortSignal;
  readonly onLeaseLost: (listener: () => void) => () => void;
  /** absent: the notices a workflow step gives */
  readonly notices?: SlowPublishNotices;
  /** the fence this process writes under now */
  readonly fence: () => number | undefined;
  readonly clock?: {
    readonly now: () => number;
    readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  };
}

/** what is said when the bucket is slow, and when it answers again */
export interface SlowPublishNotices {
  readonly slow: (error: unknown) => void;
  readonly resumed: () => void;
}

const STEP_NOTICES: SlowPublishNotices = {
  slow: (error) =>
    logger
      .warn`A workflow step is waiting for the datastore's bucket and does not start until its start is saved there: ${error}`,
  resumed: () =>
    logger.info`The datastore's bucket answers again; the step starts`,
};

/** whether published failed since another instance writes the datastore now */
export function isLeaseLost(error: unknown): boolean {
  return error instanceof WriterFencedError;
}

/** retries until it lands, the lease is lost or the run is stopped */
export class ServeRunPublisher implements RunPublisher {
  readonly #deps: ServeRunPublisherDeps;
  // build it before the run commits: after a retake the restore may have dropped
  // the run's commits, and confirming the log then says nothing about them
  readonly #fence: number | undefined;

  constructor(deps: ServeRunPublisherDeps) {
    this.#deps = deps;
    this.#fence = deps.fence();
  }

  async published(): Promise<void> {
    const { signal, onLeaseLost } = this.#deps;
    signal?.throwIfAborted();
    const ended = new AbortController();
    const stop = () => ended.abort(signal?.reason);
    signal?.addEventListener("abort", stop, { once: true });
    const unsubscribe = onLeaseLost(() =>
      ended.abort(new WriterFencedError(undefined, undefined))
    );
    let stopWaiting: () => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
      stopWaiting = () => reject(ended.signal.reason);
      ended.signal.addEventListener("abort", stopWaiting, { once: true });
    });
    stopped.catch(() => {});
    try {
      await this.#untilConfirmed(ended.signal, stopped);
    } finally {
      ended.signal.removeEventListener("abort", stopWaiting);
      signal?.removeEventListener("abort", stop);
      unsubscribe();
    }
  }

  async #untilConfirmed(
    signal: AbortSignal,
    stopped: Promise<never>,
  ): Promise<void> {
    const now = this.#deps.clock?.now ?? Date.now;
    const sleep = this.#deps.clock?.sleep ?? sleepFor;
    const startedAt = now();
    const notices = this.#deps.notices ?? STEP_NOTICES;
    let told = false;
    for (
      let wait = FIRST_RETRY_MS;;
      wait = Math.min(wait * 2, LONGEST_RETRY_MS)
    ) {
      try {
        // the confirmation carries its own deadline; one left behind by a stop
        // settles by itself
        await Promise.race([this.#deps.confirm(), stopped]);
        const fence = this.#deps.fence();
        if (fence === undefined || fence !== this.#fence) {
          throw new WriterFencedError(this.#fence, fence);
        }
        if (told) notices.resumed();
        return;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (error instanceof WriterFencedError) throw error;
        if (!told && now() - startedAt >= SLOW_PUBLISH_NOTICE_MS) {
          told = true;
          notices.slow(error);
        }
      }
      await Promise.race([sleep(wait, signal), stopped]);
    }
  }
}

/**
 * for a run this serve executes; undefined where nothing replicates, as on a
 * local or shared folder, whose commits are already where a takeover reads them
 */
export async function serveRunPublisher(
  repoDir: string,
  repoContext: Pick<RepositoryContext, "markDirty" | "commitLog">,
  datastoreConfig: DatastoreConfig,
  signal?: AbortSignal,
  notices?: SlowPublishNotices,
): Promise<ServeRunPublisher | undefined> {
  if (!commitsThroughCommitLog(repoContext)) return undefined;
  const { path } = await v3DatastoreConfigOf(repoDir, datastoreConfig);
  if (!v3ReplicatesAt(path)) return undefined;
  const datastore = resolve(path);
  return new ServeRunPublisher({
    confirm: () => confirmV3Replicated(path),
    ...(signal === undefined ? {} : { signal }),
    ...(notices === undefined ? {} : { notices }),
    fence: () => v3WriterFence(path),
    onLeaseLost: (listener) =>
      onV3LeaseLost((lost) => {
        if (lost === datastore) listener();
      }),
  });
}

/** resolves early, without an error, when signal is aborted */
export function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

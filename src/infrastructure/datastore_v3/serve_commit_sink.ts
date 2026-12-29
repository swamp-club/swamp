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

/**
 * a commit is built on the higher of the copy's head and serve's last reported
 * head; a commit serve never received is refused (exit 75) and discarded, one
 * that may have reached it keeps its entry
 */

import { latchServeUnreachable } from "./serve_datastore_client.ts";
import {
  intentKindsOfOps,
  noteCommandMayHaveLanded,
} from "./command_landed.ts";
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import type { CommitOutbox } from "../../domain/datastore_v3/commit_outbox.ts";
import type { CommitStoreAppendResult } from "../../domain/datastore_v3/commit_store.ts";
import type { DatastoreStorage } from "../../domain/datastore/datastore_storage.ts";
import type { StreamedBody } from "./serve_chunk_upload.ts";
import type { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import {
  ServeFollowerBehindError,
  ServeNotLeaderError,
} from "../../domain/datastore_v3/serve_leader.ts";
import {
  CommitNotTriedError,
  CommitQueuedOfflineError,
  type SinkBatch,
} from "./commit_log_unit_of_work.ts";
import {
  createOutboxCommitSink,
  type OutboxCommitSink,
} from "./outbox_commit_sink.ts";
import { getSwampLogger } from "../logging/logger.ts";
import type { ServeCatchUp } from "./serve_catch_up.ts";
import {
  type HeldServeLease,
  type LandedVersion,
  noteServeLeaseReleased,
  quietServeLeaseForRelease,
  resumeServeLease,
  settleServeLeaseUnreleased,
} from "./serve_lease_registry.ts";
import { storageNamespaceOf } from "./serve_datastore_storage.ts";
import {
  type BatchedCommit,
  type CommitBatchReply,
  type CommitChunk,
  type CommitReply,
  MAX_BATCH_COMMITS,
  serveAnsweredCommand,
  type ServeDatastoreClient,
  serveUnreachableLatched,
} from "./serve_datastore_client.ts";
import {
  SERVE_TAKEOVER_RIDE_OUT_MS,
  SERVE_UNREACHABLE_RIDE_OUT_MS,
} from "./serve_request_deadlines.ts";
import { processRuntimeSlot } from "../runtime/process_runtime.ts";

import {
  ChunkNotCachedError,
  ServeChunksMissingError,
  ServeCommitMayLandError,
  ServeCommitRefusedError,
  ServePartitionUnreadableError,
  ServeStaleSeqError,
  ServeUnreachableError,
  ServeUpstreamDivergedError,
  ServeUpstreamError,
} from "./serve_upstream_errors.ts";
import type { SqliteCommitStore } from "./sqlite_commit_store.ts";
import { withSpan } from "../tracing/tracer.ts";

const logger = getSwampLogger(["datastore", "v3", "serve"]);

/**
 * chunks a batch that ends the lease may carry: its hold stops renewing for the
 * request, so a larger one keeps renewing and the lease is released after
 */
export const MAX_RELEASE_CARRIED_BYTES = 1024 * 1024;

export const MAX_CARRIED_CHUNKS = 1024;

/**
 * chunk bytes one request carries, a commit alone or a whole batch, two chunks;
 * the rest go ahead from their files, so a large output is never held whole
 */
export const MAX_INLINE_CARRIED_BYTES = 32 * 1024 * 1024;

/** chunks put ahead at once, so a slow bucket still takes them in parallel */
export const PUT_AHEAD_CONCURRENCY = 4;

/**
 * how many times one process uploads a commit's chunks that serve answers
 * with a failure; past it the commit fails at once and stays in the outbox
 */
export const CARRIED_SEND_ATTEMPTS = 3;

/**
 * How many times one flush builds a commit again on a moved head: other
 * writers through serve can move a busy partition more than once.
 */
export const SERVE_SEQ_GAP_ATTEMPTS = 8;

/** a may-land is re-sent this many times, each under the client's response deadline */
export const MAY_LAND_RESENDS = 2;

const FIRST_RIDE_OUT_WAIT_MS = 1_000;
const MAX_RIDE_OUT_WAIT_MS = 8_000;
/** a ride-out this long tells the user why the command is waiting */
export const RIDE_OUT_NOTICE_MS = 5_000;

const REFUSED_CONNECTION_WAIT_MS = 1_000;
/** a wait stops this long before a lease lapses, which would cancel the command */
const LEASE_LAPSE_MARGIN_MS = 500;
/** how long a send that gives up waits for the others' tries before latching */
const LATCH_HOLD_MS = 1_000;
const LATCH_HOLD_LAPSE_MARGIN_MS = 100;

const rideOutState = processRuntimeSlot<{
  budgetMsForTesting: number | undefined;
}>(() => ({ budgetMsForTesting: undefined }));

/** undefined restores the default; 0 fails a takeover-shaped send at once */
export function setServeTakeoverRideOutForTesting(
  ms: number | undefined,
): void {
  rideOutState().budgetMsForTesting = ms;
}

/**
 * serve refused a send the way a takeover refuses it, so the same envelope may
 * go again: serve answers a txnId it already landed with that commit's seq
 */
export function ridesTakeover(error: unknown): boolean {
  if (error instanceof ServeUnreachableError) return false;
  return error instanceof ServeNotLeaderError ||
    error instanceof ServeFollowerBehindError ||
    error instanceof ServeCommitMayLandError;
}

/** no connection was made, so serve changed nothing and the send may go again */
function neverConnected(error: unknown): error is ServeUnreachableError {
  return error instanceof ServeUnreachableError && error.sent === "never";
}

function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** a cached chunk's open file, its size known before any byte is read */
export interface CachedChunkFile extends StreamedBody {
  close(): void;
}

export interface ServeCommitSinkOptions {
  readonly client:
    & Pick<
      ServeDatastoreClient,
      "hasChunks" | "putChunk" | "postCommit" | "baseUrl"
    >
    & Partial<
      Pick<
        ServeDatastoreClient,
        | "takesStepStarts"
        | "postCommits"
        | "takesCommitBatches"
        | "putChunkFile"
      >
    >;
  readonly commitStore: Pick<
    SqliteCommitStore,
    "head" | "headIdentity" | "dataHighWater" | "landedSeq"
  >;
  readonly catchUp:
    & Pick<ServeCatchUp, "catchUpPartition" | "headOf" | "recordServeHead">
    & Partial<Pick<ServeCatchUp, "applyStamped" | "recordLanded">>;
  readonly chunkCache:
    & Pick<DatastoreStorage, "get">
    & {
      /** null when the chunk is not in the cache's own files */
      openChunk?(
        namespace: string,
        sha256: string,
        signal: AbortSignal,
      ): Promise<CachedChunkFile | null>;
    };
  readonly outbox: CommitOutbox;
  readonly sweepBatch?: () => Promise<void>;
  readonly signal: () => AbortSignal;
  readonly clock?: () => Date;
  /**
   * the fenced model lease held on a partition, if any: its commits name it,
   * its outbox entries record it, and its floor raises the partition's
   * high-water marks
   */
  readonly leaseOf?: (partition: PartitionKey) => HeldServeLease | undefined;
  /** the least time left on any lease the command holds */
  readonly leaseLeftMs?: () => number | undefined;
  readonly dropUnconfirmedLease?: (
    partition: PartitionKey,
    leaseId: string,
  ) => void;
  readonly onLeasedCommit?: (
    partition: PartitionKey,
    leaseId: string,
    landed: readonly LandedVersion[],
  ) => Promise<void>;
  /**
   * undefined while online. Offline, a commit is never sent: it is queued when
   * `queues` allows its partition (the backstop of the offline rules) and
   * refused with the rules' error otherwise
   */
  readonly offline?: () =>
    | {
      readonly queues: (partition: PartitionKey) => Promise<true | Error>;
      readonly noteQueued: (txnId: string) => void;
    }
    | undefined;
  /** how a send rides out a serve takeover; the clock and wait are a test's */
  readonly takeoverRideOut?: {
    readonly budgetMs?: number;
    readonly now?: () => number;
    readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  };
}

/**
 * the copy's reads with appends forwarded to serve; outbox recovery lands
 * entries through it too, so a recovered commit reaches serve, never only the
 * copy
 */
export type ServeUpstreamCommitStore =
  & Pick<
    SqliteCommitStore,
    "append" | "head" | "headIdentity" | "dataHighWater" | "landedSeq"
  >
  & {
    /** no send of it by this process ran at serve, by serve's own refusal */
    provenNeverRan(txnId: string): boolean;
    /**
     * sends `commit` naming lease `leaseId` or none: a recovery resends an
     * entry under the lease it was built under, not one this process holds now
     */
    appendUnderLease(
      commit: Commit,
      leaseId: string | undefined,
    ): Promise<CommitStoreAppendResult>;
    /**
     * the commits in order as one request, each settled as appendUnderLease
     * would settle it alone; undefined when serve takes no batches
     */
    appendBatchUnderLease?(
      sends: readonly {
        readonly commit: Commit;
        readonly leaseId: string | undefined;
      }[],
    ): Promise<PromiseSettledResult<CommitStoreAppendResult>[] | undefined>;
  };

export interface ServeCommitSink extends OutboxCommitSink {
  readonly upstream: ServeUpstreamCommitStore;
}

/** a send may have run at the leader, and no read here can show it did not */
export class CommitOutcomeUnknownError extends Error {
  constructor(readonly partition: string) {
    super(
      `The commit to partition ${partition} may have landed at serve's ` +
        `leader, though this checkout's copy does not show it yet`,
    );
    this.name = "CommitOutcomeUnknownError";
  }
}

export function createServeCommitSink(
  options: ServeCommitSinkOptions,
): ServeCommitSink {
  const { client, commitStore, catchUp, chunkCache } = options;
  // The txnIds whose last send serve never received: their recovery need
  // not ask serve, which cannot hold them.
  const neverSent = new Set<string>();
  // Sent once already and maybe run: a later refusal before sending, or a
  // follower's copy without it, never shows that it did not land.
  const mayHaveRunTxns = new Set<string>();
  // serve landed these and could not confirm them, even when re-sent: only
  // serve's answer to the same txnId may count them landed, never a read-back
  const mayLandTxns = new Set<string>();
  // serve answered these may-land and has not settled them since
  const mayLandAnswered = new Set<string>();
  const noteNeverSent = (txnId: string): void => {
    if (!mayHaveRunTxns.has(txnId)) neverSent.add(txnId);
  };
  // an earlier refusal says nothing of a later send that may have run
  const noteRan = (txnId: string): void => {
    mayHaveRunTxns.add(txnId);
    neverSent.delete(txnId);
  };
  // set by a forwarded send that may have run: no later send of the command
  // goes, as after serve was unreachable
  let sendsStopped: { readonly cause: unknown } | undefined;

  const chunksOf = async (
    commit: Commit,
    hashes: readonly string[],
  ): Promise<CommitChunk[]> => {
    const chunks: CommitChunk[] = [];
    for (const sha256 of hashes) {
      const bytes = await chunkCache.get(
        storageNamespaceOf(commit.namespace),
        sha256,
        options.signal(),
      );
      if (bytes === null) {
        throw new ChunkNotCachedError(sha256, commit.partition.toString());
      }
      chunks.push({ sha256, bytes });
    }
    return chunks;
  };

  // a batch of one that falls back to the single route hands it the chunks it
  // already checked, put and read; taken once, and cleared when the batch ends
  const preparedCarried = new Map<string, CommitChunk[]>();

  const carriedFailures = new Map<
    string,
    { count: number; error: unknown }
  >();
  const exhaustedFailure = (commit: Commit): { error: unknown } | undefined => {
    const failures = carriedFailures.get(commit.txnId);
    return failures !== undefined && failures.count >= CARRIED_SEND_ATTEMPTS
      ? { error: failures.error }
      : undefined;
  };
  const noteCarriedFailure = (
    commit: Commit,
    carriedCount: number,
    error: unknown,
  ): void => {
    // only serve failing to store, never a refusal or one that clears on its own
    if (
      carriedCount === 0 || !(error instanceof ServeUpstreamError) ||
      error.status < 500 || error instanceof ServeCommitMayLandError
    ) {
      return;
    }
    const count = (carriedFailures.get(commit.txnId)?.count ?? 0) + 1;
    carriedFailures.set(commit.txnId, { count, error });
  };

  /**
   * each missing chunk is sized before it is read: carried in the request while
   * it fits the byte budget, otherwise put ahead from its cached file, read
   * only as it is sent; one not in the cache's files is read whole as before
   */
  const inlineOrPut = async (
    commit: Commit,
    missing: readonly string[],
    budgetBytes: number,
    signal: AbortSignal,
  ): Promise<{ inline: CommitChunk[]; bytes: number }> => {
    const inline: CommitChunk[] = [];
    let bytes = 0;
    const inFlight = new Set<Promise<void>>();
    let failed: { error: unknown } | undefined;
    const fits = (size: number) =>
      inline.length < MAX_CARRIED_CHUNKS && bytes + size <= budgetBytes;
    const putAhead = async (send: () => Promise<unknown>) => {
      while (inFlight.size >= PUT_AHEAD_CONCURRENCY) {
        await Promise.race(inFlight);
      }
      const put: Promise<void> = send().then(
        () => {},
        (error: unknown) => {
          failed ??= { error };
        },
      ).finally(() => {
        inFlight.delete(put);
      });
      inFlight.add(put);
    };
    try {
      for (const sha256 of missing) {
        if (failed !== undefined) break;
        const file = await chunkCache.openChunk?.(
          storageNamespaceOf(commit.namespace),
          sha256,
          signal,
        ) ?? null;
        if (file === null) {
          const [chunk] = await chunksOf(commit, [sha256]);
          if (fits(chunk.bytes.byteLength)) {
            inline.push(chunk);
            bytes += chunk.bytes.byteLength;
            continue;
          }
          await putAhead(() =>
            client.putChunk(
              chunk.sha256,
              chunk.bytes,
              signal,
              commit.partition,
            )
          );
          continue;
        }
        let owned = true;
        try {
          if (fits(file.size)) {
            const chunk = { sha256, bytes: await file.read() };
            inline.push(chunk);
            bytes += chunk.bytes.byteLength;
            continue;
          }
          const putFile = client.putChunkFile?.bind(client);
          owned = false;
          await putAhead(async () => {
            try {
              return putFile !== undefined
                ? await putFile(sha256, file, signal, commit.partition)
                : await client.putChunk(
                  sha256,
                  await file.read(),
                  signal,
                  commit.partition,
                );
            } finally {
              file.close();
            }
          });
        } finally {
          if (owned) file.close();
        }
      }
    } finally {
      // a failed cache read must not leave uploads running past this call
      await Promise.allSettled(inFlight);
    }
    if (failed !== undefined) {
      noteCarriedFailure(commit, 1, failed.error);
      throw failed.error;
    }
    return { inline, bytes };
  };

  const carried = async (
    commit: Commit,
    hashes: readonly string[],
  ): Promise<CommitChunk[]> => {
    const signal = options.signal();
    const held = hashes.length === 0
      ? new Set<string>()
      : await client.hasChunks(hashes, signal);
    const missing = hashes.filter((hash) => !held.has(hash));
    return (await inlineOrPut(
      commit,
      missing,
      MAX_INLINE_CARRIED_BYTES,
      signal,
    )).inline;
  };

  const leaseOf = options.leaseOf ?? (() => undefined);

  /** the send may have run at serve, or at the leader a follower forwarded to */
  const mayHaveRun = (error: unknown): boolean =>
    (error instanceof ServeUnreachableError && error.sent === "maybe") ||
    (error instanceof ServeNotLeaderError && error.inFlight) ||
    // only once its re-sends are spent: the ones before it are not thrown
    error instanceof ServeCommitMayLandError;

  const noteMayHaveRun = (commit: Commit, error: unknown): void => {
    noteRan(commit.txnId);
    noteCommandMayHaveLanded(commit.partition, intentKindsOfOps(commit.ops));
    if (error instanceof ServeNotLeaderError) stopSends(error);
  };

  const noteMayLandAnswered = (commit: Commit): void => {
    mayLandAnswered.add(commit.txnId);
    noteRan(commit.txnId);
  };

  /**
   * a later failure of a send serve answered may-land leaves its outcome
   * unknown, unless serve refused it after looking its txnId up, which a
   * commit it holds is answered before; access is judged before that lookup
   */
  const settleMayLand = (commit: Commit, error: unknown): void => {
    if (!mayLandAnswered.delete(commit.txnId)) return;
    if (error instanceof ServeCommitMayLandError) return;
    if (
      error instanceof CommitRejectedError ||
      (error instanceof ServeCommitRefusedError &&
        error.reason !== "forbidden")
    ) {
      mayHaveRunTxns.delete(commit.txnId);
      return;
    }
    mayLandTxns.add(commit.txnId);
    noteCommandMayHaveLanded(commit.partition, intentKindsOfOps(commit.ops));
  };

  const stopSends = (error: unknown): void => {
    sendsStopped ??= { cause: error };
    latchServeUnreachable(client.baseUrl, error);
  };

  const refuseStopped = (): void => {
    if (sendsStopped !== undefined) {
      throw new ServeUnreachableError(
        client.baseUrl,
        "never",
        sendsStopped.cause,
      );
    }
  };

  const rideOutNow = options.takeoverRideOut?.now ?? (() => performance.now());
  const rideOutBudgetMs = (): number =>
    options.takeoverRideOut?.budgetMs ?? rideOutState().budgetMsForTesting ??
      SERVE_TAKEOVER_RIDE_OUT_MS;
  const leaseLeftMs = (): number => options.leaseLeftMs?.() ?? Infinity;
  const refusedLeftMs = (refusedForMs: number): number =>
    Math.min(
      SERVE_UNREACHABLE_RIDE_OUT_MS - refusedForMs,
      leaseLeftMs() - LEASE_LAPSE_MARGIN_MS,
    );
  // sends that gave up and are about to latch serve unreachable
  let latching = 0;
  /**
   * a failure that a send may still ride out: a takeover's, or a refused
   * connection once serve has answered the command
   */
  const mayRideOut = (error: unknown, signal: AbortSignal): boolean =>
    rideOutBudgetMs() > 0 && !signal.aborted &&
    sendsStopped === undefined && !serveUnreachableLatched(client.baseUrl) &&
    (ridesTakeover(error) ||
      (neverConnected(error) && latching === 0 &&
        serveAnsweredCommand(client.baseUrl) && refusedLeftMs(0) > 0));
  const rideOutDelay = options.takeoverRideOut?.delay ?? abortableWait;

  // tries in flight that follow a refused connection
  const retriesInFlight = new Set<Promise<void>>();
  const trackRetry = async <T>(send: () => Promise<T>): Promise<T> => {
    const settled = Promise.withResolvers<void>();
    retriesInFlight.add(settled.promise);
    try {
      return await send();
    } finally {
      retriesInFlight.delete(settled.promise);
      settled.resolve();
    }
  };

  /**
   * the latch aborts requests still connecting, which then count as maybe sent,
   * so a send that gives up lets the other tries in flight be refused first
   */
  const latchUnreachable = async (
    error: ServeUnreachableError,
  ): Promise<void> => {
    if (
      neverConnected(error) && retriesInFlight.size > 0 &&
      !serveUnreachableLatched(client.baseUrl)
    ) {
      const holdMs = Math.max(
        0,
        Math.min(LATCH_HOLD_MS, leaseLeftMs() - LATCH_HOLD_LAPSE_MARGIN_MS),
      );
      const held = new AbortController();
      latching++;
      try {
        await Promise.race([
          Promise.all(retriesInFlight),
          rideOutDelay(holdMs, held.signal).catch(() => {}),
        ]);
      } finally {
        latching--;
        held.abort();
      }
    }
    latchServeUnreachable(client.baseUrl, error);
  };

  /**
   * one send's ride-out: each failure it may ride out waits, then the same
   * envelope goes again, until the budget runs out, the command is cancelled,
   * or another send of the command found serve unreachable
   */
  const rideOut = (signal: AbortSignal) => {
    let startedAt: number | undefined;
    // the first refused connection since serve last answered this send
    let refusedSince: number | undefined;
    let wait = FIRST_RIDE_OUT_WAIT_MS;
    let mayHaveRunBefore: { readonly error: unknown } | undefined;
    let told = false;
    return {
      /** a send of this ride-out may have run, though the last did not */
      mayHaveRunBefore: (last: unknown): unknown =>
        mayHaveRunBefore !== undefined && !mayHaveRun(last)
          ? mayHaveRunBefore.error
          : undefined,
      answered(): void {
        refusedSince = undefined;
      },
      send: <T>(send: () => Promise<T>): Promise<T> =>
        refusedSince === undefined ? send() : trackRetry(send),
      async again(error: unknown): Promise<boolean> {
        if (!mayRideOut(error, signal)) return false;
        const now = rideOutNow();
        startedAt ??= now;
        const waited = now - startedAt;
        let left = rideOutBudgetMs() - waited;
        const refused = neverConnected(error);
        if (refused) {
          refusedSince ??= now;
          left = Math.min(left, refusedLeftMs(now - refusedSince));
        } else {
          refusedSince = undefined;
        }
        if (left <= 0) return false;
        if (!told && waited >= RIDE_OUT_NOTICE_MS) {
          told = true;
          logger
            .warn`Serve has not taken this command's change for ${
            Math.round(waited / 1000)
          }s (${
            refused
              ? error.reasonWithoutOutcome
              : error instanceof Error
              ? error.message
              : String(error)
          }); sending it again for up to ${Math.round(left / 1000)}s more`;
        }
        if (mayHaveRun(error)) mayHaveRunBefore ??= { error };
        try {
          await rideOutDelay(
            Math.min(refused ? REFUSED_CONNECTION_WAIT_MS : wait, left),
            signal,
          );
        } catch {
          return false;
        }
        if (refused) return latching === 0;
        wait = Math.min(wait * 2, MAX_RIDE_OUT_WAIT_MS);
        return true;
      },
    };
  };

  const forward = (
    commit: Commit,
    leaseId: string | undefined,
  ): Promise<CommitStoreAppendResult> =>
    withSpan(
      "swamp.datastore.v3.serve.forward",
      {},
      async () => {
        try {
          return await forwardIn(commit, leaseId);
        } catch (error) {
          if (error instanceof ServeUnreachableError) {
            await latchUnreachable(error);
          }
          if (mayHaveRun(error)) noteMayHaveRun(commit, error);
          settleMayLand(commit, error);
          throw error;
        }
      },
    );

  const envelopeOf = (commit: Commit, leaseId: string | undefined) => {
    const json = commit.toJSON() as { readonly ops: readonly unknown[] };
    // serve stamps the principal, writer and fence, so the envelope names none;
    // a commit under a fenced lease names only the lease id and serve stamps
    // the fence from its own record
    return {
      expectedSeq: commit.seq - 1,
      txnId: commit.txnId,
      ...(leaseId === undefined ? {} : { lease: leaseId }),
      ops: json.ops,
    };
  };

  /** what a refused or failed send means for the copy, then the error to throw */
  const refusedWith = async (
    commit: Commit,
    error: unknown,
    signal: AbortSignal,
  ): Promise<unknown> => {
    if (error instanceof ServeStaleSeqError) {
      catchUp.recordServeHead(commit.namespace, commit.partition, error.seq);
      try {
        await catchUp.catchUpPartition(
          commit.namespace,
          commit.partition,
          signal,
        );
      } catch (caught) {
        // serve refused the commit, so it never landed: a recovery must not
        // ask the serve that refused it
        if (
          caught instanceof ServeUpstreamDivergedError ||
          caught instanceof ServePartitionUnreadableError
        ) {
          noteNeverSent(commit.txnId);
        }
        return caught;
      }
      return new CommitRejectedError(
        "seq-gap",
        `Serve's partition ${commit.partition} is at seq ${error.seq}, ` +
          `past the ${commit.seq - 1} this commit was built on`,
      );
    }
    // a refusal is serve's whole answer: reading the partition back would add
    // nothing, and a caller who may write it may not be able to read it
    if (
      error instanceof CommitRejectedError ||
      error instanceof ServeCommitRefusedError ||
      (error instanceof ServeUnreachableError && error.sent === "never")
    ) {
      noteNeverSent(commit.txnId);
    }
    // refused before serve took it; one a follower forwarded before losing the
    // leader says inFlight, and may have run
    if (error instanceof ServeNotLeaderError && !error.inFlight) {
      noteNeverSent(commit.txnId);
    }
    return error;
  };

  /** brings the landed commit into the copy as serve stamped it */
  const landedWith = async (
    commit: Commit,
    leaseId: string | undefined,
    reply: CommitReply,
    signal: AbortSignal,
  ): Promise<CommitStoreAppendResult> => {
    neverSent.delete(commit.txnId);
    mayHaveRunTxns.delete(commit.txnId);
    mayLandAnswered.delete(commit.txnId);
    mayLandTxns.delete(commit.txnId);
    carriedFailures.delete(commit.txnId);
    catchUp.recordLanded?.(commit.namespace, commit.partition, commit.txnId);
    if (leaseId !== undefined && options.onLeasedCommit !== undefined) {
      // a versioned removal raises the high-water mark as a recorded version does
      const landed = commit.ops.flatMap((op) =>
        op.kind === "data-version"
          ? [{ name: op.metadata.name, version: op.metadata.version }]
          : op.kind === "tombstone" &&
              (op.intent.kind === "data.delete" ||
                op.intent.kind === "data.gc") &&
              op.intent.version !== undefined
          ? [{ name: op.intent.name, version: op.intent.version }]
          : []
      );
      await options.onLeasedCommit(commit.partition, leaseId, landed);
    }
    // The copy stores serve's commit as serve stamped it: from the reply when
    // it can, read back otherwise. A failure here leaves the copy behind; the
    // next catch-up brings it.
    try {
      const applied = reply.commit !== undefined &&
        catchUp.applyStamped !== undefined &&
        await catchUp.applyStamped(
          commit.namespace,
          commit.partition,
          reply.commit,
          reply.parentTxnId,
        );
      if (!applied) {
        await catchUp.catchUpPartition(
          commit.namespace,
          commit.partition,
          signal,
        );
      }
    } catch (error) {
      // the commit is in serve's log either way, so it is not failed; a serve
      // that does not hold the copy's head is warned about now, and the next
      // command refuses it
      if (error instanceof ServeUpstreamDivergedError) {
        logger
          .warn`This change was saved to serve, but serve no longer holds the commits this checkout's copy follows: ${error.message}`;
      }
      catchUp.recordServeHead(commit.namespace, commit.partition, reply.seq);
    }
    return reply.duplicate
      ? { kind: "duplicate", seq: reply.seq }
      : { kind: "appended", seq: reply.seq };
  };

  const forwardIn = async (
    commit: Commit,
    leaseId: string | undefined,
  ): Promise<CommitStoreAppendResult> => {
    // taken first, so no path below leaves it for a later send
    const prepared = preparedCarried.get(commit.txnId);
    preparedCarried.delete(commit.txnId);
    const exhausted = exhaustedFailure(commit);
    if (exhausted !== undefined) throw exhausted.error;
    try {
      refuseStopped();
    } catch (error) {
      throw await refusedWith(commit, error, options.signal());
    }
    const signal = options.signal();
    const envelope = envelopeOf(commit, leaseId);
    const refs = [...new Set(commit.chunkRefs())];
    const ride = rideOut(signal);
    let chunks: CommitChunk[] = [];
    // a re-send asks serve again which chunks it lacks: it may hold them now
    const carry = async (first: boolean): Promise<void> => {
      chunks = [];
      chunks = first && prepared !== undefined ? prepared : await withSpan(
        "swamp.datastore.v3.serve.carry_chunks",
        {},
        () => carried(commit, refs),
      );
    };
    const post = async (): Promise<CommitReply> => {
      try {
        return await client.postCommit(
          commit.partition,
          envelope,
          chunks,
          signal,
        );
      } catch (error) {
        // A chunk serve held when asked was collected before the commit:
        // send the named ones once more.
        if (!(error instanceof ServeChunksMissingError)) throw error;
        const named = new Set(error.missing);
        // inlineOrPut counts a failed upload itself; the caller's count must not see the first send's chunks
        chunks = [];
        chunks = (await inlineOrPut(
          commit,
          refs.filter((hash) => named.has(hash)),
          MAX_INLINE_CARRIED_BYTES,
          signal,
        )).inline;
        return await client.postCommit(
          commit.partition,
          envelope,
          chunks,
          signal,
        );
      }
    };
    const postMayLand = async (): Promise<CommitReply> => {
      // serve answers a landed txnId with its seq once confirmed, never
      // appending it twice, so a may-land is asked again before it fails
      for (let resends = MAY_LAND_RESENDS;; resends--) {
        try {
          return await post();
        } catch (error) {
          if (!(error instanceof ServeCommitMayLandError)) throw error;
          noteMayLandAnswered(commit);
          if (resends > 0) continue;
          mayLandTxns.add(commit.txnId);
          throw error;
        }
      }
    };
    const failedWith = async (error: unknown): Promise<unknown> => {
      // noted first: a commit that may have run is never counted never sent
      const ranBefore = ride.mayHaveRunBefore(error);
      if (ranBefore !== undefined) noteMayHaveRun(commit, ranBefore);
      return await refusedWith(commit, error, signal);
    };
    let reply: CommitReply;
    for (let first = true;; first = false) {
      try {
        await ride.send(() => carry(first));
        if (refs.length > 0) ride.answered();
      } catch (error) {
        if (await ride.again(error)) continue;
        throw await failedWith(error);
      }
      try {
        reply = await ride.send(postMayLand);
        break;
      } catch (error) {
        if (await ride.again(error)) continue;
        noteCarriedFailure(commit, chunks.length, error);
        throw await failedWith(error);
      }
    }
    return await landedWith(commit, leaseId, reply, signal);
  };

  /**
   * the lease the commit is sent under, and how a refusal of an unconfirmed one
   * is handled, as `append` does for a commit sent alone
   */
  const underLease = async (
    commit: Commit,
    lease: HeldServeLease | undefined,
    send: () => Promise<CommitStoreAppendResult>,
  ): Promise<CommitStoreAppendResult> => {
    try {
      return await send();
    } catch (error) {
      // An unconfirmed lease may have ended with a restarted serve, which
      // refused before writing, so resend under no lease. A confirmed lease
      // is kept.
      if (
        lease?.unconfirmed !== true ||
        !(error instanceof CommitRejectedError) ||
        error.reason !== "lease-lost"
      ) {
        throw error;
      }
      options.dropUnconfirmedLease?.(commit.partition, lease.leaseId);
      return await forward(commit, undefined);
    }
  };

  /** one carried-chunk check for every commit of a batch */
  const carriedTogether = async (
    commits: readonly Commit[],
    signal: AbortSignal,
  ): Promise<CommitChunk[][]> => {
    const refsOf = commits.map((commit) => [...new Set(commit.chunkRefs())]);
    const all = [...new Set(refsOf.flat())];
    const held = all.length === 0
      ? new Set<string>()
      : await client.hasChunks(all, signal);
    const framed: CommitChunk[][] = [];
    // one budget for the whole batch, so it never loads more than it sends
    let left = MAX_INLINE_CARRIED_BYTES;
    for (const [index, commit] of commits.entries()) {
      const missing = refsOf[index].filter((hash) => !held.has(hash));
      const { inline, bytes } = await inlineOrPut(
        commit,
        missing,
        left,
        signal,
      );
      left -= bytes;
      framed.push(inline);
    }
    return framed;
  };

  interface Waiting {
    readonly commit: Commit;
    readonly lease: HeldServeLease | undefined;
    readonly resolve: (result: CommitStoreAppendResult) => void;
    readonly reject: (error: unknown) => void;
  }

  /** in order, each alone; a commit after one that did not land is not tried */
  const sendAlone = async (waiting: readonly Waiting[]): Promise<void> => {
    let stopped = false;
    for (const entry of waiting) {
      if (stopped) {
        noteNeverSent(entry.commit.txnId);
        entry.reject(
          new CommitNotTriedError(entry.commit.partition.toString()),
        );
        continue;
      }
      try {
        entry.resolve(
          await underLease(
            entry.commit,
            entry.lease,
            () => forward(entry.commit, entry.lease?.leaseId),
          ),
        );
      } catch (error) {
        stopped = true;
        entry.reject(error);
      }
    }
  };

  const sendBatch = async (
    waiting: readonly Waiting[],
    release: string | undefined,
  ): Promise<void> => {
    try {
      await sendBatchIn(waiting, release);
    } finally {
      for (const entry of waiting) preparedCarried.delete(entry.commit.txnId);
    }
  };

  const sendBatchIn = async (
    waiting: readonly Waiting[],
    release: string | undefined,
  ): Promise<void> => {
    if (waiting.length === 0) return;
    // one commit and nothing to end goes on the single route, as does one
    // that has used up its uploads: alone, it fails without sending
    if (
      sendsStopped !== undefined ||
      (waiting.length === 1 && release === undefined) ||
      waiting.some((entry) => exhaustedFailure(entry.commit) !== undefined)
    ) {
      await sendAlone(waiting);
      return;
    }
    const signal = options.signal();
    let batch: CommitBatchReply | undefined;
    let sentChunks: CommitChunk[][] = [];
    let quieted: string | undefined;
    try {
      batch = await withSpan(
        "swamp.datastore.v3.serve.forward_batch",
        { "swamp.datastore.v3.commits": waiting.length },
        async () => {
          const chunks = await carriedTogether(
            waiting.map((entry) => entry.commit),
            signal,
          );
          sentChunks = chunks;
          const carriedBytes = chunks.flat().reduce(
            (total, chunk) => total + chunk.bytes.byteLength,
            0,
          );
          // the hold renews through every upload: it is quieted only for a
          // small request, just before it goes, since serve may end the lease
          if (
            release !== undefined &&
            carriedBytes <= MAX_RELEASE_CARRIED_BYTES &&
            await quietServeLeaseForRelease(release)
          ) {
            quieted = release;
          }
          if (waiting.length === 1 && quieted === undefined) {
            preparedCarried.set(waiting[0].commit.txnId, chunks[0]);
            return undefined;
          }
          const commits: BatchedCommit[] = waiting.map((entry, index) => ({
            partition: entry.commit.partition,
            envelope: envelopeOf(entry.commit, entry.lease?.leaseId),
            chunks: chunks[index],
          }));
          return await client.postCommits!(commits, quieted, signal);
        },
      );
    } catch (error) {
      // a release that may have reached serve is not renewed again
      const mayHaveEnded = mayHaveRun(error);
      if (quieted !== undefined) {
        if (mayHaveEnded) settleServeLeaseUnreleased(quieted);
        else resumeServeLease(quieted);
      }
      // a follower older than its leader has no batch route
      if (
        error instanceof ServeUpstreamError &&
        (error.status === 404 || error.status === 405)
      ) {
        await sendAlone(waiting);
        return;
      }
      // each goes alone under its own txnId, riding the takeover out
      if (mayRideOut(error, signal)) {
        if (mayHaveEnded) {
          for (const entry of waiting) noteRan(entry.commit.txnId);
        }
        await sendAlone(waiting);
        return;
      }
      if (error instanceof ServeUnreachableError) {
        await latchUnreachable(error);
      }
      for (const [index, entry] of waiting.entries()) {
        noteCarriedFailure(
          entry.commit,
          sentChunks[index]?.length ?? 0,
          error,
        );
        if (mayHaveEnded) noteMayHaveRun(entry.commit, error);
        entry.reject(await refusedWith(entry.commit, error, signal));
      }
      return;
    }
    if (quieted !== undefined) {
      if (batch?.released === true) noteServeLeaseReleased(quieted);
      else resumeServeLease(quieted);
    }
    if (batch === undefined) {
      await sendAlone(waiting);
      return;
    }
    // distinct partitions land together, so the copy's store shares
    // transactions; one partition's commits land in order
    const outcomes = batch.outcomes;
    // a commit refused the way a takeover refuses goes alone, with every one
    // after it the batch did not try, in order
    const takeoverAt = outcomes.findIndex((outcome) =>
      outcome.kind === "refused" && mayRideOut(outcome.error, signal)
    );
    const landedByPartition = new Map<string, number[]>();
    for (const [index, entry] of waiting.entries()) {
      if (outcomes[index].kind !== "landed") continue;
      const key = entry.commit.partition.toString();
      landedByPartition.set(key, [
        ...(landedByPartition.get(key) ?? []),
        index,
      ]);
    }
    await Promise.all(
      [...landedByPartition.values()].map(async (indexes) => {
        for (const index of indexes) {
          const entry = waiting[index];
          const outcome = outcomes[index];
          if (outcome.kind !== "landed") continue;
          try {
            entry.resolve(
              await landedWith(
                entry.commit,
                entry.lease?.leaseId,
                outcome.reply,
                signal,
              ),
            );
          } catch (error) {
            entry.reject(error);
          }
        }
      }),
    );
    if (takeoverAt !== -1) {
      const refused = outcomes[takeoverAt];
      if (refused.kind === "refused" && mayHaveRun(refused.error)) {
        noteRan(waiting[takeoverAt].commit.txnId);
      }
      await sendAlone(
        waiting.slice(takeoverAt).filter((_, offset) =>
          outcomes[takeoverAt + offset].kind !== "landed"
        ),
      );
    }
    for (const [index, entry] of waiting.entries()) {
      if (takeoverAt !== -1 && index >= takeoverAt) continue;
      const outcome = outcomes[index];
      try {
        if (outcome.kind === "landed") {
          continue;
        } else if (outcome.kind === "not-tried") {
          noteNeverSent(entry.commit.txnId);
          entry.reject(
            new CommitNotTriedError(entry.commit.partition.toString()),
          );
        } else if (
          outcome.error instanceof ServeChunksMissingError ||
          outcome.error instanceof ServeCommitMayLandError
        ) {
          // as the single route resends them: alone, once
          if (outcome.error instanceof ServeCommitMayLandError) {
            noteMayLandAnswered(entry.commit);
          }
          entry.resolve(
            await underLease(
              entry.commit,
              entry.lease,
              () => forward(entry.commit, entry.lease?.leaseId),
            ),
          );
        } else {
          const error = outcome.error;
          noteCarriedFailure(
            entry.commit,
            sentChunks[index]?.length ?? 0,
            error,
          );
          entry.resolve(
            await underLease(entry.commit, entry.lease, async () => {
              throw await refusedWith(entry.commit, error, signal);
            }),
          );
        }
      } catch (error) {
        entry.reject(error);
      }
    }
  };

  // One batch at a time: each of its commits holds its partition's lock until
  // the batch is sent, so two filling at once could each wait on the other.
  let batchGate: Promise<void> = Promise.resolve();

  const beginBatch = async (
    slots: number,
    batchOptions?: { readonly release?: string },
  ): Promise<SinkBatch | undefined> => {
    if (
      slots < 1 || slots > MAX_BATCH_COMMITS ||
      client.postCommits === undefined ||
      client.takesCommitBatches?.() !== true ||
      options.offline?.() !== undefined ||
      (slots === 1 && batchOptions?.release === undefined)
    ) {
      return undefined;
    }
    const previous = batchGate;
    let open!: () => void;
    batchGate = new Promise<void>((resolve) => open = resolve);
    await previous;
    const entries: (Waiting | "skipped" | undefined)[] = new Array(slots);
    let settled = 0;
    const settle = async () => {
      if (++settled < slots) return;
      try {
        await sendBatch(
          entries.filter((entry): entry is Waiting =>
            entry !== undefined && entry !== "skipped"
          ),
          batchOptions?.release,
        );
      } finally {
        open();
      }
    };
    return {
      async append(slot, commit) {
        // offline, a commit is only queued, never sent: alone
        if (options.offline?.() !== undefined) {
          entries[slot] = "skipped";
          await settle();
          return await upstream.append(commit);
        }
        const result = new Promise<CommitStoreAppendResult>(
          (resolve, reject) => {
            entries[slot] = {
              commit,
              lease: leaseOf(commit.partition),
              resolve,
              reject,
            };
          },
        );
        await settle();
        return await result;
      },
      async skip(slot) {
        entries[slot] = "skipped";
        await settle();
      },
    };
  };

  const head = async (namespace: string, partition: PartitionKey) => {
    const local = await commitStore.head(namespace, partition);
    return {
      seq: await catchUp.headOf(namespace, partition),
      highestFence: local.highestFence,
    };
  };

  const upstream: ServeUpstreamCommitStore = {
    head,
    headIdentity: async (namespace, partition) => {
      const local = await commitStore.headIdentity(namespace, partition);
      const seq = await catchUp.headOf(namespace, partition);
      return seq > local.seq ? { seq, txnId: undefined } : local;
    },
    // a fenced lease's floor holds versions from commits the caller cannot
    // read, and versions queued offline are not in the copy; allocating above
    // both keeps offline commands from sharing a version
    dataHighWater: async (namespace, partition, name) => {
      const copy = await commitStore.dataHighWater(namespace, partition, name);
      const floor = leaseOf(partition)?.floor.find((marks) =>
        marks.name === name
      );
      const queued = await options.outbox.queuedDataHighWater(
        namespace,
        partition.toString(),
        name,
      );
      return Math.max(copy, floor?.highWater ?? 0, queued);
    },
    // one this checkout counts as landed is never dropped by a repair
    landedSeq: async (namespace, partition, txnId) => {
      const landed = (seq: number | undefined) => {
        if (seq !== undefined) {
          catchUp.recordLanded?.(namespace, partition, txnId);
        }
        return seq;
      };
      const local = await commitStore.landedSeq(namespace, partition, txnId);
      if (local !== undefined) return landed(local);
      if (neverSent.delete(txnId)) return local;
      // offline, nothing was sent, so serve cannot hold it
      if (options.offline?.() !== undefined) return local;
      // It may have landed at serve after the reply was lost: read the
      // partition. A failure is the caller's: the commit may land later.
      await catchUp.catchUpPartition(namespace, partition, options.signal());
      return landed(
        await commitStore.landedSeq(namespace, partition, txnId),
      );
    },
    append: async (commit) => {
      // offline for the rest of the command: never sent, only queued, and only
      // where the offline rules allow
      const offline = options.offline?.();
      if (offline !== undefined) {
        const verdict = await offline.queues(commit.partition);
        if (verdict !== true) throw verdict;
        offline.noteQueued(commit.txnId);
        throw new CommitQueuedOfflineError(commit.partition);
      }
      const lease = leaseOf(commit.partition);
      return await underLease(
        commit,
        lease,
        () => forward(commit, lease?.leaseId),
      );
    },
    appendUnderLease: forward,
    provenNeverRan: (txnId) => neverSent.has(txnId),
    async appendBatchUnderLease(sends) {
      if (
        sends.length < 1 || sends.length > MAX_BATCH_COMMITS ||
        client.postCommits === undefined ||
        client.takesCommitBatches?.() !== true ||
        options.offline?.() !== undefined
      ) {
        return undefined;
      }
      const previous = batchGate;
      let open!: () => void;
      batchGate = new Promise<void>((resolve) => open = resolve);
      await previous;
      try {
        const settled = sends.map(() =>
          Promise.withResolvers<CommitStoreAppendResult>()
        );
        // held before any is settled, so a refusal is never left unhandled
        const outcomes = Promise.allSettled(settled.map((one) => one.promise));
        await sendBatch(
          sends.map(({ commit, leaseId }, index) => ({
            commit,
            // named only, as appendUnderLease names it: never sent again under none
            lease: leaseId === undefined
              ? undefined
              : { leaseId, fence: 0, floor: [] },
            resolve: settled[index].resolve,
            reject: settled[index].reject,
          })),
          undefined,
        );
        return await outcomes;
      } finally {
        open();
      }
    },
  };
  const sink = createOutboxCommitSink({
    commitStore: upstream,
    outbox: options.outbox,
    ...(options.sweepBatch !== undefined
      ? { sweepBatch: options.sweepBatch }
      : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });
  return {
    ...sink,
    outbox: sink.outbox === undefined ? undefined : {
      ...sink.outbox,
      // the unit's own question, after its send failed: one that may have run
      // and is not seen landed may still be at serve
      ...(sink.outbox.landedSeq === undefined ? {} : {
        landedSeq: async (namespace, partition, txnId) => {
          if (mayLandTxns.has(txnId)) {
            throw new CommitOutcomeUnknownError(partition.toString());
          }
          const seq = await sink.outbox!.landedSeq!(
            namespace,
            partition,
            txnId,
          );
          if (seq === undefined && mayHaveRunTxns.has(txnId)) {
            throw new CommitOutcomeUnknownError(partition.toString());
          }
          return seq;
        },
      }),
      // the entry records the lease it was built under, which its recovery
      // names
      prepare: (preparation) => {
        const lease = leaseOf(preparation.commit.partition);
        return sink.outbox!.prepare(
          lease === undefined ? preparation : {
            ...preparation,
            lease: { leaseId: lease.leaseId, fence: lease.fence },
          },
        );
      },
    },
    seqGapAttempts: SERVE_SEQ_GAP_ATTEMPTS,
    beginBatch,
    batchLimit: MAX_BATCH_COMMITS,
    takesStepStarts: () => client.takesStepStarts?.() ?? false,
    queuesOffline: async (partition) => {
      const offline = options.offline?.();
      return offline !== undefined && await offline.queues(partition) === true;
    },
    upstream,
  };
}

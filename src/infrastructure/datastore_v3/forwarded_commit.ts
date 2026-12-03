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
 * a retry under the same txnId lands once: a landed txnId answers with its seq
 * when it is the same commit from the same caller, and is refused otherwise
 */

import {
  restoreNamespace,
  SOLO_NAMESPACE,
} from "../../domain/data/namespace.ts";
import type { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import {
  CommitsCompactedError,
  type CommitStore,
} from "../../domain/datastore_v3/commit_store.ts";
import type { LeaseOp, Op } from "../../domain/datastore_v3/op.ts";
import { CommitRejectedError } from "../../domain/datastore_v3/partition.ts";
import type { PartitionKey } from "../../domain/datastore_v3/partition_key.ts";
import { WriterFencedError } from "../../domain/datastore_v3/writer_lease.ts";
import { StaleSeqError } from "./commit_log_unit_of_work.ts";
import { recordLastChange } from "./record_last_change.ts";
import type { HeldPartitionLocks } from "./partition_locks.ts";

export { StaleSeqError };
import type { V3Datastore } from "./v3_datastore.ts";

export interface ForwardedCommitRequest {
  readonly partition: PartitionKey;
  readonly txnId: string;
  readonly expectedSeq: number;
  /**
   * The fence the client believes the writer holds, if it sent one: a
   * mismatch means serve's writer changed under it.
   */
  readonly fence?: number;
  readonly principal: string;
  readonly ops: readonly Op[];
  /**
   * built from serve's own lease record, never the client's; it lands after the
   * client's ops and a retry is compared without it
   */
  readonly lease?: LeaseOp;
  /** chunks this request stored itself, whose GC grace starts now: not refreshed */
  readonly stored?: ReadonlySet<string>;
}

export interface ForwardedCommitResult {
  readonly seq: number;
  readonly duplicate: boolean;
  /** the commit as it landed, stamped by serve */
  readonly commit: Commit;
}

export type ForwardedCommitTarget =
  & Pick<
    V3Datastore,
    "appendForwarded" | "chunkStore" | "namespace" | "writerFence"
  >
  & {
    readonly commitStore: Pick<CommitStore, "readPartition" | "head"> & {
      landedSeq(
        namespace: string,
        partition: PartitionKey,
        txnId: string,
      ): Promise<number | undefined>;
    };
  };

export class PreconditionConflictError extends Error {
  readonly code = "precondition_failed";
  constructor(
    readonly key: string,
    readonly seq: number,
    readonly changedBy: string | undefined,
    readonly changedAt: string | undefined,
  ) {
    super(
      `${key} was changed${changedBy === undefined ? "" : ` by ${changedBy}`}` +
        `${changedAt === undefined ? "" : ` at ${changedAt}`} since you read ` +
        `it (seq ${seq}): catch up, then apply your change again`,
    );
    this.name = "PreconditionConflictError";
  }
}

export class TxnIdReusedError extends Error {
  readonly code = "txn_id_reused";
  /** `seq`: where the txnId landed, which a client compares with compaction */
  constructor(readonly txnId: string, readonly seq?: number) {
    super(`Transaction ${txnId} already landed as a different commit`);
    this.name = "TxnIdReusedError";
  }
}

export class ChunksMissingError extends Error {
  readonly code = "chunk_missing";
  constructor(readonly missing: readonly string[]) {
    super(
      `The commit names ${missing.length} chunk(s) the server does not ` +
        `hold; upload them first`,
    );
    this.name = "ChunksMissingError";
  }
}

export async function commitForwarded(
  v3: ForwardedCommitTarget,
  request: ForwardedCommitRequest,
  signal: AbortSignal,
  held?: HeldPartitionLocks,
): Promise<ForwardedCommitResult> {
  const landed = await landedResult(v3, request);
  if (landed !== undefined) return landed;
  const fence = v3.writerFence();
  if (request.fence !== undefined && request.fence !== fence) {
    throw new WriterFencedError(request.fence, fence);
  }
  // Refreshing the chunks restarts their garbage-collection grace, so none
  // is swept between this check and the append.
  const missing = await missingChunks(
    v3.chunkStore,
    v3.namespace,
    request.ops,
    signal,
    request.stored,
  );
  if (missing.length > 0) throw new ChunksMissingError(missing);
  try {
    await v3.appendForwarded({
      partition: request.partition,
      txnId: request.txnId,
      expectedSeq: request.expectedSeq,
      principal: request.principal,
      ops: request.lease === undefined
        ? request.ops
        : [...request.ops, request.lease],
    }, held);
  } catch (error) {
    // Two attempts of one commit in flight: the second finds the head moved
    // by the first.
    if (error instanceof StaleSeqError) {
      const raced = await landedResult(v3, request);
      if (raced !== undefined) return raced;
    }
    if (
      error instanceof CommitRejectedError && error.reason === "expect-failed"
    ) {
      throw await preconditionConflict(v3, request.partition, error);
    }
    throw error;
  }
  const result = await landedResult(v3, request);
  if (result === undefined) {
    throw new Error(
      `Forwarded commit ${request.txnId} was appended but its seq cannot be read`,
    );
  }
  return { ...result, duplicate: false };
}

/**
 * serve asks before proof of possession, so a retry of a landed commit is
 * answered without naming its chunks again; refused when the landed commit is
 * another caller's or holds other ops
 */
export async function landedForwardedCommit(
  v3: ForwardedCommitTarget,
  request: ForwardedCommitRequest,
): Promise<ForwardedCommitResult | undefined> {
  return await landedResult(v3, request);
}

async function landedResult(
  v3: ForwardedCommitTarget,
  request: ForwardedCommitRequest,
): Promise<ForwardedCommitResult | undefined> {
  const seq = await v3.commitStore.landedSeq(
    v3.namespace,
    request.partition,
    request.txnId,
  );
  if (seq === undefined) return undefined;
  let commit: Commit | undefined;
  try {
    [commit] = (await v3.commitStore.readPartition(
      v3.namespace,
      request.partition,
      seq,
      1,
    )).map((change) => change.commit);
  } catch (error) {
    // Compacted away: its ops can no longer be compared, so the txnId
    // cannot be honoured as the same commit.
    if (error instanceof CommitsCompactedError) {
      throw new TxnIdReusedError(request.txnId, seq);
    }
    throw error;
  }
  // The lease op is serve's, stamped from the lease live when the commit
  // landed: a retry is the same commit whatever lease it names now. A
  // client never sends one (checkCommitBindings refuses it).
  const clientOps = commit?.ops.filter((op) => op.kind !== "lease") ?? [];
  if (
    commit === undefined || commit.txnId !== request.txnId ||
    commit.principal !== request.principal ||
    JSON.stringify(clientOps.map((op) => op.toJSON())) !==
      JSON.stringify(request.ops.map((op) => op.toJSON()))
  ) {
    throw new TxnIdReusedError(request.txnId, seq);
  }
  return { seq, duplicate: true, commit };
}

async function missingChunks(
  chunks: ChunkStore,
  namespace: string,
  ops: readonly Op[],
  signal: AbortSignal,
  stored: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const ns = namespace === "" ? SOLO_NAMESPACE : restoreNamespace(namespace);
  const missing = new Set<string>();
  for (const op of ops) {
    if (op.kind !== "put" || !("blob" in op.content)) continue;
    if (op.content.blob.chunkHashes().every((sha256) => stored.has(sha256))) {
      continue;
    }
    for (const sha256 of await chunks.refresh(ns, op.content.blob, signal)) {
      missing.add(sha256);
    }
  }
  return [...missing];
}

async function preconditionConflict(
  v3: ForwardedCommitTarget,
  partition: PartitionKey,
  error: CommitRejectedError,
): Promise<Error> {
  const key = error.key?.toString();
  if (key === undefined) return error;
  const last = await recordLastChange(
    v3.commitStore,
    v3.namespace,
    partition,
    key,
  );
  return new PreconditionConflictError(
    key,
    last.seq,
    last.changedBy,
    last.changedAt,
  );
}

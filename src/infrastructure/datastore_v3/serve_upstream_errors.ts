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
 * each serve refusal maps to the error a local commit would give, so a caller
 * handles both alike; serve's message is kept verbatim, and shared codes are
 * kept so the exit code matches a local run
 */

import {
  namespaceMismatchText,
  type NamespacePair,
} from "../../domain/datastore/serve_namespace.ts";
import { loginHintFor } from "../auth/workspace_sign_in_notes.ts";
import {
  COMMIT_MAY_LAND_CODE,
  type ReasonWithoutOutcome,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { CommitsCompactedError } from "../../domain/datastore_v3/commit_store.ts";
import {
  CommitRejectedError,
  type CommitRejection,
} from "../../domain/datastore_v3/partition.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import {
  V3_SERVE_UNREACHABLE_CODE,
} from "../../domain/datastore_v3/writer_lease.ts";
import { LEASE_LAPSED_CODE } from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  parseServeLeader,
  SERVE_FOLLOWER_BEHIND_CODE,
  SERVE_NOT_LEADER_CODE,
  ServeFollowerBehindError,
  ServeNotLeaderError,
} from "../../domain/datastore_v3/serve_leader.ts";

export { V3_SERVE_UNREACHABLE_CODE };

export type ServeRequestSent = "never" | "maybe";

/**
 * sent "never" means the connection was never made, so serve changed nothing;
 * "maybe" means it may have reached serve. Nothing goes around serve to the
 * datastore's storage, which is never reached another way
 */
export class ServeUnreachableError extends UserError
  implements ReasonWithoutOutcome {
  declare readonly code:
    | typeof V3_SERVE_UNREACHABLE_CODE
    | typeof LEASE_LAPSED_CODE;
  readonly reasonWithoutOutcome: string;

  constructor(
    readonly serveUrl: string,
    readonly sent: ServeRequestSent,
    cause: unknown,
    lapsed?: { readonly lease: string; readonly request: string },
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const kept = `The change is kept: the next command that ` +
      `writes in this checkout sends it again, and serve records it once ` +
      `whether or not it already landed.`;
    const outcome = lapsed !== undefined
      ? sent === "never"
        ? `This command's lease on ${lapsed.lease} at serve lapsed ` +
          `unrenewed, so ${lapsed.request} was not sent and the datastore ` +
          `was not changed.`
        : `This command's lease on ${lapsed.lease} at serve lapsed ` +
          `unrenewed while ${lapsed.request} was in flight, so serve may or ` +
          `may not have made the change. ${kept}`
      : sent === "never"
      ? `Swamp could not reach serve at ${serveUrl} (${reason}), so the ` +
        `datastore was not changed.`
      : `Swamp lost its connection to serve at ${serveUrl} (${reason}) ` +
        `after the request may have reached it, so serve may or may not ` +
        `have made the change. ${kept}`;
    const next = lapsed !== undefined
      ? ` A lease lapses when this command cannot renew it in time, which a ` +
        `slow or saturated link to serve can cause. Run the command again.`
      : ` This datastore is reached only through serve, so swamp ` +
        `never goes around serve to the datastore's storage. Run the ` +
        `command again once serve is reachable.`;
    super(
      `${outcome}${next}`,
      lapsed !== undefined ? LEASE_LAPSED_CODE : V3_SERVE_UNREACHABLE_CODE,
    );
    this.name = "ServeUnreachableError";
    this.cause = cause;
    this.reasonWithoutOutcome = lapsed !== undefined
      ? `this command's lease on ${lapsed.lease} at serve lapsed unrenewed`
      : sent === "never"
      ? `swamp could not reach serve at ${serveUrl} (${reason})`
      : `swamp lost its connection to serve at ${serveUrl} (${reason})`;
  }
}

/** why every request of the command stops once its lease lapsed unrenewed */
export class ServeLeaseLapsedLatch extends Error {
  constructor(readonly lockKey: string) {
    super(`the lease on ${lockKey} lapsed unrenewed`);
    this.name = "ServeLeaseLapsedLatch";
  }
}

/**
 * a request stopped by the command's own lapsed lease, not by serve: named so,
 * and kept a ServeUnreachableError so every write path handles it as before
 */
export class ServeLeaseLapsedRequestError extends ServeUnreachableError {
  readonly lapsedServeRequest = true;

  constructor(
    serveUrl: string,
    sent: ServeRequestSent,
    latch: ServeLeaseLapsedLatch,
    request: { readonly route: string; readonly bodyBytes: number },
  ) {
    super(serveUrl, sent, latch, {
      lease: latch.lockKey,
      request: request.bodyBytes > 0
        ? `an upload of ${
          formatRequestBytes(request.bodyBytes)
        } (${request.route})`
        : `a request (${request.route})`,
    });
    this.name = "ServeLeaseLapsedRequestError";
  }
}

function formatRequestBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * a read in a checkout whose first read of the datastore from serve never
 * finished, while serve does not answer: its copy holds nothing or only a part,
 * which would look like the whole datastore. Exits 75
 */
export class ServeNeverReadError extends UserError {
  declare readonly code: typeof V3_SERVE_UNREACHABLE_CODE;

  constructor(readonly serveUrl: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const unfinished = `this checkout has not finished its first read of ` +
      `this datastore from serve, so there is nothing complete to show`;
    super(
      cause instanceof Error && cause.name === "TimeoutError"
        ? `Serve at ${serveUrl} did not answer in time (${reason}), and ` +
          `${unfinished}. Serve may be busy or stopped. Run the command ` +
          `again: the read continues where it stopped.`
        : `Swamp could not reach serve at ${serveUrl} (${reason}), and ` +
          `${unfinished}. Run the command again once serve is reachable.`,
      V3_SERVE_UNREACHABLE_CODE,
    );
    this.name = "ServeNeverReadError";
    this.cause = cause;
  }
}

export const SERVE_UPSTREAM_DIVERGED_CODE = "serve_upstream_diverged";

export interface ServeDivergedCommit {
  readonly namespace: string;
  readonly partition: string;
  readonly seq: number;
  readonly txnId: string | undefined;
}

export type ServeDivergence =
  | {
    readonly kind: "other-log";
    readonly copyLogId: string;
    readonly serveLogId: string;
  }
  | { readonly kind: "behind"; readonly serveHead: number }
  | { readonly kind: "other-commit"; readonly serveTxnId: string };

/**
 * serve at the address does not serve the log the copy follows (another log id,
 * or a restore to an earlier point); the copy is never re-synced on its own, as
 * it may hold commits a restore needs
 */
export class ServeUpstreamDivergedError extends UserError {
  declare readonly code: typeof SERVE_UPSTREAM_DIVERGED_CODE;

  constructor(
    readonly serveUrl: string,
    readonly copyDir: string,
    readonly commit: ServeDivergedCommit | undefined,
    readonly divergence: ServeDivergence,
  ) {
    super(
      `Serve at ${serveUrl} is not serving the datastore this checkout's ` +
        `copy at ${copyDir} follows: ${divergenceOf(commit, divergence)}. ` +
        `The address may now reach another serve or datastore, or one ` +
        `restored from an earlier backup. Swamp does not re-sync the copy ` +
        `on its own, since it may hold commits serve lost. To start a ` +
        `fresh copy from this serve, move ${copyDir} aside; commits not ` +
        `yet sent to serve stay in the moved copy's outbox.`,
      SERVE_UPSTREAM_DIVERGED_CODE,
    );
    this.name = "ServeUpstreamDivergedError";
    markErrorPaths(this, [copyDir]);
  }
}

function divergenceOf(
  commit: ServeDivergedCommit | undefined,
  divergence: ServeDivergence,
): string {
  if (divergence.kind === "other-log" || commit === undefined) {
    return divergence.kind === "other-log"
      ? `the copy follows commit log ${divergence.copyLogId}, and serve ` +
        `answers with log ${divergence.serveLogId}`
      : "serve does not hold the commits the copy follows";
  }
  const at =
    `the copy has commit ${commit.seq} of partition ${commit.partition}`;
  return divergence.kind === "behind"
    ? `${at}, and serve's head for that partition is ${divergence.serveHead}`
    : `${at}, and serve holds another commit at that seq`;
}

export const SERVE_ACKNOWLEDGED_COMMIT_LOST_CODE =
  "serve_acknowledged_commit_lost";

export interface ServeLostCommit {
  readonly seq: number;
  readonly txnId: string;
  /** false for a commit from before this checkout kept acknowledgements */
  readonly acknowledged: boolean;
}

/**
 * serve's lineage lacks a commit it acknowledged to this checkout: repairing
 * the diverged copy would drop it, so the copy is kept as it is
 */
export class ServeAcknowledgedCommitLostError extends UserError {
  declare readonly code: typeof SERVE_ACKNOWLEDGED_COMMIT_LOST_CODE;

  constructor(
    readonly serveUrl: string,
    readonly copyDir: string,
    readonly partition: string,
    readonly lost: readonly ServeLostCommit[],
    readonly serveHead: number,
  ) {
    const named = lost.map((commit) => `seq ${commit.seq} (${commit.txnId})`)
      .join(", ");
    const unsure = lost.some((commit) => !commit.acknowledged)
      ? " Some may be commits this checkout landed before it kept a record " +
        "of what serve acknowledged to it."
      : "";
    super(
      `Serve at ${serveUrl} does not hold ${
        lost.length === 1 ? "a commit" : `${lost.length} commits`
      } of partition ${partition} that it acknowledged to this checkout: ` +
        `${named}; serve's head for that partition is ${serveHead}.` +
        `${unsure} Swamp does not repair this checkout's copy at ${copyDir}, ` +
        `since that would drop them. The serve that acknowledged them may ` +
        `have lost its lead before passing them on. Write the changes again ` +
        `if they are still wanted, then move ${copyDir} aside to start a ` +
        `fresh copy from this serve; commits not yet sent to serve stay in ` +
        `the moved copy's outbox.`,
      SERVE_ACKNOWLEDGED_COMMIT_LOST_CODE,
    );
    this.name = "ServeAcknowledgedCommitLostError";
    markErrorPaths(this, [copyDir]);
  }
}

export const SERVE_UPSTREAM_UPGRADE_REQUIRED_CODE =
  "serve_upstream_upgrade_required";

/**
 * a serve too old to send its log id: the checkout cannot tell whether it still
 * serves the log its copy follows, so the reply is not used
 */
export class ServeUpstreamUpgradeRequiredError extends UserError {
  declare readonly code: typeof SERVE_UPSTREAM_UPGRADE_REQUIRED_CODE;

  constructor(readonly serveUrl: string) {
    super(
      `Serve at ${serveUrl} did not say which commit log it serves, so ` +
        `this checkout cannot tell whether serve still holds the datastore ` +
        `its copy follows, and did not use the reply. Upgrade swamp on ` +
        `serve to a version that reports it (this one does), then run the ` +
        `command again.`,
      SERVE_UPSTREAM_UPGRADE_REQUIRED_CODE,
    );
    this.name = "ServeUpstreamUpgradeRequiredError";
  }
}

export class ServeUpstreamError extends UserError {
  declare readonly code: string;

  constructor(readonly status: number, code: string, message: string) {
    super(message, code);
    this.name = "ServeUpstreamError";
  }
}

/** this checkout's namespace is not the one serve has */
export class ServeNamespaceError extends ServeUpstreamError {
  constructor(serveUrl: string, pair: NamespacePair) {
    super(404, "not_found", namespaceMismatchText(serveUrl, pair));
    this.name = "ServeNamespaceError";
  }
}

/** serve answers alike for a partition that is not there and one withheld */
export class ServePartitionUnreadableError extends ServeUpstreamError {
  constructor(
    code: string,
    readonly partition: string,
    readonly serveMessage: string,
  ) {
    super(
      404,
      code,
      `This checkout cannot read partition ${partition} at serve: ${serveMessage}`,
    );
    this.name = "ServePartitionUnreadableError";
  }
}

export class ServeAuthFailedError extends ServeUpstreamError {
  constructor(readonly serveUrl: string, readonly serveMessage: string) {
    super(401, "unauthorized", loginHintFor(serveUrl));
    this.name = "ServeAuthFailedError";
  }
}

/** `landedSeq` absent from a serve that predates it */
export class ServeTxnIdReusedError extends ServeUpstreamError {
  constructor(message: string, readonly landedSeq?: number) {
    super(409, "txn_id_reused", message);
    this.name = "ServeTxnIdReusedError";
  }
}

export class ServeStaleSeqError extends ServeUpstreamError {
  declare readonly code: "stale_seq";

  constructor(
    readonly seq: number,
    message: string,
  ) {
    super(409, "stale_seq", message);
    this.name = "ServeStaleSeqError";
  }
}

/**
 * a record the commit expected changed since the caller read it: a
 * CommitRejectedError with reason expect-failed, carrying no code, as a local
 * refusal does, and serve's message verbatim
 */
export class ServePreconditionFailedError extends CommitRejectedError {
  readonly status = 409;

  constructor(
    readonly recordKey: string,
    readonly seq: number,
    readonly changedBy: string | undefined,
    readonly changedAt: string | undefined,
    message: string,
  ) {
    super("expect-failed", message, recordKeyOrUndefined(recordKey));
    this.name = "ServePreconditionFailedError";
  }
}

export class ServeCommitRejectedError extends CommitRejectedError {
  readonly status = 409;

  constructor(
    reason: CommitRejection,
    readonly code: string,
    message: string,
    key?: RecordKey,
  ) {
    super(reason, message, key);
    this.name = "ServeCommitRejectedError";
  }
}

export class ServeChunksMissingError extends ServeUpstreamError {
  declare readonly code: "chunk_missing";

  constructor(readonly missing: readonly string[], message: string) {
    super(409, "chunk_missing", message);
    this.name = "ServeChunksMissingError";
  }
}

export class ServeCommitRefusedError extends ServeUpstreamError {
  constructor(
    code: string,
    readonly reason: string | undefined,
    readonly opIndex: number | undefined,
    message: string,
  ) {
    super(403, code, message);
    this.name = "ServeCommitRefusedError";
  }
}

export class ServeCommitsCompactedError extends CommitsCompactedError {
  readonly status = 410;
  readonly code = "commits_compacted";

  constructor(point: number, message: string, compactedSeq?: number) {
    super(point, "", compactedSeq);
    this.message = message;
    this.name = "ServeCommitsCompactedError";
  }
}

/**
 * serve committed at `seq` but could not confirm it, so it may already be in
 * the datastore; COMMIT_MAY_LAND_CODE warns that running the command again
 * blindly could make it twice
 */
export class ServeCommitMayLandError extends ServeUpstreamError {
  declare readonly code: typeof COMMIT_MAY_LAND_CODE;

  constructor(
    readonly seq: number,
    readonly serveCode: string | undefined,
    serveMessage: string,
  ) {
    super(
      503,
      COMMIT_MAY_LAND_CODE,
      `Serve committed this change at seq ${seq} but could not confirm it ` +
        `(${serveMessage}), so it may already be in the v3 datastore. ` +
        `The next command that writes in this checkout reads it back from ` +
        `serve; check it there (\`swamp data versions\`, \`swamp workflow ` +
        `history\`) before running this command again.`,
    );
    this.name = "ServeCommitMayLandError";
  }
}

export class ServeRateLimitedError extends ServeUpstreamError {
  constructor(
    code: string,
    message: string,
    readonly retryAfterSeconds: number | undefined,
  ) {
    super(429, code, message);
    this.name = "ServeRateLimitedError";
  }
}

/**
 * a chunk a commit names is not in this checkout's chunk cache, so the commit
 * cannot be sent: the commit's own failure, never serve's; an offline flush
 * rejects the entry and keeps it
 */
export class ChunkNotCachedError extends Error {
  constructor(readonly sha256: string, partition: string) {
    super(
      `Chunk ${sha256} of a commit to ${partition} is not in this ` +
        `checkout's chunk cache`,
    );
    this.name = "ChunkNotCachedError";
  }
}

/**
 * a reply body past the bytes the client reads: serve is broken or hostile, and
 * the body was cancelled unread
 */
export class ServeReplyTooLargeError extends ServeUpstreamError {
  declare readonly code: "reply_too_large";

  constructor(
    status: number,
    readonly route: string,
    readonly maxBytes: number,
  ) {
    super(
      status,
      "reply_too_large",
      `Serve's reply to ${route} is larger than the ${maxBytes} bytes ` +
        `the client reads of it`,
    );
    this.name = "ServeReplyTooLargeError";
  }
}

const COMMIT_REJECTIONS: Readonly<Record<CommitRejection, true>> = {
  "partition-mismatch": true,
  "seq-gap": true,
  "stale-fence": true,
  "name-taken": true,
  "stale-lease": true,
  "lease-lost": true,
  "unfenced": true,
  "expect-failed": true,
  "version-live": true,
  "version-reused": true,
  "retry-expired": true,
};

function isCommitRejection(value: string): value is CommitRejection {
  return Object.hasOwn(COMMIT_REJECTIONS, value);
}

function recordKeyOrUndefined(value: string): RecordKey | undefined {
  try {
    return RecordKey.fromJSON(value);
  } catch {
    return undefined;
  }
}

function stringField(body: Record<string, unknown>, field: string) {
  const value = body[field];
  return typeof value === "string" ? value : undefined;
}

function seqField(body: Record<string, unknown>, field: string) {
  const value = body[field];
  return typeof value === "number" && Number.isSafeInteger(value) &&
      value >= 0
    ? value
    : undefined;
}

export function serveErrorFromReply(
  status: number,
  body: unknown,
  serveUrl: string,
  retryAfterSeconds?: number,
): Error {
  const fields = typeof body === "object" && body !== null &&
      !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const code = stringField(fields, "code");
  const message = stringField(fields, "message") ??
    `Serve at ${serveUrl} answered HTTP ${status}`;
  const seq = seqField(fields, "seq");
  if (status === 401) return new ServeAuthFailedError(serveUrl, message);
  if (status === 409) {
    if (code === "txn_id_reused") {
      return new ServeTxnIdReusedError(message, seq);
    }
    if (code === "stale_seq" && seq !== undefined) {
      return new ServeStaleSeqError(seq, message);
    }
    const key = stringField(fields, "key");
    if (code === "precondition_failed" && key !== undefined) {
      return new ServePreconditionFailedError(
        key,
        seq ?? 0,
        stringField(fields, "changedBy"),
        stringField(fields, "changedAt"),
        message,
      );
    }
    if (code === "chunk_missing") {
      const missing = Array.isArray(fields.missing)
        ? fields.missing.filter((hash): hash is string =>
          typeof hash === "string"
        )
        : [];
      return new ServeChunksMissingError(missing, message);
    }
    if (code?.startsWith("commit_")) {
      const reason = code.slice("commit_".length);
      if (isCommitRejection(reason)) {
        return new ServeCommitRejectedError(
          reason,
          code,
          message,
          key === undefined ? undefined : recordKeyOrUndefined(key),
        );
      }
    }
  }
  if (
    status === 403 && (code === "forbidden" || code === "commit_refused")
  ) {
    const opIndex = fields.opIndex;
    return new ServeCommitRefusedError(
      code,
      stringField(fields, "reason"),
      typeof opIndex === "number" && Number.isSafeInteger(opIndex)
        ? opIndex
        : undefined,
      message,
    );
  }
  if (status === 410 && code === "commits_compacted") {
    const point = seqField(fields, "point");
    if (point !== undefined) {
      return new ServeCommitsCompactedError(point, message, seq);
    }
  }
  // refused before it was taken, so nothing may land; checked before a 503's
  // seq, which would say it might. A follower that lost the leader after
  // forwarding says `inFlight`: the request may already have run
  if (status === 503 && code === SERVE_NOT_LEADER_CODE) {
    const leader = typeof fields.leader === "object" && fields.leader !== null
      ? parseServeLeader(
        new TextEncoder().encode(JSON.stringify(fields.leader)),
      )
      : undefined;
    return new ServeNotLeaderError(
      leader,
      fields.reads === true,
      fields.inFlight === true,
    );
  }
  // a follower behind the caller's copy refused a read while it catches up:
  // retryable, never divergence, and nothing landed
  if (status === 503 && code === SERVE_FOLLOWER_BEHIND_CODE) {
    return new ServeFollowerBehindError();
  }
  if (status === 503 && seq !== undefined) {
    return new ServeCommitMayLandError(seq, code, message);
  }
  if (status === 429) {
    return new ServeRateLimitedError(
      code ?? "rate_limited",
      message,
      retryAfterSeconds,
    );
  }
  return new ServeUpstreamError(status, code ?? `http_${status}`, message);
}

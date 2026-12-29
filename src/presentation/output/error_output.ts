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

import { DEVICE_GRANT_EXPIRED_CODE } from "../../domain/serve/pending_grant.ts";
import { isVaultUnavailableError } from "../../domain/vaults/vault_unavailable_error.ts";
import {
  OFFLINE_CONFIG_EDIT_CODE,
  OFFLINE_LEASE_REQUIRED_CODE,
} from "../../domain/datastore_v3/offline_write_policy.ts";
import { LEASE_RECORD_NOT_REMOVED_CODE } from "../../domain/datastore_v3/persisted_lease.ts";
import { ValidationError } from "@cliffy/command";
import { bold, dim, red, yellow } from "@std/fmt/colors";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { DuplicateTypeUserError } from "../../domain/extensions/duplicate_type_user_error.ts";
import { AuthGateBlockedError } from "../../domain/auth/auth_gate_blocked_error.ts";
import { SignalRefusedUserError } from "../../domain/workflows/signal_refused_user_error.ts";
import type { OutputMode } from "./output.ts";
import type { CommandSurface } from "../command_surface.ts";
import { messageFor } from "../../domain/behavior_wording.ts";
import { escapeControlCharactersInText } from "../../domain/control_characters.ts";
import {
  ConfigEditConflictError,
  configEditConflictOf,
} from "../../domain/datastore_v3/config_edit_conflict.ts";
import { takeAuthGateWarning } from "../renderers/auth_gate_warning.ts";
import { ExtensionInstallRefusedError } from "../../domain/extensions/extension_install_policy.ts";
import { V3_REPLICATION_UNCONFIRMED_CODE } from "../../domain/datastore_v3/litestream_replication.ts";
import {
  SERVE_FOLLOWER_BEHIND_CODE,
  SERVE_NOT_LEADER_CODE,
  ServeNotLeaderError,
} from "../../domain/datastore_v3/serve_leader.ts";
import { V3_COPY_SETUP_RACED_CODE } from "../../domain/datastore_v3/copy_setup_raced_error.ts";
import {
  isLapsedServeRequest,
  V3_SERVE_UNREACHABLE_CODE,
  V3_STORAGE_UNREACHABLE_CODE,
  V3_WRITER_BUSY_CODE,
  WriterFencedError,
  type WriterFencedReason,
} from "../../domain/datastore_v3/writer_lease.ts";
import {
  CATCH_UP_UNREACHABLE_CODE,
  DATABASE_BUSY_CODE,
  DatabaseBusyError,
  READ_MODEL_BUSY_CODE,
} from "../../domain/datastore_v3/read_model.ts";
import {
  COMMIT_LEASE_LOST_CODE,
  COMMIT_MAY_LAND_CODE,
  COMMIT_UNREACHABLE_CODE,
  CommitLeaseLostError,
  LEASE_LAPSED_CODE,
  leaseLostRefusalOf,
  PartitionsRefusedError,
  recoveryNeedsAcknowledgement,
  runInitiatorMismatchOf,
  RunPartlyCommittedError,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";

const logger = getSwampLogger(["error"]);

/**
 * a forwarded request lost at the leader: the domain error's flag, or serve's
 * reply details on the thin-client path; only a literal true is copied
 */
function forwardedInFlight(err: Error): boolean {
  if ((err as { code?: unknown }).code !== SERVE_NOT_LEADER_CODE) return false;
  return carriesInFlight(err);
}

function carriesInFlight(err: Error): boolean {
  if ((err as { inFlight?: unknown }).inFlight === true) return true;
  const details = (err as { details?: unknown }).details;
  return typeof details === "object" && details !== null &&
    (details as { inFlight?: unknown }).inFlight === true;
}

/** a may-land error carries inFlight from its own flag or an in-flight cause */
function mayLandInFlight(err: Error): boolean {
  if ((err as { code?: unknown }).code !== COMMIT_MAY_LAND_CODE) return false;
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current === err ? carriesInFlight(err) : forwardedInFlight(current)) {
      return true;
    }
    const code = (current as { code?: unknown }).code;
    if (
      (code === V3_SERVE_UNREACHABLE_CODE || code === LEASE_LAPSED_CODE) &&
      (current as { sent?: unknown }).sent === "maybe"
    ) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/** what the failed command did, which a retry-safe exit depends on */
export interface ErrorPresentationContext {
  /**
   * absent: a lost or lapsed lease and a fenced writer assume something
   * landed and exit 1; the unreachable codes keep their exit 75
   */
  readonly commandLanded?: boolean;
  /** a change with effects whose outcome is unknown */
  readonly commandMayHaveLanded?: boolean;
  readonly workflowCommand?: boolean;
}

/** the outages that end a command without saying what its last change did */
const MAY_LAND_OUTAGE_CODES: ReadonlySet<string> = new Set([
  V3_SERVE_UNREACHABLE_CODE,
  COMMIT_UNREACHABLE_CODE,
  LEASE_LAPSED_CODE,
  SERVE_NOT_LEADER_CODE,
  V3_STORAGE_UNREACHABLE_CODE,
  CATCH_UP_UNREACHABLE_CODE,
  DATABASE_BUSY_CODE,
]);

/** keyed on the top-level code, so a wrapper is covered; lease-lost keeps its own */
function mayLandRelabelOf(
  error: unknown,
  context: ErrorPresentationContext,
): UserError | undefined {
  if (context.commandMayHaveLanded !== true) return undefined;
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code !== "string" || !MAY_LAND_OUTAGE_CODES.has(code)) {
    return undefined;
  }
  if (leaseLostRefusalOf(error) !== undefined) return undefined;
  const reason = error instanceof Error ? error.message : String(error);
  const next = context.workflowCommand === true
    ? "Check the run with swamp workflow history and the datastore once it " +
      "is reachable, then resume or recover the run rather than running the " +
      "workflow again."
    : "Check the datastore once it is reachable before running this " +
      "command again.";
  const relabelled = new UserError(
    `The outcome of this command's last change is unknown: ${reason} ` +
      `That change may or may not have been committed, and any change this ` +
      `command committed before it stays committed. ${next}`,
    COMMIT_MAY_LAND_CODE,
  );
  relabelled.cause = error;
  return relabelled;
}

/** the writer that took over found nothing of this command committed */
const FENCED_NOTHING_COMMITTED: ReadonlySet<WriterFencedReason> = new Set([
  "taken-over",
  "released",
  "copy-restoring",
]);

// SQLITE_BUSY and SQLITE_LOCKED, by their primary result code
const SQLITE_BUSY_CODES: ReadonlySet<number> = new Set([5, 6]);

/**
 * a SQLite busy wait that ran out, under plain wrappers only: an error with its
 * own code or meaning (may land, partly committed) keeps it
 */
function databaseBusyOf(error: unknown): DatabaseBusyError | undefined {
  if (error instanceof DatabaseBusyError) return error;
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (!(current instanceof Error)) return undefined;
    const code = (current as { code?: unknown }).code;
    if (code === "ERR_SQLITE_ERROR") {
      const errcode = (current as { errcode?: unknown }).errcode;
      const busy = typeof errcode === "number"
        ? SQLITE_BUSY_CODES.has(errcode & 0xff)
        : /database (table )?is locked/i.test(current.message);
      return busy ? new DatabaseBusyError(error) : undefined;
    }
    if (current instanceof UserError || typeof code === "string") {
      return undefined;
    }
    if (/database (table )?is locked/i.test(current.message)) {
      return new DatabaseBusyError(error);
    }
    current = current.cause;
  }
  return undefined;
}

/** a lost or lapsed lease, as the coded error the user is shown */
function leaseErrorOf(error: unknown): Error | undefined {
  const refusal = leaseLostRefusalOf(error);
  if (refusal !== undefined) {
    const coded = new CommitLeaseLostError(refusal.message);
    coded.cause = refusal;
    return coded;
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  return error instanceof Error &&
      (code === COMMIT_LEASE_LOST_CODE || code === LEASE_LAPSED_CODE)
    ? error
    : undefined;
}

function leaseHint(context: ErrorPresentationContext): string {
  if (context.commandLanded === false) {
    return "Nothing this command changed in the datastore was committed: " +
      "run it again once the behavior's lock is free, after checking " +
      "anything its methods may already have changed outside swamp.";
  }
  return context.workflowCommand === true
    ? "Steps of this run may have been committed before the lease was lost: " +
      "resume the run with 'swamp workflow resume', or settle it with " +
      "'swamp workflow recover', rather than running the workflow again."
    : "Some of this command's changes may have been committed before the " +
      "lease was lost: check the behavior's data before running it again.";
}

/**
 * code and stack are optional, so consumers must tolerate their absence;
 * specific UserError subclasses add structured fields.
 */
export function buildErrorJson(
  err: Error,
  surface: CommandSurface = "behavior",
): Record<string, unknown> {
  const data: Record<string, unknown> = { error: messageFor(err, surface) };
  if (
    !(err instanceof UserError) && !(err instanceof ValidationError) &&
    err.stack
  ) {
    const stackLines = err.stack.split("\n").filter((line) =>
      line.trim().startsWith("at ")
    );
    if (stackLines.length > 0) {
      data.stack = stackLines.join("\n");
    }
  }
  const maybeCode = (err as { code?: unknown }).code;
  if (typeof maybeCode === "string" && maybeCode.length > 0) {
    // Report lock timeouts under the documented lowercase code whatever case
    // the extension used, matching the exit code 75 from exitCodeForError.
    data.code = maybeCode.toLowerCase() === "lock_timeout"
      ? "lock_timeout"
      : maybeCode;
  }
  if (isVaultUnavailableError(err)) data.reason = err.reason;
  if (forwardedInFlight(err) || mayLandInFlight(err)) data.inFlight = true;
  if (err instanceof AuthGateBlockedError) {
    // Why the auth gate blocked, as data: `kind` plus any retry or age hint,
    // so scripts and agents can branch without parsing the message.
    data.reason = { ...err.reason };
    data.temporary = err.temporary;
  }
  if (err instanceof ExtensionInstallRefusedError) {
    data.refused = err.refused.map((refusal) => ({ ...refusal }));
    data.partial = err.partial;
  }
  if (err instanceof ConfigEditConflictError) {
    data.conflicts = err.conflicts.map((conflict) => ({ ...conflict }));
  }
  if (err instanceof SignalRefusedUserError) {
    data.refusal = err.refusal;
    if (err.lastWait) data.lastWait = { ...err.lastWait };
    if (err.pending) data.pending = { ...err.pending };
  }
  if (err instanceof PartitionsRefusedError) {
    data.refusals = err.refusals.map((refusal) => ({
      partition: refusal.partition.toString(),
      reason: refusal.reason,
      message: refusal.message,
    }));
  }
  if (err instanceof RunPartlyCommittedError) {
    data.runs = err.runs.map((run) => ({
      workflowId: run.workflowId,
      runId: run.runId,
      acknowledgeUnknown: recoveryNeedsAcknowledgement(run),
    }));
  }
  if (err instanceof DuplicateTypeUserError) {
    data.duplicateType = {
      kind: err.kind,
      type: err.typeNormalized,
      isGhostRow: err.isGhostRow,
      rolledBack: err.rolledBack,
      rollback: err.rollback,
      existing: {
        extensionName: err.existing.extensionName,
        extensionVersion: err.existing.extensionVersion,
        canonicalPath: err.existing.canonicalPath,
      },
      conflicting: {
        extensionName: err.conflicting.extensionName,
        extensionVersion: err.conflicting.extensionVersion,
        canonicalPath: err.conflicting.canonicalPath,
      },
    };
  }
  return data;
}

/**
 * 75 (EX_TEMPFAIL) when nothing changed or a retry is safe, so callers can
 * retry with backoff; 1 otherwise, including fenced, may-land and
 * partly-committed datastore errors where a blind retry is unsafe.
 */
export function exitCodeForError(
  error: unknown,
  context: ErrorPresentationContext = {},
): number {
  if (mayLandRelabelOf(databaseBusyOf(error) ?? error, context) !== undefined) {
    return 1;
  }
  const nothingLanded = context.commandLanded === false;
  if (isLapsedServeRequest(error)) {
    return context.commandLanded === true ? 1 : 75;
  }
  // refused or cancelled before writing: a retry is safe only if nothing
  // else of the command landed
  if (leaseErrorOf(error) !== undefined) return nothingLanded ? 75 : 1;
  if (
    error instanceof WriterFencedError &&
    FENCED_NOTHING_COMMITTED.has(error.reason)
  ) {
    return nothingLanded ? 75 : 1;
  }
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && code.toLowerCase() === "lock_timeout") {
    return 75;
  }
  // a block a later run can clear is a temporary failure; a missing or revoked
  // credential is not.
  if (error instanceof AuthGateBlockedError && error.temporary) return 75;
  // commits a sync could not confirm are saved and the next write replicates
  // them: a temporary failure
  if (code === V3_REPLICATION_UNCONFIRMED_CODE) return 75;
  // the next start asks for a new code, and a serve host keeps trying on 75
  if (code === DEVICE_GRANT_EXPIRED_CODE) return 75;
  // Writer lease contention: nothing changed, so a retry is safe.
  if (code === V3_WRITER_BUSY_CODE) return 75;
  // Another process's catch-up outlasted the wait: nothing was read.
  if (code === READ_MODEL_BUSY_CODE) return 75;
  // Another process held the database past SQLite's busy wait: this step
  // changed nothing, though an earlier commit of the command may have.
  if (databaseBusyOf(error) !== undefined) {
    return context.commandLanded === true ||
        context.commandMayHaveLanded === true
      ? 1
      : 75;
  }
  // A commit given up because the storage was unreachable: nothing of it
  // landed, though an earlier commit of the command may have.
  if (code === COMMIT_UNREACHABLE_CODE) {
    return context.commandLanded === true ? 1 : 75;
  }
  // cut off from the storage before writing, or while catching up: this
  // refusal changed nothing, though an earlier commit of the command may have
  if (
    code === V3_STORAGE_UNREACHABLE_CODE || code === CATCH_UP_UNREACHABLE_CODE
  ) {
    return context.commandLanded === true ? 1 : 75;
  }
  // the serve the datastore is written through is unreachable: the write was
  // refused, not sent to the storage
  if (code === V3_SERVE_UNREACHABLE_CODE) {
    return context.commandLanded === true ? 1 : 75;
  }
  // a reply saying the leader was lost after the request was sent: it may
  // have run, so a retry is not safe; serve's own error goes through may-land
  if (
    code === SERVE_NOT_LEADER_CODE && !(error instanceof ServeNotLeaderError) &&
    error instanceof Error && carriesInFlight(error)
  ) {
    return 1;
  }
  // a serve node that does not lead refused the write
  if (code === SERVE_NOT_LEADER_CODE) {
    return context.commandLanded === true ? 1 : 75;
  }
  // a follower whose copy is behind the caller's refused a read while it
  // catches up; nothing changed
  if (code === SERVE_FOLLOWER_BEHIND_CODE) return 75;
  // refused offline before anything changed: run again once serve is reachable,
  // or with the behavior's lease taken online
  if (code === OFFLINE_LEASE_REQUIRED_CODE) return 75;
  if (code === OFFLINE_CONFIG_EDIT_CODE) return 75;
  // A forced release whose kept record stayed: retrying finishes it.
  if (code === LEASE_RECORD_NOT_REMOVED_CODE) return 75;
  // another command is setting up the checkout's copy; nothing changed
  if (code === V3_COPY_SETUP_RACED_CODE) return 75;
  return 1;
}

/**
 * only an untrusted issuer means a missing root: a private CA needs --ca-cert,
 * and on macOS compiled binaries read only static keychain entries, so
 * OTA-distributed roots need the SSL_CERT_FILE workaround
 */
export function tlsErrorHint(message: string): string | undefined {
  if (!message.includes("UnknownIssuer")) {
    return undefined;
  }
  return [
    "The TLS certificate was rejected because its root CA is not in Deno's trust store.",
    "",
    "For a swamp serve signed by a private or self-signed CA, pass that CA:",
    "  --ca-cert /path/to/ca.pem   (or SWAMP_CA_CERT=/path/to/ca.pem)",
    "",
    "For a server with a public CA on macOS: Deno does not use the operating",
    "system's full certificate trust evaluation, so some certificates trusted by",
    "curl and browsers are not recognized. Set SSL_CERT_FILE to a PEM file",
    "containing the missing root CA:",
    "  export SSL_CERT_FILE=/path/to/root-ca.pem",
    "",
    "This is a known Deno limitation — see https://github.com/denoland/deno/issues/36402",
  ].join("\n");
}

/**
 * the remedy is opt-in: silently falling back to bundled roots would drop any
 * corporate root in the OS store. Messages already naming the remedy get no
 * second copy.
 */
export function platformCertStoreHint(message: string): string | undefined {
  if (
    !message.includes("Failed to load platform certificates") ||
    message.includes("DENO_TLS_CA_STORE=mozilla")
  ) {
    return undefined;
  }
  return [
    "The operating system's certificate store could not be read. swamp reads it",
    'when DENO_TLS_CA_STORE includes "system" (swamp sets "system,mozilla" when',
    "the variable is unset).",
    "",
    "Before retrying, switch to Deno's bundled root certificates only:",
    "  export DENO_TLS_CA_STORE=mozilla",
    "",
    "Roots installed only in the OS store, such as a corporate CA, are then not",
    "trusted. If you need one, export it to a PEM file and also set:",
    "  export SSL_CERT_FILE=/path/to/root-ca.pem",
  ].join("\n");
}

function inSpelling(err: Error, message: string): Error {
  if (message === err.message) return err;
  const shown = new Error(message, { cause: err.cause });
  shown.name = err.name;
  if (err.stack) shown.stack = err.stack.replace(err.message, message);
  return shown;
}

/**
 * in JSON mode this is the single emitter for fatal output and does not call
 * logger.fatal, so log sinks never print a duplicate line.
 */
export function renderError(
  error: unknown,
  outputMode?: OutputMode,
  surface: CommandSurface = "behavior",
  context: ErrorPresentationContext = {},
): void {
  const busy = databaseBusyOf(error);
  const relabelled = mayLandRelabelOf(busy ?? error, context);
  // a refused stale config edit is the user's to resolve, not a crash
  const leaseError = relabelled === undefined ? leaseErrorOf(error) : undefined;
  const err = relabelled ?? configEditConflictOf(error) ?? leaseError ??
    runInitiatorMismatchOf(error) ?? busy ??
    (error instanceof Error ? error : new Error(String(error)));
  const message = messageFor(err, surface);
  // A certificate-store failure is an environment problem the user can fix,
  // not a swamp bug, so it gets no stack trace even when it arrives raw.
  const certStoreHint = platformCertStoreHint(err.message);
  // a lapsed request's message already says what landed and what to run
  const hint = tlsErrorHint(err.message) ?? certStoreHint ??
    (leaseError !== undefined && !isLapsedServeRequest(error)
      ? leaseHint(context)
      : undefined);

  if (outputMode === "json") {
    const json = buildErrorJson(err, surface);
    if (certStoreHint) {
      delete json.stack;
    }
    if (hint) {
      json.hint = hint;
    }
    // an offline auth gate warning rides on the error so stderr stays one JSON
    // document
    Object.assign(json, takeAuthGateWarning());
    // deno-lint-ignore no-console
    console.error(JSON.stringify(json, null, 2));
    return;
  }

  if (err instanceof UserError || certStoreHint) {
    // a UserError message can carry server, registry or datastore text
    console.error(
      `\n${red(bold("Error:"))} ${escapeControlCharactersInText(message)}`,
    );
  } else if (err instanceof ValidationError) {
    logger.fatal("Error: {message}", { message });
  } else {
    logger.fatal("{error}", { error: inSpelling(err, message) });
  }

  if (hint) {
    console.error(
      `\n${yellow(bold("Hint:"))} ${dim(escapeControlCharactersInText(hint))}`,
    );
  }
}

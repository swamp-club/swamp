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
  namespaceMismatchText,
  namespaceNoteText,
  type NamespacePair,
  normalisedNamespace,
  reportedNamespace,
  serveNamespaceVerdict,
} from "../domain/data/serve_namespace.ts";
import { HOST_FOLDER_REQUESTS } from "../serve/follower_requests.ts";
import { Utf8DecoderStream } from "../domain/utf8_stream_decoder.ts";
import {
  ServerVersionReplySchema,
  WorkspaceSignInReplySchema,
} from "../serve/reply_schemas.ts";
import type { z } from "zod";
import { processRuntimeSlot } from "../infrastructure/runtime/process_runtime.ts";
import {
  type ConnectionLiveness,
  type ConnectionLivenessOptions,
  watchConnection,
} from "../infrastructure/http/connection_liveness.ts";
import type { Command } from "@cliffy/command";
import { getLogger } from "@logtape/logtape";
import { errorPaths, markErrorPaths, UserError } from "../domain/errors.ts";
import { FAN_OUT_EVENT_KINDS } from "../domain/workflows/execution_events.ts";
import {
  AMBIGUOUS_GATE_CODE,
  GATE_REOPENED_CODE,
} from "../libswamp/workflows/gate_refusals.ts";
import type { OutputMode } from "../presentation/output/output.ts";
import {
  HTTP_REQUEST_TYPES,
  type ModelMethodRunPayload,
  SERVE_CAPABILITY_DATA_MODEL_TYPE,
  SERVE_CAPABILITY_DECISION_RECEIPTS,
  SERVE_CAPABILITY_DEFINITION_TAGS,
  SERVE_CAPABILITY_GATE_ATTEMPT,
  SERVE_CAPABILITY_RUN_GC_WORKFLOW,
  SERVE_CAPABILITY_SIGNAL_SCOPE,
  SERVE_CAPABILITY_WORKFLOW_DRAFTS,
  SERVE_REQUEST_PATH,
  type ServerMessage,
  USE_WEBSOCKET_CODE,
  type WorkflowResumePayload,
  type WorkflowRunPayload,
  type WorkspaceSignInResponse,
} from "../serve/protocol.ts";
import { deserializeEvent } from "../serve/serializer.ts";
import type {
  ServerCredential,
  ServerCredentialRepository,
} from "../domain/auth/server_credential.ts";
import {
  type HostTokenCheck,
  type JsonReply,
  SIGN_IN_TIMEOUT_MS,
  type WorkspaceSignInDeps,
  workspaceTokenFor,
} from "./workspace_sign_in.ts";
import {
  describeRefusedRedirect,
  envServerTokenBinding,
  isRedirectStatus,
  normalizeServerUrl as normalizeServerUrlForCredentials,
  redactServerUrl,
} from "../domain/auth/server_url.ts";
import { splitWorkspaceAddress } from "../domain/workspace/workspace_address.ts";
import { FileServerCredentialRepository } from "../infrastructure/persistence/server_credential_repository.ts";
import {
  caCertPathFor,
  credentialVariablesApplyTo,
  extraHeadersFor,
  namedServeAddresses,
  profileNameRoutedTo,
  profileTokenFileFor,
  profileTokenFileLabel,
  requestTimeoutMsFor,
  routedServeAddress,
  variableServeAddress,
} from "../infrastructure/profile/serve_settings.ts";
import {
  parseRetryAfter,
  type Sleep,
} from "../infrastructure/http/rate_limit.ts";
import {
  recordWithheldTokenFile,
  serverLoginHint,
  withheldTokenFileMessage,
  type WithheldTokenFileRemedy,
  type WithheldTokenVariable,
} from "../domain/auth/server_login_hint.ts";
import {
  hasWorkspaceSignInGap,
  loginHintFor,
  tokenRefusedHintFor,
  workspaceRefusalHintFor,
} from "../infrastructure/auth/workspace_sign_in_notes.ts";
import { quoteShellWord } from "../domain/shell_word.ts";
import { processLockHolderMarker } from "../domain/datastore/lock_holder_marker.ts";
import { COMMIT_MAY_LAND_CODE } from "../domain/datastore_v3/commit_log_unit_of_work.ts";
import { SERVE_NOT_LEADER_CODE } from "../domain/datastore_v3/serve_leader.ts";
import { V3_SERVE_UNREACHABLE_CODE } from "../domain/datastore_v3/writer_lease.ts";
import {
  gutterLine,
  STATUS_COLORS,
} from "../presentation/output/console_writer.ts";

const logger = getLogger(["swamp", "cli", "remote-run"]);

const remoteRunState = processRuntimeSlot<{
  cachedMarkerServerAddress: string | undefined;
  /** the serve swamp serve local up runs for this repo; never a datastore upstream */
  localServeAddress: string | undefined;
  /**
   * off for a command that runs locally with serve as its v3 datastore's
   * upstream: only an explicit --server then runs it remotely
   */
  implicitServeRouting: boolean;
  remoteIndicatorSilent: boolean;
  jsonOutput: boolean;
  /** --server or --profile named the server for this command */
  serverFlagGiven: boolean;
  /** undefined for a checkout without a namespace, which is never checked */
  checkoutNamespace: (() => Promise<string | undefined>) | undefined;
  namespaceChecks: Map<string, { signal?: AbortSignal; done: Promise<void> }>;
  reattachBudgetMsForTesting: number | undefined;
}>(() => ({
  cachedMarkerServerAddress: undefined,
  localServeAddress: undefined,
  implicitServeRouting: true,
  remoteIndicatorSilent: false,
  jsonOutput: false,
  serverFlagGiven: false,
  checkoutNamespace: undefined,
  namespaceChecks: new Map(),
  reattachBudgetMsForTesting: undefined,
}));

/** undefined restores the default */
export function setReattachBudgetForTesting(ms: number | undefined): void {
  remoteRunState().reattachBudgetMsForTesting = ms;
}

export function setMarkerServerAddress(value: string | undefined): void {
  remoteRunState().cachedMarkerServerAddress = value;
}

export function resetMarkerServerAddress(): void {
  remoteRunState().cachedMarkerServerAddress = undefined;
}

/** set only for a command nothing else names a server for */
export function setLocalServeAddress(value: string | undefined): void {
  remoteRunState().localServeAddress = value;
}

export function setImplicitServeRouting(on: boolean): void {
  remoteRunState().implicitServeRouting = on;
}

export function resetImplicitServeRouting(): void {
  remoteRunState().implicitServeRouting = true;
}

/** the first set of: flag, --profile, SWAMP_SERVE_URL, SWAMP_SERVER_URL, SWAMP_PROFILE, serverAddress, local serve */
export function resolveServeUrl(
  flagValue: string | undefined,
  markerValue?: string,
): string | undefined {
  if (flagValue !== undefined) return flagValue;
  return remoteRunState().implicitServeRouting
    ? implicitServeUrl(markerValue)
    : remoteRunState().localServeAddress;
}

export function implicitServeUrl(markerValue?: string): string | undefined {
  return routedServeAddress() ?? markerValue ??
    remoteRunState().cachedMarkerServerAddress ??
    remoteRunState().localServeAddress;
}

/**
 * where a format 3 checkout's datastore writes: a profile picks where commands
 * run, and nothing checks that its server holds this checkout's data
 */
export function upstreamServeUrl(markerValue?: string): string | undefined {
  return variableServeAddress() ?? markerValue ??
    remoteRunState().cachedMarkerServerAddress;
}

export function profileRoutesPastUpstream(markerValue?: string): boolean {
  const routed = implicitServeUrl(markerValue);
  if (!routed || profileNameRoutedTo(routed) === undefined) return false;
  const upstream = upstreamServeUrl(markerValue);
  return !upstream || !tokenFileBoundTo(parseServerFlag(routed), [upstream]);
}

/**
 * takes only explicit flag values, since env vars carry over; the server URL
 * loses userinfo, query and fragment because serve accepts a token as a query
 * parameter
 */
export function formatCommandTarget(
  flags: { server?: string; repoDir?: string },
): string {
  let target = "";
  if (flags.server) {
    const server = serverWithoutCredentials(flags.server);
    if (server) target += ` --server ${quoteShellWord(server)}`;
  }
  if (flags.repoDir) {
    target += ` --repo-dir ${quoteShellWord(flags.repoDir)}`;
  }
  return target;
}

/**
 * a command's own --server and --repo-dir, for the commands it prints: an
 * address found through --repo-dir needs --repo-dir to be found again
 */
export function commandTargetOf(
  options: { server?: unknown; repoDir?: unknown },
): string {
  return formatCommandTarget({
    ...(typeof options.server === "string" ? { server: options.server } : {}),
    ...(typeof options.repoDir === "string"
      ? { repoDir: options.repoDir }
      : {}),
  });
}

export function serverWithoutCredentials(
  server: string,
): string | undefined {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return undefined;
  }
  if (!url.host) return undefined;
  const path = url.pathname === "/" ? "" : url.pathname;
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * a JSON error goes to stderr too, so a command routed to serve by the marker
 * or env stays one JSON document; an explicit --server keeps its indicator
 */
export function setRemoteIndicatorMode(
  mode: OutputMode,
  explicitServer: boolean,
): void {
  const state = remoteRunState();
  state.remoteIndicatorSilent = mode === "json" && !explicitServer;
  state.jsonOutput = mode === "json";
  state.serverFlagGiven = explicitServer;
}

export function resetRemoteIndicatorMode(): void {
  setRemoteIndicatorMode("log", false);
}

/** read only once a command is about to go to serve */
export function setCheckoutNamespace(
  read: (() => Promise<string | undefined>) | undefined,
): void {
  const state = remoteRunState();
  state.checkoutNamespace = read;
  state.namespaceChecks.clear();
}

function serverComesFromMarker(server: string): boolean {
  const { serverFlagGiven, cachedMarkerServerAddress } = remoteRunState();
  return !serverFlagGiven && routedServeAddress() === undefined &&
    cachedMarkerServerAddress !== undefined &&
    toHttpUrl(server) === toHttpUrl(cachedMarkerServerAddress);
}

// a host's folder has its own namespace, and server.version is the question
function skipsNamespaceCheck(requestType: string): boolean {
  return requestType === "server.version" ||
    HOST_FOLDER_REQUESTS.has(requestType);
}

const NAMESPACE_NOTE_TIMEOUT_MS = 5_000;

/** before a request is sent, since serve does not look at the checkout's own */
async function checkServeNamespace(
  options: RequestResponseOptions,
  requestType: string,
): Promise<void> {
  const { checkoutNamespace, namespaceChecks } = remoteRunState();
  if (checkoutNamespace === undefined || skipsNamespaceCheck(requestType)) {
    return;
  }
  const key = toHttpUrl(options.server);
  let check = namespaceChecks.get(key);
  if (check === undefined) {
    check = {
      signal: options.signal,
      done: compareWithServe(options, checkoutNamespace),
    };
    namespaceChecks.set(key, check);
  }
  try {
    await check.done;
  } catch (error) {
    // a failed check settles nothing, so the next request asks again
    if (namespaceChecks.get(key) === check) namespaceChecks.delete(key);
    // another caller gave up on the request this one was sharing
    if (check.signal?.aborted && !options.signal?.aborted) {
      return await checkServeNamespace(options, requestType);
    }
    throw error;
  }
}

async function compareWithServe(
  options: RequestResponseOptions,
  checkoutNamespace: () => Promise<string | undefined>,
): Promise<void> {
  const fromMarker = serverComesFromMarker(options.server);
  let pair: NamespacePair;
  try {
    const checkout = normalisedNamespace(await checkoutNamespace() ?? "");
    const reply = await requestServerResponse<{ namespace?: string }>(
      {
        ...options,
        onPart: undefined,
        remoteIndicator: false,
        // only a line depends on it, so the command does its own waiting
        ...(fromMarker ? {} : {
          restartRetryBudgetMs: 0,
          timeoutMs: NAMESPACE_NOTE_TIMEOUT_MS,
          log: () => {},
        }),
      },
      { type: "server.version" },
      ServerVersionReplySchema,
    );
    pair = { checkout, serve: reportedNamespace(reply.namespace) };
  } catch (error) {
    // unchecked, the command could write to another namespace without a word
    if (fromMarker || options.signal?.aborted) throw error;
    logger.debug`Could not compare the namespaces: ${error}`;
    return;
  }
  const shown = redactServerUrl(options.server) ?? "(invalid URL)";
  switch (serveNamespaceVerdict(pair, fromMarker ? "checkout" : "user")) {
    case "refuse":
      throw new UserError(
        `${namespaceMismatchText(shown, pair)} Nothing was changed.`,
        "serve_namespace_mismatch",
      );
    case "note":
      if (!remoteRunState().jsonOutput) {
        console.error(namespaceNoteText(shown, pair));
      }
  }
}

export function writeRemoteIndicator(serverUrl: string): void {
  if (remoteRunState().remoteIndicatorSilent) return;
  const profile = profileNameRoutedTo(serverUrl);
  const shown = redactServerUrl(serverUrl) ?? "(invalid URL)";
  console.error(
    gutterLine(
      "Remote",
      STATUS_COLORS.warn,
      profile === undefined ? shown : `${shown} (profile ${profile})`,
    ),
  );
}

function formatServerError(
  error: { code: string; message: string; details?: unknown },
): string {
  const exType = error.details != null &&
      typeof error.details === "object" &&
      "exceptionType" in error.details &&
      typeof (error.details as Record<string, unknown>).exceptionType ===
        "string"
    ? (error.details as Record<string, unknown>).exceptionType as string
    : undefined;
  const qualifier = exType !== undefined ? ` (${exType})` : "";
  return `Server reported ${error.code}${qualifier}: ${error.message}`;
}

/**
 * keeps the error's details for a command to read; they are the server's and
 * untrusted
 */
export class ServerResponseError extends UserError {
  readonly details: unknown;
  /** the server's own message, without the code it is prefixed with here */
  readonly serverMessage: string;
  readonly retryAfterSeconds?: number;

  constructor(
    error: {
      code: string;
      message: string;
      details?: unknown;
      retryAfterSeconds?: unknown;
    },
  ) {
    super(formatServerError(error), error.code);
    this.serverMessage = error.message;
    this.name = "UserError";
    this.details = error.details;
    if (
      typeof error.retryAfterSeconds === "number" &&
      Number.isFinite(error.retryAfterSeconds) && error.retryAfterSeconds >= 0
    ) {
      this.retryAfterSeconds = error.retryAfterSeconds;
    }
  }
}

export const MALFORMED_SERVER_REPLY_CODE = "malformed_server_reply";

/** a union's own issue only says "Invalid input"; the branch that got furthest says where */
function deepestIssue(
  issue: z.core.$ZodIssue,
): { message: string; path: PropertyKey[] } {
  if (issue.code !== "invalid_union") return issue;
  const [furthest] = issue.errors.flatMap((branch) => branch.slice(0, 1))
    .map(deepestIssue).sort((a, b) => b.path.length - a.path.length);
  return furthest === undefined
    ? issue
    : { message: furthest.message, path: [...issue.path, ...furthest.path] };
}

/**
 * requests that change nothing on serve; a type missing here is warned about as
 * one that may have taken effect, so a forgotten read errs toward caution
 */
export const READ_REQUEST_TYPES: ReadonlySet<string> = new Set([
  "access.can-i",
  "access.check",
  "access.delegation.list",
  "access.grant.list",
  "access.group.list",
  "access.group.list-idp",
  "access.integration.list",
  "access.token.list",
  "access.token.reveal",
  "app.list",
  "audit.alerts",
  "audit.export",
  "audit.query",
  "audit.report",
  "audit.subscribe",
  "audit.timeline",
  "audit.unsubscribe",
  "audit.verify",
  "cluster.instances",
  "commits.head",
  "commits.subscribe",
  "data.get",
  "data.list",
  "data.query",
  "data.search",
  "data.subscribe",
  "data.versions",
  "datastore.namespace.list",
  "datastore.log",
  "datastore.status",
  "extension.info",
  "extension.list",
  "extension.outdated",
  "extension.search",
  "federation.link.get",
  "federation.member.get",
  "federation.member.list",
  "federation.share.get",
  "federation.share.list",
  "federation.token.list",
  "file.list",
  "file.read",
  "model.get",
  "model.lifecycle.history",
  "model.method.describe",
  "model.method.history.get",
  "model.method.history.logs",
  "model.method.history.search",
  "model.output.data",
  "model.output.get",
  "model.output.logs",
  "model.output.search",
  "model.search",
  "model.type.describe",
  "model.type.search",
  "execution.search",
  "model.usage.summary",
  "model.validate",
  "report.describe",
  "report.get",
  "report.search",
  "report.type.search",
  "run.history",
  "serve.config",
  "server.version",
  "summarise",
  "vault.audit-trail",
  "vault.describe",
  "vault.get",
  "vault.inspect",
  "vault.list-keys",
  "vault.read-secret",
  "vault.search",
  "vault.type.search",
  "worker.lease.list",
  "worker.list",
  "worker.queue.list",
  "worker.token.list",
  "worker.token.reveal",
  "workflow.approvals",
  "workflow.get",
  "workflow.history.get",
  "workflow.history.logs",
  "workflow.history.search",
  "workflow.run.search",
  "workflow.run.summary",
  "workflow.schedule.list",
  "workflow.schema",
  "workflow.search",
  "workflow.trigger.get",
  "workflow.validate",
  "workflow.waits",
  "workspace.get",
  "workspace.list",
  "workspace.log",
  "host.get",
]);

const PATH_SEGMENT_LIMIT = 64;

// a record key in the path is the serve's text, so a long one is cut
function shownPathSegment(segment: PropertyKey): string {
  const text = String(segment);
  return text.length > PATH_SEGMENT_LIMIT
    ? `${text.slice(0, PATH_SEGMENT_LIMIT - 3)}...`
    : text;
}

/** a request that changes something may have landed, so this never says it failed */
export class MalformedServerReplyError extends UserError {
  constructor(server: string, requestType: string, issue: z.core.$ZodIssue) {
    const { message, path } = deepestIssue(issue);
    const at = path.length > 0
      ? ` at ${path.map(shownPathSegment).join(".")}`
      : "";
    const landed = READ_REQUEST_TYPES.has(requestType)
      ? ""
      : "The request may have taken effect. ";
    // swamp version --server sends server.version itself, so it cannot be its hint
    const hint = requestType === "server.version"
      ? "The server and client versions may differ: compare swamp version here with swamp version run on the serve host."
      : "The server and client versions may differ: compare them with 'swamp version --server <url>'.";
    super(
      `The server at ${
        redactServerUrl(server) ?? "the given URL"
      } answered ${requestType}, but this client cannot read the reply (${message}${at}). ` +
        `${landed}${hint}`,
      MALFORMED_SERVER_REPLY_CODE,
    );
    this.name = "UserError";
  }
}

/** a connect that never reached serve, or reached a proxy saying serve is gone */
class ServeUnreachableError extends UserError {
  constructor(message: string, readonly reason: string) {
    super(message, V3_SERVE_UNREACHABLE_CODE);
  }
}

/** the codes an approve or reject refusal has locally; details are untrusted */
const LOCAL_GATE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "validation_failed",
  "not_found",
  GATE_REOPENED_CODE,
  AMBIGUOUS_GATE_CODE,
]);

/**
 * serve's refusal of an approve or reject (`failedCode`) in the local wording
 * and code, when serve named a code the same refusal has locally
 */
export function remoteGateRefusalUserError(
  error: unknown,
  failedCode: "workflow_approve_failed" | "workflow_reject_failed",
): unknown {
  if (!(error instanceof ServerResponseError) || error.code !== failedCode) {
    return error;
  }
  const details = error.details;
  const refusalCode = details !== null && typeof details === "object" &&
      "refusalCode" in details
    ? (details as { refusalCode: unknown }).refusalCode
    : undefined;
  if (
    typeof refusalCode !== "string" ||
    !LOCAL_GATE_REFUSAL_CODES.has(refusalCode)
  ) {
    return error;
  }
  return new UserError(error.serverMessage, refusalCode);
}

/** an older serve would drop the field and decide whichever attempt now waits */
export async function requireGateAttemptCheck(
  target: Parameters<typeof requestServerResponse>[0],
  requested: "--job" | "--suspended-at" | "--job and --suspended-at" =
    "--suspended-at",
): Promise<void> {
  const version = await requestServerResponse<
    { version: string; capabilities?: string[] }
  >(
    target,
    { type: "server.version", payload: { leader: true } },
    ServerVersionReplySchema,
  );
  if (!version.capabilities?.includes(SERVE_CAPABILITY_GATE_ATTEMPT)) {
    throw new UserError(
      `The server (swamp ${version.version}) cannot safely use ${requested} for this decision. Upgrade swamp serve.`,
      "gate_attempt_unsupported",
    );
  }
}

export async function requireDecisionReceipts(
  target: Parameters<typeof requestServerResponse>[0],
): Promise<void> {
  const version = await requestServerResponse<
    { version: string; capabilities?: string[] }
  >(
    target,
    { type: "server.version", payload: { leader: true } },
    ServerVersionReplySchema,
  );
  if (!version.capabilities?.includes(SERVE_CAPABILITY_DECISION_RECEIPTS)) {
    throw new UserError(
      "The server does not support approval decision receipts. Upgrade swamp serve.",
      "decision_receipts_unsupported",
    );
  }
}

/** an older serve would drop the scope and signal whichever run holds the key */
export async function requireSignalScope(
  target: Parameters<typeof requestServerResponse>[0],
): Promise<void> {
  const version = await requestServerResponse<
    { version: string; capabilities?: string[] }
  >(
    target,
    { type: "server.version", payload: { leader: true } },
    ServerVersionReplySchema,
  );
  if (!version.capabilities?.includes(SERVE_CAPABILITY_SIGNAL_SCOPE)) {
    throw new UserError(
      `The server (swamp ${version.version}) does not know --scope, so it could signal another item's run. Nothing was sent. Upgrade swamp serve, or signal the wait by its ID.`,
      "signal_scope_unsupported",
    );
  }
}

/** an older serve would drop the scope and collect every workflow's runs */
export async function requireRunGcWorkflowScope(
  target: Parameters<typeof requestServerResponse>[0],
): Promise<void> {
  const version = await requestServerResponse<
    { version: string; capabilities?: string[] }
  >(
    target,
    { type: "server.version", payload: { leader: true } },
    ServerVersionReplySchema,
  );
  if (!version.capabilities?.includes(SERVE_CAPABILITY_RUN_GC_WORKFLOW)) {
    throw new UserError(
      `The server (swamp ${version.version}) can't limit run gc to one workflow, so it would collect every workflow's runs. Upgrade swamp serve, or drop --workflow.`,
      "run_gc_workflow_unsupported",
    );
  }
}

/**
 * an older serve would drop the behavior type and delete or rename the data
 * of the first behavior of the name, so a typed write asks first
 */
export async function requireDataModelType(
  target: Parameters<typeof requestServerResponse>[0],
): Promise<void> {
  const version = await requestServerResponse<
    { version: string; capabilities?: string[] }
  >(
    target,
    { type: "server.version", payload: { leader: true } },
    ServerVersionReplySchema,
  );
  if (!version.capabilities?.includes(SERVE_CAPABILITY_DATA_MODEL_TYPE)) {
    throw new UserError(
      `The server (swamp ${version.version}) can't act on a behavior of a given type, so it would change the data of the first behavior of that name. Upgrade swamp serve before using --behavior-type with --server.`,
      "data_model_type_unsupported",
    );
  }
}

/** an older serve would drop the tags and create the behavior without them */
export async function requireDefinitionTags(
  target: Parameters<typeof requestServerResponse>[0],
): Promise<void> {
  const version = await requestServerResponse<
    { version: string; capabilities?: string[] }
  >(
    target,
    { type: "server.version", payload: { leader: true } },
    ServerVersionReplySchema,
  );
  if (!version.capabilities?.includes(SERVE_CAPABILITY_DEFINITION_TAGS)) {
    throw new UserError(
      `The server (swamp ${version.version}) can't set tags on a behavior it creates, so it would create an untagged one. Nothing was sent. Upgrade swamp serve, or create it without tags and add them with swamp behavior edit.`,
      "definition_tags_unsupported",
    );
  }
}

/** asked of the leader, which saves it, before the method that drafts it runs */
export async function requireWorkflowDrafts(
  target: Parameters<typeof requestServerResponse>[0],
): Promise<void> {
  const version = await requestServerResponse<
    { version: string; capabilities?: string[] }
  >(
    target,
    { type: "server.version", payload: { leader: true } },
    ServerVersionReplySchema,
  );
  if (!version.capabilities?.includes(SERVE_CAPABILITY_WORKFLOW_DRAFTS)) {
    throw new UserError(
      `The server (swamp ${version.version}) can't create a workflow from a draft. Nothing was run. Upgrade swamp serve.`,
      "unsupported_by_server",
    );
  }
}

const STOP_CONFIRM_MS = 10_000;
/**
 * when a cancel is sent again, as shares of the time to confirm: serve ignores
 * one for a run it has not registered yet, and audits each one it accepts
 */
const STOP_RESEND_RATIOS = [0.1, 0.3, 0.6];

const CONNECT_TIMEOUT_MS = 15_000;

const ELSEWHERE_RETRY_DELAY_MS = 1_500;

/** how long a request that serve refused without acting keeps being retried */
export const RESTART_RETRY_BUDGET_MS = 30_000;

/** a run's start rides out a team takeover, as a reattach does */
const START_RETRY_BUDGET_MS = 120_000;

/** sized for a single-instance serve restart, which drains runs before exiting */
const REATTACH_BUDGET_MS = 120_000;

const RETRY_BACKOFF_BASE_MS = 1_000;
const RETRY_BACKOFF_CAP_MS = 8_000;
const RETRY_BACKOFF_JITTER_RATIO = 0.25;
const RETRY_AFTER_JITTER_MS = 500;

/** frame codes serve sends only for a request it refused before acting on it */
export const RESTART_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "draining",
  "not_ready",
]);

const HTTP_RESTART_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "shutting_down",
  "not_ready",
]);

export const RESTART_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

export interface RetryTiming {
  sleep?: Sleep;
  random?: () => number;
  now?: () => number;
  /** where retry notices go; stderr when unset */
  log?: (message: string) => void;
  restartRetryBudgetMs?: number;
}

/** one stretch of retries against a time budget, started by the first wait */
export class RetryWindow {
  private start: number | undefined;
  private waits = 0;

  constructor(
    readonly budgetMs: number,
    private readonly timing: RetryTiming,
  ) {}

  get retries(): number {
    return this.waits;
  }

  begin(): void {
    this.start ??= this.now();
  }

  elapsedMs(): number {
    return this.start === undefined ? 0 : this.now() - this.start;
  }

  /** undefined once the budget is spent */
  nextWait(retryAfterSeconds?: number, fixedMs?: number): number | undefined {
    this.begin();
    const remaining = this.budgetMs - this.elapsedMs();
    if (remaining <= 0) return undefined;
    this.waits++;
    const random = this.timing.random ?? Math.random;
    let wait: number;
    if (fixedMs !== undefined) {
      wait = fixedMs;
    } else if (retryAfterSeconds !== undefined) {
      wait = retryAfterSeconds * 1000 +
        Math.floor(random() * RETRY_AFTER_JITTER_MS);
    } else {
      const base = Math.min(
        RETRY_BACKOFF_BASE_MS * 2 ** (this.waits - 1),
        RETRY_BACKOFF_CAP_MS,
      );
      wait = Math.round(
        base * (1 + RETRY_BACKOFF_JITTER_RATIO * (2 * random() - 1)),
      );
    }
    return Math.min(wait, remaining);
  }

  reset(): void {
    this.start = undefined;
    this.waits = 0;
  }

  private now(): number {
    return (this.timing.now ?? Date.now)();
  }
}

function formatSeconds(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))}s`;
}

/**
 * serve's not-leader refusal; inFlight when a follower relayed the request to a
 * leader that may have started it before it went away
 */
function notLeaderRefusal(
  err: unknown,
): { inFlight: boolean; retryAfterSeconds?: number } | undefined {
  if (!(err instanceof ServerResponseError)) return undefined;
  if (err.code !== SERVE_NOT_LEADER_CODE) return undefined;
  const details = err.details;
  return {
    inFlight: typeof details === "object" && details !== null &&
      (details as { inFlight?: unknown }).inFlight === true,
    retryAfterSeconds: err.retryAfterSeconds,
  };
}

/** a refusal that proves serve never started the run, so it can be sent again */
function startRefusal(
  err: unknown,
): { reason: string; retryAfterSeconds?: number } | undefined {
  const refusal = restartRefusal(err, RESTART_REFUSAL_CODES);
  if (refusal !== undefined) return refusal;
  const notLeader = notLeaderRefusal(err);
  if (notLeader === undefined || notLeader.inFlight) return undefined;
  return {
    reason: SERVE_NOT_LEADER_CODE,
    retryAfterSeconds: notLeader.retryAfterSeconds,
  };
}

function startMayHaveRun(err: ServerResponseError): UserError {
  const error = new UserError(
    `${err.serverMessage} The run was not sent again; check for it with: ` +
      "swamp run history",
    COMMIT_MAY_LAND_CODE,
  );
  // the refusal's inFlight reaches --json through the cause
  error.cause = err;
  return error;
}

/** why serve refused without acting, when the refusal proves it did not act */
export function restartRefusal(
  err: unknown,
  codes: ReadonlySet<string>,
): { reason: string; retryAfterSeconds?: number } | undefined {
  if (err instanceof ServeUnreachableError) return { reason: err.reason };
  if (err instanceof ServerResponseError && codes.has(err.code ?? "")) {
    return {
      reason: err.code ?? "",
      retryAfterSeconds: err.retryAfterSeconds,
    };
  }
  return undefined;
}

export function withRetriedFor(err: UserError, window: RetryWindow): UserError {
  if (window.retries === 0) return err;
  const suffix = ` (serve was still unavailable after retrying for ${
    formatSeconds(window.elapsedMs())
  })`;
  if (err instanceof ServerResponseError) {
    return new ServerResponseError({
      code: err.code ?? "",
      message: `${err.serverMessage}${suffix}`,
      details: err.details,
      ...(err.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: err.retryAfterSeconds }
        : {}),
    });
  }
  return new UserError(`${err.message}${suffix}`, err.code);
}

// once per budget window, so a long restart prints one notice
export function restartNotifier(
  timing: RetryTiming,
): (server: string, reason: string, budgetMs: number) => void {
  let shown = false;
  return (server, reason, budgetMs) => {
    if (shown) return;
    shown = true;
    (timing.log ?? getReconnectLogger())(
      `serve at ${
        redactServerUrl(toHttpUrl(server)) ?? "(invalid URL)"
      } is restarting (${reason}); retrying for up to ${
        formatSeconds(budgetMs)
      }`,
    );
  };
}

export interface ServerRunOptions extends RetryTiming {
  server: string;
  token?: string;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  caCerts?: string[];
  createSocket?: (url: string, headers?: Record<string, string>) => WebSocket;
  reattachBudgetMs?: number;
  connectTimeoutMs?: number;
  stopConfirmMs?: number;
  liveness?: LivenessLimits;
}

/** stored credentials are keyed by http(s) URL, but --server often uses ws(s) */
function toHttpUrl(serverUrl: string): string {
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    else if (parsed.protocol === "wss:") parsed.protocol = "https:";
    return parsed.href.replace(/\/+$/, "");
  } catch {
    return serverUrl;
  }
}

export async function readTokenFile(
  path: string,
  flagName: string,
): Promise<string> {
  let raw: string;
  try {
    raw = await Deno.readTextFile(path);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw markErrorPaths(
        new UserError(`${flagName} file not found: ${path}`),
        [path],
      );
    }
    if (err instanceof Deno.errors.PermissionDenied) {
      throw markErrorPaths(
        new UserError(`${flagName} file not readable: ${path}`),
        [path],
      );
    }
    throw err;
  }
  const value = raw.replace(/\r?\n$/, "");
  if (value === "") {
    throw markErrorPaths(
      new UserError(`${flagName} file is empty: ${path}`),
      [path],
    );
  }
  return value;
}

/**
 * an unset, empty or unparseable address names nothing, so a .swamp.yaml
 * serverAddress alone never binds the token file
 */
export function tokenFileBoundTo(
  key: string,
  addresses: readonly (string | undefined)[],
): boolean {
  return addresses.some((value) => {
    if (!value) return false;
    try {
      return normalizeServerUrlForCredentials(value) === key;
    } catch {
      return false;
    }
  });
}

/**
 * warns once per address that the token was not sent and no other source
 * supplied one, and records it so a 401 says why. names only the normalized
 * address, never the token or the file's path
 */
export function warnWithheldTokenFile(
  key: string,
  remedy: WithheldTokenFileRemedy,
  variable: WithheldTokenVariable = "SWAMP_SERVER_TOKEN_FILE",
): void {
  if (recordWithheldTokenFile(key, remedy, variable)) {
    logger.warn(withheldTokenFileMessage(key, remedy, variable));
  }
}

/**
 * serverFlag is the raw --server value, never the resolved URL: a .swamp.yaml
 * serverAddress passed there would receive a token file meant for another
 * server
 */
export async function resolveServerToken(
  serverUrl: string,
  explicitToken?: string,
  credentialRepo?: ServerCredentialRepository,
  serverFlag?: string,
): Promise<string | undefined> {
  const key = parseServerFlag(serverUrl);
  if (explicitToken) return explicitToken;
  const profileTokenFile = profileTokenFileFor(key);
  if (!credentialVariablesApplyTo(key)) {
    return await resolveProfileToken(
      key,
      serverUrl,
      profileTokenFile,
      credentialRepo,
    );
  }
  const namedBy = [
    serverFlag,
    ...namedServeAddresses(),
    Deno.env.get("SWAMP_SERVER_URL"),
  ];
  const envTokenFile = Deno.env.get("SWAMP_SERVER_TOKEN_FILE");
  if (envTokenFile && tokenFileBoundTo(key, namedBy)) {
    return readTokenFile(envTokenFile, "SWAMP_SERVER_TOKEN_FILE");
  }
  const envToken = Deno.env.get("SWAMP_SERVER_TOKEN");
  const envTokenBinding = envToken
    ? envServerTokenBinding(key, Deno.env.get("SWAMP_SERVER_URL"), [
      serverFlag,
      ...namedServeAddresses(),
    ])
    : undefined;
  if (envToken && envTokenBinding?.kind === "bound") return envToken;
  if (profileTokenFile !== undefined) {
    return await readTokenFile(profileTokenFile, profileTokenFileLabel());
  }
  const repo = credentialRepo ?? new FileServerCredentialRepository();
  const token = await signInThroughHost(
    key,
    await repo.get(serverUrl),
    credentialRepo,
  );
  // A set token file that reached here was not bound to the address.
  const host = hostTokenRemedy(key, serverFlag);
  if (!token && envTokenFile) {
    warnWithheldTokenFile(key, host ?? "flag-or-env");
  }
  // the workspace wants a token no source has, so asking would only be refused
  if (!token && hasWorkspaceSignInGap(key)) {
    throw new UserError(loginHintFor(key));
  }
  // after the sign-in gap, whose message says why a host's env token is unused
  if (!token && envToken && !envTokenFile) {
    warnWithheldTokenFile(
      key,
      host ??
        (envTokenBinding?.kind === "paired" ? envTokenBinding : "flag-or-env"),
      "SWAMP_SERVER_TOKEN",
    );
  }
  return token;
}

/** --profile chose this server, so only the profile's file and a stored sign-in count */
async function resolveProfileToken(
  key: string,
  serverUrl: string,
  tokenFile: string | undefined,
  credentialRepo: ServerCredentialRepository | undefined,
): Promise<string | undefined> {
  if (tokenFile !== undefined) {
    return await readTokenFile(tokenFile, profileTokenFileLabel());
  }
  const repo = credentialRepo ?? new FileServerCredentialRepository();
  const token = await signInThroughHost(
    key,
    await repo.get(serverUrl),
    credentialRepo,
  );
  if (token) return token;
  if (hasWorkspaceSignInGap(key)) throw new UserError(loginHintFor(key));
  for (
    const variable of ["SWAMP_SERVER_TOKEN_FILE", "SWAMP_SERVER_TOKEN"] as const
  ) {
    if (!Deno.env.get(variable)) continue;
    warnWithheldTokenFile(key, "profile-flag", variable);
    break;
  }
  return undefined;
}

/**
 * why no credential here can sign in to a workspace under the host, checked
 * before the workspace exists, by the sources resolveServerToken reads in order
 */
export async function workspaceSignInGap(
  workspaceAddress: string,
  hostAddress: string,
  credentialRepo?: ServerCredentialRepository,
): Promise<string | undefined> {
  const key = parseServerFlag(workspaceAddress);
  if (profileTokenFileFor(key) !== undefined) return undefined;
  const envTokenFile = credentialVariablesApplyTo(key)
    ? Deno.env.get("SWAMP_SERVER_TOKEN_FILE")
    : undefined;
  if (
    envTokenFile && tokenFileBoundTo(key, [
      hostAddress,
      ...namedServeAddresses(),
      Deno.env.get("SWAMP_SERVER_URL"),
    ])
  ) return undefined;
  if (
    credentialVariablesApplyTo(key) && Deno.env.get("SWAMP_SERVER_TOKEN") &&
    envServerTokenBinding(key, Deno.env.get("SWAMP_SERVER_URL"), [
        hostAddress,
        ...namedServeAddresses(),
      ])?.kind === "bound"
  ) return undefined;
  const repo = credentialRepo ?? new FileServerCredentialRepository();
  const found = await repo.get(workspaceAddress);
  if (found?.token && found.expiresAt === undefined) return undefined;
  const deps = workspaceSignInDeps(workspaceAddress, repo);
  // a host that does not answer, or whose workspaces ask no sign-in, is left to the send
  const info = await deps.fetchJson(
    `${parseServerFlag(hostAddress)}/auth/info`,
    {
      method: "GET",
      headers: deps.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    },
  ).catch(() => undefined);
  const mode = info?.status === 200 && typeof info.body === "object" &&
      info.body !== null
    ? (info.body as { mode?: unknown }).mode
    : undefined;
  if (mode !== "token" && mode !== "oauth") return undefined;
  if (deps.envPairNames(hostAddress)) {
    return serverLoginHint(workspaceAddress, {
      hostAddress,
      kind: "env-host-token",
    });
  }
  if ((await deps.credentials.get(hostAddress))?.token) return undefined;
  return serverLoginHint(workspaceAddress, {
    hostAddress,
    kind: "no-host-token",
  });
}

/** undefined unless --server named the host this workspace address is under */
function hostTokenRemedy(
  key: string,
  serverFlag: string | undefined,
): { readonly hostAddress: string } | undefined {
  const workspace = splitWorkspaceAddress(key);
  return workspace !== null &&
      tokenFileBoundTo(workspace.hostAddress, [serverFlag])
    ? { hostAddress: workspace.hostAddress }
    : undefined;
}

export async function signInThroughHost(
  address: string,
  found: ServerCredential | null,
  credentialRepo?: ServerCredentialRepository,
): Promise<string | undefined> {
  return await workspaceTokenFor(
    address,
    found,
    workspaceSignInDeps(address, credentialRepo),
  );
}

function workspaceSignInDeps(
  address: string,
  credentialRepo: ServerCredentialRepository | undefined,
): WorkspaceSignInDeps {
  const envAware = credentialRepo ?? new FileServerCredentialRepository();
  return {
    credentials: envAware instanceof FileServerCredentialRepository
      ? envAware.fileOnlyView()
      : envAware,
    envPairNames: (url) =>
      envAware instanceof FileServerCredentialRepository &&
      envAware.envPairNames(url),
    checkHostToken,
    requestSignInCode: requestWorkspaceSignInCode,
    fetchJson: fetchSignInJson,
    headers: extraHeadersFor(address),
    now: Date.now,
  };
}

async function requestWorkspaceSignInCode(
  hostAddress: string,
  hostToken: string,
  name: string,
): Promise<WorkspaceSignInResponse> {
  return await requestServerResponse<WorkspaceSignInResponse>(
    {
      server: hostAddress,
      token: hostToken,
      remoteIndicator: false,
      log: () => {},
      restartRetryBudgetMs: 0,
      timeoutMs: SIGN_IN_TIMEOUT_MS,
    },
    { type: "workspace.sign-in", payload: { name } },
    WorkspaceSignInReplySchema,
  );
}

/**
 * a refused WebSocket hides its status behind a host's router or HTTP/2, so the
 * root's HTTP route, which checks the token before anything else, is asked
 */
async function checkHostToken(
  hostAddress: string,
  hostToken: string,
): Promise<HostTokenCheck> {
  try {
    const reply = await fetchSignInJson(`${hostAddress}${SERVE_REQUEST_PATH}`, {
      method: "POST",
      headers: {
        ...extraHeadersFor(hostAddress),
        "content-type": "application/json",
        "authorization": `Bearer ${hostToken}`,
      },
      body: JSON.stringify({
        type: "server.version",
        id: crypto.randomUUID(),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    });
    const code = typeof reply.body === "object" && reply.body !== null
      ? (reply.body as { code?: unknown }).code
      : undefined;
    // a proxy's own 401 in front of the root says nothing of the token
    if (reply.status === 401 && code === "unauthorized") {
      return { kind: "refused" };
    }
    // likewise only serve's own 429 is its lockout or rate limit
    if (reply.status === 429 && code === "rate_limited") {
      const retryAfterSeconds = parseRetryAfter(reply.retryAfter ?? null);
      return retryAfterSeconds === undefined
        ? { kind: "limited" }
        : { kind: "limited", retryAfterSeconds };
    }
    if (
      (reply.status >= 200 && reply.status < 300) ||
      (reply.status === 404 && code === USE_WEBSOCKET_CODE)
    ) {
      return { kind: "accepted" };
    }
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}

async function fetchSignInJson(
  url: string,
  init: RequestInit,
): Promise<JsonReply> {
  const caCerts = caCertsFor(url);
  const ownClient = caCerts?.length
    ? createTlsHttpClient({ caCerts })
    : undefined;
  try {
    const response = await fetch(url, {
      ...init,
      client: ownClient ?? getDefaultHttpClient(),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // a reply that is not JSON reads as no answer
    }
    return {
      status: response.status,
      date: response.headers.get("date"),
      body,
      retryAfter: response.headers.get("retry-after"),
    };
  } finally {
    ownClient?.close();
  }
}

/**
 * options.server must be the --server flag as parsed, not the resolved URL: it
 * is what binds SWAMP_SERVER_TOKEN_FILE
 */
export async function resolveServerTokenFromOptions(
  serverUrl: string,
  options: { server?: unknown; token?: unknown; tokenFile?: unknown },
  credentialRepo?: ServerCredentialRepository,
): Promise<string | undefined> {
  const token = options.token as string | undefined;
  const tokenFile = options.tokenFile as string | undefined;
  if (token && tokenFile) {
    throw new UserError(
      "--token and --token-file are mutually exclusive",
    );
  }
  const explicitToken = tokenFile
    ? await readTokenFile(tokenFile, "--token-file")
    : token;
  return resolveServerToken(
    serverUrl,
    explicitToken,
    credentialRepo,
    options.server as string | undefined,
  );
}

/** the UserError never echoes credentials (userinfo, ?token=) */
function parseServerFlag(server: string): string {
  try {
    return normalizeServerUrlForCredentials(server);
  } catch {
    const shown = redactServerUrl(server);
    throw new UserError(
      `Invalid --server URL${
        shown === undefined ? "" : ` '${shown}'`
      } — expected ws://host:port (or http://)`,
    );
  }
}

export function toWebSocketUrl(server: string): string {
  const parsed = new URL(parseServerFlag(server));
  if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  }
  return parsed.href;
}

/**
 * when the server is the swamp whose step started this process, a nested swamp
 * under the requested run skips that step's lock instead of waiting on it
 */
function withForwardedLocks<P extends { lockHolderTokens?: string }>(
  payload: P,
): P {
  const lockHolderTokens = processLockHolderMarker.forwardedLockTokens();
  return lockHolderTokens === undefined
    ? payload
    : { ...payload, lockHolderTokens };
}

export function runWorkflowOverServer(
  options: ServerRunOptions & {
    payload: WorkflowRunPayload;
    /**
     * stop listening once the server has started the run; the socket closes
     * without a cancel so the run carries on. No locks are forwarded, since a
     * detached run outlives the step that holds them
     */
    detach?: boolean;
  },
): AsyncIterable<{ kind: string; [key: string]: unknown }> {
  if (options.detach) {
    return untilRunStarted(options, (linked) =>
      streamServerRun(linked, {
        type: "workflow.run",
        payload: { ...options.payload, eventKinds: [...FAN_OUT_EVENT_KINDS] },
      }));
  }
  return streamServerRun(options, {
    type: "workflow.run",
    payload: {
      ...withForwardedLocks(options.payload),
      eventKinds: [...FAN_OUT_EVENT_KINDS],
    },
  });
}

/**
 * a nested workflow's started event carries parentRunId and does not end the
 * stream
 */
async function* untilRunStarted(
  options: ServerRunOptions,
  open: (
    options: ServerRunOptions,
  ) => AsyncIterable<{ kind: string; [key: string]: unknown }>,
): AsyncIterable<{ kind: string; [key: string]: unknown }> {
  const linked = new AbortController();
  const forward = () => linked.abort(options.signal?.reason);
  if (options.signal?.aborted) forward();
  else options.signal?.addEventListener("abort", forward, { once: true });
  const unlink = () => options.signal?.removeEventListener("abort", forward);
  try {
    for await (const event of open({ ...options, signal: linked.signal })) {
      // an abort before this keeps the stream, as the user has no id to stop by
      const detaches = event.kind === "started" && !("parentRunId" in event) &&
        !linked.signal.aborted;
      if (detaches) unlink();
      yield event;
      if (detaches) return;
    }
  } finally {
    unlink();
  }
}

export function runModelMethodOverServer(
  options: ServerRunOptions & { payload: ModelMethodRunPayload },
): AsyncIterable<{ kind: string; [key: string]: unknown }> {
  return streamServerRun(options, {
    type: "model.method.run",
    payload: withForwardedLocks(options.payload),
  });
}

export function resumeWorkflowOverServer(
  options: ServerRunOptions & { payload: WorkflowResumePayload },
): AsyncIterable<{ kind: string; [key: string]: unknown }> {
  return streamServerRun(options, {
    type: "workflow.resume",
    payload: {
      ...withForwardedLocks(options.payload),
      eventKinds: [...FAN_OUT_EVENT_KINDS],
    },
  });
}

/**
 * an older server answers invalid_request, which says nothing useful, so it is
 * reported as needing an upgrade; the caller must send a well-formed request or
 * its own mistake reads the same
 */
export async function requestNewerServerResponse<T>(
  feature: string,
  options: RequestResponseOptions,
  request: { type: string; id?: string; payload?: unknown },
  schema?: z.ZodType,
): Promise<T> {
  try {
    return await requestServerResponse<T>(options, request, schema);
  } catch (error) {
    if (error instanceof UserError && error.code === "invalid_request") {
      throw new UserError(
        `The server does not support ${feature}; upgrade swamp on the server.`,
        "unsupported_by_server",
      );
    }
    throw error;
  }
}

export interface RequestResponseOptions extends RetryTiming {
  server: string;
  token?: string;
  /** false when the request is the CLI's own errand, not the command's */
  remoteIndicator?: false;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  caCerts?: string[];
  createSocket?: (url: string, headers?: Record<string, string>) => WebSocket;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /**
   * called with each `<type>.part` payload as it arrives; over a WebSocket
   * each part also restarts the timeout, over HTTP the timeout stays fixed
   */
  onPart?: (payload: unknown) => void;
}

/**
 * older servers ignore the parameter and keep sending text frames, which are
 * still handled
 */
export function withCompressionOptIn(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set("compress", "gzip");
  return parsed.href;
}

export async function gunzipFrame(data: ArrayBuffer): Promise<string> {
  const stream = new Blob([data]).stream().pipeThrough(
    new DecompressionStream("gzip"),
  );
  return await new Response(stream).text();
}

/**
 * reads whose replies can outgrow a WebSocket frame go over serve's HTTP
 * route; a serve that predates the route answers 404 and the socket is used
 */
export async function requestServerResponse<T>(
  options: RequestResponseOptions,
  request: { type: string; id?: string; payload?: unknown },
  schema?: z.ZodType,
): Promise<T> {
  const { payload } = await requestServerParts<T>(options, request, {
    reply: schema,
  });
  return payload;
}

export interface ServerReplyInParts<T> {
  payload: T;
  /** the payloads of the request's `<type>.part` frames, in order */
  parts: unknown[];
}

export interface ServerReplySchemas {
  reply?: z.ZodType;
  part?: z.ZodType;
}

/**
 * requestServerResponse for a request that asked for its reply in parts; parts
 * belong to one attempt, so a retried request never keeps a failed attempt's
 */
export async function requestServerParts<T>(
  options: RequestResponseOptions,
  request: { type: string; id?: string; payload?: unknown },
  schemas: ServerReplySchemas = {},
): Promise<ServerReplyInParts<T>> {
  const received = await receiveServerParts<T>(options, request);
  const refuse = (issue: z.core.$ZodIssue): never => {
    throw new MalformedServerReplyError(options.server, request.type, issue);
  };
  if (schemas.reply !== undefined) {
    const parsed = schemas.reply.safeParse(received.payload);
    if (!parsed.success) refuse(parsed.error.issues[0]);
  }
  if (schemas.part !== undefined) {
    for (const [index, part] of received.parts.entries()) {
      const parsed = schemas.part.safeParse(part);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        refuse({ ...issue, path: ["part", index, ...issue.path] });
      }
    }
  }
  // the reply itself, not zod's copy, which drops and reorders keys
  return received;
}

async function receiveServerParts<T>(
  options: RequestResponseOptions,
  request: { type: string; id?: string; payload?: unknown },
): Promise<ServerReplyInParts<T>> {
  if (options.remoteIndicator !== false) {
    writeRemoteIndicator(options.server);
    await checkServeNamespace(options, request.type);
  }
  const window = new RetryWindow(
    options.restartRetryBudgetMs ?? RESTART_RETRY_BUDGET_MS,
    options,
  );
  const notify = restartNotifier(options);
  while (true) {
    let overHttp = false;
    try {
      if (HTTP_REQUEST_TYPES.has(request.type)) {
        overHttp = true;
        const parts: unknown[] = [];
        const outcome = await requestOverHttp<T>(options, request, parts);
        if (outcome.kind === "payload") {
          return { payload: outcome.payload, parts };
        }
      }
      overHttp = false;
      const parts: unknown[] = [];
      const payload = await requestOverSocket<T>(options, request, parts);
      return { payload, parts };
    } catch (err) {
      // over HTTP only a refusal that names when to come back is retried
      const refusal = restartRefusal(
        err,
        overHttp ? HTTP_RESTART_REFUSAL_CODES : RESTART_REFUSAL_CODES,
      );
      if (
        refusal === undefined ||
        (overHttp && refusal.retryAfterSeconds === undefined)
      ) {
        throw err;
      }
      const wait = window.nextWait(refusal.retryAfterSeconds);
      if (wait === undefined) throw withRetriedFor(err as UserError, window);
      notify(options.server, refusal.reason, window.budgetMs);
      await (options.sleep ?? delay)(wait, options.signal);
    }
  }
}

type ReplyFrame<T> =
  | { kind: "other" }
  | { kind: "part"; payload: unknown }
  | { kind: "error"; error: ServerResponseError }
  | { kind: "payload"; payload: T };

/** what a frame means for this request; a part frame is never its reply */
export function readReplyFrame<T>(
  text: string,
  requestId: string,
  requestType: string,
): ReplyFrame<T> {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return { kind: "other" };
  }
  if (
    typeof message !== "object" || message === null ||
    !("type" in message) || typeof message.type !== "string" ||
    !("id" in message) || message.id !== requestId
  ) {
    return { kind: "other" };
  }
  if (message.type === "error") {
    if (!("error" in message)) return { kind: "other" };
    return {
      kind: "error",
      error: new ServerResponseError(
        message.error as { code: string; message: string; details?: unknown },
      ),
    };
  }
  if (!("payload" in message)) return { kind: "other" };
  if (message.type === `${requestType}.part`) {
    return { kind: "part", payload: message.payload };
  }
  return { kind: "payload", payload: message.payload as T };
}

/**
 * an NDJSON body line by line, so no reply is ever held as one string; a line
 * is joined only from the pieces it spans
 */
async function* ndjsonLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.pipeThrough(new Utf8DecoderStream()).getReader();
  const pieces: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let start = 0;
      let end = value.indexOf("\n");
      while (end !== -1) {
        pieces.push(value.slice(start, end));
        yield pieces.join("");
        pieces.length = 0;
        start = end + 1;
        end = value.indexOf("\n", start);
      }
      if (start < value.length) pieces.push(value.slice(start));
    }
    if (pieces.length > 0) yield pieces.join("");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type HttpRequestOutcome<T> =
  | { kind: "payload"; payload: T }
  | { kind: "route_missing" };

async function requestOverHttp<T>(
  options: RequestResponseOptions,
  request: { type: string; id?: string; payload?: unknown },
  parts: unknown[],
): Promise<HttpRequestOutcome<T>> {
  const baseUrl = toWebSocketUrl(options.server);
  const headers: Record<string, string> = {
    ...(options.headers ?? extraHeadersFor(options.server)),
    "content-type": "application/json",
  };
  if (options.token) headers["Authorization"] = `Bearer ${options.token}`;
  const requestId = request.id ?? crypto.randomUUID();
  const timeoutMs = options.timeoutMs ?? requestTimeoutMsFor(options.server);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([timeout, options.signal])
    : timeout;
  const caCerts = options.caCerts ?? caCertsFor(options.server);
  const ownClient = caCerts?.length
    ? createTlsHttpClient({ caCerts })
    : undefined;
  const failure = (err: unknown): Error => {
    if (timeout.aborted) {
      return new UserError(
        `Request timed out after ${timeoutMs}ms — if the server needs more time, set SWAMP_SERVE_TIMEOUT_MS to a higher value`,
      );
    }
    if (options.signal?.aborted) {
      return new DOMException("Request was aborted", "AbortError");
    }
    return err instanceof Error ? err : new Error(String(err));
  };
  try {
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(
        `${toHttpUrl(baseUrl)}${SERVE_REQUEST_PATH}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ ...request, id: requestId }),
          client: ownClient ?? getDefaultHttpClient(),
          signal,
          // a redirect would carry the token and pass-through headers elsewhere
          redirect: "manual",
        },
      );
    } catch (err) {
      const failed = failure(err);
      if (failed instanceof UserError || failed instanceof DOMException) {
        throw failed;
      }
      throw new UserError(
        await classifyConnectionError(
          baseUrl,
          `Could not connect to ${baseUrl}: ${failed.message}`,
          headers,
          options.caCerts,
        ),
      );
    }
    if (!response.ok) {
      const refusal = await readServeRefusal(response);
      // a serve that predates the route, a proxy that does not pass it, or a
      // route that sends the request back: the socket answered these before
      if (
        response.status === 404 || response.status === 405 ||
        refusal === undefined || refusal.code === USE_WEBSOCKET_CODE
      ) {
        return { kind: "route_missing" };
      }
      throw httpRefusal(baseUrl, response.status, refusal);
    }
    const lines = ndjsonLines(response.body ?? new Blob().stream());
    try {
      while (true) {
        let next: IteratorResult<string>;
        try {
          next = await lines.next();
        } catch (err) {
          const failed = failure(err);
          if (failed instanceof UserError || failed instanceof DOMException) {
            throw failed;
          }
          throw new UserError(
            `Connection to ${baseUrl} closed before a response was received: ${failed.message}`,
          );
        }
        if (next.done) break;
        if (next.value === "") continue;
        const frame = readReplyFrame<T>(next.value, requestId, request.type);
        if (frame.kind === "part") {
          parts.push(frame.payload);
          options.onPart?.(frame.payload);
        } else if (frame.kind === "error") throw frame.error;
        else if (frame.kind === "payload") {
          return { kind: "payload", payload: frame.payload };
        }
      }
    } finally {
      await lines.return(undefined);
    }
    throw new UserError(
      `Connection to ${baseUrl} closed before a response was received`,
    );
  } finally {
    ownClient?.close();
  }
}

interface ServeRefusal {
  readonly code: string;
  readonly message: string;
  readonly leader?: unknown;
  readonly retryAfterSeconds?: number;
}

async function readServeRefusal(
  response: Response,
): Promise<ServeRefusal | undefined> {
  let body: { code?: unknown; message?: unknown; leader?: unknown };
  try {
    body = await response.json();
  } catch {
    return undefined;
  }
  if (typeof body?.code !== "string" || typeof body.message !== "string") {
    return undefined;
  }
  return {
    code: body.code,
    message: body.message,
    leader: body.leader,
    retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")),
  };
}

function httpRefusal(
  baseUrl: string,
  status: number,
  refusal: ServeRefusal,
): Error {
  if (status === 401 || status === 403) {
    return new UserError(authFailedMessage(baseUrl));
  }
  if (status === 429) {
    return new UserError(
      describeHandshakeStatus(baseUrl, 429, "Rate-limited by server"),
    );
  }
  const restarting = status === 503 &&
    HTTP_RESTART_REFUSAL_CODES.has(refusal.code);
  return new ServerResponseError({
    code: refusal.code,
    message: refusal.message,
    ...(refusal.leader !== undefined &&
      { details: { leader: refusal.leader } }),
    ...(restarting && { retryAfterSeconds: refusal.retryAfterSeconds }),
  });
}

function requestOverSocket<T>(
  options: RequestResponseOptions,
  request: { type: string; id?: string; payload?: unknown },
  parts: unknown[],
): Promise<T> {
  const baseUrl = toWebSocketUrl(options.server);
  const extraHeaders = options.headers ?? extraHeadersFor(options.server);
  const headers: Record<string, string> = { ...extraHeaders };
  if (options.token) {
    headers["Authorization"] = `Bearer ${options.token}`;
  }
  const requestId = request.id ?? crypto.randomUUID();
  const socketUrl = withCompressionOptIn(baseUrl);
  const socket = options.createSocket
    ? options.createSocket(socketUrl, headers)
    : createSocket(socketUrl, headers, options.caCerts);
  socket.binaryType = "arraybuffer";
  const timeoutMs = options.timeoutMs ?? requestTimeoutMsFor(options.server);

  const raw = new Promise<T>((resolve, reject) => {
    let settled = false;
    const onTimeout = () => {
      if (!settled) {
        settled = true;
        try {
          socket.close();
        } catch { /* already closed */ }
        reject(
          new UserError(
            `Request timed out after ${timeoutMs}ms — if the server needs more time, set SWAMP_SERVE_TIMEOUT_MS to a higher value`,
          ),
        );
      }
    };
    let timer = setTimeout(onTimeout, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (!settled) {
        settled = true;
        cleanup();
        try {
          socket.close();
        } catch { /* already closed */ }
        reject(new DOMException("Request was aborted", "AbortError"));
      }
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });

    let connectErrorDetail = "";
    let opened = false;
    socket.onerror = (event) => {
      if (event instanceof ErrorEvent && event.message) {
        connectErrorDetail = `: ${event.message}`;
      }
      if (!settled) {
        settled = true;
        cleanup();
        reject(
          new UserError(
            opened
              ? `Connection to ${baseUrl} closed before a response was received${connectErrorDetail}`
              : `Could not connect to ${baseUrl}${connectErrorDetail}`,
          ),
        );
      }
    };

    socket.onclose = (event) => {
      if (!settled) {
        settled = true;
        cleanup();
        const detail = describeServerClose(event);
        reject(
          new UserError(
            connectErrorDetail && !opened
              ? `Could not connect to ${baseUrl}${connectErrorDetail}`
              : `Connection closed before a response was received${detail}`,
          ),
        );
      }
    };

    socket.onopen = () => {
      opened = true;
      socket.send(
        JSON.stringify({ ...request, id: requestId }),
      );
    };

    const handleFrame = (text: string) => {
      if (settled) return;
      const frame = readReplyFrame<T>(text, requestId, request.type);
      if (frame.kind === "other") return;
      if (frame.kind === "part") {
        parts.push(frame.payload);
        if (options.onPart !== undefined) {
          clearTimeout(timer);
          timer = setTimeout(onTimeout, timeoutMs);
          options.onPart(frame.payload);
        }
        return;
      }
      settled = true;
      cleanup();
      try {
        socket.close();
      } catch { /* already closed */ }
      if (frame.kind === "error") reject(frame.error);
      else resolve(frame.payload);
    };

    // compressed frames decode asynchronously; one at a time keeps parts in order
    let frames: Promise<void> = Promise.resolve();
    socket.onmessage = (event) => {
      const data: unknown = event.data;
      if (typeof data !== "string" && !(data instanceof ArrayBuffer)) return;
      frames = frames.then(async () => {
        handleFrame(typeof data === "string" ? data : await gunzipFrame(data));
      }).catch((err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          socket.close();
        } catch { /* already closed */ }
        reject(
          new UserError(
            `Could not decode a compressed response from ${baseUrl}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
      });
    };
  });

  return raw.catch(async (err: unknown) => {
    if (
      err instanceof UserError &&
      err.message.startsWith("Could not connect to")
    ) {
      throw new UserError(
        await classifyConnectionError(
          baseUrl,
          err.message,
          headers,
          options.caCerts,
        ),
      );
    }
    throw err;
  });
}

export async function* streamServerResponse<T extends { done?: boolean }>(
  options: RequestResponseOptions,
  request: { type: string; id?: string; payload?: unknown },
): AsyncGenerator<T> {
  writeRemoteIndicator(options.server);
  await checkServeNamespace(options, request.type);
  const baseUrl = toWebSocketUrl(options.server);
  const extraHeaders = options.headers ?? extraHeadersFor(options.server);
  const headers: Record<string, string> = { ...extraHeaders };
  if (options.token) {
    headers["Authorization"] = `Bearer ${options.token}`;
  }
  const requestId = request.id ?? crypto.randomUUID();
  const socket = options.createSocket
    ? options.createSocket(baseUrl, headers)
    : createSocket(baseUrl, headers, options.caCerts);
  const timeoutMs = options.timeoutMs ?? requestTimeoutMsFor(options.server);

  type QueueItem =
    | { kind: "message"; data: T }
    | { kind: "error"; error: Error }
    | { kind: "close" };

  const queue: QueueItem[] = [];
  let resolve: (() => void) | null = null;

  function enqueue(item: QueueItem) {
    queue.push(item);
    if (resolve) {
      resolve();
      resolve = null;
    }
  }

  function waitForItem(): Promise<void> {
    if (queue.length > 0) return Promise.resolve();
    return new Promise<void>((r) => {
      resolve = r;
    });
  }

  const timer = setTimeout(() => {
    try {
      socket.close();
    } catch { /* already closed */ }
    enqueue({
      kind: "error",
      error: new UserError(
        `Request timed out after ${timeoutMs}ms — if the server needs more time, set SWAMP_SERVE_TIMEOUT_MS to a higher value`,
      ),
    });
  }, timeoutMs);

  const onAbort = () => {
    clearTimeout(timer);
    try {
      socket.close();
    } catch { /* already closed */ }
    enqueue({ kind: "close" });
  };

  options.signal?.addEventListener("abort", onAbort, { once: true });

  socket.onerror = (event) => {
    const msg = event instanceof ErrorEvent ? event.message : "unknown";
    enqueue({ kind: "error", error: new UserError(`WebSocket error: ${msg}`) });
  };

  socket.onclose = () => {
    enqueue({ kind: "close" });
  };

  socket.onopen = () => {
    socket.send(JSON.stringify({ ...request, id: requestId }));
  };

  socket.onmessage = (event) => {
    if (typeof event.data !== "string") return;
    try {
      const message = JSON.parse(event.data) as Record<string, unknown>;
      if (typeof message !== "object" || message === null) return;
      if (message.id !== requestId) return;
      if (message.type === "error") {
        enqueue({
          kind: "error",
          error: new UserError(
            formatServerError(
              message.error as { code: string; message: string },
            ),
          ),
        });
        return;
      }
      if ("payload" in message) {
        enqueue({ kind: "message", data: message.payload as T });
      }
    } catch { /* not a protocol frame */ }
  };

  try {
    while (true) {
      await waitForItem();
      while (queue.length > 0) {
        const item = queue.shift()!;
        if (item.kind === "close") return;
        if (item.kind === "error") throw item.error;
        yield item.data;
        if (item.data.done) return;
      }
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    try {
      socket.close();
    } catch { /* already closed */ }
  }
}

export type LivenessLimits = Pick<
  ConnectionLivenessOptions,
  "pingAfterMs" | "answerWithinMs"
>;

export interface SubscribeServerOptions {
  readonly server: string;
  readonly token: string | undefined;
  readonly signal?: AbortSignal;
  readonly caCerts?: string[];
  readonly headers?: Record<string, string>;
  readonly liveness?: LivenessLimits;
}

/** a subscription serve has acknowledged; close is safe to call more than once */
export interface ServerSubscription {
  readonly events: AsyncGenerator<Record<string, unknown>>;
  close(): void;
}

/**
 * resolves once serve acknowledges the subscription, so events from then on
 * are queued even before the caller iterates; rejects, closing the socket,
 * on a server error, a close or an abort before that
 */
export async function openServerSubscription(
  options: SubscribeServerOptions,
  request: { type: string; payload?: unknown },
): Promise<ServerSubscription> {
  const baseUrl = toWebSocketUrl(options.server);
  const extraHeaders = options.headers ?? extraHeadersFor(options.server);
  const headers: Record<string, string> = { ...extraHeaders };
  if (options.token) {
    headers["Authorization"] = `Bearer ${options.token}`;
  }
  const requestId = crypto.randomUUID();

  type QueueItem =
    | { kind: "message"; data: Record<string, unknown> }
    | { kind: "error"; error: Error }
    | { kind: "close" };

  const queue: QueueItem[] = [];
  let wake: (() => void) | null = null;
  let subscriptionId: string | undefined;
  let closed = false;
  let settle: {
    resolve: () => void;
    reject: (error: Error) => void;
  } | null = null;

  function enqueue(item: QueueItem) {
    if (settle) {
      if (item.kind === "message") {
        queue.push(item);
        return;
      }
      const { reject } = settle;
      settle = null;
      close();
      reject(
        item.kind === "error"
          ? item.error
          : new UserError("The server closed the subscription before it began"),
      );
      return;
    }
    queue.push(item);
    if (wake) {
      wake();
      wake = null;
    }
  }

  function waitForItem(): Promise<void> {
    if (queue.length > 0) return Promise.resolve();
    return new Promise<void>((r) => {
      wake = r;
    });
  }

  const socket = createSocket(baseUrl, headers, options.caCerts);
  let liveness: ConnectionLiveness | undefined;

  function close() {
    if (closed) return;
    closed = true;
    liveness?.stop();
    options.signal?.removeEventListener("abort", onAbort);
    if (socket.readyState === WebSocket.OPEN && subscriptionId) {
      socket.send(JSON.stringify({
        type: "audit.unsubscribe",
        id: crypto.randomUUID(),
      }));
    }
    try {
      socket.close();
    } catch { /* already closed */ }
    queue.push({ kind: "close" });
    if (wake) {
      wake();
      wake = null;
    }
  }

  function onAbort() {
    if (settle) {
      enqueue({ kind: "error", error: new UserError("Subscription aborted") });
    } else {
      close();
    }
  }

  socket.onerror = (event) => {
    const msg = event instanceof ErrorEvent ? event.message : "unknown";
    enqueue({ kind: "error", error: new UserError(`WebSocket error: ${msg}`) });
  };

  socket.onclose = () => {
    enqueue({ kind: "close" });
  };

  socket.onopen = () => {
    if (closed) return;
    socket.send(JSON.stringify({ ...request, id: requestId }));
    liveness = watchConnection({
      ...options.liveness,
      ping: () => sendPing(socket),
      onSilent: () =>
        enqueue({
          kind: "error",
          error: new UserError("The server stopped answering"),
        }),
    });
  };

  socket.onmessage = (event) => {
    liveness?.received();
    if (typeof event.data !== "string") return;
    try {
      const message = JSON.parse(event.data) as Record<string, unknown>;
      if (typeof message !== "object" || message === null) return;

      if (message.type === "error" && message.id === requestId) {
        enqueue({
          kind: "error",
          error: new UserError(
            formatServerError(
              message.error as { code: string; message: string },
            ),
          ),
        });
        return;
      }

      if (
        message.type === "audit.subscribe" && message.id === requestId &&
        message.payload
      ) {
        const payload = message.payload as { subscriptionId: string };
        subscriptionId = payload.subscriptionId;
        if (settle) {
          const { resolve } = settle;
          settle = null;
          resolve();
        }
        return;
      }

      if (message.type === "audit.event" && message.payload) {
        enqueue({
          kind: "message",
          data: (message.payload as { event: Record<string, unknown> }).event,
        });
      }
    } catch { /* not a protocol frame */ }
  };

  async function* events(): AsyncGenerator<Record<string, unknown>> {
    try {
      while (true) {
        await waitForItem();
        while (queue.length > 0) {
          const item = queue.shift()!;
          if (item.kind === "close") return;
          if (item.kind === "error") throw item.error;
          yield item.data;
        }
      }
    } finally {
      close();
    }
  }

  return await new Promise<ServerSubscription>((resolve, reject) => {
    settle = {
      resolve: () => resolve({ events: events(), close }),
      reject,
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// deno-lint-ignore no-explicit-any
type AnyCommand = Command<any, any, any, any, any, any, any, any>;

/**
 * every command that takes --server must declare it: the TLS UnknownIssuer
 * guidance tells users to pass it, and resolveCaCertPath reads it from
 * Deno.args once Cliffy accepts it
 */
export const CA_CERT_FLAG = "--ca-cert <path:string>";
export const TOKEN_FILE_DESCRIPTION =
  "Path to a file containing the server token; mutually exclusive with --token (env: SWAMP_SERVER_TOKEN_FILE, used only for the server named by --server, SWAMP_SERVE_URL or SWAMP_SERVER_URL)";
export const CA_CERT_DESCRIPTION =
  "Path to PEM-encoded CA certificate to trust for TLS connections to the server (env: SWAMP_CA_CERT)";

export const SERVER_DESCRIPTION =
  "Run through a 'swamp serve' server (ws:// or http://) instead of locally; no local repo required (env: SWAMP_SERVE_URL or SWAMP_SERVER_URL; in a checkout whose datastore is format 3, only this flag or a profile runs it on serve, and the env makes serve its datastore's upstream). For proxy/tunnel pass-through headers see SWAMP_SERVE_EXTRA_HEADERS.";

/** for commands serve decides, which go to a named serve without --server */
export const DECIDED_ON_SERVE_SERVER_DESCRIPTION =
  "The 'swamp serve' server (ws:// or http://) to send this to; no local repo required. Without it, this goes to the serve named by SWAMP_SERVE_URL, SWAMP_SERVER_URL or serverAddress in .swamp.yaml, which every checkout in team mode has, and runs locally when none is named. For proxy/tunnel pass-through headers see SWAMP_SERVE_EXTRA_HEADERS.";

export const TOKEN_DESCRIPTION =
  "Server token in <name>.<secret> format; only applies with --server (overrides stored credentials and SWAMP_SERVER_TOKEN)";

export const DECIDED_ON_SERVE_TOKEN_DESCRIPTION =
  "Server token in <name>.<secret> format for the serve this command reaches, with or without --server (overrides stored credentials and SWAMP_SERVER_TOKEN)";

export interface RemoteOptionTexts {
  readonly server?: string;
  readonly token?: string;
}

export const DECIDED_ON_SERVE_OPTION_TEXTS: RemoteOptionTexts = {
  server: DECIDED_ON_SERVE_SERVER_DESCRIPTION,
  token: DECIDED_ON_SERVE_TOKEN_DESCRIPTION,
};

export function withRemoteOptions<T extends AnyCommand>(
  command: T,
  texts: RemoteOptionTexts = {},
): T {
  return command
    .option("--server <url:string>", texts.server ?? SERVER_DESCRIPTION)
    .option("--token <token:string>", texts.token ?? TOKEN_DESCRIPTION)
    .option(
      "--token-file <path:string>",
      TOKEN_FILE_DESCRIPTION,
    )
    .option(CA_CERT_FLAG, CA_CERT_DESCRIPTION) as T;
}

export function serverReloadCommand(server: string): string {
  return `swamp serve reload${formatCommandTarget({ server })}`;
}

const HANDSHAKE_PROBE_TIMEOUT_MS = 3_000;

/**
 * over TLS Deno's WebSocket negotiates HTTP/2, which hides a rejected
 * handshake's status; HTTP/1.1 shows it. The probe omits Authorization so it
 * cannot lock a token out
 */
export async function probeHandshakeStatus(
  wsUrl: string,
  headers: Record<string, string> = {},
  caCerts?: string[],
): Promise<number | undefined> {
  return (await probeHandshake(wsUrl, headers, caCerts)).status;
}

interface HandshakeProbe {
  status?: number;
  location?: string;
  retryAfter?: string;
  refused: boolean;
  /** serve's own reason for a 403 it gives a host or origin it does not trust */
  refusal?: string;
}

const ORIGIN_REFUSAL =
  /^Forbidden: ((?:untrusted|malformed) (?:host|origin): .*)$/;

function originRefusalMessage(wsUrl: string, refusal: string): string {
  return `${wsUrl} refused the connection (${refusal}); start serve with --trusted-hosts naming that host, or connect through an address serve trusts`;
}

// kept in step with isConnectionRefused in packages/client, which src cannot import
const REFUSED_PATTERN =
  /connection refused|ECONNREFUSED|os error (?:61|111|10061)\b/i;

// a WebSocket connect error reads "tcp connect error" for a refusal and a
// timeout alike; only the fetch error's cause chain names the refusal
function isConnectionRefused(error: unknown): boolean {
  for (let e = error, depth = 0; e != null && depth < 5; depth++) {
    const record = e as { message?: unknown; code?: unknown; cause?: unknown };
    if (record.code === "ECONNREFUSED") return true;
    if (
      typeof record.message === "string" && REFUSED_PATTERN.test(record.message)
    ) {
      return true;
    }
    e = record.cause;
  }
  return false;
}

/**
 * Why a connect to serve failed: nothing listens or a proxy answers
 * 502/503/504, no HTTP answer came at all, a 429, or any other answer.
 */
export interface ServeProbe {
  readonly state: "restarting" | "unreachable" | "limited" | "answered";
  /** what a 429 asked for */
  readonly retryAfterMs?: number;
}

export async function probeServe(
  wsUrl: string,
  headers: Record<string, string> = {},
  caCerts?: string[],
): Promise<ServeProbe> {
  const probe = await probeHandshake(wsUrl, headers, caCerts);
  if (probe.status === undefined) {
    return { state: probe.refused ? "restarting" : "unreachable" };
  }
  if (probe.status === 429) {
    const seconds = parseRetryAfter(probe.retryAfter ?? null);
    return {
      state: "limited",
      ...(seconds !== undefined && { retryAfterMs: seconds * 1_000 }),
    };
  }
  return {
    state: RESTART_STATUSES.has(probe.status) ? "restarting" : "answered",
  };
}

async function probeHandshake(
  wsUrl: string,
  headers: Record<string, string>,
  caCerts: string[] | undefined,
): Promise<HandshakeProbe> {
  let client: Deno.HttpClient | undefined;
  try {
    const effectiveCaCerts = caCerts ?? caCertsFor(wsUrl);
    client = createTlsHttpClient({
      http1: true,
      http2: false,
      ...(effectiveCaCerts?.length ? { caCerts: effectiveCaCerts } : {}),
    });
    const probeHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() !== "authorization") probeHeaders[name] = value;
    }
    const response = await fetch(toHttpUrl(wsUrl), {
      client,
      headers: {
        ...probeHeaders,
        "Upgrade": "websocket",
        "Connection": "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomWebSocketKey(),
      },
      // A WebSocket handshake never follows a redirect; following one would
      // carry the pass-through headers (often proxy credentials) elsewhere.
      redirect: "manual",
      signal: AbortSignal.timeout(HANDSHAKE_PROBE_TIMEOUT_MS),
    });
    const refusal = response.status === 403
      ? (await response.text()).slice(0, 512).trim().match(ORIGIN_REFUSAL)
        ?.[1]
      : (await response.body?.cancel(), undefined);
    const location = response.headers.get("location");
    const retryAfter = response.headers.get("retry-after");
    return {
      status: response.status,
      ...(location !== null && { location }),
      ...(retryAfter !== null && { retryAfter }),
      ...(refusal !== undefined && { refusal }),
      refused: false,
    };
  } catch (error) {
    return { refused: isConnectionRefused(error) };
  } finally {
    client?.close();
  }
}

function randomWebSocketKey(): string {
  let binary = "";
  for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function describeHandshakeStatus(
  wsUrl: string,
  statusCode: number,
  originalMessage: string,
  location?: string,
  refusal?: string,
): string {
  if (isRedirectStatus(statusCode)) {
    return describeRefusedRedirect(wsUrl, "", statusCode, location ?? null);
  }
  if (statusCode === 429) {
    return "Rate-limited by server — try again later";
  }
  if (statusCode === 403 && refusal !== undefined) {
    return originRefusalMessage(wsUrl, refusal);
  }
  if (statusCode === 401 || statusCode === 403) {
    return authFailedMessage(wsUrl);
  }
  if (statusCode >= 500) {
    const refusal = workspaceRefusalHintFor(wsUrl);
    return `Server error (HTTP ${statusCode}) while connecting to ${wsUrl} — check the server log for the cause${
      refusal === undefined ? "" : `. ${refusal}`
    }`;
  }
  return originalMessage;
}

function authFailedMessage(wsUrl: string): string {
  return loginHintFor(wsUrl);
}

/**
 * a 401/403 to the tokenless probe only shows the server wants a token; over
 * ws:// a rejected token would have carried its own status, over wss:// it may
 * be hidden behind HTTP/2, so auth guidance stays
 */
export function describeStatuslessFailure(
  wsUrl: string,
  originalMessage: string,
  probedStatus: number | undefined,
  sentToken: boolean,
  probedLocation?: string,
  probedRefusal?: string,
): string {
  if (probedStatus === undefined) return originalMessage;
  if (probedStatus === 403 && probedRefusal !== undefined) {
    return originRefusalMessage(wsUrl, probedRefusal);
  }
  if (probedStatus === 401 || probedStatus === 403) {
    if (!sentToken) return authFailedMessage(wsUrl);
    if (new URL(wsUrl).protocol === "wss:") {
      if (isHttp2RetryFailure(originalMessage)) {
        return tokenRefusedHintFor(wsUrl);
      }
      return `${authFailedMessage(wsUrl)} (${originalMessage})`;
    }
    return originalMessage;
  }
  return describeHandshakeStatus(
    wsUrl,
    probedStatus,
    originalMessage,
    probedLocation,
  );
}

/**
 * after a wss handshake over HTTP/1.1 is refused, Deno retries it over HTTP/2
 * and reports only the retry's error, so the refusal's status is lost
 */
function isHttp2RetryFailure(message: string): boolean {
  return message.includes("NoApplicationProtocol") ||
    message.includes("stream error received");
}

export async function classifyConnectionError(
  wsUrl: string,
  originalMessage: string,
  headers: Record<string, string>,
  caCerts: string[] | undefined,
): Promise<string> {
  return (await diagnoseConnectFailure(
    wsUrl,
    originalMessage,
    headers,
    caCerts,
  )).message;
}

/**
 * unreachable names why serve cannot have seen the request: nothing answered,
 * or a proxy answered 502/503/504 for it
 */
async function diagnoseConnectFailure(
  wsUrl: string,
  originalMessage: string,
  headers: Record<string, string>,
  caCerts: string[] | undefined,
): Promise<{ message: string; unreachable?: string }> {
  const statusMatch = originalMessage.match(/Invalid status code: (\d+)/);
  if (statusMatch) {
    // the server answered with a status of its own; the probe below only covers
    // connections that never got one
    const status = parseInt(statusMatch[1], 10);
    // the WebSocket error carries no Location or body; the tokenless probe
    // reads them
    const probe = isRedirectStatus(status) || status === 403
      ? await probeHandshake(wsUrl, headers, caCerts)
      : undefined;
    return {
      message: describeHandshakeStatus(
        wsUrl,
        status,
        originalMessage,
        probe?.location,
        probe?.refusal,
      ),
      ...(RESTART_STATUSES.has(status) && { unreachable: `HTTP ${status}` }),
    };
  }
  const tlsGuidance = diagnoseTlsMessage(originalMessage);
  if (tlsGuidance) return { message: tlsGuidance };
  const sentToken = Object.keys(headers).some((name) =>
    name.toLowerCase() === "authorization"
  );
  const probe = await probeHandshake(wsUrl, headers, caCerts);
  const probed = probe.status;
  const message = describeStatuslessFailure(
    wsUrl,
    originalMessage,
    probed,
    sentToken,
    probe.location,
    probe.refusal,
  );
  if (!message.includes(originalMessage)) {
    logger.debug`Connect failure reported as ${message}: ${originalMessage}`;
  }
  if (probed === undefined) {
    return probe.refused
      ? { message, unreachable: "not accepting connections" }
      : { message };
  }
  if (RESTART_STATUSES.has(probed)) {
    return { message, unreachable: `HTTP ${probed}` };
  }
  return { message };
}

/**
 * every client shares the process-wide rustls root store; caCerts are added on top,
 * so --ca-cert does not avoid a failing store read, only DENO_TLS_CA_STORE=mozilla
 * does. create is injected so the failure path can be tested
 */
export function createTlsHttpClient(
  options: Deno.CreateHttpClientOptions = {},
  create: typeof Deno.createHttpClient = Deno.createHttpClient,
): Deno.HttpClient {
  try {
    return create(options);
  } catch (e: unknown) {
    const detail = e instanceof Error ? e.message : String(e);
    if (options.caCerts?.length && storeLoadsWithout(options, create)) {
      throw caCertRejection(options.caCerts, detail);
    }
    throw new UserError(
      `Could not read the OS certificate store: ${detail} — swamp defaults ` +
        `DENO_TLS_CA_STORE to "system,mozilla"; re-run with ` +
        `DENO_TLS_CA_STORE=mozilla to use Deno's bundled roots instead ` +
        `(also pass --ca-cert /path/to/ca.pem if the server needs a ` +
        `private root)`,
    );
  }
}

/** a client built from the same options minus the CA certificates tells which input failed */
function storeLoadsWithout(
  options: Deno.CreateHttpClientOptions,
  create: typeof Deno.createHttpClient,
): boolean {
  const { caCerts: _caCerts, ...rest } = options;
  try {
    using _client = create(rest);
    return true;
  } catch {
    return false;
  }
}

function caCertRejection(caCerts: string[], detail: string): UserError {
  const state = httpClientState();
  const [path, read] =
    [...state.readCaCerts].find(([, { pem }]) => caCerts.includes(pem)) ?? [];
  const reason = `is not a valid PEM certificate: ${detail} — it must hold ` +
    `one or more "-----BEGIN CERTIFICATE-----" blocks of base64 DER`;
  if (path === undefined || read === undefined) {
    return new UserError(
      `The CA certificate file given by --ca-cert or SWAMP_CA_CERT ${reason}`,
    );
  }
  return markErrorPaths(
    new UserError(
      `The CA certificate file '${path}' given by ${read.source} ${reason}`,
    ),
    [path],
  );
}

const httpClientState = processRuntimeSlot<{
  wsHttpClient: Deno.HttpClient | undefined;
  /** by path, with where the path came from for the error a bad file gives */
  readCaCerts: Map<string, { readonly pem: string; readonly source: string }>;
  caCertClients: Map<string, Deno.HttpClient>;
}>(() => ({
  wsHttpClient: undefined,
  readCaCerts: new Map(),
  caCertClients: new Map(),
}));

/**
 * created on first use: creating it at module load crashed offline commands on
 * machines whose platform certificate store cannot be read
 */
export function getDefaultHttpClient(): Deno.HttpClient {
  const state = httpClientState();
  state.wsHttpClient ??= createTlsHttpClient();
  return state.wsHttpClient;
}

/** an empty value from either source counts as unset */
export function resolveCaCertPath(
  args: readonly string[],
  envPath: string | undefined,
): string | undefined {
  for (let i = 0; i < args.length; i++) {
    let flagPath: string | undefined;
    if (args[i] === "--ca-cert" && i + 1 < args.length) {
      flagPath = args[i + 1];
    } else if (args[i].startsWith("--ca-cert=")) {
      flagPath = args[i].slice("--ca-cert=".length);
    }
    if (flagPath) return flagPath;
  }
  return envPath || undefined;
}

const CA_CERT_SOURCE = "--ca-cert or SWAMP_CA_CERT";

/** for a connection a profile never configures, such as a worker's */
export function getEnvCaCerts(): string[] | undefined {
  const path = resolveCaCertPath(Deno.args, Deno.env.get("SWAMP_CA_CERT"));
  return path === undefined ? undefined : readCaCerts(path, CA_CERT_SOURCE);
}

export function caCertsFor(address: string): string[] | undefined {
  const flagPath = resolveCaCertPath(Deno.args, undefined);
  if (flagPath !== undefined) return readCaCerts(flagPath, CA_CERT_SOURCE);
  const chosen = caCertPathFor(address);
  if (chosen === undefined) return undefined;
  return readCaCerts(
    chosen.path,
    chosen.source === "SWAMP_CA_CERT" ? CA_CERT_SOURCE : chosen.source,
  );
}

function readCaCerts(path: string, source: string): string[] {
  const { readCaCerts: read } = httpClientState();
  const known = read.get(path);
  if (known !== undefined) return [known.pem];
  try {
    const pem = Deno.readTextFileSync(path);
    read.set(path, { pem, source });
    return [pem];
  } catch (e: unknown) {
    const detail = e instanceof Error ? e.message : String(e);
    throw markErrorPaths(
      new UserError(`Could not read CA certificate file '${path}': ${detail}`),
      [path, ...errorPaths(e)],
    );
  }
}

/**
 * forgets the certificates read, so a test that points SWAMP_CA_CERT at a fresh
 * CA reads it on every repeat
 */
export function resetEnvCaCertsForTesting(): void {
  httpClientState().readCaCerts.clear();
}

export function createSocket(
  url: string,
  headers?: Record<string, string>,
  caCerts?: string[],
): WebSocket {
  const effectiveCaCerts = caCerts ?? caCertsFor(url);
  let client: Deno.HttpClient;
  if (effectiveCaCerts?.length) {
    const { caCertClients } = httpClientState();
    const key = effectiveCaCerts.join("\n");
    client = caCertClients.get(key) ??
      createTlsHttpClient({ caCerts: effectiveCaCerts });
    caCertClients.set(key, client);
  } else {
    client = getDefaultHttpClient();
  }
  const opts: Record<string, unknown> = { client };
  if (headers && Object.keys(headers).length > 0) {
    opts.headers = headers;
  }
  return new WebSocket(url, opts);
}

/**
 * close code serve uses when it revokes a session's credential (token revoked,
 * rotated or deleted, or principal deprovisioned)
 */
const SESSION_REVOKED_CLOSE_CODE = 4003;

export function describeServerClose(event: CloseEvent): string {
  const parts: string[] = [];
  if (event.code !== 1000 && event.code !== 1005) {
    parts.push(`code ${event.code}`);
  }
  if (event.reason) {
    parts.push(event.reason);
  }
  return parts.length > 0 ? ` (${parts.join(": ")})` : "";
}

export function diagnoseTlsMessage(
  message: string,
): string | undefined {
  if (message.includes("CaUsedAsEndEntity")) {
    return (
      `TLS certificate rejected: the server certificate has ` +
      `basicConstraints CA:TRUE, which is invalid for a server ` +
      `(end-entity) certificate. Regenerate with ` +
      `"basicConstraints=critical,CA:FALSE" — restart swamp serve ` +
      `to see the exact openssl command`
    );
  }

  if (message.includes("UnknownIssuer")) {
    return (
      `TLS certificate rejected: the server's certificate issuer is ` +
      `not trusted. If the server uses a self-signed certificate or a ` +
      `private CA, pass it with --ca-cert /path/to/ca.pem or set ` +
      `SWAMP_CA_CERT=/path/to/ca.pem`
    );
  }

  if (message.includes("BadSignature")) {
    return (
      `TLS certificate rejected: ${message} — the server's certificate ` +
      `names a trusted CA as its issuer, but that CA did not sign it. If ` +
      `you passed --ca-cert or SWAMP_CA_CERT, check that the file holds the ` +
      `CA that signed the server's certificate; otherwise a proxy that ` +
      `intercepts TLS may be re-signing the connection`
    );
  }

  if (message.includes("not valid for name")) {
    return (
      `TLS certificate rejected: the server's certificate does not ` +
      `match the hostname you connected to. Check that the URL matches ` +
      `the certificate's subject or SAN entries`
    );
  }

  if (message.includes("expired") || message.includes("NotValidYet")) {
    return `TLS certificate rejected: ${message}`;
  }

  if (message.includes("invalid peer certificate")) {
    return `TLS certificate rejected: ${message}`;
  }

  return undefined;
}

function sendPing(socket: WebSocket): void {
  socket.send(
    JSON.stringify({ type: "connection.ping", id: crypto.randomUUID() }),
  );
}

interface OutboundRequest {
  type: "workflow.run" | "model.method.run" | "workflow.resume";
  payload: WorkflowRunPayload | ModelMethodRunPayload | WorkflowResumePayload;
}

type StreamOutcome =
  | { kind: "done" }
  | { kind: "disconnected"; closeDetail?: string; retryAfterSeconds?: number }
  | { kind: "elsewhere"; instanceId: string }
  | { kind: "interrupted"; instanceId: string; reason: string };

/**
 * an abort of a run on serve, kept across reconnections. Serve takes a cancel
 * that names a request as "stop watching"; only one that names the run stops it
 */
class RunStop {
  readonly confirmMs: number;
  /** learned from the stream, or given by the request that names a run */
  runId: string | undefined;
  /** the request reached serve, so a run may exist */
  sent = false;
  #deadline: number | undefined;
  #cancelsSent = 0;
  #firstCancelAt = 0;
  readonly #options: ServerRunOptions;
  readonly #request: OutboundRequest;
  readonly #log: (message: string) => void;
  readonly #listeners = new Set<() => void>();

  constructor(options: ServerRunOptions, request: OutboundRequest) {
    this.#options = options;
    this.#request = request;
    this.#log = options.log ?? getReconnectLogger();
    this.confirmMs = options.stopConfirmMs ?? STOP_CONFIRM_MS;
    if (request.type === "workflow.resume" && "runId" in request.payload) {
      this.runId = request.payload.runId;
    }
    if (options.signal?.aborted) this.#onAbort();
    else options.signal?.addEventListener("abort", this.#onAbort);
  }

  get requested(): boolean {
    return this.#deadline !== undefined;
  }

  /** what is left to confirm the stop; everything while none was asked for */
  remainingMs(): number {
    return this.#deadline === undefined
      ? Infinity
      : this.#deadline - Date.now();
  }

  /**
   * the run id to cancel now, or undefined when none is due. Counted over the
   * whole stop, so a connection that keeps dropping does not add to them
   */
  takeDueCancel(): string | undefined {
    if (!this.requested || !this.sent || this.runId === undefined) return;
    if (this.#cancelsSent > STOP_RESEND_RATIOS.length) return;
    const now = Date.now();
    if (this.#cancelsSent === 0) {
      this.#firstCancelAt = now;
    } else {
      const wait = this.confirmMs * STOP_RESEND_RATIOS[this.#cancelsSent - 1];
      if (now < this.#firstCancelAt + wait) return;
    }
    this.#cancelsSent++;
    return this.runId;
  }

  learnRunId(runId: string): void {
    const isNew = this.runId !== runId;
    this.runId = runId;
    if (isNew && this.requested) this.#log(`Stopping run ${runId}...`);
  }

  onRequested(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  unconfirmed(detail?: string): UserError {
    const why = detail ? ` (${detail})` : "";
    const { server } = this.#options;
    const target = formatCommandTarget({ server });
    if (this.runId === undefined) {
      return new RunStopUnconfirmedError(
        `Could not confirm that the run stopped${why}. The server sent no run ID, ` +
          `so it may have started. Check for it with: swamp run history${target}`,
      );
    }
    const next = this.#request.type === "model.method.run"
      ? `Check it with: swamp run history${target}. An admin of the server can cancel it: ` +
        `POST ${
          toHttpUrl(serverWithoutCredentials(server) ?? "")
        }/api/v1/cancel/method-run/${this.runId}`
      : `Cancel it with: swamp workflow cancel --run ${this.runId}${target}`;
    return new RunStopUnconfirmedError(
      `Could not confirm that run ${this.runId} stopped${why}, so it may still be going. ${next}`,
    );
  }

  dispose(): void {
    this.#options.signal?.removeEventListener("abort", this.#onAbort);
  }

  #onAbort = (): void => {
    if (this.requested) return;
    this.#deadline = Date.now() + this.confirmMs;
    if (this.sent) {
      const reason: unknown = this.#options.signal?.reason;
      const timedOut = reason instanceof DOMException &&
        reason.name === "TimeoutError";
      this.#log(
        `${timedOut ? "Timed out. " : ""}Stopping ${
          this.runId === undefined ? "the run" : `run ${this.runId}`
        }... Press Ctrl-C ${
          timedOut ? "twice" : "again"
        } to leave without waiting; the run may then go on.`,
      );
    }
    for (const listener of this.#listeners) listener();
  };
}

/** an abort that serve did not confirm: the run may still be going */
class RunStopUnconfirmedError extends UserError {}

interface FollowState {
  runId: string | undefined;
  lastSeq: number;
  /** this connection answered a ping, so it was more than briefly open */
  answeredPing: boolean;
}

/** the state object tracks the runId and last seen seq across reconnections */
async function* singleConnectionStream(
  options: ServerRunOptions,
  request: OutboundRequest | {
    type: "run.attach";
    payload: { runId: string; afterSeq: number };
  },
  state: FollowState,
  stop: RunStop,
): AsyncGenerator<
  { kind: string; [key: string]: unknown },
  StreamOutcome
> {
  const baseUrl = toWebSocketUrl(options.server);
  const extraHeaders = options.headers ?? extraHeadersFor(options.server);
  const headers: Record<string, string> = { ...extraHeaders };
  if (options.token) {
    headers["Authorization"] = `Bearer ${options.token}`;
  }
  const requestId = crypto.randomUUID();
  const socket = options.createSocket
    ? options.createSocket(baseUrl, headers)
    : createSocket(baseUrl, headers, options.caCerts);

  const queue: ServerMessage[] = [];
  let wake: (() => void) | null = null;
  let socketClosed = false;
  let closeDetail = "";
  let closeCode: number | undefined;
  let connectError: string | null = null;
  let silent = false;
  let liveness: ConnectionLiveness | undefined;
  const notify = () => {
    wake?.();
    wake = null;
  };

  socket.onmessage = (event) => {
    liveness?.received();
    if (typeof event.data !== "string") {
      return;
    }
    try {
      const message = JSON.parse(event.data) as ServerMessage;
      if (
        typeof message === "object" && message !== null &&
        "id" in message &&
        (message.id === requestId ||
          // serve answers a cancel it could not carry out under the run's id
          (stop.requested && message.type === "error" &&
            message.id === stop.runId))
      ) {
        queue.push(message);
        notify();
      }
    } catch {
      // Not a protocol frame — ignore.
    }
  };
  socket.onclose = (event) => {
    socketClosed = true;
    closeDetail = describeServerClose(event);
    closeCode = event.code;
    notify();
  };
  socket.onerror = (event) => {
    const detail = event instanceof ErrorEvent && event.message
      ? `: ${event.message}`
      : "";
    connectError = `Could not connect to ${baseUrl}${detail}`;
    notify();
  };

  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const opened = new Promise<void>((resolve, reject) => {
    // nothing is sent before the socket opens, so serve has run nothing
    const timer = setTimeout(() => {
      reject(
        new ServeUnreachableError(
          `Timed out connecting to ${baseUrl} after ${connectTimeoutMs}ms — is 'swamp serve' running?`,
          "connect timed out",
        ),
      );
    }, connectTimeoutMs);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    const earlyFail = (closeEvent?: CloseEvent) => {
      clearTimeout(timer);
      let message = connectError ??
        `Connection to ${baseUrl} closed before it opened`;
      if (closeEvent && !connectError) {
        message += describeServerClose(closeEvent);
      }
      reject(new UserError(message));
    };
    const prevClose = socket.onclose;
    socket.onclose = (event) => {
      prevClose?.call(socket, event);
      earlyFail(event);
    };
  });

  const attaching = request.type === "run.attach";
  const cancelIfDue = () => {
    if (socket.readyState !== WebSocket.OPEN) return;
    const runId = stop.takeDueCancel();
    if (runId !== undefined) {
      socket.send(JSON.stringify({ type: "cancel", id: runId }));
    }
  };
  const stopListening = stop.onRequested(() => {
    if (requestSent) cancelIfDue();
    notify();
  });
  let requestSent = false;

  try {
    try {
      await opened;
    } catch (err) {
      if (
        err instanceof UserError && (
          err.message.startsWith("Could not connect to") ||
          err.message.includes("closed before it opened")
        )
      ) {
        const failure = await diagnoseConnectFailure(
          baseUrl,
          err.message,
          headers,
          options.caCerts,
        );
        throw failure.unreachable === undefined
          ? new UserError(failure.message)
          : new ServeUnreachableError(failure.message, failure.unreachable);
      }
      throw err;
    }
    // nothing was sent, so nothing runs; a run already started is followed
    // again so that it can be cancelled
    if (stop.requested && !attaching) {
      throw new DOMException("Run was aborted", "AbortError");
    }
    socket.send(JSON.stringify({ ...request, id: requestId }));
    requestSent = true;
    stop.sent = true;
    liveness = watchConnection({
      ...options.liveness,
      ping: () => sendPing(socket),
      onAnswered: () => {
        state.answeredPing = true;
      },
      onSilent: () => {
        silent = true;
        notify();
      },
    });

    while (true) {
      cancelIfDue();
      if (
        stop.remainingMs() <= 0 &&
        // an answer that has already arrived still counts
        !queue.some((message) => message.type !== "event")
      ) {
        // a serve from before every run was detached never answers, and stops
        // the run when this connection closes
        throw stop.unconfirmed("the server did not confirm in time");
      }
      const message = queue.shift();
      if (message !== undefined) {
        if (message.type === "done") {
          return { kind: "done" as const };
        }
        if (message.type === "error") {
          if (message.error.code === "cancelled") {
            throw new DOMException("Run was cancelled", "AbortError");
          }
          if (message.id !== requestId) {
            throw stop.unconfirmed(message.error.message);
          }
          throw new ServerResponseError(message.error);
        }
        if (message.type === "run.elsewhere") {
          return {
            kind: "elsewhere" as const,
            instanceId: message.payload.instanceId,
          };
        }
        if (message.type === "run.interrupted") {
          return {
            kind: "interrupted" as const,
            instanceId: message.payload.instanceId,
            reason: message.payload.reason,
          };
        }
        if (message.type === "event") {
          const event = deserializeEvent(message.event);
          // a nested workflow's started event carries the child's run id; a
          // reconnect reattaches to the run this request started. an older
          // serve sends no parentRunId and keys the run on the child, which
          // this then follows
          if (
            typeof event === "object" && event !== null && "kind" in event &&
            "runId" in event && !("parentRunId" in event)
          ) {
            state.runId = event.runId as string;
            stop.learnRunId(state.runId);
            cancelIfDue();
          }
          if (
            typeof message.event === "object" && message.event !== null &&
            "seq" in message.event &&
            typeof message.event.seq === "number"
          ) {
            state.lastSeq = message.event.seq;
          }
          if (
            typeof event === "object" && event !== null && "kind" in event &&
            event.kind === "run.accepted"
          ) {
            continue;
          }
          yield event;
        }
        continue;
      }
      if (silent && !socketClosed && !state.runId) {
        if (stop.requested) {
          throw stop.unconfirmed("the server stopped answering");
        }
        throw new UserError(
          "The server stopped answering before it named the run, so the run may have started. " +
            `Check for it with: swamp run history${
              formatCommandTarget({ server: options.server })
            }`,
        );
      }
      if (socketClosed || silent) {
        // 4003: the server revoked this session's credential. Reconnecting
        // with the same credential cannot succeed, so report why instead.
        if (stop.requested && closeCode === SESSION_REVOKED_CLOSE_CODE) {
          throw stop.unconfirmed(`the server ended this session${closeDetail}`);
        }
        if (state.runId && closeCode === SESSION_REVOKED_CLOSE_CODE) {
          throw new UserError(
            `The server ended this session${closeDetail}. ` +
              "Check the run's final status with: swamp run history",
          );
        }
        if (state.runId) {
          return { kind: "disconnected" as const, closeDetail };
        }
        if (stop.requested) {
          throw stop.unconfirmed(`the connection closed${closeDetail}`);
        }
        throw new UserError(
          `Connection to the server closed before the run completed${closeDetail}`,
        );
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (stop.requested) {
          timer = setTimeout(resolve, Math.min(250, stop.confirmMs / 20));
        }
      });
      clearTimeout(timer);
    }
  } finally {
    liveness?.stop();
    stopListening();
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
}

async function* streamServerRun(
  options: ServerRunOptions,
  request: OutboundRequest,
): AsyncIterable<{ kind: string; [key: string]: unknown }> {
  if (options.signal?.aborted) {
    throw new DOMException("Run was aborted", "AbortError");
  }
  const stop = new RunStop(options, request);
  try {
    yield* followServerRun(options, request, stop);
  } finally {
    stop.dispose();
  }
}

async function* followServerRun(
  options: ServerRunOptions,
  request: OutboundRequest,
  stop: RunStop,
): AsyncIterable<{ kind: string; [key: string]: unknown }> {
  writeRemoteIndicator(options.server);
  await checkServeNamespace({
    server: options.server,
    token: options.token,
    signal: options.signal,
    headers: options.headers,
    caCerts: options.caCerts,
    createSocket: options.createSocket,
    sleep: options.sleep,
  }, request.type);
  const state: FollowState = {
    runId: undefined,
    lastSeq: 0,
    answeredPing: false,
  };
  const sleep = options.sleep ?? delay;
  const startWindow = new RetryWindow(
    options.restartRetryBudgetMs ?? START_RETRY_BUDGET_MS,
    options,
  );
  startWindow.begin();
  const notifyRestart = restartNotifier(options);
  const reattachWindow = new RetryWindow(
    options.reattachBudgetMs ?? remoteRunState().reattachBudgetMsForTesting ??
      REATTACH_BUDGET_MS,
    options,
  );
  let currentRequest: OutboundRequest | {
    type: "run.attach";
    payload: { runId: string; afterSeq: number; eventKinds: string[] };
  } = request;
  const log = options.log ?? getReconnectLogger();
  let lastNotice = "";
  const notifyReattach = (message: string) => {
    if (message === lastNotice) return;
    lastNotice = message;
    log(message);
  };
  // why the server closed the last connection, so a reconnect that fails can
  // say why
  let lastCloseDetail = "";

  while (true) {
    let outcome: StreamOutcome;
    let receivedEvents = false;
    state.answeredPing = false;
    try {
      const stream = singleConnectionStream(
        stop.requested
          ? {
            ...options,
            connectTimeoutMs: Math.max(
              1,
              Math.min(
                options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
                stop.remainingMs(),
              ),
            ),
          }
          : options,
        currentRequest,
        state,
        stop,
      );
      try {
        while (true) {
          const result = await stream.next();
          if (result.done) {
            outcome = result.value;
            break;
          }
          receivedEvents = true;
          yield result.value;
        }
      } finally {
        // A consumer that stops early ends this generator at the yield above;
        // the connection is closed with it rather than left open.
        await stream.return({ kind: "done" });
      }
    } catch (err) {
      if (
        !state.runId && err instanceof ServerResponseError &&
        notLeaderRefusal(err)?.inFlight === true
      ) {
        throw startMayHaveRun(err);
      }
      const refusal = receivedEvents ? undefined : startRefusal(err);
      if (refusal !== undefined && !state.runId) {
        const wait = startWindow.nextWait(refusal.retryAfterSeconds);
        if (wait === undefined) {
          throw withRetriedFor(err as UserError, startWindow);
        }
        notifyRestart(options.server, refusal.reason, startWindow.budgetMs);
        await sleep(wait, options.signal);
        continue;
      }
      // with the run id known, a follower losing its leader is a dropped
      // connection: attaching again never runs anything twice
      const leaderGone = state.runId !== undefined &&
          err instanceof ServerResponseError
        ? notLeaderRefusal(err)
        : undefined;
      if (refusal !== undefined || leaderGone !== undefined) {
        outcome = {
          kind: "disconnected",
          retryAfterSeconds: (refusal ?? leaderGone)?.retryAfterSeconds,
        };
      } else {
        if (
          stop.requested && state.runId && !receivedEvents &&
          currentRequest !== request && err instanceof UserError &&
          !(err instanceof RunStopUnconfirmedError)
        ) {
          throw stop.unconfirmed(err.message);
        }
        if (
          currentRequest !== request && !receivedEvents &&
          err instanceof ServerResponseError && err.code === "not_found"
        ) {
          throw new UserError(
            `Run ${state.runId} is no longer active on the server, so its result did not arrive. ` +
              `Check its final status with: swamp run history${
                formatCommandTarget({ server: options.server })
              }`,
            err.code,
          );
        }
        if (
          err instanceof UserError && lastCloseDetail && !receivedEvents &&
          !(err instanceof RunStopUnconfirmedError)
        ) {
          // A reconnect after the server closed the session failed — most
          // often because the token expired. Say why the session ended, not
          // just why the reconnect was refused.
          throw new UserError(
            `The server ended this session${lastCloseDetail} and reconnecting ` +
              `failed: ${err.message}. ` +
              "Check the run's final status with: swamp run history",
          );
        }
        if (
          !state.runId || err instanceof DOMException ||
          err instanceof UserError || !(err instanceof Error)
        ) {
          throw err;
        }
        const msg = err.message ?? "";
        if (
          !msg.includes("connect") && !msg.includes("closed") &&
          !msg.includes("Connection")
        ) {
          throw err;
        }
        outcome = { kind: "disconnected" };
      }
    }

    // a run can go hours without an event, so an answered ping counts too
    if (receivedEvents || state.answeredPing) {
      reattachWindow.reset();
      lastNotice = "";
      lastCloseDetail = "";
    }

    if (outcome.kind === "done") {
      return;
    }

    if (outcome.kind === "interrupted") {
      throw new UserError(
        `Run was interrupted — the instance running it (${outcome.instanceId}) ` +
          "is no longer active. " +
          "Check the run's final status with: swamp run history",
      );
    }

    if (stop.remainingMs() <= 0) {
      throw stop.unconfirmed("could not reconnect in time");
    }

    let wait: number | undefined;
    if (outcome.kind === "elsewhere") {
      wait = reattachWindow.nextWait(undefined, ELSEWHERE_RETRY_DELAY_MS);
      if (wait === undefined) {
        throw new UserError(
          "Run is on another instance but could not reach it within " +
            `${formatSeconds(reattachWindow.budgetMs)}. ` +
            "Check the run's final status with: swamp run history",
        );
      }
      notifyReattach(
        `Run is on another instance, retrying for up to ${
          formatSeconds(reattachWindow.budgetMs)
        }...`,
      );
    } else {
      if (outcome.closeDetail) lastCloseDetail = outcome.closeDetail;
      wait = reattachWindow.nextWait(outcome.retryAfterSeconds);
      if (wait === undefined) {
        throw new UserError(
          `Connection lost${lastCloseDetail} and could not reconnect within ` +
            `${formatSeconds(reattachWindow.budgetMs)}. ` +
            "Check the run's final status with: swamp run history",
        );
      }
      notifyReattach(
        `Connection dropped, reconnecting for up to ${
          formatSeconds(reattachWindow.budgetMs)
        }...`,
      );
    }
    try {
      await (stop.requested
        ? sleep(Math.min(wait, stop.remainingMs()))
        : sleep(wait, options.signal));
    } catch (err) {
      // told to stop while waiting: reconnect now, to cancel the run
      if (!stop.requested) throw err;
    }
    currentRequest = {
      type: "run.attach",
      payload: {
        runId: state.runId!,
        afterSeq: state.lastSeq,
        eventKinds: [...FAN_OUT_EVENT_KINDS],
      },
    };
  }
}

function getReconnectLogger(): (msg: string) => void {
  const isTty = Deno.stderr.isTerminal();
  return (msg: string) => {
    try {
      const prefix = isTty ? "\r\x1b[K" : "";
      Deno.stderr.writeSync(new TextEncoder().encode(`${prefix}${msg}\n`));
    } catch {
      // Ignore write errors (piped, closed, etc.)
    }
  };
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

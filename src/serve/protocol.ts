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

import type { GateState } from "../domain/workflows/gate_state.ts";
import type { JoinTokenView } from "../domain/serve/join_token.ts";
import type { ServeMemberRecord } from "../domain/serve/serve_member.ts";
import type { ServeMemberLiveRecord } from "../domain/serve/member_live_view.ts";
import type { HubLinkView } from "../domain/serve/hub_link.ts";
import type { HostedWorkspaceRefusal } from "../domain/serve/workspace_refusal.ts";
import type { HostGetData } from "./host/host_summary.ts";
import type {
  RepoFileListData,
  RepoFileReadData,
} from "../domain/apps/repo_file_reader.ts";
import type { WorkflowRecoverData } from "../libswamp/workflows/recover.ts";
import type { DatastoreLogData } from "../libswamp/datastores/log.ts";
import type { ShareSummary } from "../libswamp/serve/share_list.ts";
import type { ShareGetData } from "../libswamp/serve/share_get.ts";

export interface WorkflowRunPayload {
  /** kinds newer than old clients, sent only when listed */
  eventKinds?: string[];
  workflowIdOrName: string;
  inputs?: Record<string, unknown>;
  lastEvaluated?: boolean;
  verbose?: boolean;
  runtimeTags?: Record<string, string>;
  skipAllReports?: boolean;
  skipReportNames?: string[];
  skipReportLabels?: string[];
  reportNames?: string[];
  reportLabels?: string[];
  skipAllChecks?: boolean;
  skipCheckNames?: string[];
  skipCheckLabels?: string[];
  traceparent?: string;
  tracestate?: string;
  noSupersede?: boolean;
  /**
   * a retry with the same key gets the first start's run, not a new run; send
   * only to a server advertising the http-actions capability, since an older
   * one drops it
   */
  idempotencyKey?: string;
  /**
   * the client's inherited held-lock list, so a run requested by a step of this
   * server's own run skips that step's lock
   */
  lockHolderTokens?: string;
}

export const SERVE_CAPABILITY_LITERAL_INPUTS = "literal-inputs";

/** honours dataInputKeys on model.method.run */
export const SERVE_CAPABILITY_DATA_INPUTS = "data-inputs";

/** honours a method argument marked `.meta({ data: true })` */
export const SERVE_CAPABILITY_DATA_ARGUMENTS = "data-arguments";

export const SERVE_CAPABILITY_RESUME_FROM_JOB = "resume-from-job";

export const SERVE_CAPABILITY_SCHEDULE_CATCH_UP = "schedule-catch-up";

export const SERVE_CAPABILITY_SCHEDULE_TIMEZONE = "schedule-timezone";

export const SERVE_CAPABILITY_HTTP_ACTIONS = "http-actions";

/** an older serve ignores suspendedAt, deciding whichever attempt now waits */
export const SERVE_CAPABILITY_GATE_ATTEMPT = "gate-attempt";
export const SERVE_CAPABILITY_DECISION_RECEIPTS = "decision-receipts";

/** an older serve drops run.gc's workflow and collects every workflow's runs */
export const SERVE_CAPABILITY_RUN_GC_WORKFLOW = "run-gc-workflow";

/** an older serve drops a signal's scope and delivers it to whichever run holds the key */
export const SERVE_CAPABILITY_SIGNAL_SCOPE = "signal-scope";

/** a signal for a workflow's signal trigger key can start a run, answered started */
export const SERVE_CAPABILITY_SIGNAL_START = "signal-start";

/**
 * an older serve drops modelType from data requests and acts on the first
 * behavior of the name, so a delete or rename could change another's data
 */
export const SERVE_CAPABILITY_DATA_MODEL_TYPE = "data-model-type";

/** sets tags on a behavior that model.create or a direct run creates */
export const SERVE_CAPABILITY_DEFINITION_TAGS = "definition-tags";

/** answers workflow.create_from_draft */
export const SERVE_CAPABILITY_WORKFLOW_DRAFTS = "workflow-drafts";

/** the HTTP route for client reads too large for a WebSocket frame */
export const SERVE_REQUEST_PATH = "/api/v1/request";

export const MAX_HTTP_REQUEST_BODY_BYTES = 64 * 1024;

/** bearer only; a browser's ambient cookie never reaches this path */
export const SERVE_ACTION_PATH = "/api/v1/action";

export const SIGN_IN_CODE_REDEEM_PATH = "/auth/sign-in-code/redeem";

/** bearer only, and answered only when serve's mcp setting is on */
export const MCP_PATH = "/mcp";

// a workspace reads only this 404 as a refusal, so a proxy's 404 is not taken for one
export const SIGN_IN_CODE_REFUSED = "sign_in_code_refused";

export const AUTH_EXCHANGE_PATH = "/auth/exchange";

// above the signal route's limit, so a signal it takes is taken here
export const MAX_HTTP_ACTION_BODY_BYTES = 128 * 1024;

export const HTTP_ACTION_TYPES: ReadonlySet<string> = new Set([
  "workflow.run",
  "workflow.resume",
  "workflow.history.get",
  "workflow.approvals",
  "workflow.approve",
  "workflow.reject",
  "workflow.signal",
]);

/** a refusal of the HTTP route that the WebSocket would answer */
export const USE_WEBSOCKET_CODE = "use_websocket";

/** workspace.sign-in refusals: the CLI stops on these rather than going on */
export const NOT_A_HOST_ROOT_CODE = "not_a_host_root";
export const SIGN_IN_NOT_OFFERED_CODE = "sign_in_not_offered";
export const SIGN_IN_REFUSED_FOR_INTEGRATION_CODE =
  "sign_in_refused_for_integration";
export const SIGN_IN_REFUSED_FOR_PRINCIPAL_CODE =
  "sign_in_refused_for_principal";

/** ends a workspace.log follow; details.reason says why */
export const LOG_FOLLOW_ENDED_CODE = "log_follow_ended";
export const LOG_FOLLOW_LIMIT_CODE = "log_follow_limit";
export type WorkspaceLogFollowEndReason =
  | "access"
  | "deleted"
  | "owner_changed"
  | "session_ended"
  | "lagged";
export const SIGN_IN_REFUSED_FOR_CREDENTIAL_CODE =
  "sign_in_refused_for_credential";

export interface AppLaunchPayload {
  name: string;
}

export interface AppApprovePayload {
  name: string;
  /** Refuses the approval if the app now asks for anything else. */
  capabilityKey?: string;
}

export interface AppRevokePayload {
  name: string;
}

/** Methods an app may run on one behavior, or with no behavior on any of the type; a request by a named entry's name is decided by that entry alone. */
export interface AppMethodEntry {
  behavior?: string;
  type: string;
  methods: readonly string[];
}

export interface AppListEntry {
  name: string;
  title: string;
  state: "pending" | "enabled" | "changed";
  origin: "extension" | "source" | "local";
  built: boolean;
  dev: boolean;
  version?: string;
  capabilities: readonly string[];
  run: readonly string[];
  methods: readonly AppMethodEntry[];
  files: readonly string[];
  capabilityKey: string;
  approvedBy?: string;
  approvedAt?: string;
  platform: string;
  platformProblem?: string;
  declaredPlatformProblem?: string;
}

export interface AppListData {
  apps: readonly AppListEntry[];
  problems: readonly { path: string; message: string }[];
}

export interface AppLaunchData {
  name: string;
  title: string;
  /** Relative to the server, or a loopback URL for a dev server. */
  url: string;
  capabilities: readonly string[];
  run: readonly string[];
  methods: readonly AppMethodEntry[];
  files: readonly string[];
}

export interface AppApproveData {
  name: string;
  capabilities: readonly string[];
  run: readonly string[];
  methods: readonly AppMethodEntry[];
  files: readonly string[];
  capabilityKey: string;
  approvedBy: string;
  approvedAt: string;
}

export interface AppRevokeData {
  name: string;
  revoked: boolean;
}

export interface AppListResponse {
  data: AppListData;
  /** Whether this viewer may approve and revoke apps. */
  canManage: boolean;
  /** Whether this viewer sees every app, its approval and its problems. */
  canReview: boolean;
  /** For a reviewer who cannot manage: the listed apps this viewer may open. */
  openable?: string[];
}

export interface AppLaunchResponse {
  data: AppLaunchData;
}

export interface AppApproveResponse {
  data: AppApproveData;
}

export interface AppRevokeResponse {
  data: AppRevokeData;
}

/**
 * reads whose replies grow without bound; the CLI sends these over
 * SERVE_REQUEST_PATH, every other request stays on the WebSocket
 */
export const HTTP_REQUEST_TYPES: ReadonlySet<string> = new Set([
  "data.get",
  "data.query",
  "data.list",
  "data.versions",
  "model.output.data",
  "model.output.logs",
  "model.output.search",
  "model.method.history.get",
  "model.method.history.logs",
  "model.method.history.search",
  "workflow.history.get",
  "workflow.history.logs",
  "workflow.history.search",
  "report.get",
]);

export interface ModelMethodRunPayload {
  modelIdOrName: string;
  methodName: string;
  inputs?: Record<string, unknown>;
  /**
   * treat inputs as data, never evaluating expression text; send only to a
   * server advertising the literal-inputs capability, as an older one ignores
   * the field and evaluates
   */
  literalInputs?: boolean;
  /**
   * dotted input keys that are data, as --input-data writes them; send only to
   * a server advertising the data-inputs capability, as an older one ignores
   * them
   */
  dataInputKeys?: string[];
  lastEvaluated?: boolean;
  runtimeTags?: Record<string, string>;
  typeArg?: string;
  definitionName?: string;
  /**
   * tags set on the definition when a direct run creates it; send only to a
   * server advertising the definition-tags capability
   */
  definitionTags?: Record<string, string>;
  /** refuses the run unless the behavior it acts on is of this type, or one of these */
  expectedType?: string | string[];
  skipAllReports?: boolean;
  skipReportNames?: string[];
  skipReportLabels?: string[];
  reportNames?: string[];
  reportLabels?: string[];
  skipAllChecks?: boolean;
  skipCheckNames?: string[];
  skipCheckLabels?: string[];
  traceparent?: string;
  tracestate?: string;
  /**
   * the client's inherited held-lock list, so a run requested by a step of this
   * server's own run skips that step's lock
   */
  lockHolderTokens?: string;
}

export interface AccessGrantListPayload {
  subject?: string;
  resource?: string;
}

export interface AccessGroupListPayload {
  name?: string;
}

export interface AccessCheckPayload {
  subject: string;
  action: string;
  resource: string;
  collectives?: string[];
  groups?: string[];
  method?: string;
}

export interface AccessCanIPayload {
  action?: string;
  resource?: string;
  method?: string;
}

export interface DataGetPayload {
  modelIdOrName?: string;
  /**
   * With `modelIdOrName`, read the behavior of this type only, for a name
   * behaviors of several types share (a federation member's
   * `swamp/serve-share` beside its `swamp/serve-member`).
   */
  modelType?: string;
  dataName?: string;
  workflowName?: string;
  runId?: string;
  version?: number;
  includeContent?: boolean;
}

/** the CLI's own data.get; apps and the published client never send inParts */
export interface DataGetInPartsPayload extends DataGetPayload {
  /**
   * answer with the content in data.get.part frames before the reply, so no
   * frame holds it all; a serve that predates it drops the key and replies whole
   */
  inParts?: boolean;
}

export interface DataQueryPayload {
  predicate: string;
  limit?: number;
  select?: string;
  /**
   * orders matches by createdAt or tags.<key>, compared as strings, or size,
   * compared as a number, with the item identity as tie-break
   */
  sort?: { field: string; direction: "asc" | "desc" };
  /**
   * The `nextCursor` a previous page of the same sorted query returned; the
   * response's `data.nextCursor` is set when a sorted page filled its limit.
   */
  cursor?: string;
}

/** the CLI's own data.query; apps and the published client never send inParts */
export interface DataQueryInPartsPayload extends DataQueryPayload {
  /**
   * answer with the matches in data.query.part frames before the reply, so no
   * frame holds them all; a serve that predates it drops the key and replies whole
   */
  inParts?: boolean;
}

export interface DataListPayload {
  modelIdOrName?: string;
  /** read the behavior of this type only, for a name several types share */
  modelType?: string;
  workflowName?: string;
  runId?: string;
  typeFilter?: string;
}

export interface ModelSearchPayload {
  query?: string;
  includeInternal?: boolean;
  /** also behaviors created by running a type; a search by state always does */
  includeAuto?: boolean;
  /** only behaviors in one of these lifecycle states; experimental */
  state?: string[];
  /** with state, runs adopt where the caller may run the behavior */
  adopt?: boolean;
}

export interface ModelMethodDescribePayload {
  modelIdOrName: string;
  methodName: string;
}

export interface WorkflowSearchPayload {
  query?: string;
  limit?: number;
  offset?: number;
  /** only workflows with guidance, counted before paging */
  hasGuidance?: boolean;
}

export interface VaultGetPayload {
  vaultNameOrId: string;
  vaultType?: string;
}

export interface VaultPutPayload {
  vaultName: string;
  key: string;
  value: string;
  force?: boolean;
  refreshFrom?: string;
  refreshTtlMs?: number;
  clearRefresh?: boolean;
  labels?: Record<string, string>;
}

export interface VaultDeletePayload {
  vaultName: string;
  key: string;
  force?: boolean;
}

export interface AuditTimelinePayload {
  hours?: number;
  showAll?: boolean;
  sessionId?: string;
  includeDiagnostic?: boolean;
}

export interface AuditQueryPayload {
  since?: string;
  until?: string;
  principal?: string;
  category?: string;
  action?: string;
  /** an event matches when its action is any of these: 1 to 32 entries */
  actions?: string[];
  outcome?: string;
  resource?: string;
  limit?: number;
  /** with newest, the page before this event; without, the page after it */
  cursor?: string;
  newest?: boolean;
}

export interface AuditVerifyPayload {
  since?: string;
  until?: string;
}

export interface AuditReportPayload {
  name: string;
  from: string;
  to: string;
}

export interface AuditReportResponse {
  name: string;
  description: string;
  from: string;
  to: string;
  generatedAt: string;
  markdown: string;
  data: Record<string, unknown>;
}

export interface AuditExportPayload {
  from: string;
  to: string;
  format?: "json" | "cef" | "csv";
  principal?: string;
  category?: string;
  action?: string;
  outcome?: string;
  resource?: string;
}

export interface AuditExportResponse {
  events?: readonly Record<string, unknown>[];
  data?: string;
  format: string;
  count: number;
  truncated?: boolean;
  streaming?: boolean;
  done?: boolean;
}

export interface CommitsSubscribePayload {
  cursor: number;
  /**
   * what the subscriber's copy understands, as the x-swamp-datastore-features
   * header; a commit's lease ops are sent only to a subscriber that names
   * lease-ops
   */
  features?: string[];
}

/**
 * cursor moves past commits the caller may not read; head is the last cursor
 * the feed may send now; the stream ends with commits_compacted (reload base
 * from point), or commits_lagged or commit_feed_failed (resubscribe from last
 * cursor)
 */
export interface CommitsSubscribeFrame {
  changes: { cursor: number; commit: Record<string, unknown> }[];
  cursor: number;
  head: number;
  done: false;
  /** sent once, to a subscriber that named leader-stepping-down */
  steppingDown?: true;
}

export type DataChangeKind = "saved" | "deleted" | "renamed";

export interface DataChange {
  /** The commit's position; subscribe again from it to resume after it. */
  cursor: number;
  /** When the write was committed, as serve's clock saw it. */
  at: string;
  behavior: string;
  type: string;
  name: string;
  /** The version saved or removed; absent when a whole name went. */
  version?: number;
  change: DataChangeKind;
  to?: string;
}

export interface DataSubscribePayload {
  /** Resume after this cursor; from now when absent. */
  cursor?: number;
  /** Behavior names to hear about; any the caller may read when absent. */
  behaviors?: string[];
  /** Behavior types to hear about; any when absent. */
  types?: string[];
}

export interface DataSubscribeFrame {
  changes: DataChange[];
  /** The last position read; subscribe again from it after a disconnect. */
  cursor: number;
  head: number;
  done: false;
}

export interface CommitsHeadResponse {
  cursor: number;
}

export interface AuditSubscribePayload {
  categories?: string[];
  principals?: string[];
  actions?: string[];
  outcomes?: string[];
  resourceKind?: string;
}

export interface AuditEventPayload {
  event: Record<string, unknown>;
}

export interface AuditSubscribeResponse {
  subscriptionId: string;
}

export interface SummarisePayload {
  since?: string;
  limit?: number;
}

export interface ReportGetPayload {
  reportName: string;
  model?: string;
  workflow?: string;
  version?: number;
  variant?: string;
}

export interface ReportSearchPayload {
  query?: string;
  model?: string;
  workflow?: string;
  scope?: string;
  type?: string;
  labels?: string[];
}

export interface ReportDescribePayload {
  reportName: string;
}

export interface ReportTypeSearchPayload {
  query?: string;
}

export interface DataSearchPayload {
  query?: string;
  type?: string;
  lifetime?: string;
  lifecycle?: string;
  ownerType?: string;
  workflow?: string;
  model?: string;
  contentType?: string;
  since?: string;
  output?: string;
  run?: string;
  streaming?: boolean;
  tags?: Record<string, string>;
  limit?: number;
}

export interface ModelLifecycleHistoryPayload {
  modelIdOrName: string;
  limit?: number;
  before?: number;
}

export interface DataVersionsPayload {
  modelIdOrName: string;
  /** read the behavior of this type only, for a name several types share */
  modelType?: string;
  dataName: string;
}

export interface DataDeletePayload {
  modelIdOrName: string;
  /**
   * act on the behavior of this type only, for a name several types share;
   * send only to a server advertising the data-model-type capability
   */
  modelType?: string;
  dataName: string;
  version?: number;
  /** delete a result a surviving log still shows */
  force?: boolean;
}

export interface DataRenamePayload {
  modelIdOrName: string;
  /**
   * act on the behavior of this type only, for a name several types share;
   * send only to a server advertising the data-model-type capability
   */
  modelType?: string;
  oldName: string;
  newName: string;
}

export interface ModelGetPayload {
  modelIdOrName: string;
  /** asks for the stored definition, which a caller who may not edit never gets */
  withDefinition?: boolean;
  withLifecycleGraph?: boolean;
}

export interface ModelCreatePayload {
  typeArg: string;
  name?: string;
  globalArguments?: Record<string, unknown>;
  /** send only to a server advertising the definition-tags capability */
  tags?: Record<string, string>;
}

export interface ModelDeletePayload {
  modelIdOrName: string;
  force?: boolean;
}

export interface ModelLifecycleSetPayload {
  modelIdOrName: string;
  state: string;
}

export interface ModelOutputGetPayload {
  outputIdOrModelName: string;
}

export interface ModelOutputDataPayload {
  outputIdArg: string;
  name?: string;
  field?: string;
  version?: number;
}

/** the CLI's own model.output.data; the published client never sends inParts */
export interface ModelOutputDataInPartsPayload extends ModelOutputDataPayload {
  /**
   * answer with the output's value as JSON text in model.output.data.part frames
   * before the reply; a serve that predates it drops the key and replies whole
   */
  inParts?: boolean;
}

export interface ModelOutputLogsPayload {
  outputIdArg: string;
  tail?: number;
}

export interface ModelUsageSummaryPayload {
  since?: string;
  until?: string;
  recentLimit?: number;
}

export interface ExecutionSearchPayload {
  /** "workflow", "behavior"; both when absent. */
  kinds?: string[];
  query?: string;
  since?: string;
  until?: string;
  statuses?: string[];
  /** This or `triggerSources` leaves behavior runs out. */
  workflows?: string[];
  triggerSources?: string[];
  offset?: number;
  /** 0 to 100; 25 when absent. */
  limit?: number;
  timeline?: boolean;
}

export interface ModelOutputSearchPayload {
  query?: string;
  model?: string;
  since?: string;
  until?: string;
  /**
   * At most this many results, most recent first, counted among the outputs
   * the caller may read.
   */
  limit?: number;
}

export interface ModelMethodHistoryGetPayload {
  outputIdOrModelName: string;
}

export interface ModelMethodHistoryLogsPayload {
  outputIdOrModelName: string;
  tail?: number;
}

export interface ModelMethodHistorySearchPayload {
  query?: string;
}

export interface ModelValidatePayload {
  modelIdOrName?: string;
  labels?: string[];
  method?: string;
}

export interface ModelEvaluatePayload {
  modelIdOrName?: string;
}

export interface WorkflowGetPayload {
  workflowIdOrName: string;
  /** asks for the stored definition too */
  withDefinition?: boolean;
  /** asks for the effective run retention; an older serve leaves it out */
  withRunRetention?: boolean;
}

export interface WorkflowHistoryGetPayload {
  workflowIdOrName: string;
  /**
   * reads every resource past the run's attribute budget, for a caller that
   * keeps only merged step outputs; the reply carries no artifact attributes
   */
  allAttributes?: boolean;
  /** names a run by its full id: no scan, no workflow fallback, no outputs */
  exactRun?: boolean;
}

export interface WorkflowHistoryLogsPayload {
  runIdOrWorkflow: string;
  tail?: number;
}

export interface WorkflowHistorySearchPayload {
  query?: string;
  workflow?: string;
  inputs?: Record<string, string>;
  filter?: string;
}

export interface WorkflowRunSearchPayload {
  query?: string;
  since?: string;
  until?: string;
  status?: string;
  workflow?: string;
  /** Runs of any of these workflows, by exact name; empty filters nothing. */
  workflows?: string[];
  triggerSource?: string;
  /** Runs with any of these statuses; with `status`, both must hold. */
  statuses?: string[];
  /** Runs with any of these trigger sources; with `triggerSource`, both hold. */
  triggerSources?: string[];
  tags?: Record<string, string>;
  inputs?: Record<string, string>;
  limit?: number;
  offset?: number;
}

/**
 * Asks for run counts across workflows. Counts only runs the caller may
 * read. Every field is optional.
 */
export interface WorkflowRunSummaryPayload {
  since?: string;
  until?: string;
  workflows?: string[];
  triggerSource?: string;
  triggerSources?: string[];
  recentLimit?: number;
  timeline?: boolean;
}

export interface WorkflowSchemaPayload {
  workflowIdOrName?: string;
}

export interface GateTargetPayload {
  stepName: string;
  jobName?: string;
  strictGate?: boolean;
  /**
   * send only to a server advertising the gate-attempt capability; an older one
   * ignores it
   */
  suspendedAt?: string;
}

export interface WorkflowApprovePayload extends GateTargetPayload {
  idempotencyKey?: string;
  workflowIdOrName: string;
  reason?: string;
  runId?: string;
  decidedBy?: string;
}

/**
 * exactly one of the two addresses is sent; the payload is untrusted and
 * checked by the wait
 */
export type WorkflowSignalPayload =
  | {
    waitId: string;
    payload: unknown;
    idempotencyKey?: string;
  }
  | {
    workflow: string;
    key: string;
    /**
     * send only to a server advertising the signal-scope capability; an older
     * one ignores it and signals whichever run holds the key
     */
    scope?: string;
    payload: unknown;
    /**
     * true from a client that reads a pending reply; older clients read data of
     * every reply, so without it the server holds nothing and refuses
     * no_open_wait
     */
    acceptsPending?: boolean;
    /**
     * true from a client that reads an accepted reply; a caller who may signal
     * but not read gets it for an acceptEarly key, and without this is refused
     * upgrade_required with nothing delivered or stored
     */
    acceptsReceipt?: boolean;
    /**
     * true from a client that reads a started reply; without it a signal that
     * starts a run is answered with the receipt alone, or refused
     * upgrade_required when the client cannot read that either
     */
    acceptsStarted?: boolean;
    idempotencyKey?: string;
  };

export interface WorkflowWaitsPayload {
  includeSignalled?: boolean;
  /**
   * also list signals by key held for the next wait of their key, under
   * pending, each only to a caller who may read its workflow
   */
  includePending?: boolean;
}

export interface WorkflowRejectPayload extends GateTargetPayload {
  idempotencyKey?: string;
  workflowIdOrName: string;
  reason?: string;
  runId?: string;
  decidedBy?: string;
}

export interface WorkflowRecoverPayload {
  workflowIdOrName: string;
  runId?: string;
  acknowledgeUnknown?: boolean;
  assessOnly?: boolean;
}

export interface WorkflowCancelPayload {
  runId: string;
  workflowIdOrName?: string;
  reason?: string;
}

export interface WorkflowResumePayload {
  /** kinds newer than old clients, sent only when listed */
  eventKinds?: string[];
  workflowIdOrName: string;
  runId?: string;
  from?: string;
  /**
   * send only to a server advertising the resume-from-job capability; an older
   * one ignores the field and resets the from step in every job that has it
   */
  fromJob?: string;
  /** resumes only a suspended run, so a retry can't re-run a failed run */
  suspendedOnly?: boolean;
  inputs?: Record<string, unknown>;
  traceparent?: string;
  tracestate?: string;
  lockHolderTokens?: string;
}

export interface VaultDescribePayload {
  vaultNameOrId: string;
  vaultType?: string;
}

export interface VaultInspectPayload {
  vaultName: string;
  key: string;
}

export interface VaultListKeysPayload {
  vaultName?: string;
}

export interface VaultSearchPayload {
  query?: string;
}

export interface VaultAnnotatePayload {
  vaultName: string;
  key: string;
  url?: string;
  notes?: string;
  labels?: Record<string, string>;
  removeLabels?: string[];
  clear?: boolean;
}

/** Needs read on access:swamp/repo-files; an app also needs a files: pattern for the path. */
export interface FileReadPayload {
  path: string;
  /** "text" (the default) must be UTF-8; "bytes" comes back as base64. */
  encoding?: "text" | "bytes";
  ifDigest?: string;
}

export interface FileListPayload {
  /** An app may leave this out for all of its own files: patterns. */
  patterns?: string[];
}

export interface FileReadResponse {
  data: RepoFileReadData;
}

export interface FileListResponse {
  data: RepoFileListData;
}

export interface WorkerListPayload {
  showAll?: boolean;
  /**
   * Also return disconnected workers that disconnected within this many
   * milliseconds (at most 24h, the worker GC default). Ignored with `showAll`.
   */
  disconnectedWithinMs?: number;
}

export type WorkerQueueListPayload = Record<string, never>;

export interface WorkerLeaseListPayload {
  dispatchIds?: string[];
  endedWithinMs?: number;
}

export interface WorkerVerifyPayload {
  workerName?: string;
  labels?: Record<string, string>;
}

export interface WorkerPrunePayload {
  gracePeriodMs?: number;
  dryRun?: boolean;
}

/** names one hosted workspace on a host's root */
export interface WorkspaceNamePayload {
  name: string;
}

export interface WorkspaceLogPayload {
  name: string;
  /** 1 to 1000, 200 when left out */
  lines?: number;
  /** keep sending new lines until the caller cancels or the follow ends */
  follow?: boolean;
}

export type DatastoreStatusPayload = Record<string, never>;

export interface DatastoreLogPayload {
  since?: number;
  limit?: number;
}

export type ExtensionListPayload = Record<string, never>;

export interface ExtensionSearchPayload {
  query?: string;
  collective?: string;
  platform?: string | string[];
  label?: string | string[];
  contentType?: string | string[];
  channel?: string | string[];
  sort?: string;
  perPage?: number;
  page?: number;
}

export interface ExtensionInfoPayload {
  extensionName: string;
}

export type ExtensionInstallPayload = Record<string, never>;

export interface ExtensionPullPayload {
  extensionName: string;
  force?: boolean;
  channel?: string;
  /** false leaves installed dependencies at their current versions */
  upgradeDependencies?: boolean;
}

export interface ExtensionRmPayload {
  extensionName: string;
}

export type ExtensionOutdatedPayload = Record<string, never>;

export interface ExtensionUpdatePayload {
  extensionName?: string;
  checkOnly?: boolean;
  /** false updates only the named extension, leaving its dependencies */
  upgradeDependencies?: boolean;
}

export interface DatastoreClaimPayload {
  address: string;
}

export interface DatastoreSetupExtensionPayload {
  type: string;
  config: Record<string, unknown>;
  skipMigration?: boolean;
  hydrationStrategy?: string;
  namespace?: string;
  timeout?: number;
}

export interface VaultMigratePayload {
  vaultName: string;
  targetType: string;
  targetConfig?: Record<string, unknown>;
}

export type AccessTokenListPayload = Record<string, never>;

export interface AccessTokenRevokePayload {
  name: string;
}

export interface AccessTokenRotatePayload {
  name: string;
  durationMs?: number;
  vaultName?: string;
}

export interface AccessTokenMintPayload {
  name: string;
  principalId: string;
  principalEmail: string;
  durationMs: number;
}

export interface AccessTokenRevealPayload {
  name: string;
}

export interface ModelEditPayload {
  modelIdOrName: string;
  content?: string;
  /**
   * States that a `name` differing from the stored one is an intended
   * rename. It grants nothing: the edited name is still authorized.
   */
  allowRename?: boolean;
}

export interface ModelTypeDescribePayload {
  typeArg: string;
}

export interface ModelTypeSearchPayload {
  query?: string;
}

export interface WorkflowCreatePayload {
  name: string;
}

/**
 * a request of its own: an older serve would drop a field of workflow.create
 * and save the example workflow
 */
export interface WorkflowCreateFromDraftPayload {
  /** wins over the name in the workflow */
  name: string;
  workflow: Record<string, unknown>;
}

export interface WorkflowDeletePayload {
  workflowIdOrName: string;
}

export interface WorkflowEditPayload {
  workflowIdOrName: string;
  content?: string;
  /**
   * States that a `name` differing from the stored one is an intended
   * rename. It grants nothing: the edited name is still authorized.
   */
  allowRename?: boolean;
}

export interface WorkflowValidatePayload {
  workflowIdOrName?: string;
}

export interface WorkflowEvaluatePayload {
  workflowIdOrName?: string;
  inputs?: Record<string, unknown>;
}

export interface WorkflowTriggerSetPayload {
  workflowName: string;
  schedule: string;
  timezone?: string;
  inputs?: Record<string, unknown>;
  catchUp?: TriggerCatchUp;
}

export interface WorkflowTriggerGetPayload {
  workflowName: string;
}

export interface WorkflowTriggerRemovePayload {
  workflowName: string;
}

export interface WorkflowSchedulePausePayload {
  workflowIdOrName: string;
  reason?: string;
  until?: string;
}

export interface WorkflowScheduleResumePayload {
  workflowIdOrName: string;
}

export type WorkflowScheduleListPayload = Record<string, never>;

export interface TriggerCatchUp {
  readonly policy: "none" | "latest";
  readonly maxDelay?: string;
}

export interface EffectiveTrigger {
  readonly schedule: string | null;
  /** the zone schedule is read in; null is the serve host's zone */
  readonly timezone: string | null;
  readonly inputs: Record<string, unknown>;
  readonly catchUp: TriggerCatchUp | null;
}

export interface WorkflowTriggerGetResult {
  readonly workflowName: string;
  readonly builtIn: EffectiveTrigger | null;
  readonly override: {
    readonly schedule?: string;
    readonly timezone?: string;
    readonly inputs?: Record<string, unknown>;
    readonly catchUp?: TriggerCatchUp;
  } | null;
  readonly effective: EffectiveTrigger;
  /** the workflow's own signal trigger; serve.yaml cannot override one */
  readonly signal?: {
    readonly key: string;
    readonly scope?: string;
    readonly inputs: Record<string, unknown>;
  };
}

export interface VaultCreatePayload {
  vaultType: string;
  name: string;
  config?: Record<string, unknown>;
  auditReads?: boolean;
}

export interface VaultEditPayload {
  vaultNameOrId: string;
  vaultType?: string;
  /** The new vault YAML. The server never opens an editor. */
  content?: string;
}

export interface VaultAuditTrailPayload {
  vaultName?: string;
  secretKey?: string;
  action?: string;
  since?: string;
  until?: string;
  limit?: number;
}

export interface VaultReadSecretPayload {
  vaultName: string;
  secretKey: string;
}

export interface VaultTypeSearchPayload {
  query?: string;
}

export interface WorkerTokenCreatePayload {
  name: string;
  durationMs: number;
  vaultName?: string;
  maxEnrollments?: number | "unlimited";
  labels?: Record<string, string>;
}

export interface WorkerTokenListPayload {
  showAll?: boolean;
}

export interface WorkerTokenRevokePayload {
  name: string;
}

export interface WorkerTokenRotatePayload {
  name: string;
  durationMs?: number;
}

export interface WorkerTokenRevealPayload {
  name: string;
}

export interface FederationTokenCreatePayload {
  name: string;
  durationMs?: number;
}

export interface FederationNamePayload {
  name: string;
}

export interface FederationShareListPayload {
  member?: string;
}

export interface FederationShareGetPayload {
  member: string;
  /** an instance id, or a prefix of one naming a single instance */
  instance: string;
  share?: string;
  version?: number;
}

/** the CLI's own federation.share.get; apps read shares with data.query */
export interface FederationShareGetInPartsPayload
  extends FederationShareGetPayload {
  /**
   * answer with the document as JSON text in federation.share.get.part frames
   * before the reply; a serve that predates it drops the key and replies whole
   */
  inParts?: boolean;
}

export interface DataGcPayload {
  dryRun?: boolean;
}

export interface DataPrunePayload {
  dryRun?: boolean;
  includeOthers?: boolean;
}

export interface RunGcPayload {
  dryRun?: boolean;
  workflowRunRetentionDays?: number;
  outputRetentionDays?: number;
  /** a workflow name or ID: collects only that workflow's runs */
  workflow?: string;
}

export type ClusterInstancesPayload = Record<string, never>;

export type ServeConfigPayload = Record<string, never>;

export type DatastoreNamespaceListPayload = Record<string, never>;

export type DoctorVaultsPayload = Record<string, never>;

export interface DoctorDatastoresPayload {
  retention?: boolean;
}

export type DoctorSecretsPayload = Record<string, never>;

export type DoctorWorkflowsPayload = Record<string, never>;

export type DoctorExtensionsPayload = Record<string, never>;

export interface RunAttachPayload {
  /** kinds newer than old clients, sent only when listed */
  eventKinds?: string[];
  runId: string;
  afterSeq?: number;
}

export type ServerRequest =
  | { type: "server.version"; id: string; payload?: { leader?: boolean } }
  | { type: "workflow.run"; id: string; payload: WorkflowRunPayload }
  | { type: "model.method.run"; id: string; payload: ModelMethodRunPayload }
  | { type: "access.grant.list"; id: string; payload?: AccessGrantListPayload }
  | { type: "access.group.list"; id: string; payload?: AccessGroupListPayload }
  | { type: "access.group.list-idp"; id: string }
  | { type: "access.check"; id: string; payload: AccessCheckPayload }
  | { type: "access.can-i"; id: string; payload: AccessCanIPayload }
  | { type: "access.reload"; id: string }
  | { type: "serve.reload"; id: string }
  | { type: "data.get"; id: string; payload: DataGetPayload }
  | { type: "data.query"; id: string; payload: DataQueryPayload }
  | { type: "data.list"; id: string; payload: DataListPayload }
  | { type: "data.search"; id: string; payload?: DataSearchPayload }
  | { type: "data.versions"; id: string; payload: DataVersionsPayload }
  | { type: "data.delete"; id: string; payload: DataDeletePayload }
  | { type: "data.rename"; id: string; payload: DataRenamePayload }
  | { type: "model.get"; id: string; payload: ModelGetPayload }
  | { type: "model.create"; id: string; payload: ModelCreatePayload }
  | { type: "model.delete"; id: string; payload: ModelDeletePayload }
  | {
    type: "model.lifecycle.set";
    id: string;
    payload: ModelLifecycleSetPayload;
  }
  | {
    type: "model.lifecycle.history";
    id: string;
    payload: ModelLifecycleHistoryPayload;
  }
  | { type: "model.search"; id: string; payload?: ModelSearchPayload }
  | {
    type: "model.method.describe";
    id: string;
    payload: ModelMethodDescribePayload;
  }
  | {
    type: "model.output.get";
    id: string;
    payload: ModelOutputGetPayload;
  }
  | {
    type: "model.output.data";
    id: string;
    payload: ModelOutputDataPayload;
  }
  | {
    type: "model.output.logs";
    id: string;
    payload: ModelOutputLogsPayload;
  }
  | {
    type: "model.output.search";
    id: string;
    payload?: ModelOutputSearchPayload;
  }
  | {
    type: "model.usage.summary";
    id: string;
    payload?: ModelUsageSummaryPayload;
  }
  | {
    type: "execution.search";
    id: string;
    payload?: ExecutionSearchPayload;
  }
  | {
    type: "model.method.history.get";
    id: string;
    payload: ModelMethodHistoryGetPayload;
  }
  | {
    type: "model.method.history.logs";
    id: string;
    payload: ModelMethodHistoryLogsPayload;
  }
  | {
    type: "model.method.history.search";
    id: string;
    payload?: ModelMethodHistorySearchPayload;
  }
  | {
    type: "model.validate";
    id: string;
    payload?: ModelValidatePayload;
  }
  | {
    type: "model.evaluate";
    id: string;
    payload?: ModelEvaluatePayload;
  }
  | { type: "workflow.get"; id: string; payload: WorkflowGetPayload }
  | {
    type: "workflow.history.get";
    id: string;
    payload: WorkflowHistoryGetPayload;
  }
  | {
    type: "workflow.history.logs";
    id: string;
    payload: WorkflowHistoryLogsPayload;
  }
  | {
    type: "workflow.history.search";
    id: string;
    payload?: WorkflowHistorySearchPayload;
  }
  | {
    type: "workflow.run.search";
    id: string;
    payload?: WorkflowRunSearchPayload;
  }
  | {
    type: "workflow.run.summary";
    id: string;
    payload?: WorkflowRunSummaryPayload;
  }
  | {
    type: "workflow.schema";
    id: string;
    payload: WorkflowSchemaPayload;
  }
  | { type: "workflow.search"; id: string; payload?: WorkflowSearchPayload }
  | { type: "workflow.approvals"; id: string }
  | { type: "workflow.approve"; id: string; payload: WorkflowApprovePayload }
  | { type: "workflow.reject"; id: string; payload: WorkflowRejectPayload }
  | { type: "workflow.signal"; id: string; payload: WorkflowSignalPayload }
  | { type: "workflow.waits"; id: string; payload?: WorkflowWaitsPayload }
  | { type: "workflow.resume"; id: string; payload: WorkflowResumePayload }
  | { type: "workflow.recover"; id: string; payload: WorkflowRecoverPayload }
  | { type: "workflow.cancel"; id: string; payload: WorkflowCancelPayload }
  | { type: "vault.get"; id: string; payload: VaultGetPayload }
  | { type: "vault.put"; id: string; payload: VaultPutPayload }
  | { type: "vault.delete"; id: string; payload: VaultDeletePayload }
  | { type: "vault.describe"; id: string; payload: VaultDescribePayload }
  | { type: "vault.inspect"; id: string; payload: VaultInspectPayload }
  | { type: "vault.list-keys"; id: string; payload?: VaultListKeysPayload }
  | { type: "vault.search"; id: string; payload?: VaultSearchPayload }
  | { type: "vault.annotate"; id: string; payload: VaultAnnotatePayload }
  | { type: "audit.timeline"; id: string; payload?: AuditTimelinePayload }
  | { type: "audit.query"; id: string; payload: AuditQueryPayload }
  | { type: "audit.verify"; id: string; payload: AuditVerifyPayload }
  | { type: "audit.subscribe"; id: string; payload?: AuditSubscribePayload }
  | { type: "audit.unsubscribe"; id: string }
  | { type: "commits.subscribe"; id: string; payload: CommitsSubscribePayload }
  | { type: "commits.head"; id: string }
  | { type: "data.subscribe"; id: string; payload: DataSubscribePayload }
  | { type: "audit.export"; id: string; payload: AuditExportPayload }
  | { type: "audit.rotate-key"; id: string }
  | { type: "audit.alerts"; id: string }
  | { type: "audit.report"; id: string; payload: AuditReportPayload }
  | { type: "summarise"; id: string; payload?: SummarisePayload }
  | { type: "report.get"; id: string; payload: ReportGetPayload }
  | { type: "report.search"; id: string; payload?: ReportSearchPayload }
  | { type: "report.describe"; id: string; payload: ReportDescribePayload }
  | {
    type: "report.type.search";
    id: string;
    payload?: ReportTypeSearchPayload;
  }
  | { type: "worker.list"; id: string; payload?: WorkerListPayload }
  | { type: "file.read"; id: string; payload: FileReadPayload }
  | { type: "file.list"; id: string; payload?: FileListPayload }
  | {
    type: "worker.queue.list";
    id: string;
    payload?: WorkerQueueListPayload;
  }
  | {
    type: "worker.lease.list";
    id: string;
    payload?: WorkerLeaseListPayload;
  }
  | { type: "worker.verify"; id: string; payload?: WorkerVerifyPayload }
  | { type: "worker.prune"; id: string; payload?: WorkerPrunePayload }
  | { type: "workspace.create"; id: string; payload: WorkspaceNamePayload }
  | { type: "workspace.list"; id: string }
  | { type: "workspace.get"; id: string; payload: WorkspaceNamePayload }
  | { type: "workspace.suspend"; id: string; payload: WorkspaceNamePayload }
  | { type: "workspace.resume"; id: string; payload: WorkspaceNamePayload }
  | { type: "workspace.delete"; id: string; payload: WorkspaceNamePayload }
  | { type: "workspace.sign-in"; id: string; payload: WorkspaceNamePayload }
  | { type: "workspace.log"; id: string; payload: WorkspaceLogPayload }
  | { type: "host.get"; id: string }
  | { type: "datastore.status"; id: string; payload?: DatastoreStatusPayload }
  | {
    type: "datastore.setup.extension";
    id: string;
    payload: DatastoreSetupExtensionPayload;
  }
  | { type: "datastore.claim"; id: string; payload: DatastoreClaimPayload }
  | { type: "datastore.release"; id: string }
  | { type: "datastore.history.compact"; id: string }
  | { type: "datastore.log"; id: string; payload?: DatastoreLogPayload }
  | { type: "vault.migrate"; id: string; payload: VaultMigratePayload }
  | { type: "extension.list"; id: string; payload?: ExtensionListPayload }
  | { type: "app.list"; id: string }
  | { type: "app.launch"; id: string; payload: AppLaunchPayload }
  | { type: "app.approve"; id: string; payload: AppApprovePayload }
  | { type: "app.revoke"; id: string; payload: AppRevokePayload }
  | { type: "extension.search"; id: string; payload?: ExtensionSearchPayload }
  | { type: "extension.info"; id: string; payload: ExtensionInfoPayload }
  | { type: "extension.install"; id: string; payload?: ExtensionInstallPayload }
  | { type: "extension.pull"; id: string; payload: ExtensionPullPayload }
  | { type: "extension.rm"; id: string; payload: ExtensionRmPayload }
  | {
    type: "extension.outdated";
    id: string;
    payload?: ExtensionOutdatedPayload;
  }
  | {
    type: "extension.update";
    id: string;
    payload?: ExtensionUpdatePayload;
  }
  | { type: "doctor.vaults"; id: string; payload?: DoctorVaultsPayload }
  | {
    type: "doctor.datastores";
    id: string;
    payload?: DoctorDatastoresPayload;
  }
  | { type: "doctor.secrets"; id: string; payload?: DoctorSecretsPayload }
  | {
    type: "doctor.workflows";
    id: string;
    payload?: DoctorWorkflowsPayload;
  }
  | {
    type: "doctor.extensions";
    id: string;
    payload?: DoctorExtensionsPayload;
  }
  | {
    type: "run.history";
    id: string;
    payload?: RunHistoryPayload;
  }
  | {
    type: "run.doctor";
    id: string;
    payload?: RunDoctorPayload;
  }
  | { type: "run.attach"; id: string; payload: RunAttachPayload }
  | { type: "cancel"; id: string }
  /** asks for a sign of life; an older serve answers with an error, which is one too */
  | { type: "connection.ping"; id: string }
  | {
    type: "access.integration.list";
    id: string;
    payload?: Record<string, never>;
  }
  | {
    type: "access.delegation.list";
    id: string;
    payload?: AccessDelegationListPayload;
  }
  | {
    type: "access.delegation.end";
    id: string;
    payload: AccessDelegationEndPayload;
  }
  | {
    type: "access.token.list";
    id: string;
    payload?: AccessTokenListPayload;
  }
  | {
    type: "access.token.revoke";
    id: string;
    payload: AccessTokenRevokePayload;
  }
  | {
    type: "access.token.rotate";
    id: string;
    payload: AccessTokenRotatePayload;
  }
  | {
    type: "access.token.mint";
    id: string;
    payload: AccessTokenMintPayload;
  }
  | {
    type: "access.token.reveal";
    id: string;
    payload: AccessTokenRevealPayload;
  }
  | { type: "model.edit"; id: string; payload: ModelEditPayload }
  | {
    type: "model.type.describe";
    id: string;
    payload: ModelTypeDescribePayload;
  }
  | {
    type: "model.type.search";
    id: string;
    payload?: ModelTypeSearchPayload;
  }
  | { type: "workflow.create"; id: string; payload: WorkflowCreatePayload }
  | {
    type: "workflow.create_from_draft";
    id: string;
    payload: WorkflowCreateFromDraftPayload;
  }
  | { type: "workflow.delete"; id: string; payload: WorkflowDeletePayload }
  | { type: "workflow.edit"; id: string; payload: WorkflowEditPayload }
  | {
    type: "workflow.trigger.set";
    id: string;
    payload: WorkflowTriggerSetPayload;
  }
  | {
    type: "workflow.trigger.get";
    id: string;
    payload: WorkflowTriggerGetPayload;
  }
  | {
    type: "workflow.trigger.remove";
    id: string;
    payload: WorkflowTriggerRemovePayload;
  }
  | {
    type: "workflow.schedule.pause";
    id: string;
    payload: WorkflowSchedulePausePayload;
  }
  | {
    type: "workflow.schedule.resume";
    id: string;
    payload: WorkflowScheduleResumePayload;
  }
  | {
    type: "workflow.schedule.list";
    id: string;
    payload?: WorkflowScheduleListPayload;
  }
  | {
    type: "workflow.validate";
    id: string;
    payload?: WorkflowValidatePayload;
  }
  | {
    type: "workflow.evaluate";
    id: string;
    payload?: WorkflowEvaluatePayload;
  }
  | { type: "vault.create"; id: string; payload: VaultCreatePayload }
  | { type: "vault.edit"; id: string; payload: VaultEditPayload }
  | {
    type: "vault.audit-trail";
    id: string;
    payload?: VaultAuditTrailPayload;
  }
  | { type: "vault.read-secret"; id: string; payload: VaultReadSecretPayload }
  | {
    type: "vault.type.search";
    id: string;
    payload?: VaultTypeSearchPayload;
  }
  | {
    type: "worker.token.create";
    id: string;
    payload: WorkerTokenCreatePayload;
  }
  | {
    type: "worker.token.list";
    id: string;
    payload?: WorkerTokenListPayload;
  }
  | {
    type: "worker.token.revoke";
    id: string;
    payload: WorkerTokenRevokePayload;
  }
  | {
    type: "worker.token.rotate";
    id: string;
    payload: WorkerTokenRotatePayload;
  }
  | {
    type: "worker.token.reveal";
    id: string;
    payload: WorkerTokenRevealPayload;
  }
  | { type: "data.gc"; id: string; payload?: DataGcPayload }
  | { type: "data.prune"; id: string; payload?: DataPrunePayload }
  | { type: "run.gc"; id: string; payload?: RunGcPayload }
  | {
    type: "datastore.namespace.list";
    id: string;
    payload?: DatastoreNamespaceListPayload;
  }
  | {
    type: "cluster.instances";
    id: string;
    payload?: ClusterInstancesPayload;
  }
  | {
    type: "serve.config";
    id: string;
    payload?: ServeConfigPayload;
  }
  // accepted only by a serve that built a federation hub; see validateServerRequest
  | {
    type: "federation.member.list";
    id: string;
    payload?: Record<string, never>;
  }
  | {
    type: "federation.member.get";
    id: string;
    payload: FederationNamePayload;
  }
  | {
    type: "federation.member.remove";
    id: string;
    payload: FederationNamePayload;
  }
  | {
    type: "federation.token.create";
    id: string;
    payload: FederationTokenCreatePayload;
  }
  | {
    type: "federation.token.list";
    id: string;
    payload?: Record<string, never>;
  }
  | {
    type: "federation.token.revoke";
    id: string;
    payload: FederationNamePayload;
  }
  | {
    type: "federation.share.list";
    id: string;
    payload?: FederationShareListPayload;
  }
  | {
    type: "federation.share.get";
    id: string;
    payload: FederationShareGetPayload;
  }
  | {
    type: "federation.link.get";
    id: string;
    payload?: Record<string, never>;
  };

export interface SerializedEvent {
  kind: string;
  [key: string]: unknown;
}

export interface SerializedError {
  code: string;
  message: string;
  details?: unknown;
  /** set on a refusal serve did not act on, such as not_ready or draining */
  retryAfterSeconds?: number;
}

export interface AccessGrantListResponse {
  grants: Record<string, unknown>[];
  subjectDisplayNames?: Record<string, string>;
}

export interface AccessGroupListResponse {
  groups: Record<string, unknown>[];
}

export interface AccessGroupListIdpResponse {
  groups: AccessGroupIdpEntry[];
}

export interface AccessGroupIdpEntry {
  name: string;
  activeTokenCount: number;
  lastSeenAt: string;
}

/**
 * whether a serve run triggered by the principal may read or write the vault,
 * and whether its runs are vault-scoped
 */
export interface RunVaultAccessReport {
  vault: string;
  action: "read" | "write";
  allowed: boolean;
  restricted: boolean;
  rule: string;
  reason: string;
  grantId?: string;
  triggerScope?: string;
}

export interface AccessCheckResponse {
  subject: string;
  action: string;
  resource: string;
  collectives: string[];
  groups: string[];
  decisions: Record<string, unknown>[];
  /** The method checked; absent when none was, or from a server that predates it. */
  method?: string;
  /** The server's approval policy; absent from servers that predate it. */
  approveRequiresExplicitGrant?: boolean;
  signalRequiresExplicitGrant?: boolean;
  tagRequiresExplicitGrant?: boolean;
  runVaultAccess?: RunVaultAccessReport;
}

export interface AccessCanIDecision {
  action: string;
  resource: string;
  effect: string;
  grantId: string;
  via: string;
  condition?: string;
  /**
   * Set when the grant covers the action only through another it grants:
   * `approve` or `signal` through `run`, `tag` through `write`.
   */
  impliedBy?: "run" | "write";
  /** no grant decided the request; admin on access:* allows it */
  adminFallback?: true;
}

/** depends: a condition only the request itself can settle */
export type AccessVerdict = "yes" | "no" | "depends";

/**
 * what an agent is told of its caller's rights: no grant, pattern, condition or
 * id, since the answer goes to a model provider
 */
export interface AccessCanIVerdicts {
  action: string;
  resource: string;
  method?: string;
  callerMay: AccessVerdict;
  agentMay: AccessVerdict;
}

export interface AccessCanIResponse {
  principal: string;
  method?: string;
  decisions: AccessCanIDecision[];
  approveRequiresExplicitGrant?: boolean;
  signalRequiresExplicitGrant?: boolean;
  tagRequiresExplicitGrant?: boolean;
  runVaultAccess?: RunVaultAccessReport;
  /** a listing: the principal holds admin on access:* */
  adminFallback?: true;
}

export interface AccessReloadFileResult {
  filename: string;
  entryCount: number;
  created: number;
  revoked: number;
  reactivated: number;
  unchanged: number;
}

export interface AccessReloadResponse {
  success: boolean;
  grantCount: number;
  groupCount: number;
  filesProcessed?: number;
  fileResults?: AccessReloadFileResult[];
  errors?: string[];
}

export interface ServeReloadResponse {
  success: boolean;
  localRefreshFailed?: boolean;
  reloadedCount: number;
  triggerOverridesChanged?: number;
  workflowsReloaded?: number;
  webhooksReloaded?: number;
  /** audit sinks in force after the reload, when serve has an audit pipeline */
  auditSinks?: number;
  /** event sources in force after the reload, without those stopped or known to lack a grant */
  eventSources?: number;
  /** what the serve.yaml edit changed, setting by setting */
  settings?: ServeReloadSettingsReport;
  /** serve.yaml failed the startup checks, so nothing in it was applied */
  configRejected?: boolean;
  /** changes the reload left unapplied, with the reason and the fix */
  warnings?: string[];
  errors: string[];
}

export interface ServeReloadSettingsReport {
  readonly applied: readonly string[];
  readonly needsRestart: readonly { setting: string; reason: string }[];
  /** a setting a startup flag or environment variable keeps pinned */
  readonly overridden: readonly { setting: string; by: string }[];
}

export interface DataGetResponse {
  data: Record<string, unknown>;
  /** set only for inParts: how many parts carried the content, emptied in data */
  contentParts?: number;
  /** set only for inParts: the content's length in UTF-16 code units */
  contentLength?: number;
}

export interface DataGetPartPayload {
  content: string;
}

export interface DataQueryResponse {
  data: Record<string, unknown>;
  /** set only for inParts: how many matches the parts carried, absent from data */
  partItems?: number;
}

export interface DataQueryPartPayload {
  items: unknown[];
}

export interface DataListResponse {
  data: Record<string, unknown>;
}

export interface DataSearchResponse {
  data: Record<string, unknown>;
}

export interface ModelLifecycleHistoryResponse {
  data: Record<string, unknown>;
}

export interface DataVersionsResponse {
  data: Record<string, unknown>;
}

export interface DataDeleteResponse {
  data: Record<string, unknown>;
}

export interface DataRenameResponse {
  data: Record<string, unknown>;
}

export interface ModelGetResponse {
  data: Record<string, unknown>;
}

export interface ModelCreateResponse {
  data: Record<string, unknown>;
}

export interface ModelDeleteResponse {
  data: Record<string, unknown>;
}

export interface ModelLifecycleSetResponse {
  data: Record<string, unknown>;
}

export interface ModelSearchResponse {
  data: Record<string, unknown>;
}

export interface ModelMethodDescribeResponse {
  data: Record<string, unknown>;
}

export interface ModelOutputGetResponse {
  data: Record<string, unknown>;
}

export interface ModelOutputDataResponse {
  data: Record<string, unknown>;
  /** set only for inParts: how many parts carried the value's JSON text, its data emptied */
  dataParts?: number;
  /** set only for inParts: that text's length in UTF-16 code units */
  dataLength?: number;
}

export interface ModelOutputDataPartPayload {
  content: string;
}

export interface ModelOutputLogsResponse {
  data: Record<string, unknown>;
}

export interface ModelOutputSearchResponse {
  data: Record<string, unknown>;
}

export interface ModelUsageSummaryRecentOutput {
  id: string;
  methodName: string;
  status: string;
  startedAt: string;
  durationMs?: number;
  triggeredBy?: string;
  workflowId?: string;
  workflowName?: string;
  workflowRunId?: string;
  stepName?: string;
}

export interface ModelUsageSummaryModel {
  definitionId: string;
  modelName: string;
  type: string;
  executions: number;
  failed: number;
  lastStartedAt: string;
  methods: string[];
  recent: ModelUsageSummaryRecentOutput[];
}

export interface ModelUsageSummaryData {
  since?: string;
  until?: string;
  /** Every readable output, including those of definitions no longer named. */
  totals: { executions: number; failed: number };
  models: ModelUsageSummaryModel[];
}

export interface ModelUsageSummaryResponse {
  data: ModelUsageSummaryData;
}

export interface ExecutionSearchResponse {
  data: {
    results: Array<
      | {
        kind: "workflow";
        runId: string;
        workflowId: string;
        workflowName: string;
        status: string;
        startedAt?: string;
        durationMs?: number;
        triggerSource?: string;
        stepProgress?: { completed: number; total: number };
        failedStep?: string;
        failureReason?: string;
      }
      | {
        kind: "behavior";
        runId: string;
        definitionId: string;
        /** Absent once the behavior is deleted. */
        modelName?: string;
        type: string;
        methodName: string;
        status: string;
        startedAt: string;
        durationMs?: number;
      }
    >;
    totals: {
      runs: number;
      succeeded: number;
      failed: number;
      cancelled: number;
      running: number;
      suspended: number;
      durationMs: number;
    };
    /** By UTC hour, when asked for. */
    timeline?: Array<{
      start: string;
      runs: number;
      succeeded: number;
      failed: number;
      cancelled: number;
    }>;
  };
  total: number;
  since?: string;
  oldestStartedAt?: string;
  /** Set while behavior runs are not all read yet: ask again shortly. */
  behaviorRuns?: "loading" | "refreshing";
}

export interface ModelMethodHistoryGetResponse {
  data: Record<string, unknown>;
}

export interface ModelMethodHistoryLogsResponse {
  data: Record<string, unknown>;
}

export interface ModelMethodHistorySearchResponse {
  data: Record<string, unknown>;
}

export interface ModelValidateResponse {
  data: Record<string, unknown>;
}

export interface ModelEvaluateResponse {
  data: Record<string, unknown>;
}

export interface WorkflowGetResponse {
  data: Record<string, unknown>;
}

export interface WorkflowHistoryGetResponse {
  data: Record<string, unknown>;
}

export interface WorkflowHistoryLogsResponse {
  data: Record<string, unknown>;
}

export interface WorkflowHistorySearchResponse {
  data: Record<string, unknown>;
}

export interface WorkflowRunSearchResponse {
  data: Record<string, unknown>;
  total?: number;
  since?: string;
  oldestStartedAt?: string;
}

export interface WorkflowRunSummaryRecentRun {
  runId: string;
  status: string;
  startedAt?: string;
  duration?: number;
  triggerSource?: string;
}

/**
 * The runs of one workflow, counted. `failed` includes interrupted runs and
 * `running` includes pending ones; a status in no bucket counts in `runs`
 * only.
 */
export interface WorkflowRunSummaryWorkflow {
  workflowId: string;
  workflowName: string;
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  running: number;
  suspended: number;
  durationMs: number;
  lastStartedAt?: string;
  recent: WorkflowRunSummaryRecentRun[];
}

export interface WorkflowRunSummaryBucket {
  start: string;
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
}

export interface WorkflowRunSummaryData {
  since?: string;
  until?: string;
  totals: {
    workflows: number;
    runs: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    running: number;
    suspended: number;
    durationMs: number;
  };
  workflows: WorkflowRunSummaryWorkflow[];
  oldestStartedAt?: string;
  timeline?: WorkflowRunSummaryBucket[];
}

export interface WorkflowRunSummaryResponse {
  data: WorkflowRunSummaryData;
}

export interface WorkflowSchemaResponse {
  data: Record<string, unknown>;
}

export interface WorkflowSearchResponse {
  data: Record<string, unknown>;
  total?: number;
}

export interface WorkflowApprovalsResponse {
  data: Record<string, unknown>;
}

export interface WorkflowApproveResponse {
  data: Record<string, unknown>;
}

export interface WorkflowRecoverResponse {
  data: WorkflowRecoverData;
}

export interface WorkflowRejectResponse {
  data: Record<string, unknown>;
}

/**
 * the waits command a signal refusal names: serve does not know the address a
 * client reached it by, so a client puts its own in place of this one
 */
export const SERVER_WAITS_COMMAND = "swamp workflow waits --server <server>";

/**
 * the details of an approve or reject refused as it would be locally: the code
 * the same refusal has there
 */
export interface WorkflowGateRefusalDetails {
  refusalCode?: string;
  /** what became of the gate, told apart only after the grant decision */
  gateState?: GateState | "busy";
}

/**
 * A delivered signal. The fields after `signal` are present only for a
 * caller who may also read the wait's workflow.
 */
export interface WorkflowSignalResponseData {
  waitId: string;
  signal: {
    id: string;
    waitId: string;
    receivedAt: string;
    submittedBy: string;
    idempotencyKey?: string;
  };
  /**
   * True when the request carried the idempotency key of a signal already
   * received: `signal` is that one's receipt, and nothing was delivered.
   */
  duplicate?: true;
  key?: string;
  scope?: string;
  workflowId?: string;
  workflowName?: string;
  runId?: string;
  jobName?: string;
  stepName?: string;
  awaitingResume?: boolean;
  runRecordAvailable?: boolean;
  nestedRuns?: "finished" | "unread";
  resumeCommand?: string;
  /**
   * True when a wait took the signal from where it was held. `awaitingResume`
   * says whether its run went on from there or is suspended still.
   */
  taken?: true;
}

/**
 * a signal by key held as the key's pending signal because no wait or run took
 * it yet; key and workflow are present only for a caller who may read the
 * workflow
 */
export interface WorkflowSignalPendingResponseData {
  signal: {
    id: string;
    receivedAt: string;
    submittedBy: string;
    idempotencyKey?: string;
  };
  heldUntil: string;
  /** held until the item's busy run ends, whatever heldUntil says */
  heldForRun?: true;
  duplicate?: true;
  key?: string;
  scope?: string;
  workflowId?: string;
  workflowName?: string;
  /**
   * the wait that last held the key, when its claim is still the key's highest
   * record, so a sender retrying after a lost reply can tell its first signal
   * landed; the receipt needs read on the workflow
   */
  lastWait?: {
    waitId: string;
    settledAs: "accepted" | "timed_out" | "cancelled";
    settledAt: string;
    /** with timed_out */
    deadline?: string;
    receipt?: { id: string; receivedAt: string; submittedBy: string };
  };
}

/**
 * the receipt and nothing else, the same reply whether a wait took the signal
 * or it is held, so it does not reveal whether a run is waiting
 */
export interface WorkflowSignalAcceptedResponseData {
  signal: {
    id: string;
    receivedAt: string;
    submittedBy: string;
    idempotencyKey?: string;
  };
  duplicate?: true;
}

/** a signal for a workflow's signal trigger key that started a run */
export interface WorkflowSignalStartedResponseData {
  signal: {
    id: string;
    receivedAt: string;
    submittedBy: string;
    idempotencyKey?: string;
  };
  key: string;
  scope?: string;
  workflowId: string;
  workflowName: string;
  runId: string;
  duplicate?: true;
}

export type WorkflowSignalResponse =
  | {
    data: WorkflowSignalResponseData;
    pending?: undefined;
    accepted?: undefined;
    started?: undefined;
  }
  | {
    data?: undefined;
    pending: WorkflowSignalPendingResponseData;
    accepted?: undefined;
    started?: undefined;
  }
  | {
    data?: undefined;
    pending?: undefined;
    accepted: WorkflowSignalAcceptedResponseData;
    started?: undefined;
  }
  | {
    data?: undefined;
    pending?: undefined;
    accepted?: undefined;
    started: WorkflowSignalStartedResponseData;
  };

export interface WorkflowWaitsResponse {
  data: Record<string, unknown>;
}

export interface WorkflowCancelResponse {
  data: Record<string, unknown>;
}

export interface VaultGetResponse {
  data: Record<string, unknown>;
}

export interface VaultPutResponse {
  data: Record<string, unknown>;
  warnings?: string[];
}

export interface VaultDeleteResponse {
  data: Record<string, unknown>;
}

export interface VaultDescribeResponse {
  data: Record<string, unknown>;
}

export interface VaultInspectResponse {
  data: Record<string, unknown>;
}

export interface VaultListKeysResponse {
  data: Record<string, unknown>;
}

export interface VaultSearchResponse {
  data: Record<string, unknown>;
}

export interface VaultAnnotateResponse {
  data: Record<string, unknown>;
}

export interface AuditTimelineResponse {
  data: Record<string, unknown>;
}

export interface AuditQueryResponse {
  events: readonly Record<string, unknown>[];
  cursor?: string;
  total?: number;
  /** serve stopped at a load limit, so total is a lower bound */
  truncated?: boolean;
}

export interface AuditVerifyResponse {
  valid: boolean;
  eventsChecked: number;
  brokenAt?: number;
  hmacValid?: boolean;
  hmacChecked?: number;
  hmacFailed?: number;
  message: string;
}

export interface AuditRotateKeyResponse {
  previousVersion: number;
  newVersion: number;
  message: string;
}

export interface AuditAlertsResponse {
  rules: readonly {
    name: string;
    description?: string;
    state: "armed" | "triggered" | "cooldown";
    windowCount: number;
    lastFiredAt?: string;
  }[];
}

export interface SummariseResponse {
  data: Record<string, unknown>;
}

export interface ReportGetResponse {
  data: Record<string, unknown>;
}

export interface ReportSearchResponse {
  data: Record<string, unknown>;
}

export interface ReportDescribeResponse {
  data: Record<string, unknown>;
}

export interface ReportTypeSearchResponse {
  data: Record<string, unknown>;
}

export interface WorkerListResponse {
  data: Record<string, unknown>;
}

export interface WorkerQueueListResponse {
  data: Record<string, unknown>;
}

export interface WorkerLeaseListResponse {
  data: Record<string, unknown>;
}

export interface WorkerPruneResponse {
  data: Record<string, unknown>;
}

export type HostedWorkspaceWantedState = "active" | "suspended" | "deleted";

export interface HostedWorkspaceSummaryData {
  name: string;
  address: string;
  /** null when the wanted file cannot be read */
  wanted: HostedWorkspaceWantedState | null;
  /** null before the host has written a status */
  state: "stopped" | "starting" | "ready" | "backoff" | "failed" | null;
  restarts: number | null;
  /** fixed text per state; never the host's own reason */
  reason: string | null;
  /** host: one a request created; operator: a repo the host's user registered. An older root sends none */
  owner?: "host" | "operator";
  /** this and the next three: sent by a console root only */
  start?: "attached" | null;
  heldBy?:
    | "background"
    | "not_running"
    | "stopped_by_terminal"
    | "terminal_closed"
    | "terminal"
    | null;
  changedAt?: string | null;
  /** when the host last wrote its status file */
  observedAt?: string | null;
  /** sent by a console root only: when the host next starts it, set only in backoff */
  retryAt?: string | null;
  /** sent by a console root only: what its serve last reported, running or not */
  authMode?: "none" | "token" | "oauth" | null;
  /** sent by a console root only: when the code of the OAuth approval its serve waits on expires; null when it waits on none */
  approvalExpiresAt?: string | null;
  /** sent by a console root on list only: what this caller may do */
  allowed?: {
    suspend: boolean;
    resume: boolean;
    delete: boolean;
    /** workspace.get gives this caller the code of a pending approval */
    approve: boolean;
  };
}

export interface HostedWorkspaceChangeData {
  name: string;
  wanted: HostedWorkspaceWantedState;
  changedAt: string | null;
}

export interface WorkspaceCreateResponse {
  data: { name: string; address: string; wanted: HostedWorkspaceWantedState };
}

export interface WorkspaceListResponse {
  data: {
    workspaces: HostedWorkspaceSummaryData[];
    /** sent by a console root only: the console views this caller may open */
    consoleViews?: HostConsoleViews;
  };
}

export interface HostConsoleViews {
  /** admin on access:audit, which audit.query needs */
  activity: boolean;
  /** read on access:grant, which access.grant.list needs */
  access: boolean;
}

export interface WorkspaceGetResponse {
  data: HostedWorkspaceSummaryData & {
    /** sent by a console root only; null unless a request created it */
    creator?: string | null;
    /** sent with creator: the username the root knows for an oauth creator */
    creatorName?: string | null;
    /** set only while it is ready; this and the next three are sent by a console root only */
    upSince?: string | null;
    /** code is null for a signal, or a serve that could not be started */
    lastExit?: { code: number | null; at: string } | null;
    /** why the host will not run it, as one of a fixed list of causes */
    refusal?: HostedWorkspaceRefusal | null;
    registeredAt?: string | null;
    /** sent by a console root to its admins only */
    folder?: string | null;
    /** sent by a console root only: how its repo is set up, as its serve last reported */
    repo?: {
      deploymentMode: string;
      datastoreKind: string;
      datastoreFormat: string;
      vaultKinds: string[];
      extensions: { name: string; version: string }[];
      /** more than extensions holds when some were left out */
      extensionsTotal: number;
      reportedAt: string;
    } | null;
    /** sent by a console root only, to a caller who may give the approval; never logged */
    approval?: {
      code: string;
      url: string;
      host: string;
      /** null when the URL is not on the root's own provider */
      link: string | null;
      secondsLeft: number;
    } | null;
  };
}

export interface WorkspaceChangeResponse {
  data: HostedWorkspaceChangeData;
}

export type { HostGetData };

export interface HostGetResponse {
  data: HostGetData;
}

/** the first reply carries the tail; with follow, later ones the lines written since */
export interface WorkspaceLogResponse {
  data: {
    name: string;
    lines: {
      time: string;
      source: string;
      level: string;
      message: string;
    }[];
    skipped: number;
    truncated: boolean;
    following: boolean;
  };
}

/** the code is never logged */
export interface WorkspaceSignInResponse {
  data: { name: string; code: string; expiresAt: string };
}

export interface WorkerProbeResult {
  name: string;
  status: "pass" | "fail" | "error";
  platform?: string;
  arch?: string;
  probeMarkerOk?: boolean;
  queryOk?: boolean;
  dataPlaneOk?: boolean;
  failures?: string[];
  error?: string;
}

export interface WorkerVerifyData {
  workers: WorkerProbeResult[];
  total: number;
  passed: number;
  failed: number;
}

export interface WorkerVerifyResponse {
  data: Record<string, unknown>;
}

export interface DatastoreStatusResponse {
  data: Record<string, unknown>;
}

export interface DatastoreClaimResponse {
  data: {
    address: string;
    claimedAt: string;
    claimedAtCursor: number;
    alreadyClaimed: boolean;
  };
}

export interface DatastoreReleaseResponse {
  data: { released: boolean; address?: string; claimedAt?: string };
}

export interface DatastoreHistoryCompactResponse {
  data:
    | { applies: false }
    | {
      applies: true;
      outcome: "compacted" | "timed_out";
      compacted: number;
      batches: number;
      released: number;
      partitions: number;
      compactedThrough: number;
      budgetMs?: number;
    }
    | {
      applies: true;
      outcome: "not_due";
      eligibleCommits: number;
      minCommits: number;
      retainCommits: number;
    };
}

export interface DatastoreLogResponse {
  data: DatastoreLogData;
}

export interface DatastoreSetupExtensionResponse {
  data: Record<string, unknown>;
}

export interface VaultMigrateResponse {
  data: Record<string, unknown>;
}

export interface ExtensionListResponse {
  data: Record<string, unknown>;
}

export interface ExtensionSearchResponse {
  data: Record<string, unknown>;
}

export interface ExtensionInfoResponse {
  data: Record<string, unknown>;
}

/**
 * absent when serve runs without --hot-reload: the change then waits for a
 * restart
 */
export interface ExtensionChangeServeReload {
  status: "ok" | "failed";
  reloadedCount: number;
  errors: string[];
}

export interface ExtensionInstallResponse {
  data: Record<string, unknown>;
  serveReload?: ExtensionChangeServeReload;
}

export interface ExtensionPullResponse {
  data: Record<string, unknown>;
  serveReload?: ExtensionChangeServeReload;
}

export interface ExtensionRmResponse {
  data: Record<string, unknown>;
  serveReload?: ExtensionChangeServeReload;
}

export interface ExtensionOutdatedResponse {
  data: Record<string, unknown>;
}

export interface ExtensionUpdateResponse {
  data: Record<string, unknown>;
  serveReload?: ExtensionChangeServeReload;
}

export interface DoctorVaultsResponse {
  data: Record<string, unknown>;
}

export interface DoctorDatastoresResponse {
  data: Record<string, unknown>;
}

export interface DoctorSecretsResponse {
  data: Record<string, unknown>;
}

export interface DoctorWorkflowsResponse {
  data: Record<string, unknown>;
}

export interface DoctorExtensionsResponse {
  data: Record<string, unknown>;
}

export interface AccessIntegrationListResponse {
  data: Record<string, unknown>;
}

export interface AccessDelegationListPayload {
  integrationId?: string;
  state?: string;
}

export interface AccessDelegationListResponse {
  data: Record<string, unknown>;
}

export interface AccessDelegationEndPayload {
  id: string;
}

export interface AccessDelegationEndResponse {
  data: Record<string, unknown>;
}

export interface AccessTokenListResponse {
  data: Record<string, unknown>;
}

export interface AccessTokenRevokeResponse {
  data: Record<string, unknown>;
}

export interface AccessTokenRotateResponse {
  data: Record<string, unknown>;
}

export interface AccessTokenMintResponse {
  data: Record<string, unknown>;
}

export interface AccessTokenRevealResponse {
  data: Record<string, unknown>;
}

export interface ModelEditResponse {
  data: Record<string, unknown>;
}

export interface ModelTypeDescribeResponse {
  data: Record<string, unknown>;
}

export interface ModelTypeSearchResponse {
  data: Record<string, unknown>;
}

export interface WorkflowCreateResponse {
  data: Record<string, unknown>;
}

export interface WorkflowDeleteResponse {
  data: Record<string, unknown>;
}

/** progress, sent once a batch of runs committed; not a confirmed outcome */
export interface WorkflowDeletePartPayload {
  deleted: number;
  total: number;
}

export interface WorkflowEditResponse {
  data: Record<string, unknown>;
}

export interface WorkflowValidateResponse {
  data: Record<string, unknown>;
}

export interface WorkflowEvaluateResponse {
  data: Record<string, unknown>;
}

export interface WorkflowTriggerSetResponse {
  data: {
    workflowName: string;
    entry: {
      schedule?: string;
      inputs?: Record<string, unknown>;
      catchUp?: TriggerCatchUp;
    };
  };
}

export interface WorkflowTriggerGetResponse {
  data: WorkflowTriggerGetResult;
}

export interface WorkflowTriggerRemoveResponse {
  data: { workflowName: string };
}

export interface WorkflowSchedulePauseResponse {
  data: {
    workflowId: string;
    workflowName: string;
    schedule: string;
    reason?: string;
    pausedBy: string;
    pausedAt: string;
    until?: string;
    replaced: boolean;
  };
}

export interface WorkflowScheduleResumeResponse {
  data: { workflowId: string; workflowName: string; wasPaused: boolean };
}

export interface WorkflowScheduleListEntry {
  workflowId: string;
  workflowName: string;
  schedule: string | null;
  timezone?: string;
  source: "definition" | "override" | null;
  nextRun: string | null;
  paused: boolean;
  reason?: string;
  pausedBy?: string;
  pausedAt?: string;
  until?: string;
  orphaned: boolean;
}

export interface WorkflowScheduleListResponse {
  data: { schedules: WorkflowScheduleListEntry[] };
}

export interface VaultCreateResponse {
  data: Record<string, unknown>;
}

export interface VaultEditResponse {
  data: Record<string, unknown>;
}

export interface VaultAuditTrailResponse {
  data: Record<string, unknown>;
}

export interface VaultReadSecretResponse {
  data: Record<string, unknown>;
}

export interface VaultTypeSearchResponse {
  data: Record<string, unknown>;
}

export interface WorkerTokenCreateResponse {
  data: Record<string, unknown>;
}

export interface WorkerTokenListResponse {
  data: Record<string, unknown>;
}

export interface WorkerTokenRevokeResponse {
  data: Record<string, unknown>;
}

export interface WorkerTokenRotateResponse {
  data: Record<string, unknown>;
}

export interface WorkerTokenRevealResponse {
  data: Record<string, unknown>;
}

export interface FederationTokenCreateResponse {
  token: JoinTokenView;
  /** <name>.<secret>; the hub keeps only its hash, so this is the one copy */
  joinToken: string;
}

export interface FederationTokenListResponse {
  tokens: JoinTokenView[];
}

export interface FederationTokenRevokeResponse {
  token: JoinTokenView;
}

export interface FederationLinkGetResponse {
  link: HubLinkView;
}

export interface FederationMemberListResponse {
  members: ServeMemberLiveRecord[];
  /** the hub's time when it answered; absent from a serve that predates it */
  now?: string;
}

export interface FederationMemberGetResponse {
  member: ServeMemberLiveRecord;
  now?: string;
}

/** remove answers with the record alone */
export interface FederationMemberResponse {
  member: ServeMemberRecord;
}

export interface FederationShareListResponse {
  shares: ShareSummary[];
}

export interface FederationShareGetResponse extends ShareGetData {
  /** set only for inParts: how many parts carried the document's JSON text, the record's document emptied */
  documentParts?: number;
  /** set only for inParts: that text's length in UTF-16 code units */
  documentLength?: number;
}

export interface FederationShareGetPartPayload {
  content: string;
}

export interface DataGcResponse {
  data: Record<string, unknown>;
}

export interface DataPruneResponse {
  data: Record<string, unknown>;
}

export interface RunGcResponse {
  data: Record<string, unknown>;
}

export interface DatastoreNamespaceListResponse {
  data: Record<string, unknown>;
}

export interface ClusterInstancesResponse {
  instances: Record<string, unknown>[];
}

export interface ServeConfigResponse {
  config: Record<string, unknown>;
}

export interface RunHistoryPayload {
  active?: boolean;
  all?: boolean;
}

export interface RunDoctorPayload {
  fix?: boolean;
}

export interface RunHistoryResponse {
  runs: Array<{
    id: string;
    runKind: string;
    modelType: string | null;
    methodName: string | null;
    workflowName: string | null;
    pid: number;
    hostname: string;
    status: string;
    startedAt: string;
    heartbeatAt: string;
    stale: boolean;
    initiatedBy?: string | null;
    /** why an interrupted run stopped */
    interruptReason?: string | null;
    /** the interruption serve continued the run from by itself */
    autoContinuedFrom?: string | null;
    progress?: import("../domain/remote/run_progress.ts").RunProgressSnapshot[];
    progressScope?: string;
  }>;
}

export interface RunDoctorResponse {
  liveProgress?:
    import("../domain/remote/run_progress.ts").RunProgressSnapshot[];
  webhookAdmissions?:
    import("../domain/remote/run_progress.ts").WebhookAdmissionSnapshot[];
  totalTracked: number;
  active: number;
  stale: number;
  reaped: number;
  orphanedWorkflowRuns?: number;
  orphanedReaped?: number;
  unreadableRuns?: { runId: string; path: string; reason: string }[];
  unreadableReaped?: number;
  activeRuns: RunHistoryResponse["runs"];
  staleRuns: RunHistoryResponse["runs"];
}

export type ServerMessage =
  | { type: "event"; id: string; event: SerializedEvent }
  | { type: "error"; id: string; error: SerializedError }
  /**
   * Terminal frame after a run's event stream completes successfully, so a
   * client can distinguish "run ended" from "stream stalled". An `error`
   * frame is the terminal frame for failed requests. Additive — clients
   * that predate it ignore unknown frame types.
   */
  | { type: "done"; id: string }
  | { type: "connection.ping"; id: string }
  | {
    type: "server.version";
    id: string;
    payload: {
      version: string;
      gitSha: string;
      /** the repo's registered workspace name; absent when it is not registered */
      workspaceName?: string;
      /** the datastore's namespace, "" with none; absent on older servers */
      namespace?: string;
      capabilities?: string[];
    };
  }
  | { type: "access.grant.list"; id: string; payload: AccessGrantListResponse }
  | {
    type: "access.group.list";
    id: string;
    payload: AccessGroupListResponse;
  }
  | {
    type: "access.group.list-idp";
    id: string;
    payload: AccessGroupListIdpResponse;
  }
  | { type: "access.check"; id: string; payload: AccessCheckResponse }
  | {
    type: "access.can-i";
    id: string;
    payload: AccessCanIResponse | AccessCanIVerdicts;
  }
  | { type: "access.reload"; id: string; payload: AccessReloadResponse }
  | { type: "serve.reload"; id: string; payload: ServeReloadResponse }
  | { type: "data.get"; id: string; payload: DataGetResponse }
  | { type: "data.get.part"; id: string; payload: DataGetPartPayload }
  | { type: "data.query"; id: string; payload: DataQueryResponse }
  | { type: "data.query.part"; id: string; payload: DataQueryPartPayload }
  | { type: "data.list"; id: string; payload: DataListResponse }
  | { type: "data.search"; id: string; payload: DataSearchResponse }
  | { type: "data.versions"; id: string; payload: DataVersionsResponse }
  | { type: "data.delete"; id: string; payload: DataDeleteResponse }
  | { type: "data.rename"; id: string; payload: DataRenameResponse }
  | { type: "model.get"; id: string; payload: ModelGetResponse }
  | { type: "model.create"; id: string; payload: ModelCreateResponse }
  | { type: "model.delete"; id: string; payload: ModelDeleteResponse }
  | {
    type: "model.lifecycle.set";
    id: string;
    payload: ModelLifecycleSetResponse;
  }
  | {
    type: "model.lifecycle.history";
    id: string;
    payload: ModelLifecycleHistoryResponse;
  }
  | { type: "model.search"; id: string; payload: ModelSearchResponse }
  | {
    type: "model.method.describe";
    id: string;
    payload: ModelMethodDescribeResponse;
  }
  | { type: "model.output.get"; id: string; payload: ModelOutputGetResponse }
  | { type: "model.output.data"; id: string; payload: ModelOutputDataResponse }
  | {
    type: "model.output.data.part";
    id: string;
    payload: ModelOutputDataPartPayload;
  }
  | { type: "model.output.logs"; id: string; payload: ModelOutputLogsResponse }
  | {
    type: "model.output.search";
    id: string;
    payload: ModelOutputSearchResponse;
  }
  | {
    type: "model.usage.summary";
    id: string;
    payload: ModelUsageSummaryResponse;
  }
  | {
    type: "execution.search";
    id: string;
    payload: ExecutionSearchResponse;
  }
  | {
    type: "model.method.history.get";
    id: string;
    payload: ModelMethodHistoryGetResponse;
  }
  | {
    type: "model.method.history.logs";
    id: string;
    payload: ModelMethodHistoryLogsResponse;
  }
  | {
    type: "model.method.history.search";
    id: string;
    payload: ModelMethodHistorySearchResponse;
  }
  | { type: "model.validate"; id: string; payload: ModelValidateResponse }
  | { type: "model.evaluate"; id: string; payload: ModelEvaluateResponse }
  | { type: "workflow.get"; id: string; payload: WorkflowGetResponse }
  | {
    type: "workflow.history.get";
    id: string;
    payload: WorkflowHistoryGetResponse;
  }
  | {
    type: "workflow.history.logs";
    id: string;
    payload: WorkflowHistoryLogsResponse;
  }
  | {
    type: "workflow.history.search";
    id: string;
    payload: WorkflowHistorySearchResponse;
  }
  | {
    type: "workflow.run.search";
    id: string;
    payload: WorkflowRunSearchResponse;
  }
  | {
    type: "workflow.run.summary";
    id: string;
    payload: WorkflowRunSummaryResponse;
  }
  | { type: "workflow.schema"; id: string; payload: WorkflowSchemaResponse }
  | { type: "workflow.search"; id: string; payload: WorkflowSearchResponse }
  | {
    type: "workflow.approvals";
    id: string;
    payload: WorkflowApprovalsResponse;
  }
  | { type: "workflow.approve"; id: string; payload: WorkflowApproveResponse }
  | { type: "workflow.reject"; id: string; payload: WorkflowRejectResponse }
  | { type: "workflow.signal"; id: string; payload: WorkflowSignalResponse }
  | { type: "workflow.waits"; id: string; payload: WorkflowWaitsResponse }
  | { type: "workflow.recover"; id: string; payload: WorkflowRecoverResponse }
  | { type: "workflow.cancel"; id: string; payload: WorkflowCancelResponse }
  | { type: "vault.get"; id: string; payload: VaultGetResponse }
  | { type: "vault.put"; id: string; payload: VaultPutResponse }
  | { type: "vault.delete"; id: string; payload: VaultDeleteResponse }
  | { type: "vault.describe"; id: string; payload: VaultDescribeResponse }
  | { type: "vault.inspect"; id: string; payload: VaultInspectResponse }
  | { type: "vault.list-keys"; id: string; payload: VaultListKeysResponse }
  | { type: "vault.search"; id: string; payload: VaultSearchResponse }
  | { type: "vault.annotate"; id: string; payload: VaultAnnotateResponse }
  | { type: "audit.timeline"; id: string; payload: AuditTimelineResponse }
  | { type: "audit.query"; id: string; payload: AuditQueryResponse }
  | { type: "audit.verify"; id: string; payload: AuditVerifyResponse }
  | { type: "audit.subscribe"; id: string; payload: AuditSubscribeResponse }
  | { type: "commits.subscribe"; id: string; payload: CommitsSubscribeFrame }
  | { type: "commits.head"; id: string; payload: CommitsHeadResponse }
  | { type: "data.subscribe"; id: string; payload: DataSubscribeFrame }
  | { type: "audit.unsubscribe"; id: string }
  | { type: "audit.event"; id: string; payload: AuditEventPayload }
  | { type: "audit.export"; id: string; payload: AuditExportResponse }
  | { type: "audit.rotate-key"; id: string; payload: AuditRotateKeyResponse }
  | { type: "audit.alerts"; id: string; payload: AuditAlertsResponse }
  | { type: "audit.report"; id: string; payload: AuditReportResponse }
  | { type: "summarise"; id: string; payload: SummariseResponse }
  | { type: "report.get"; id: string; payload: ReportGetResponse }
  | { type: "report.search"; id: string; payload: ReportSearchResponse }
  | { type: "report.describe"; id: string; payload: ReportDescribeResponse }
  | {
    type: "report.type.search";
    id: string;
    payload: ReportTypeSearchResponse;
  }
  | { type: "worker.list"; id: string; payload: WorkerListResponse }
  | { type: "file.read"; id: string; payload: FileReadResponse }
  | { type: "file.list"; id: string; payload: FileListResponse }
  | {
    type: "worker.queue.list";
    id: string;
    payload: WorkerQueueListResponse;
  }
  | {
    type: "worker.lease.list";
    id: string;
    payload: WorkerLeaseListResponse;
  }
  | { type: "worker.verify"; id: string; payload: WorkerVerifyResponse }
  | { type: "worker.prune"; id: string; payload: WorkerPruneResponse }
  | { type: "workspace.create"; id: string; payload: WorkspaceCreateResponse }
  | { type: "workspace.list"; id: string; payload: WorkspaceListResponse }
  | { type: "workspace.get"; id: string; payload: WorkspaceGetResponse }
  | { type: "workspace.suspend"; id: string; payload: WorkspaceChangeResponse }
  | { type: "workspace.resume"; id: string; payload: WorkspaceChangeResponse }
  | { type: "workspace.delete"; id: string; payload: WorkspaceChangeResponse }
  | { type: "workspace.sign-in"; id: string; payload: WorkspaceSignInResponse }
  | { type: "workspace.log"; id: string; payload: WorkspaceLogResponse }
  | { type: "host.get"; id: string; payload: HostGetResponse }
  | { type: "datastore.status"; id: string; payload: DatastoreStatusResponse }
  | {
    type: "datastore.setup.extension";
    id: string;
    payload: DatastoreSetupExtensionResponse;
  }
  | { type: "datastore.claim"; id: string; payload: DatastoreClaimResponse }
  | {
    type: "datastore.release";
    id: string;
    payload: DatastoreReleaseResponse;
  }
  | {
    type: "datastore.history.compact";
    id: string;
    payload: DatastoreHistoryCompactResponse;
  }
  | { type: "datastore.log"; id: string; payload: DatastoreLogResponse }
  | { type: "vault.migrate"; id: string; payload: VaultMigrateResponse }
  | { type: "extension.list"; id: string; payload: ExtensionListResponse }
  | { type: "app.list"; id: string; payload: AppListResponse }
  | { type: "app.launch"; id: string; payload: AppLaunchResponse }
  | { type: "app.approve"; id: string; payload: AppApproveResponse }
  | { type: "app.revoke"; id: string; payload: AppRevokeResponse }
  | { type: "extension.search"; id: string; payload: ExtensionSearchResponse }
  | { type: "extension.info"; id: string; payload: ExtensionInfoResponse }
  | { type: "extension.install"; id: string; payload: ExtensionInstallResponse }
  | { type: "extension.pull"; id: string; payload: ExtensionPullResponse }
  | { type: "extension.rm"; id: string; payload: ExtensionRmResponse }
  | {
    type: "extension.outdated";
    id: string;
    payload: ExtensionOutdatedResponse;
  }
  | {
    type: "extension.update";
    id: string;
    payload: ExtensionUpdateResponse;
  }
  | { type: "doctor.vaults"; id: string; payload: DoctorVaultsResponse }
  | {
    type: "doctor.datastores";
    id: string;
    payload: DoctorDatastoresResponse;
  }
  | { type: "doctor.secrets"; id: string; payload: DoctorSecretsResponse }
  | { type: "doctor.workflows"; id: string; payload: DoctorWorkflowsResponse }
  | {
    type: "doctor.extensions";
    id: string;
    payload: DoctorExtensionsResponse;
  }
  | { type: "run.history"; id: string; payload: RunHistoryResponse }
  | { type: "run.doctor"; id: string; payload: RunDoctorResponse }
  | {
    type: "run.attached";
    id: string;
    payload: { runId: string; kind: string; startedAt: string };
  }
  | {
    type: "run.elsewhere";
    id: string;
    payload: { runId: string; instanceId: string };
  }
  | {
    type: "run.interrupted";
    id: string;
    payload: { runId: string; instanceId: string; reason: "instance_dead" };
  }
  | {
    type: "access.integration.list";
    id: string;
    payload: AccessIntegrationListResponse;
  }
  | {
    type: "access.delegation.list";
    id: string;
    payload: AccessDelegationListResponse;
  }
  | {
    type: "access.delegation.end";
    id: string;
    payload: AccessDelegationEndResponse;
  }
  | {
    type: "access.token.list";
    id: string;
    payload: AccessTokenListResponse;
  }
  | {
    type: "access.token.revoke";
    id: string;
    payload: AccessTokenRevokeResponse;
  }
  | {
    type: "access.token.rotate";
    id: string;
    payload: AccessTokenRotateResponse;
  }
  | {
    type: "access.token.mint";
    id: string;
    payload: AccessTokenMintResponse;
  }
  | {
    type: "access.token.reveal";
    id: string;
    payload: AccessTokenRevealResponse;
  }
  | { type: "model.edit"; id: string; payload: ModelEditResponse }
  | {
    type: "model.type.describe";
    id: string;
    payload: ModelTypeDescribeResponse;
  }
  | {
    type: "model.type.search";
    id: string;
    payload: ModelTypeSearchResponse;
  }
  | { type: "workflow.create"; id: string; payload: WorkflowCreateResponse }
  | {
    type: "workflow.create_from_draft";
    id: string;
    payload: WorkflowCreateResponse;
  }
  | { type: "workflow.delete"; id: string; payload: WorkflowDeleteResponse }
  | {
    type: "workflow.delete.part";
    id: string;
    payload: WorkflowDeletePartPayload;
  }
  | { type: "workflow.edit"; id: string; payload: WorkflowEditResponse }
  | {
    type: "workflow.trigger.set";
    id: string;
    payload: WorkflowTriggerSetResponse;
  }
  | {
    type: "workflow.trigger.get";
    id: string;
    payload: WorkflowTriggerGetResponse;
  }
  | {
    type: "workflow.trigger.remove";
    id: string;
    payload: WorkflowTriggerRemoveResponse;
  }
  | {
    type: "workflow.schedule.pause";
    id: string;
    payload: WorkflowSchedulePauseResponse;
  }
  | {
    type: "workflow.schedule.resume";
    id: string;
    payload: WorkflowScheduleResumeResponse;
  }
  | {
    type: "workflow.schedule.list";
    id: string;
    payload: WorkflowScheduleListResponse;
  }
  | {
    type: "workflow.validate";
    id: string;
    payload: WorkflowValidateResponse;
  }
  | {
    type: "workflow.evaluate";
    id: string;
    payload: WorkflowEvaluateResponse;
  }
  | { type: "vault.create"; id: string; payload: VaultCreateResponse }
  | { type: "vault.edit"; id: string; payload: VaultEditResponse }
  | {
    type: "vault.audit-trail";
    id: string;
    payload: VaultAuditTrailResponse;
  }
  | {
    type: "vault.read-secret";
    id: string;
    payload: VaultReadSecretResponse;
  }
  | {
    type: "vault.type.search";
    id: string;
    payload: VaultTypeSearchResponse;
  }
  | {
    type: "worker.token.create";
    id: string;
    payload: WorkerTokenCreateResponse;
  }
  | {
    type: "worker.token.list";
    id: string;
    payload: WorkerTokenListResponse;
  }
  | {
    type: "worker.token.revoke";
    id: string;
    payload: WorkerTokenRevokeResponse;
  }
  | {
    type: "worker.token.rotate";
    id: string;
    payload: WorkerTokenRotateResponse;
  }
  | {
    type: "worker.token.reveal";
    id: string;
    payload: WorkerTokenRevealResponse;
  }
  | { type: "data.gc"; id: string; payload: DataGcResponse }
  | { type: "data.prune"; id: string; payload: DataPruneResponse }
  | { type: "run.gc"; id: string; payload: RunGcResponse }
  | {
    type: "datastore.namespace.list";
    id: string;
    payload: DatastoreNamespaceListResponse;
  }
  | {
    type: "cluster.instances";
    id: string;
    payload: ClusterInstancesResponse;
  }
  | {
    type: "serve.config";
    id: string;
    payload: ServeConfigResponse;
  }
  | {
    type: "federation.member.list";
    id: string;
    payload: FederationMemberListResponse;
  }
  | {
    type: "federation.member.get";
    id: string;
    payload: FederationMemberGetResponse;
  }
  | {
    type: "federation.member.remove";
    id: string;
    payload: FederationMemberResponse;
  }
  | {
    type: "federation.token.create";
    id: string;
    payload: FederationTokenCreateResponse;
  }
  | {
    type: "federation.token.list";
    id: string;
    payload: FederationTokenListResponse;
  }
  | {
    type: "federation.token.revoke";
    id: string;
    payload: FederationTokenRevokeResponse;
  }
  | {
    type: "federation.share.list";
    id: string;
    payload: FederationShareListResponse;
  }
  | {
    type: "federation.share.get";
    id: string;
    payload: FederationShareGetResponse;
  }
  | {
    type: "federation.share.get.part";
    id: string;
    payload: FederationShareGetPartPayload;
  }
  | {
    type: "federation.link.get";
    id: string;
    payload: FederationLinkGetResponse;
  };

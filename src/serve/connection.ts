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

import { actingAgentOf } from "../domain/agents/running_agents.ts";
import { EXECUTION_SEARCH_MAX_LIMIT } from "../libswamp/executions/search.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../domain/workflows/workflow_id.ts";
import { findParkedRun, parkedRunHandled } from "./serve_handover.ts";
import {
  handleAppApprove,
  handleAppLaunch,
  handleAppList,
  handleAppRevoke,
} from "./handlers/app_handlers.ts";
import { z } from "zod";
import { TokenLabelsSchema } from "../domain/models/worker/enrollment_token_model.ts";
import {
  FILE_PATH_MAX_LENGTH,
  FILE_PATTERN_MAX_LENGTH,
  FILES_MAX_PATTERNS,
} from "@swamp-club/app-sdk/repo_files";
import {
  handleFileList,
  handleFileRead,
} from "./handlers/repo_file_handlers.ts";
import { principalToString } from "../domain/access/principal.ts";
import type { ActiveRun } from "./active_run_registry.ts";
import {
  type ControlRecording,
  recordControl,
  workflowControlActionOf,
} from "./control_telemetry.ts";
import { createControlTelemetry } from "./telemetry.ts";
import { DelegationPhaseSchema } from "../domain/models/access/delegation_model.ts";
import {
  SERVE_CAPABILITY_DATA_ARGUMENTS,
  SERVE_CAPABILITY_DATA_INPUTS,
  SERVE_CAPABILITY_DATA_MODEL_TYPE,
  SERVE_CAPABILITY_DECISION_RECEIPTS,
  SERVE_CAPABILITY_DEFINITION_TAGS,
  SERVE_CAPABILITY_GATE_ATTEMPT,
  SERVE_CAPABILITY_HTTP_ACTIONS,
  SERVE_CAPABILITY_LITERAL_INPUTS,
  SERVE_CAPABILITY_RESUME_FROM_JOB,
  SERVE_CAPABILITY_RUN_GC_WORKFLOW,
  SERVE_CAPABILITY_SCHEDULE_CATCH_UP,
  SERVE_CAPABILITY_SCHEDULE_TIMEZONE,
  SERVE_CAPABILITY_SIGNAL_SCOPE,
  SERVE_CAPABILITY_SIGNAL_START,
  SERVE_CAPABILITY_WORKFLOW_DRAFTS,
  type ServerRequest,
} from "./protocol.ts";
import {
  boundedRecord,
  formatUntrustedIssues,
  parseUntrusted,
} from "../domain/untrusted_parse.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type { Principal } from "../domain/access/principal.ts";
import type { AccessResource } from "../domain/access/access_decision_service.ts";
import {
  controlPlaneRecordResource,
  isControlPlaneRecordResource,
} from "../domain/access/control_plane_records.ts";
import { isControlPlaneModelType } from "../domain/models/control_plane_types.ts";
import {
  MAX_FORWARDED_LOCK_TOKENS_LENGTH,
  runAdoptingForwardedLocks,
} from "../domain/datastore/lock_holder_marker.ts";
import { audited, type AuditedOptions } from "./audited.ts";
import { traceWebSocketRequest } from "./ws_request_span.ts";
import { resolverEngine } from "../domain/datastore/datastore_path_resolver.ts";
import { normalizeOwnerAddress } from "../domain/datastore_v3/datastore_owner.ts";
import { MAX_QUERY_CURSOR_LENGTH } from "../domain/data/query_sort.ts";
import {
  IDEMPOTENCY_KEY_FORM,
  isIdempotencyKey,
  SIGNAL_IDEMPOTENCY_KEY_MAX_LENGTH,
  SIGNAL_KEY_MAX_LENGTH,
  SIGNAL_WORKFLOW_MAX_LENGTH,
} from "../domain/workflows/signal_wait.ts";
import { SCHEDULE_PAUSE_REASON_MAX_LENGTH } from "../domain/workflows/schedule_pause.ts";
import { ScheduleCatchUpSchema } from "../domain/workflows/schedule_catch_up.ts";
import { ScheduleTimeZoneSchema } from "../domain/workflows/schedule_time_zone.ts";
import {
  isWaitScope,
  WAIT_SCOPE_FORM,
} from "../domain/workflows/wait_scope.ts";
import { normalizeWaitId } from "../domain/workflows/signal_wait_records.ts";
import { withSyncGate } from "./sync_gate.ts";
import { AuditQueryService } from "../domain/serve_audit/audit_query_service.ts";
import { MemberName } from "../domain/serve/member_name.ts";
import {
  generateHmacKeyBytes,
  importHmacKey,
} from "../domain/serve_audit/audit_hmac.ts";
import type { AuditSubscriptionFilter } from "./audit_sinks/websocket_sink.ts";
import { formatCefLine } from "./audit_sinks/cef_formatter.ts";
import {
  AUDIT_CSV_HEADER,
  formatAuditCsvRow,
} from "./audit_sinks/csv_formatter.ts";
import {
  GIT_SHA as SERVER_GIT_SHA,
  VERSION as SERVER_VERSION,
} from "../infrastructure/runtime/build_info.ts";
import {
  handleDataDelete,
  handleDataGc,
  handleDataGet,
  handleDataList,
  handleDataPrune,
  handleDataQuery,
  handleDataRename,
  handleDataSearch,
  handleDataVersions,
  handleRunGc,
  handleSummarise,
} from "./handlers/data_handlers.ts";
import {
  handleModelCreate,
  handleModelDelete,
  handleModelEdit,
  handleModelEvaluate,
  handleModelGet,
  handleModelLifecycleHistory,
  handleModelLifecycleSet,
  handleModelMethodDescribe,
  handleModelMethodHistoryGet,
  handleModelMethodHistoryLogs,
  handleModelMethodHistorySearch,
  handleModelMethodRun,
  handleModelOutputData,
  handleModelOutputGet,
  handleModelOutputLogs,
  handleModelOutputSearch,
  handleModelSearch,
  handleModelTypeDescribe,
  handleModelTypeSearch,
  handleModelUsageSummary,
  handleModelValidate,
} from "./handlers/model_handlers.ts";
import {
  awaitWindingDownRun,
  handleWorkflowApprovals,
  handleWorkflowApprove,
  handleWorkflowCancel,
  handleWorkflowCreate,
  handleWorkflowCreateFromDraft,
  handleWorkflowDelete,
  handleWorkflowEdit,
  handleWorkflowEvaluate,
  handleWorkflowGet,
  handleWorkflowHistoryGet,
  handleWorkflowHistoryLogs,
  handleWorkflowHistorySearch,
  handleWorkflowRecover,
  handleWorkflowReject,
  handleWorkflowResume,
  handleWorkflowRun,
  handleWorkflowRunSearch,
  handleWorkflowRunSummary,
  handleWorkflowScheduleList,
  handleWorkflowSchedulePause,
  handleWorkflowScheduleResume,
  handleWorkflowSchema,
  handleWorkflowSearch,
  handleWorkflowSignal,
  handleWorkflowTriggerGet,
  handleWorkflowTriggerRemove,
  handleWorkflowTriggerSet,
  handleWorkflowValidate,
  handleWorkflowWaits,
} from "./handlers/workflow_handlers.ts";
import {
  authorizeResolved,
  resolveModelTarget,
  resolveRecordedModel,
  resolveRecordedWorkflow,
  resolveWorkflowTarget,
  type ResourceResolution,
  unresolvedAccessResource,
} from "./handlers/resource_resolution.ts";
import {
  handleVaultAnnotate,
  handleVaultAuditTrail,
  handleVaultCreate,
  handleVaultDelete,
  handleVaultDescribe,
  handleVaultEdit,
  handleVaultGet,
  handleVaultInspect,
  handleVaultListKeys,
  handleVaultPut,
  handleVaultReadSecret,
  handleVaultSearch,
  handleVaultTypeSearch,
} from "./handlers/vault_handlers.ts";
import {
  handleAccessCanI,
  handleAccessCheck,
  handleAccessDelegationEnd,
  handleAccessDelegationList,
  handleAccessGrantList,
  handleAccessGroupList,
  handleAccessGroupListIdp,
  handleAccessIntegrationList,
  handleAccessReload,
  handleAccessTokenList,
  handleAccessTokenMint,
  handleAccessTokenReveal,
  handleAccessTokenRevoke,
  handleAccessTokenRotate,
  withServerTokenWriteLock,
} from "./handlers/access_handlers.ts";
import { handleExecutionSearch } from "./handlers/execution_handlers.ts";
import {
  handleReportDescribe,
  handleReportGet,
  handleReportSearch,
  handleReportTypeSearch,
} from "./handlers/report_handlers.ts";
import {
  handleAuditTimeline,
  handleClusterInstances,
  handleDatastoreClaim,
  handleDatastoreHistoryCompact,
  handleDatastoreLog,
  handleDatastoreNamespaceList,
  handleDatastoreRelease,
  handleDatastoreSetupExtension,
  handleDatastoreStatus,
  handleDoctorDatastores,
  handleDoctorExtensions,
  handleDoctorSecrets,
  handleDoctorVaults,
  handleDoctorWorkflows,
  handleExtensionInfo,
  handleExtensionInstall,
  handleExtensionList,
  handleExtensionOutdated,
  handleExtensionPull,
  handleExtensionRm,
  handleExtensionSearch,
  handleExtensionUpdate,
  handleRunDoctor,
  handleRunHistory,
  handleServeConfig,
  handleServeReload,
  handleVaultMigrate,
  handleWorkerLeaseList,
  handleWorkerList,
  handleWorkerPrune,
  handleWorkerQueueList,
  handleWorkerTokenCreate,
  handleWorkerTokenList,
  handleWorkerTokenReveal,
  handleWorkerTokenRevoke,
  handleWorkerTokenRotate,
  handleWorkerVerify,
} from "./handlers/admin_handlers.ts";
import {
  handleFederationLinkGet,
  handleFederationMemberGet,
  handleFederationMemberList,
  handleFederationMemberRemove,
  handleFederationShareGet,
  handleFederationShareList,
  handleFederationTokenCreate,
  handleFederationTokenList,
  handleFederationTokenRevoke,
} from "./handlers/federation_handlers.ts";
import {
  handleWorkspaceChange,
  handleWorkspaceCreate,
  handleWorkspaceGet,
  handleWorkspaceList,
  handleWorkspaceLog,
  handleWorkspaceSignIn,
  type WorkspaceLogFollowRun,
} from "./handlers/workspace_handlers.ts";
import { DATASTORE_LOG_MAX_LIMIT } from "../libswamp/datastores/log.ts";
import { MAX_LOG_LINES } from "../libswamp/hosted_workspace/log.ts";
import { handleHostGet } from "./handlers/host_handlers.ts";
import {
  authorizeOrReject,
  cancelActor,
  cancelReasonFor,
  clearRequestErrored,
  closeSession,
  confirmRequest,
  connectionActorIdentity,
  type ConnectionContext,
  type ConnectionTeardown,
  emitRunCancelAudit,
  getConnectionAgent,
  getConnectionClient,
  getConnectionDelegation,
  getConnectionLoginIdentity,
  getConnectionSourceIp,
  getConnectionToken,
  isAuthorized,
  isRestrictedCommand,
  MAX_CANCEL_REASON_LENGTH,
  MAX_PREDICATE_LENGTH,
  MAX_QUERY_RESULTS,
  registerHeldSession,
  sanitizeErrorForClient,
  send,
  sendError,
  sendUnownedError,
  setConnectionTeardown,
  subscribeUntilDetach,
  type TokenSessionBinding,
  withGcMutex,
} from "./handlers/shared.ts";
import { findActiveRunByRunId } from "./active_run_tracker.ts";
import { InstanceHeartbeatService } from "./instance_heartbeat.ts";

export {
  exceptionTypeForClient,
  lockTimeoutErrorForClient,
  sanitizeErrorForClient,
} from "./handlers/shared.ts";
import { runStreamFor } from "./handlers/run_data_attributes.ts";
import { followerRefusal } from "./follower_requests.ts";
import { isPeerSocket, PEER_REQUESTS } from "./peer_auth.ts";
import type { HoldAuthority, WorkerAttachment } from "./worker_gateway.ts";
import {
  handleCommitsHead,
  handleCommitsSubscribe,
  handleDataSubscribe,
} from "./handlers/commit_feed_handlers.ts";
import {
  existingForwarder,
  forwarderFor,
  isRpcFrame,
} from "./follower_forwarder.ts";
export type { ConnectionContext } from "./handlers/shared.ts";

export const MAX_ACTIVE_REQUESTS = 100;
const MAX_SESSION_MS = 8 * 60 * 60 * 1000;

const SignalIdempotencyKeySchema = z.string()
  .max(SIGNAL_IDEMPOTENCY_KEY_MAX_LENGTH)
  .refine(isIdempotencyKey, `must be ${IDEMPOTENCY_KEY_FORM}`)
  .optional();

// unknown kinds are ignored, so a newer client never trips an older serve
const EventKindsSchema = z.array(z.string().max(64)).max(32).optional();

const WorkflowRunRequestSchema = z.object({
  type: z.literal("workflow.run"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string(),
    inputs: z.record(z.string(), z.unknown()).optional(),
    lastEvaluated: z.boolean().optional(),
    verbose: z.boolean().optional(),
    runtimeTags: boundedRecord(z.string(), z.string()).optional(),
    skipAllReports: z.boolean().optional(),
    skipReportNames: z.array(z.string()).optional(),
    skipReportLabels: z.array(z.string()).optional(),
    reportNames: z.array(z.string()).optional(),
    reportLabels: z.array(z.string()).optional(),
    skipAllChecks: z.boolean().optional(),
    skipCheckNames: z.array(z.string()).optional(),
    skipCheckLabels: z.array(z.string()).optional(),
    traceparent: z.string().optional(),
    tracestate: z.string().optional(),
    noSupersede: z.boolean().optional(),
    idempotencyKey: SignalIdempotencyKeySchema,
    lockHolderTokens: z.string().max(MAX_FORWARDED_LOCK_TOKENS_LENGTH)
      .optional(),
    eventKinds: EventKindsSchema,
  }),
});

const ModelMethodRunRequestSchema = z.object({
  type: z.literal("model.method.run"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    methodName: z.string(),
    inputs: z.record(z.string(), z.unknown()).optional(),
    literalInputs: z.boolean().optional(),
    dataInputKeys: z.array(z.string().min(1).max(1024)).max(256).optional(),
    lastEvaluated: z.boolean().optional(),
    runtimeTags: boundedRecord(z.string(), z.string()).optional(),
    typeArg: z.string().optional(),
    definitionName: z.string().optional(),
    definitionTags: boundedRecord(z.string(), z.string()).optional(),
    expectedType: z.union([
      z.string().min(1),
      z.array(z.string().min(1)).min(1).max(50),
    ]).optional(),
    skipAllReports: z.boolean().optional(),
    skipReportNames: z.array(z.string()).optional(),
    skipReportLabels: z.array(z.string()).optional(),
    reportNames: z.array(z.string()).optional(),
    reportLabels: z.array(z.string()).optional(),
    skipAllChecks: z.boolean().optional(),
    skipCheckNames: z.array(z.string()).optional(),
    skipCheckLabels: z.array(z.string()).optional(),
    traceparent: z.string().optional(),
    tracestate: z.string().optional(),
    lockHolderTokens: z.string().max(MAX_FORWARDED_LOCK_TOKENS_LENGTH)
      .optional(),
  }),
});

const AccessGrantListRequestSchema = z.object({
  type: z.literal("access.grant.list"),
  id: z.string().min(1).max(256),
  payload: z.object({
    subject: z.string().optional(),
    resource: z.string().optional(),
  }).optional(),
});

const AccessGroupListRequestSchema = z.object({
  type: z.literal("access.group.list"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().optional(),
  }).optional(),
});

const AccessGroupListIdpRequestSchema = z.object({
  type: z.literal("access.group.list-idp"),
  id: z.string().min(1).max(256),
});

const AccessCheckRequestSchema = z.object({
  type: z.literal("access.check"),
  id: z.string().min(1).max(256),
  payload: z.object({
    subject: z.string(),
    action: z.string(),
    resource: z.string(),
    collectives: z.array(z.string()).optional(),
    method: z.string().min(1).optional(),
  }),
});

const AccessCanIRequestSchema = z.object({
  type: z.literal("access.can-i"),
  id: z.string().min(1).max(256),
  payload: z.object({
    action: z.string().optional(),
    resource: z.string().optional(),
    method: z.string().optional(),
  }).refine(
    (p) => !!p.action === !!p.resource,
    "action and resource must both be present or both absent",
  ),
});

const AccessReloadRequestSchema = z.object({
  type: z.literal("access.reload"),
  id: z.string().min(1).max(256),
});

const AppListRequestSchema = z.object({
  type: z.literal("app.list"),
  id: z.string().min(1).max(256),
});

const AppLaunchRequestSchema = z.object({
  type: z.literal("app.launch"),
  id: z.string().min(1).max(256),
  payload: z.object({ name: z.string().min(1).max(200) }),
});

const AppApproveRequestSchema = z.object({
  type: z.literal("app.approve"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1).max(200),
    capabilityKey: z.string().max(20_000).optional(),
  }),
});

const AppRevokeRequestSchema = z.object({
  type: z.literal("app.revoke"),
  id: z.string().min(1).max(256),
  payload: z.object({ name: z.string().min(1).max(200) }),
});

const ServeReloadRequestSchema = z.object({
  type: z.literal("serve.reload"),
  id: z.string().min(1).max(256),
});

const ConnectionPingRequestSchema = z.object({
  type: z.literal("connection.ping"),
  id: z.string().min(1).max(256),
});

const CancelRequestSchema = z.object({
  type: z.literal("cancel"),
  id: z.string().min(1).max(256),
});

const DataGetRequestSchema = z.object({
  type: z.literal("data.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string().optional(),
    modelType: z.string().min(1).max(256).optional(),
    dataName: z.string().optional(),
    workflowName: z.string().optional(),
    runId: z.string().optional(),
    version: z.number().optional(),
    includeContent: z.boolean().optional(),
    inParts: z.boolean().optional(),
  }),
});

const DataQueryRequestSchema = z.object({
  type: z.literal("data.query"),
  id: z.string().min(1).max(256),
  payload: z.object({
    predicate: z.string().max(MAX_PREDICATE_LENGTH),
    limit: z.number().int().positive().max(MAX_QUERY_RESULTS).optional(),
    select: z.string().max(MAX_PREDICATE_LENGTH).optional(),
    sort: z.object({
      field: z.string().max(256),
      direction: z.enum(["asc", "desc"]),
    }).optional(),
    cursor: z.string().max(MAX_QUERY_CURSOR_LENGTH).optional(),
    inParts: z.boolean().optional(),
  }),
});

const DataListRequestSchema = z.object({
  type: z.literal("data.list"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string().optional(),
    modelType: z.string().min(1).max(256).optional(),
    workflowName: z.string().optional(),
    runId: z.string().optional(),
    typeFilter: z.string().optional(),
  }),
});

const DataSearchRequestSchema = z.object({
  type: z.literal("data.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
    type: z.string().optional(),
    lifetime: z.string().optional(),
    lifecycle: z.string().optional(),
    ownerType: z.string().optional(),
    workflow: z.string().optional(),
    model: z.string().optional(),
    contentType: z.string().optional(),
    since: z.string().optional(),
    output: z.string().optional(),
    run: z.string().optional(),
    streaming: z.boolean().optional(),
    tags: boundedRecord(z.string(), z.string()).optional(),
    limit: z.number().int().positive().max(10_000).optional(),
  }).optional(),
});

const ModelLifecycleHistoryRequestSchema = z.object({
  type: z.literal("model.lifecycle.history"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    limit: z.number().int().min(1).max(500).optional(),
    before: z.number().int().min(1).optional(),
  }),
});

const DataVersionsRequestSchema = z.object({
  type: z.literal("data.versions"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    modelType: z.string().min(1).max(256).optional(),
    dataName: z.string(),
  }),
});

const DataDeleteRequestSchema = z.object({
  type: z.literal("data.delete"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    modelType: z.string().min(1).max(256).optional(),
    dataName: z.string(),
    version: z.number().optional(),
    force: z.boolean().optional(),
  }),
});

const DataRenameRequestSchema = z.object({
  type: z.literal("data.rename"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    modelType: z.string().min(1).max(256).optional(),
    oldName: z.string(),
    newName: z.string(),
  }),
});

const ModelSearchRequestSchema = z.object({
  type: z.literal("model.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    // matching costs behaviors x terms x fields, so the term count is bounded here
    query: z.string().max(1024).optional(),
    includeInternal: z.boolean().optional(),
    includeAuto: z.boolean().optional(),
    state: z.array(z.string().min(1).max(256)).min(1).max(32).optional(),
    adopt: z.boolean().optional(),
  }).optional(),
});

const ModelMethodDescribeRequestSchema = z.object({
  type: z.literal("model.method.describe"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    methodName: z.string(),
  }),
});

const WorkflowSearchRequestSchema = z.object({
  type: z.literal("workflow.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    // matching costs workflows times terms, and any reader may send it
    query: z.string().max(1024).optional(),
    limit: z.number().int().positive().max(10_000).optional(),
    offset: z.number().int().nonnegative().optional(),
    hasGuidance: z.boolean().optional(),
  }).optional(),
});

const WorkflowApprovalsRequestSchema = z.object({
  type: z.literal("workflow.approvals"),
  id: z.string().min(1).max(256),
});

const VaultGetRequestSchema = z.object({
  type: z.literal("vault.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultNameOrId: z.string(),
    vaultType: z.string().optional(),
  }),
});

const VaultPutRequestSchema = z.object({
  type: z.literal("vault.put"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultName: z.string(),
    key: z.string(),
    value: z.string(),
    force: z.boolean().optional(),
    refreshFrom: z.string().optional(),
    refreshTtlMs: z.number().optional(),
    clearRefresh: z.boolean().optional(),
    labels: boundedRecord(z.string().min(1), z.string()).optional(),
  }),
});

const VaultDeleteRequestSchema = z.object({
  type: z.literal("vault.delete"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultName: z.string(),
    key: z.string(),
    force: z.boolean().optional(),
  }),
});

const AuditTimelineRequestSchema = z.object({
  type: z.literal("audit.timeline"),
  id: z.string().min(1).max(256),
  payload: z.object({
    hours: z.number().optional(),
    showAll: z.boolean().optional(),
    sessionId: z.string().optional(),
    includeDiagnostic: z.boolean().optional(),
  }).optional(),
});

const AuditQueryRequestSchema = z.object({
  type: z.literal("audit.query"),
  id: z.string().min(1).max(256),
  payload: z.object({
    since: z.string().optional(),
    until: z.string().optional(),
    principal: z.string().optional(),
    category: z.string().optional(),
    action: z.string().optional(),
    actions: z.array(z.string().min(1).max(128)).min(1).max(32).optional(),
    outcome: z.string().optional(),
    resource: z.string().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    cursor: z.string().optional(),
    newest: z.boolean().optional(),
  }),
});

const AuditVerifyRequestSchema = z.object({
  type: z.literal("audit.verify"),
  id: z.string().min(1).max(256),
  payload: z.object({
    since: z.string().optional(),
    until: z.string().optional(),
  }),
});

const MAX_AUDIT_FILTER_ITEMS = 20;

const AuditSubscribeRequestSchema = z.object({
  type: z.literal("audit.subscribe"),
  id: z.string().min(1).max(256),
  payload: z.object({
    categories: z.array(z.string().max(64)).max(MAX_AUDIT_FILTER_ITEMS)
      .optional(),
    principals: z.array(z.string().max(256)).max(MAX_AUDIT_FILTER_ITEMS)
      .optional(),
    actions: z.array(z.string().max(256)).max(MAX_AUDIT_FILTER_ITEMS)
      .optional(),
    outcomes: z.array(z.string().max(64)).max(MAX_AUDIT_FILTER_ITEMS)
      .optional(),
    resourceKind: z.string().max(256).optional(),
  }).optional(),
});

const CommitsSubscribeRequestSchema = z.object({
  type: z.literal("commits.subscribe"),
  id: z.string().min(1).max(256),
  payload: z.object({
    cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    features: z.array(z.string().max(64)).max(16).optional(),
  }),
});

const DataSubscribeRequestSchema = z.object({
  type: z.literal("data.subscribe"),
  id: z.string().min(1).max(256),
  payload: z.object({
    cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    behaviors: z.array(z.string().min(1).max(256)).max(64).optional(),
    types: z.array(z.string().min(1).max(256)).max(64).optional(),
  }),
});

const CommitsHeadRequestSchema = z.object({
  type: z.literal("commits.head"),
  id: z.string().min(1).max(256),
});

const AuditUnsubscribeRequestSchema = z.object({
  type: z.literal("audit.unsubscribe"),
  id: z.string().min(1).max(256),
});

const AuditExportRequestSchema = z.object({
  type: z.literal("audit.export"),
  id: z.string().min(1).max(256),
  payload: z.object({
    from: z.string(),
    to: z.string(),
    format: z.enum(["json", "cef", "csv"]).optional(),
    principal: z.string().optional(),
    category: z.string().optional(),
    action: z.string().optional(),
    outcome: z.string().optional(),
    resource: z.string().optional(),
  }),
});

const AuditRotateKeyRequestSchema = z.object({
  type: z.literal("audit.rotate-key"),
  id: z.string().min(1).max(256),
});

const AuditAlertsRequestSchema = z.object({
  type: z.literal("audit.alerts"),
  id: z.string().min(1).max(256),
});

const AuditReportRequestSchema = z.object({
  type: z.literal("audit.report"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1).max(256),
    from: z.string(),
    to: z.string(),
  }),
});

const SummariseRequestSchema = z.object({
  type: z.literal("summarise"),
  id: z.string().min(1).max(256),
  payload: z.object({
    since: z.string().optional(),
    limit: z.number().optional(),
  }).optional(),
});

const ReportGetRequestSchema = z.object({
  type: z.literal("report.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    reportName: z.string(),
    model: z.string().optional(),
    workflow: z.string().optional(),
    version: z.number().optional(),
    variant: z.string().optional(),
  }),
});

const ReportSearchRequestSchema = z.object({
  type: z.literal("report.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
    model: z.string().optional(),
    workflow: z.string().optional(),
    scope: z.string().optional(),
    type: z.string().optional(),
    labels: z.array(z.string()).optional(),
  }).optional(),
});

const ReportDescribeRequestSchema = z.object({
  type: z.literal("report.describe"),
  id: z.string().min(1).max(256),
  payload: z.object({
    reportName: z.string(),
  }),
});

const ReportTypeSearchRequestSchema = z.object({
  type: z.literal("report.type.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
  }).optional(),
});

const ModelGetRequestSchema = z.object({
  type: z.literal("model.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    withDefinition: z.boolean().optional(),
    withLifecycleGraph: z.boolean().optional(),
  }),
});

const ModelCreateRequestSchema = z.object({
  type: z.literal("model.create"),
  id: z.string().min(1).max(256),
  payload: z.object({
    typeArg: z.string(),
    name: z.string().optional(),
    globalArguments: z.record(z.string(), z.unknown()).optional(),
    tags: boundedRecord(z.string(), z.string()).optional(),
  }),
});

const ModelDeleteRequestSchema = z.object({
  type: z.literal("model.delete"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    force: z.boolean().optional(),
  }),
});

const ModelLifecycleSetRequestSchema = z.object({
  type: z.literal("model.lifecycle.set"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string(),
    state: z.string().min(1),
  }),
});

const ModelOutputGetRequestSchema = z.object({
  type: z.literal("model.output.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    outputIdOrModelName: z.string(),
  }),
});

const ModelOutputDataRequestSchema = z.object({
  type: z.literal("model.output.data"),
  id: z.string().min(1).max(256),
  payload: z.object({
    outputIdArg: z.string(),
    name: z.string().optional(),
    field: z.string().optional(),
    version: z.number().optional(),
    inParts: z.boolean().optional(),
  }),
});

const ModelOutputLogsRequestSchema = z.object({
  type: z.literal("model.output.logs"),
  id: z.string().min(1).max(256),
  payload: z.object({
    outputIdArg: z.string(),
    tail: z.number().optional(),
  }),
});

const ModelOutputSearchRequestSchema = z.object({
  type: z.literal("model.output.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
    model: z.string().optional(),
    since: z.string().optional(),
    until: z.string().optional(),
    limit: z.number().int().nonnegative().optional(),
  }).optional(),
});

const ExecutionSearchRequestSchema = z.object({
  type: z.literal("execution.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    kinds: z.array(z.string().max(64)).max(8).optional(),
    query: z.string().max(256).optional(),
    since: z.string().max(64).optional(),
    until: z.string().max(64).optional(),
    statuses: z.array(z.string().max(64)).max(32).optional(),
    workflows: z.array(z.string().max(1024)).max(1_000).optional(),
    triggerSources: z.array(z.string().max(256)).max(32).optional(),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().nonnegative().max(EXECUTION_SEARCH_MAX_LIMIT)
      .optional(),
    timeline: z.boolean().optional(),
  }).optional(),
});

const ModelUsageSummaryRequestSchema = z.object({
  type: z.literal("model.usage.summary"),
  id: z.string().min(1).max(256),
  payload: z.object({
    since: z.string().max(64).optional(),
    until: z.string().max(64).optional(),
    // Any finite number; the handler clamps it to 0..100.
    recentLimit: z.number().finite().optional(),
  }).optional(),
});

const ModelMethodHistoryGetRequestSchema = z.object({
  type: z.literal("model.method.history.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    outputIdOrModelName: z.string(),
  }),
});

const ModelMethodHistoryLogsRequestSchema = z.object({
  type: z.literal("model.method.history.logs"),
  id: z.string().min(1).max(256),
  payload: z.object({
    outputIdOrModelName: z.string(),
    tail: z.number().optional(),
  }),
});

const ModelMethodHistorySearchRequestSchema = z.object({
  type: z.literal("model.method.history.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
  }).optional(),
});

const ModelValidateRequestSchema = z.object({
  type: z.literal("model.validate"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string().optional(),
    labels: z.array(z.string()).optional(),
    method: z.string().optional(),
  }).optional(),
});

const ModelEvaluateRequestSchema = z.object({
  type: z.literal("model.evaluate"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string().optional(),
  }).optional(),
});

const WorkflowGetRequestSchema = z.object({
  type: z.literal("workflow.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string(),
    withDefinition: z.boolean().optional(),
    withRunRetention: z.boolean().optional(),
  }),
});

const WorkflowHistoryGetRequestSchema = z.object({
  type: z.literal("workflow.history.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string(),
    allAttributes: z.boolean().optional(),
    exactRun: z.boolean().optional(),
  }),
});

const WorkflowHistoryLogsRequestSchema = z.object({
  type: z.literal("workflow.history.logs"),
  id: z.string().min(1).max(256),
  payload: z.object({
    runIdOrWorkflow: z.string(),
    tail: z.number().optional(),
  }),
});

const WorkflowHistorySearchRequestSchema = z.object({
  type: z.literal("workflow.history.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
    workflow: z.string().optional(),
    inputs: boundedRecord(z.string(), z.string()).optional(),
    filter: z.string().max(1024).optional(),
  }).optional(),
});

const WorkflowRunSearchRequestSchema = z.object({
  type: z.literal("workflow.run.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
    since: z.string().optional(),
    until: z.string().max(64).optional(),
    status: z.string().optional(),
    workflow: z.string().optional(),
    workflows: z.array(z.string().max(1024)).max(1_000).optional(),
    triggerSource: z.string().max(256).optional(),
    statuses: z.array(z.string().max(64)).max(32).optional(),
    triggerSources: z.array(z.string().max(256)).max(32).optional(),
    tags: boundedRecord(z.string(), z.string()).optional(),
    inputs: boundedRecord(z.string(), z.string()).optional(),
    limit: z.number().int().positive().max(10_000).optional(),
    offset: z.number().int().nonnegative().optional(),
  }).optional(),
});

const WorkflowRunSummaryRequestSchema = z.object({
  type: z.literal("workflow.run.summary"),
  id: z.string().min(1).max(256),
  payload: z.object({
    since: z.string().max(64).optional(),
    until: z.string().max(64).optional(),
    workflows: z.array(z.string().max(1024)).max(1_000).optional(),
    triggerSource: z.string().max(256).optional(),
    triggerSources: z.array(z.string().max(256)).max(32).optional(),
    // Any finite number; the handler clamps it to 0..100.
    recentLimit: z.number().finite().optional(),
    timeline: z.boolean().optional(),
  }).optional(),
});

const WorkflowSchemaRequestSchema = z.object({
  type: z.literal("workflow.schema"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string().optional(),
  }),
});

const WorkflowApproveRequestSchema = z.object({
  type: z.literal("workflow.approve"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string(),
    stepName: z.string(),
    jobName: z.string().optional(),
    strictGate: z.boolean().optional(),
    suspendedAt: z.string().max(64).optional(),
    idempotencyKey: z.string().max(128).optional(),
    reason: z.string().optional(),
    runId: z.string().optional(),
    decidedBy: z.string().max(256).optional(),
  }),
});

const WorkflowRejectRequestSchema = z.object({
  type: z.literal("workflow.reject"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string(),
    stepName: z.string(),
    jobName: z.string().optional(),
    strictGate: z.boolean().optional(),
    suspendedAt: z.string().max(64).optional(),
    idempotencyKey: z.string().max(128).optional(),
    reason: z.string().optional(),
    runId: z.string().optional(),
    decidedBy: z.string().max(256).optional(),
  }),
});

// a wait ID, when present, is the address and strips other fields; only a UUID
// is accepted, via normalizeWaitId as HTTP and CLI do. Without one, workflow
// and key are the address, only bounded here
const WorkflowSignalRequestSchema = z.object({
  type: z.literal("workflow.signal"),
  id: z.string().min(1).max(256),
  payload: z.union([
    z.object({
      waitId: z.string().max(64).refine(
        (value) => normalizeWaitId(value) !== undefined,
        "must be a UUID",
      ),
      payload: z.unknown(),
      idempotencyKey: SignalIdempotencyKeySchema,
    }),
    z.object({
      waitId: z.never().optional(),
      workflow: z.string().min(1).max(SIGNAL_WORKFLOW_MAX_LENGTH),
      key: z.string().min(1).max(SIGNAL_KEY_MAX_LENGTH),
      scope: z.string().refine(isWaitScope).optional(),
      payload: z.unknown(),
      acceptsPending: z.boolean().optional(),
      acceptsReceipt: z.boolean().optional(),
      acceptsStarted: z.boolean().optional(),
      idempotencyKey: SignalIdempotencyKeySchema,
    }),
  ], {
    // A request with no message is told so: the sentence about the address
    // would send a client with a good address looking for a fault in it.
    error: (issue) =>
      typeof issue.input === "object" && issue.input !== null &&
        !("payload" in issue.input)
        ? `must carry a "payload": the JSON message for the wait`
        // Judged before the address, which may be a good one.
        : typeof issue.input === "object" && issue.input !== null &&
            "idempotencyKey" in issue.input &&
            !(typeof issue.input.idempotencyKey === "string" &&
              isIdempotencyKey(issue.input.idempotencyKey))
        ? `must carry an "idempotencyKey" that is ${IDEMPOTENCY_KEY_FORM}, or none`
        : typeof issue.input === "object" && issue.input !== null &&
            "scope" in issue.input &&
            !(typeof issue.input.scope === "string" &&
              isWaitScope(issue.input.scope))
        ? `must carry a "scope" that is ${WAIT_SCOPE_FORM}, or none`
        : `must name the wait with a "waitId" that is a UUID, or with a "workflow" of at most ${SIGNAL_WORKFLOW_MAX_LENGTH} characters and a "key" of at most ${SIGNAL_KEY_MAX_LENGTH}`,
  }),
});

// The payload is optional: a client that predates it sends none.
const WorkflowWaitsRequestSchema = z.object({
  type: z.literal("workflow.waits"),
  id: z.string().min(1).max(256),
  payload: z.object({
    includeSignalled: z.boolean().optional(),
    includePending: z.boolean().optional(),
  }).optional(),
});

const WorkflowCancelRequestSchema = z.object({
  type: z.literal("workflow.cancel"),
  id: z.string().min(1).max(256),
  payload: z.object({
    runId: z.string().min(1).max(256),
    workflowIdOrName: z.string().optional(),
    reason: z.string().max(MAX_CANCEL_REASON_LENGTH).optional(),
  }),
});

const WorkflowRecoverRequestSchema = z.object({
  type: z.literal("workflow.recover"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string(),
    runId: z.string().optional(),
    acknowledgeUnknown: z.boolean().optional(),
    assessOnly: z.boolean().optional(),
  }),
});

const WorkflowResumeRequestSchema = z.object({
  type: z.literal("workflow.resume"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string(),
    runId: z.string().optional(),
    from: z.string().optional(),
    fromJob: z.string().optional(),
    suspendedOnly: z.boolean().optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
    traceparent: z.string().optional(),
    tracestate: z.string().optional(),
    lockHolderTokens: z.string().max(MAX_FORWARDED_LOCK_TOKENS_LENGTH)
      .optional(),
    eventKinds: EventKindsSchema,
  }),
});

const VaultDescribeRequestSchema = z.object({
  type: z.literal("vault.describe"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultNameOrId: z.string(),
    vaultType: z.string().optional(),
  }),
});

const VaultInspectRequestSchema = z.object({
  type: z.literal("vault.inspect"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultName: z.string(),
    key: z.string(),
  }),
});

const VaultListKeysRequestSchema = z.object({
  type: z.literal("vault.list-keys"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultName: z.string().optional(),
  }).optional(),
});

const VaultSearchRequestSchema = z.object({
  type: z.literal("vault.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
  }).optional(),
});

const VaultAnnotateRequestSchema = z.object({
  type: z.literal("vault.annotate"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultName: z.string(),
    key: z.string(),
    url: z.string().optional(),
    notes: z.string().optional(),
    labels: boundedRecord(z.string().min(1), z.string()).optional(),
    removeLabels: z.array(z.string()).optional(),
    clear: z.boolean().optional(),
  }),
});

const FileReadRequestSchema = z.object({
  type: z.literal("file.read"),
  id: z.string().min(1).max(256),
  payload: z.object({
    path: z.string().min(1).max(FILE_PATH_MAX_LENGTH),
    encoding: z.enum(["text", "bytes"]).optional(),
    ifDigest: z.string().min(1).max(128).optional(),
  }),
});

const FileListRequestSchema = z.object({
  type: z.literal("file.list"),
  id: z.string().min(1).max(256),
  payload: z.object({
    patterns: z.array(z.string().min(1).max(FILE_PATTERN_MAX_LENGTH))
      .min(1).max(FILES_MAX_PATTERNS).optional(),
  }).optional(),
});

const WorkerListRequestSchema = z.object({
  type: z.literal("worker.list"),
  id: z.string().min(1).max(256),
  payload: z.object({
    showAll: z.boolean().optional(),
    disconnectedWithinMs: z.number().int().min(0).max(86_400_000).optional(),
  }).optional(),
});

const WorkerQueueListRequestSchema = z.object({
  type: z.literal("worker.queue.list"),
  id: z.string().min(1).max(256),
});

const WorkerLeaseListRequestSchema = z.object({
  type: z.literal("worker.lease.list"),
  id: z.string().min(1).max(256),
  payload: z.object({
    dispatchIds: z.array(z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/))
      .max(2000).optional(),
    endedWithinMs: z.number().int().min(0).max(300_000).optional(),
  }).optional(),
});

const WorkerVerifyRequestSchema = z.object({
  type: z.literal("worker.verify"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workerName: z.string().optional(),
    labels: boundedRecord(z.string(), z.string()).optional(),
  }).optional(),
});

const WorkerPruneRequestSchema = z.object({
  type: z.literal("worker.prune"),
  id: z.string().min(1).max(256),
  payload: z.object({
    gracePeriodMs: z.number().int().positive().optional(),
    dryRun: z.boolean().optional(),
  }).optional(),
});

// the services check the name's form; the bound keeps a refused name short in the audit log
const WorkspaceNamePayloadSchema = z.object({
  name: z.string().min(1).max(63),
});

const WorkspaceCreateRequestSchema = z.object({
  type: z.literal("workspace.create"),
  id: z.string().min(1).max(256),
  payload: WorkspaceNamePayloadSchema,
});

const WorkspaceListRequestSchema = z.object({
  type: z.literal("workspace.list"),
  id: z.string().min(1).max(256),
});

const WorkspaceGetRequestSchema = z.object({
  type: z.literal("workspace.get"),
  id: z.string().min(1).max(256),
  payload: WorkspaceNamePayloadSchema,
});

const WorkspaceSuspendRequestSchema = z.object({
  type: z.literal("workspace.suspend"),
  id: z.string().min(1).max(256),
  payload: WorkspaceNamePayloadSchema,
});

const WorkspaceResumeRequestSchema = z.object({
  type: z.literal("workspace.resume"),
  id: z.string().min(1).max(256),
  payload: WorkspaceNamePayloadSchema,
});

const WorkspaceDeleteRequestSchema = z.object({
  type: z.literal("workspace.delete"),
  id: z.string().min(1).max(256),
  payload: WorkspaceNamePayloadSchema,
});

const WorkspaceSignInRequestSchema = z.object({
  type: z.literal("workspace.sign-in"),
  id: z.string().min(1).max(256),
  payload: WorkspaceNamePayloadSchema,
});

const WorkspaceLogRequestSchema = z.object({
  type: z.literal("workspace.log"),
  id: z.string().min(1).max(256),
  payload: WorkspaceNamePayloadSchema.extend({
    lines: z.number().int().min(1).max(MAX_LOG_LINES).optional(),
    follow: z.boolean().optional(),
  }),
});

const HostGetRequestSchema = z.object({
  type: z.literal("host.get"),
  id: z.string().min(1).max(256),
});

const DatastoreStatusRequestSchema = z.object({
  type: z.literal("datastore.status"),
  id: z.string().min(1).max(256),
});

const DatastoreSetupExtensionRequestSchema = z.object({
  type: z.literal("datastore.setup.extension"),
  id: z.string().min(1).max(256),
  payload: z.object({
    type: z.string(),
    config: z.record(z.string(), z.unknown()),
    skipMigration: z.boolean().optional(),
    hydrationStrategy: z.enum(["full", "lazy"]).optional(),
    namespace: z.string().optional(),
    timeout: z.number().int().positive().max(21600).optional(),
  }),
});

const DatastoreClaimRequestSchema = z.object({
  type: z.literal("datastore.claim"),
  id: z.string().min(1).max(256),
  payload: z.object({
    address: z.string().min(1).max(2048),
  }),
});

const DatastoreReleaseRequestSchema = z.object({
  type: z.literal("datastore.release"),
  id: z.string().min(1).max(256),
});

const DatastoreHistoryCompactRequestSchema = z.object({
  type: z.literal("datastore.history.compact"),
  id: z.string().min(1).max(256),
});

const DatastoreLogRequestSchema = z.object({
  type: z.literal("datastore.log"),
  id: z.string().min(1).max(256),
  payload: z.object({
    since: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    limit: z.number().int().min(1).max(DATASTORE_LOG_MAX_LIMIT).optional(),
  }).optional(),
});

const VaultMigrateRequestSchema = z.object({
  type: z.literal("vault.migrate"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultName: z.string(),
    targetType: z.string(),
    targetConfig: z.record(z.string(), z.unknown()).optional(),
  }),
});

const ExtensionListRequestSchema = z.object({
  type: z.literal("extension.list"),
  id: z.string().min(1).max(256),
});

const stringOrStringArray = z.union([z.string(), z.array(z.string())]);

const ExtensionSearchRequestSchema = z.object({
  type: z.literal("extension.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
    collective: z.string().optional(),
    platform: stringOrStringArray.optional(),
    label: stringOrStringArray.optional(),
    contentType: stringOrStringArray.optional(),
    channel: stringOrStringArray.optional(),
    sort: z.string().optional(),
    perPage: z.number().optional(),
    page: z.number().optional(),
  }).optional(),
});

const ExtensionInfoRequestSchema = z.object({
  type: z.literal("extension.info"),
  id: z.string().min(1).max(256),
  payload: z.object({
    extensionName: z.string(),
  }),
});

const ExtensionInstallRequestSchema = z.object({
  type: z.literal("extension.install"),
  id: z.string().min(1).max(256),
});

const ExtensionPullRequestSchema = z.object({
  type: z.literal("extension.pull"),
  id: z.string().min(1).max(256),
  payload: z.object({
    extensionName: z.string(),
    force: z.boolean().optional(),
    channel: z.string().optional(),
    upgradeDependencies: z.boolean().optional(),
  }),
});

const ExtensionRmRequestSchema = z.object({
  type: z.literal("extension.rm"),
  id: z.string().min(1).max(256),
  payload: z.object({
    extensionName: z.string(),
  }),
});

const ExtensionOutdatedRequestSchema = z.object({
  type: z.literal("extension.outdated"),
  id: z.string().min(1).max(256),
});

const ExtensionUpdateRequestSchema = z.object({
  type: z.literal("extension.update"),
  id: z.string().min(1).max(256),
  payload: z.object({
    extensionName: z.string().optional(),
    checkOnly: z.boolean().optional(),
    upgradeDependencies: z.boolean().optional(),
  }).optional(),
});

const DoctorVaultsRequestSchema = z.object({
  type: z.literal("doctor.vaults"),
  id: z.string().min(1).max(256),
});

const DoctorSecretsRequestSchema = z.object({
  type: z.literal("doctor.secrets"),
  id: z.string().min(1).max(256),
});

const DoctorWorkflowsRequestSchema = z.object({
  type: z.literal("doctor.workflows"),
  id: z.string().min(1).max(256),
});

const DoctorExtensionsRequestSchema = z.object({
  type: z.literal("doctor.extensions"),
  id: z.string().min(1).max(256),
});

const RunHistoryRequestSchema = z.object({
  type: z.literal("run.history"),
  id: z.string().min(1).max(256),
  payload: z.object({
    active: z.boolean().optional(),
    all: z.boolean().optional(),
  }).optional(),
});

const RunDoctorRequestSchema = z.object({
  type: z.literal("run.doctor"),
  id: z.string().min(1).max(256),
  payload: z.object({
    fix: z.boolean().optional(),
  }).optional(),
});

const RunAttachRequestSchema = z.object({
  type: z.literal("run.attach"),
  id: z.string().min(1).max(256),
  payload: z.object({
    runId: z.string().min(1).max(256),
    afterSeq: z.number().int().nonnegative().optional(),
    eventKinds: EventKindsSchema,
  }),
});

const AccessIntegrationListRequestSchema = z.object({
  type: z.literal("access.integration.list"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

const AccessDelegationListRequestSchema = z.object({
  type: z.literal("access.delegation.list"),
  id: z.string().min(1).max(256),
  payload: z.object({
    integrationId: z.string().min(1).max(256).optional(),
    state: z.union([DelegationPhaseSchema, z.literal("unreadable")])
      .optional(),
  }).optional(),
});

const AccessDelegationEndRequestSchema = z.object({
  type: z.literal("access.delegation.end"),
  id: z.string().min(1).max(256),
  payload: z.object({ id: z.string().uuid() }),
});

const AccessTokenListRequestSchema = z.object({
  type: z.literal("access.token.list"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

const AccessTokenRevokeRequestSchema = z.object({
  type: z.literal("access.token.revoke"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
  }),
});

const AccessTokenRotateRequestSchema = z.object({
  type: z.literal("access.token.rotate"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
    durationMs: z.number().positive().optional(),
    vaultName: z.string().optional(),
  }),
});

const AccessTokenMintRequestSchema = z.object({
  type: z.literal("access.token.mint"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
    principalId: z.string().min(1),
    principalEmail: z.string().min(1),
    durationMs: z.number().positive(),
  }),
});

const AccessTokenRevealRequestSchema = z.object({
  type: z.literal("access.token.reveal"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
  }),
});

const ModelEditRequestSchema = z.object({
  type: z.literal("model.edit"),
  id: z.string().min(1).max(256),
  payload: z.object({
    modelIdOrName: z.string().min(1),
    content: z.string().optional(),
    allowRename: z.boolean().optional(),
  }),
});

const ModelTypeDescribeRequestSchema = z.object({
  type: z.literal("model.type.describe"),
  id: z.string().min(1).max(256),
  payload: z.object({
    typeArg: z.string().min(1),
  }),
});

const ModelTypeSearchRequestSchema = z.object({
  type: z.literal("model.type.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
  }).optional(),
});

const WorkflowCreateRequestSchema = z.object({
  type: z.literal("workflow.create"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
  }),
});

const WorkflowCreateFromDraftRequestSchema = z.object({
  type: z.literal("workflow.create_from_draft"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
    workflow: z.record(z.string(), z.unknown()),
  }),
});

const WorkflowDeleteRequestSchema = z.object({
  type: z.literal("workflow.delete"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string().min(1),
  }),
});

const WorkflowEditRequestSchema = z.object({
  type: z.literal("workflow.edit"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string().min(1),
    content: z.string().optional(),
    allowRename: z.boolean().optional(),
  }),
});

const WorkflowValidateRequestSchema = z.object({
  type: z.literal("workflow.validate"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string().optional(),
  }).optional(),
});

const WorkflowEvaluateRequestSchema = z.object({
  type: z.literal("workflow.evaluate"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string().optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
});

const WorkflowTriggerSetRequestSchema = z.object({
  type: z.literal("workflow.trigger.set"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowName: z.string().min(1),
    schedule: z.string().min(1),
    timezone: ScheduleTimeZoneSchema.optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
    catchUp: ScheduleCatchUpSchema.optional(),
  }),
});

const WorkflowTriggerGetRequestSchema = z.object({
  type: z.literal("workflow.trigger.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowName: z.string().min(1),
  }),
});

const WorkflowTriggerRemoveRequestSchema = z.object({
  type: z.literal("workflow.trigger.remove"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowName: z.string().min(1),
  }),
});

const WorkflowSchedulePauseRequestSchema = z.object({
  type: z.literal("workflow.schedule.pause"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string().min(1),
    // Bounded here too; the pause schema checks its content.
    reason: z.string().max(SCHEDULE_PAUSE_REASON_MAX_LENGTH).optional(),
    until: z.string().min(1).max(64).optional(),
  }),
});

const WorkflowScheduleResumeRequestSchema = z.object({
  type: z.literal("workflow.schedule.resume"),
  id: z.string().min(1).max(256),
  payload: z.object({
    workflowIdOrName: z.string().min(1),
  }),
});

const WorkflowScheduleListRequestSchema = z.object({
  type: z.literal("workflow.schedule.list"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

const VaultCreateRequestSchema = z.object({
  type: z.literal("vault.create"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultType: z.string().min(1),
    name: z.string().min(1),
    config: z.record(z.string(), z.unknown()).optional(),
    auditReads: z.boolean().optional(),
  }),
});

const VaultEditRequestSchema = z.object({
  type: z.literal("vault.edit"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultNameOrId: z.string().min(1),
    vaultType: z.string().optional(),
    content: z.string().optional(),
  }),
});

const VaultAuditTrailRequestSchema = z.object({
  type: z.literal("vault.audit-trail"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultName: z.string().optional(),
    secretKey: z.string().optional(),
    action: z.string().optional(),
    since: z.string().optional(),
    until: z.string().optional(),
    limit: z.number().int().positive().optional(),
  }).optional(),
});

const VaultReadSecretRequestSchema = z.object({
  type: z.literal("vault.read-secret"),
  id: z.string().min(1).max(256),
  payload: z.object({
    vaultName: z.string().min(1),
    secretKey: z.string().min(1),
  }),
});

const VaultTypeSearchRequestSchema = z.object({
  type: z.literal("vault.type.search"),
  id: z.string().min(1).max(256),
  payload: z.object({
    query: z.string().optional(),
  }).optional(),
});

const WorkerTokenCreateRequestSchema = z.object({
  type: z.literal("worker.token.create"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
    durationMs: z.number().positive(),
    vaultName: z.string().optional(),
    maxEnrollments: z.union([
      z.number().int().positive(),
      z.literal("unlimited"),
    ])
      .optional(),
    labels: TokenLabelsSchema.optional(),
  }),
});

const WorkerTokenListRequestSchema = z.object({
  type: z.literal("worker.token.list"),
  id: z.string().min(1).max(256),
  payload: z.object({
    showAll: z.boolean().optional(),
  }).optional(),
});

const WorkerTokenRevokeRequestSchema = z.object({
  type: z.literal("worker.token.revoke"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
  }),
});

const WorkerTokenRevealRequestSchema = z.object({
  type: z.literal("worker.token.reveal"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
  }),
});

const WorkerTokenRotateRequestSchema = z.object({
  type: z.literal("worker.token.rotate"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string().min(1),
    durationMs: z.number().int().positive().optional(),
  }),
});

const DataGcRequestSchema = z.object({
  type: z.literal("data.gc"),
  id: z.string().min(1).max(256),
  payload: z.object({
    dryRun: z.boolean().optional(),
  }).optional(),
});

const DataPruneRequestSchema = z.object({
  type: z.literal("data.prune"),
  id: z.string().min(1).max(256),
  payload: z.object({
    dryRun: z.boolean().optional(),
    includeOthers: z.boolean().optional(),
  }).optional(),
});

const RunGcRequestSchema = z.object({
  type: z.literal("run.gc"),
  id: z.string().min(1).max(256),
  payload: z.object({
    dryRun: z.boolean().optional(),
    // 0 is everything older than now, as `run gc --older-than 0m` is locally
    workflowRunRetentionDays: z.number().nonnegative().optional(),
    outputRetentionDays: z.number().nonnegative().optional(),
    workflow: z.string().min(1).max(256).optional(),
  }).optional(),
});

const DatastoreNamespaceListRequestSchema = z.object({
  type: z.literal("datastore.namespace.list"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

const DoctorDatastoresRequestSchema = z.object({
  type: z.literal("doctor.datastores"),
  id: z.string().min(1).max(256),
  payload: z.object({ retention: z.boolean().optional() }).optional(),
});

const ClusterInstancesRequestSchema = z.object({
  type: z.literal("cluster.instances"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

const ServeConfigRequestSchema = z.object({
  type: z.literal("serve.config"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

const ServerVersionRequestSchema = z.object({
  type: z.literal("server.version"),
  id: z.string().min(1).max(256),
  payload: z.object({ leader: z.boolean().optional() }).optional(),
});

// the hub judges a member name and a duration, so its refusal keeps its code
const FederationNamePayloadSchema = z.object({
  name: z.string(),
});

// a name the hub will refuse is audited as a marker no member name can take, never verbatim
function federationAuditName(name: string): string {
  return MemberName.problem(name) === undefined ? name : "<invalid>";
}

const FederationMemberListRequestSchema = z.object({
  type: z.literal("federation.member.list"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

const FederationMemberGetRequestSchema = z.object({
  type: z.literal("federation.member.get"),
  id: z.string().min(1).max(256),
  payload: FederationNamePayloadSchema,
});

const FederationMemberRemoveRequestSchema = z.object({
  type: z.literal("federation.member.remove"),
  id: z.string().min(1).max(256),
  payload: FederationNamePayloadSchema,
});

const FederationTokenCreateRequestSchema = z.object({
  type: z.literal("federation.token.create"),
  id: z.string().min(1).max(256),
  payload: z.object({
    name: z.string(),
    durationMs: z.number().optional(),
  }),
});

const FederationTokenListRequestSchema = z.object({
  type: z.literal("federation.token.list"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

const FederationTokenRevokeRequestSchema = z.object({
  type: z.literal("federation.token.revoke"),
  id: z.string().min(1).max(256),
  payload: FederationNamePayloadSchema,
});

const FederationShareListRequestSchema = z.object({
  type: z.literal("federation.share.list"),
  id: z.string().min(1).max(256),
  payload: z.object({ member: z.string().optional() }).optional(),
});

const FederationShareGetRequestSchema = z.object({
  type: z.literal("federation.share.get"),
  id: z.string().min(1).max(256),
  payload: z.object({
    member: z.string(),
    instance: z.string(),
    share: z.string().optional(),
    version: z.number().int().positive().optional(),
    inParts: z.boolean().optional(),
  }),
});

// kept out of ServerRequestSchema: a serve without a hub refuses these exactly
// as it refuses a type it has never heard of
const FEDERATION_REQUEST_SCHEMAS = [
  FederationMemberListRequestSchema,
  FederationMemberGetRequestSchema,
  FederationMemberRemoveRequestSchema,
  FederationTokenCreateRequestSchema,
  FederationTokenListRequestSchema,
  FederationTokenRevokeRequestSchema,
  FederationShareListRequestSchema,
  FederationShareGetRequestSchema,
] as const;

const FederationLinkGetRequestSchema = z.object({
  type: z.literal("federation.link.get"),
  id: z.string().min(1).max(256),
  payload: z.object({}).optional(),
});

// accepted only by a serve that built a federation member, as the hub's are by a hub
const FEDERATION_MEMBER_REQUEST_SCHEMAS = [
  FederationLinkGetRequestSchema,
] as const;

const ServerRequestSchema = z.discriminatedUnion("type", [
  ServerVersionRequestSchema,
  WorkflowRunRequestSchema,
  ModelMethodRunRequestSchema,
  AccessGrantListRequestSchema,
  AccessGroupListRequestSchema,
  AccessGroupListIdpRequestSchema,
  AccessCheckRequestSchema,
  AccessCanIRequestSchema,
  AccessReloadRequestSchema,
  ServeReloadRequestSchema,
  AppListRequestSchema,
  AppLaunchRequestSchema,
  AppApproveRequestSchema,
  AppRevokeRequestSchema,
  DataGetRequestSchema,
  DataQueryRequestSchema,
  DataListRequestSchema,
  DataSearchRequestSchema,
  DataVersionsRequestSchema,
  DataDeleteRequestSchema,
  DataRenameRequestSchema,
  ModelSearchRequestSchema,
  ModelMethodDescribeRequestSchema,
  WorkflowSearchRequestSchema,
  VaultGetRequestSchema,
  VaultPutRequestSchema,
  VaultDeleteRequestSchema,
  AuditTimelineRequestSchema,
  AuditQueryRequestSchema,
  AuditVerifyRequestSchema,
  AuditSubscribeRequestSchema,
  AuditUnsubscribeRequestSchema,
  CommitsSubscribeRequestSchema,
  CommitsHeadRequestSchema,
  DataSubscribeRequestSchema,
  AuditExportRequestSchema,
  AuditRotateKeyRequestSchema,
  AuditAlertsRequestSchema,
  AuditReportRequestSchema,
  SummariseRequestSchema,
  ReportGetRequestSchema,
  ReportSearchRequestSchema,
  ReportDescribeRequestSchema,
  ReportTypeSearchRequestSchema,
  ModelGetRequestSchema,
  ModelCreateRequestSchema,
  ModelDeleteRequestSchema,
  ModelLifecycleSetRequestSchema,
  ModelLifecycleHistoryRequestSchema,
  ModelOutputGetRequestSchema,
  ModelOutputDataRequestSchema,
  ModelOutputLogsRequestSchema,
  ModelOutputSearchRequestSchema,
  ModelUsageSummaryRequestSchema,
  ExecutionSearchRequestSchema,
  ModelMethodHistoryGetRequestSchema,
  ModelMethodHistoryLogsRequestSchema,
  ModelMethodHistorySearchRequestSchema,
  ModelValidateRequestSchema,
  ModelEvaluateRequestSchema,
  WorkflowGetRequestSchema,
  WorkflowHistoryGetRequestSchema,
  WorkflowHistoryLogsRequestSchema,
  WorkflowHistorySearchRequestSchema,
  WorkflowRunSearchRequestSchema,
  WorkflowRunSummaryRequestSchema,
  WorkflowSchemaRequestSchema,
  WorkflowApprovalsRequestSchema,
  WorkflowApproveRequestSchema,
  WorkflowRejectRequestSchema,
  WorkflowSignalRequestSchema,
  WorkflowWaitsRequestSchema,
  WorkflowCancelRequestSchema,
  WorkflowRecoverRequestSchema,
  WorkflowResumeRequestSchema,
  VaultDescribeRequestSchema,
  VaultInspectRequestSchema,
  VaultListKeysRequestSchema,
  VaultSearchRequestSchema,
  VaultAnnotateRequestSchema,
  WorkerListRequestSchema,
  FileReadRequestSchema,
  FileListRequestSchema,
  WorkerQueueListRequestSchema,
  WorkerLeaseListRequestSchema,
  WorkerVerifyRequestSchema,
  WorkerPruneRequestSchema,
  WorkspaceCreateRequestSchema,
  WorkspaceListRequestSchema,
  WorkspaceGetRequestSchema,
  WorkspaceSuspendRequestSchema,
  WorkspaceResumeRequestSchema,
  WorkspaceDeleteRequestSchema,
  WorkspaceSignInRequestSchema,
  WorkspaceLogRequestSchema,
  HostGetRequestSchema,
  DatastoreStatusRequestSchema,
  DatastoreSetupExtensionRequestSchema,
  DatastoreClaimRequestSchema,
  DatastoreReleaseRequestSchema,
  DatastoreHistoryCompactRequestSchema,
  DatastoreLogRequestSchema,
  VaultMigrateRequestSchema,
  ExtensionListRequestSchema,
  ExtensionSearchRequestSchema,
  ExtensionInfoRequestSchema,
  ExtensionInstallRequestSchema,
  ExtensionPullRequestSchema,
  ExtensionRmRequestSchema,
  ExtensionOutdatedRequestSchema,
  ExtensionUpdateRequestSchema,
  DoctorVaultsRequestSchema,
  DoctorSecretsRequestSchema,
  DoctorWorkflowsRequestSchema,
  DoctorExtensionsRequestSchema,
  RunHistoryRequestSchema,
  RunDoctorRequestSchema,
  RunAttachRequestSchema,
  CancelRequestSchema,
  ConnectionPingRequestSchema,
  AccessTokenListRequestSchema,
  AccessIntegrationListRequestSchema,
  AccessDelegationListRequestSchema,
  AccessDelegationEndRequestSchema,
  AccessTokenRevokeRequestSchema,
  AccessTokenRotateRequestSchema,
  AccessTokenMintRequestSchema,
  AccessTokenRevealRequestSchema,
  ModelEditRequestSchema,
  ModelTypeDescribeRequestSchema,
  ModelTypeSearchRequestSchema,
  WorkflowCreateRequestSchema,
  WorkflowCreateFromDraftRequestSchema,
  WorkflowDeleteRequestSchema,
  WorkflowEditRequestSchema,
  WorkflowValidateRequestSchema,
  WorkflowEvaluateRequestSchema,
  WorkflowTriggerSetRequestSchema,
  WorkflowTriggerGetRequestSchema,
  WorkflowTriggerRemoveRequestSchema,
  WorkflowSchedulePauseRequestSchema,
  WorkflowScheduleResumeRequestSchema,
  WorkflowScheduleListRequestSchema,
  VaultCreateRequestSchema,
  VaultEditRequestSchema,
  VaultAuditTrailRequestSchema,
  VaultReadSecretRequestSchema,
  VaultTypeSearchRequestSchema,
  WorkerTokenCreateRequestSchema,
  WorkerTokenListRequestSchema,
  WorkerTokenRevokeRequestSchema,
  WorkerTokenRotateRequestSchema,
  WorkerTokenRevealRequestSchema,
  DataGcRequestSchema,
  DataPruneRequestSchema,
  RunGcRequestSchema,
  DatastoreNamespaceListRequestSchema,
  DoctorDatastoresRequestSchema,
  ClusterInstancesRequestSchema,
  ServeConfigRequestSchema,
]);

const HubServerRequestSchema = z.discriminatedUnion("type", [
  ...ServerRequestSchema.options,
  ...FEDERATION_REQUEST_SCHEMAS,
]);

const MemberServerRequestSchema = z.discriminatedUnion("type", [
  ...ServerRequestSchema.options,
  ...FEDERATION_MEMBER_REQUEST_SCHEMAS,
]);

// only for the type below: no serve is both a hub and a member
const AnyServerRequestSchema = z.discriminatedUnion("type", [
  ...ServerRequestSchema.options,
  ...FEDERATION_REQUEST_SCHEMAS,
  ...FEDERATION_MEMBER_REQUEST_SCHEMAS,
]);

/**
 * which request schema applies: a serve that built a federation hub also takes
 * the hub's federation.* requests, and one that built a member the member's
 */
export interface ServerRequestScope {
  readonly federationHub?: boolean;
  readonly federationMember?: boolean;
}

function requestSchemaFor(scope: ServerRequestScope) {
  if (scope.federationHub === true) return HubServerRequestSchema;
  if (scope.federationMember === true) return MemberServerRequestSchema;
  return ServerRequestSchema;
}

/**
 * zod strips unknown keys, so a ServerRequest payload field missing from its
 * schema never reaches the handler; connection_schema_parity_test.ts compares
 * this type against ServerRequest
 */
export type ValidatedServerRequest = z.infer<typeof AnyServerRequestSchema>;

export function serverRequestSchemas(
  scope: ServerRequestScope = {},
): readonly z.ZodType[] {
  return requestSchemaFor(scope).options;
}

/**
 * used by the serve id-deny conformance test to find every request that names a
 * resource, so a new one cannot ship without authorization coverage
 */
export function serverRequestPayloadFields(
  scope: ServerRequestScope = {},
): ReadonlyMap<
  string,
  readonly string[]
> {
  const fields = new Map<string, readonly string[]>();
  for (const option of requestSchemaFor(scope).options) {
    const shape = (option as z.ZodObject).shape;
    const type = (shape.type as z.ZodLiteral<string>).value;
    let payload: unknown = shape.payload;
    if (payload instanceof z.ZodOptional) payload = payload.unwrap();
    fields.set(
      type,
      payload instanceof z.ZodObject ? Object.keys(payload.shape) : [],
    );
  }
  return fields;
}

/**
 * the message is any token holder's to provoke, so the parse stops at the first
 * failure in each container and names a bounded number of issues
 */
export function validateServerRequest(
  data: unknown,
  scope: ServerRequestScope = {},
): ServerRequest | string {
  const result = parseUntrusted(requestSchemaFor(scope), data);
  if (result.success) {
    return result.data as ServerRequest;
  }
  return `Invalid request: ${
    formatUntrustedIssues(result.error.issues, MAX_REPORTED_REQUEST_ISSUES)
  }`;
}

export const MAX_REPORTED_REQUEST_ISSUES = 10;

export function extractRequestId(data: unknown): string {
  if (
    typeof data === "object" && data !== null &&
    "id" in data && typeof (data as Record<string, unknown>).id === "string"
  ) {
    return (data as Record<string, unknown>).id as string;
  }
  return "unknown";
}

const logger = getSwampLogger(["serve", "connection"]);

const MAX_SUBSCRIPTIONS_PER_CONNECTION = 2;
const SUBSCRIPTION_REAUTH_INTERVAL_MS = 60_000;

let hmacRotationLock: Promise<void> = Promise.resolve();

export function handleConnection(
  socket: WebSocket,
  ctx: ConnectionContext,
  principal: Principal | null,
  forwardedPrefix?: string,
): void {
  const activeRequests = new Map<string, AbortController>();
  const activeSubscriptions = new Set<string>();
  const subscriptionTimers = new Map<string, ReturnType<typeof setInterval>>();
  const workerAttachment = ctx.workerGateway?.attachTransport(
    {
      send: (data) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(data);
        } else {
          let frameType = "unknown";
          let frameId = "unknown";
          try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            if (typeof parsed.type === "string") frameType = parsed.type;
            if (typeof parsed.id === "string") frameId = parsed.id;
          } catch { /* best-effort */ }
          logger.warn(
            "Dropped RPC frame {frameType} (id {frameId}): socket readyState is {readyState}",
            { frameType, frameId, readyState: socket.readyState },
          );
        }
      },
    },
    () => socket.close(),
    forwardedPrefix,
  );

  // read now: the binding is gone by the time the close event runs teardown
  const binding = getConnectionToken(socket);
  const delegated = getConnectionDelegation(socket) !== undefined;
  const sessionTimeout = principal
    ? setTimeout(() => {
      // a worker's token is revalidated for as long as its socket is open
      if (workerAttachment?.enrolled && binding && !delegated) return;
      closeSession(
        socket,
        4002,
        "Session expired after 8 hours — reconnect to re-authenticate",
      );
    }, MAX_SESSION_MS)
    : null;

  const teardown = createConnectionTeardown({
    ctx,
    activeRequests,
    activeSubscriptions,
    subscriptionTimers,
    sessionTimeout,
    workerAttachment,
    holdAuthority: holdAuthorityOf(socket, principal, binding, delegated),
  });
  // A server-initiated close stops the session's work at once, instead of
  // when the peer completes the close handshake (which it may never do).
  setConnectionTeardown(socket, teardown);

  socket.onmessage = (event) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    // a team peer's socket carries only the commit feed: never a worker's
    // frames, never a relay
    if (isPeerSocket(socket)) {
      handleMessage(
        socket,
        ctx,
        activeRequests,
        event,
        principal,
        activeSubscriptions,
        subscriptionTimers,
      );
      return;
    }
    // a worker's connection to a follower is relayed whole to the leader from
    // its first RPC frame, so the worker joins the leader's pool
    const relayed = existingForwarder(socket);
    if (relayed?.relaying) {
      relayed.relayFrame(event.data);
      return;
    }
    if (
      typeof event.data === "string" &&
      ctx.followerGate?.role === "follower" && isRpcFrame(event.data) &&
      forwarderFor(socket, ctx.leaderLink)?.relay(event.data)
    ) {
      return;
    }
    if (
      workerAttachment && typeof event.data === "string" &&
      workerAttachment.feed(event.data)
    ) {
      return;
    }
    handleMessage(
      socket,
      ctx,
      activeRequests,
      event,
      principal,
      activeSubscriptions,
      subscriptionTimers,
    );
  };

  socket.onclose = () => teardown(true);

  socket.onerror = (event) => {
    logger.warn("WebSocket error: {error}", {
      error: event instanceof ErrorEvent ? event.message : "unknown",
    });
  };
}

export interface ConnectionTeardownState {
  readonly ctx: Pick<ConnectionContext, "auditWebSocketSink">;
  readonly activeRequests: Map<string, AbortController>;
  readonly activeSubscriptions: Set<string>;
  readonly subscriptionTimers: Map<string, ReturnType<typeof setInterval>>;
  readonly sessionTimeout: ReturnType<typeof setTimeout> | null;
  readonly workerAttachment?: Pick<WorkerAttachment, "closed">;
  readonly holdAuthority?: HoldAuthority;
}

/**
 * absent when nothing would end the hold for the credential: a delegated token,
 * or a principal with no token bound
 */
export function holdAuthorityOf(
  socket: WebSocket,
  principal: Principal | null,
  binding: TokenSessionBinding | undefined,
  delegated: boolean,
): HoldAuthority | undefined {
  if (principal === null) return () => () => {};
  if (binding === undefined || delegated) return undefined;
  return (abandon) =>
    registerHeldSession(
      { ...binding, client: getConnectionClient(socket) },
      { sourceIp: getConnectionSourceIp(socket), close: () => abandon() },
    );
}

/**
 * idempotent: runs on a server-initiated close and again on the close event,
 * and only the first call does anything
 */
export function createConnectionTeardown(
  state: ConnectionTeardownState,
): ConnectionTeardown {
  let done = false;
  return (resumable = false) => {
    if (done) return;
    done = true;
    if (state.sessionTimeout) clearTimeout(state.sessionTimeout);
    state.workerAttachment?.closed(
      resumable ? state.holdAuthority : undefined,
    );
    for (const controller of state.activeRequests.values()) {
      controller.abort();
    }
    state.activeRequests.clear();
    if (state.ctx.auditWebSocketSink) {
      for (const subId of state.activeSubscriptions) {
        state.ctx.auditWebSocketSink.unsubscribe(subId);
      }
    }
    for (const timer of state.subscriptionTimers.values()) {
      clearInterval(timer);
    }
    state.activeSubscriptions.clear();
    state.subscriptionTimers.clear();
  };
}

export function handleMessage(
  socket: WebSocket,
  ctx: ConnectionContext,
  activeRequests: Map<string, AbortController>,
  event: MessageEvent,
  principal: Principal | null = null,
  activeSubscriptions: Set<string> = new Set(),
  subscriptionTimers: Map<string, ReturnType<typeof setInterval>> = new Map(),
): Promise<void> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.data as string);
  } catch {
    sendError(socket, "unknown", "invalid_request", "Invalid JSON");
    return;
  }

  const requestId = extractRequestId(parsed);

  const validated = validateServerRequest(parsed, {
    federationHub: ctx.federationHub !== undefined,
    federationMember: ctx.federationMember !== undefined,
  });
  if (typeof validated === "string") {
    sendError(socket, requestId, "invalid_request", validated);
    return;
  }

  const request: ServerRequest = validated;

  // a peer authenticated by the peer key may read the commit feed and nothing
  // else: the key says the peer is a team node, never who any caller is
  if (
    isPeerSocket(socket) && request.type !== "cancel" &&
    !PEER_REQUESTS.has(request.type)
  ) {
    sendError(
      socket,
      request.id,
      "forbidden",
      "A team peer's connection reads only the commit feed",
    );
    return;
  }

  // sent for as long as a client is connected and names nothing, so it is
  // neither audited nor counted, and a follower answers for its own socket
  if (request.type === "connection.ping") {
    send(socket, { type: "connection.ping", id: request.id });
    return;
  }

  const caller = {
    initiatedBy: principal ? principalToString(principal) : "ghost",
    client: getConnectionClient(socket),
  };
  const controlAction = workflowControlActionOf(request.type);
  // these refusals come before the request owns its id, so they leave its watch alone
  const refuseControl = (code: string) =>
    controlAction === undefined
      ? undefined
      : createControlTelemetry(controlAction, caller).finish({
        status: "user_error",
        errorType: code,
      });

  if (request.type === "cancel") {
    const pendingController = activeRequests.get(request.id);
    if (pendingController) {
      pendingController.abort();
      return;
    }
    // A peer cancels only its own feed requests, never a run.
    if (isPeerSocket(socket)) return;
    const run = ctx.activeRunRegistry?.get(request.id);
    if (!run) {
      // a follower runs nothing: a cancel for a run passes on to the leader,
      // where the run is
      if (ctx.followerGate?.role === "follower") {
        forwarderFor(socket, ctx.leaderLink)?.cancel(event.data as string);
      }
      return;
    }

    const cancelController = new AbortController();
    activeRequests.set(request.id, cancelController);

    const cancelControl = recordControl(
      socket,
      request.id,
      run.kind === "method-run" ? "method cancel" : "cancel",
      caller,
    );
    const cancelTask = handleCancelRun(
      socket,
      ctx,
      request.id,
      run,
      principal,
      cancelControl,
    ).catch(async (error: unknown) => {
      await cancelControl.fail();
      throw error;
    });
    cancelTask
      .catch((error: unknown) => {
        logger.error("Unhandled request error for {requestId}: {error}", {
          requestId: request.id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => activeRequests.delete(request.id));
    return;
  }

  if (activeRequests.size >= MAX_ACTIVE_REQUESTS) {
    sendUnownedError(
      socket,
      request.id,
      "too_many_requests",
      `Too many concurrent requests (limit: ${MAX_ACTIVE_REQUESTS}); wait for active requests to complete`,
    );
    return refuseControl("too_many_requests");
  }

  if (activeRequests.has(request.id)) {
    sendUnownedError(
      socket,
      request.id,
      "duplicate_id",
      `Request id '${request.id}' is already active`,
    );
    return refuseControl("duplicate_id");
  }

  const controller = new AbortController();
  activeRequests.set(request.id, controller);
  const control = controlAction === undefined
    ? undefined
    : recordControl(socket, request.id, controlAction, caller);

  if (
    ctx.auditEmitter && ctx.auditFailOpen === false &&
    (ctx.auditWal?.isFull === true ||
      ctx.auditWal?.hasDroppedEvents === true ||
      ctx.auditEmitter.durableStalled)
  ) {
    sendError(
      socket,
      request.id,
      "audit_unavailable",
      "Request rejected: audit subsystem cannot durably record events (fail-secure mode)",
    );
    activeRequests.delete(request.id);
    return control?.settle();
  }

  if (
    isRestrictedCommand(request.type, ctx.authConfig.restrictedCommands)
  ) {
    if (
      !authorizeOrReject(
        socket,
        request.id,
        principal,
        "admin",
        {
          kind: "access",
          name: request.type,
          fields: {},
        },
        ctx,
      ).allowed
    ) {
      activeRequests.delete(request.id);
      return control?.settle();
    }
  }

  // a follower takes no write and runs nothing: it forwards with the caller's
  // credential, or refuses when no leader is reachable; before the handler runs
  // so no step's side effect happens first
  const notLeader = followerRefusal(
    request.type,
    ctx.followerGate,
    request.type === "server.version" && request.payload?.leader === true,
  );
  if (
    notLeader !== undefined && !notLeader.reads &&
    forwarderFor(socket, ctx.leaderLink, ctx.feedBarrier)?.forward(
      request.id,
      request.type,
      event.data as string,
      controller.signal,
      () => activeRequests.delete(request.id),
    )
  ) {
    control?.discard();
    return;
  }
  if (notLeader !== undefined) {
    const leader = notLeader.leader;
    sendError(
      socket,
      request.id,
      notLeader.code,
      notLeader.message,
      leader !== undefined ? { leader } : undefined,
    );
    activeRequests.delete(request.id);
    return control?.settle();
  }

  function auditOpts(
    category: AuditedOptions["category"],
    resourceKind: string,
    resourceName: string,
    methodName?: string,
  ): AuditedOptions {
    const agent = getConnectionAgent(socket);
    return {
      emitter: ctx.auditEmitter,
      instanceId: ctx.instanceId ?? "unknown",
      category,
      action: request.type,
      resourceKind,
      resourceName,
      principal,
      sourceIp: getConnectionSourceIp(socket),
      requestId: request.id,
      methodName,
      resolvedUserNames: ctx.resolvedUserNames,
      actor: connectionActorIdentity(socket, principal, ctx),
      client: getConnectionClient(socket),
      ...(agent === undefined ? {} : { agent: actingAgentOf(agent) }),
      socket,
    };
  }

  const notAFederationHub = (): Promise<void> =>
    Promise.resolve(
      sendError(
        socket,
        request.id,
        "unsupported_operation",
        `Operation '${request.type}' is not supported by this server version`,
      ),
    );
  const notAFederationMember = notAFederationHub;

  // write requests answer once their commits are replicated; see
  // CONFIRMED_WRITE_REQUESTS
  const confirmed = (handler: () => Promise<void>): Promise<void> =>
    confirmRequest(ctx, socket, request.id, handler);

  // dashboard reads run inside a span so a slow one breaks down into its
  // lookups; start must call the handler so it begins inside the span
  const traced = (start: () => Promise<void>): Promise<void> =>
    traceWebSocketRequest({
      type: request.type,
      socket,
      activeRequests: activeRequests.size,
      principal,
      datastoreType: ctx.datastoreConfig.type,
      datastoreEngine: resolverEngine(ctx.datastoreResolver),
      eventLoopLag: ctx.eventLoopLag,
    }, start);

  let task: Promise<void>;
  switch (request.type) {
    case "server.version":
      task = audited(
        Promise.resolve(
          send(socket, {
            type: "server.version",
            id: request.id,
            payload: {
              version: SERVER_VERSION,
              gitSha: SERVER_GIT_SHA,
              ...(ctx.workspaceName !== undefined
                ? { workspaceName: ctx.workspaceName }
                : {}),
              namespace: ctx.datastoreConfig.namespace ?? "",
              capabilities: [
                SERVE_CAPABILITY_LITERAL_INPUTS,
                SERVE_CAPABILITY_RESUME_FROM_JOB,
                SERVE_CAPABILITY_SCHEDULE_CATCH_UP,
                SERVE_CAPABILITY_SCHEDULE_TIMEZONE,
                SERVE_CAPABILITY_HTTP_ACTIONS,
                SERVE_CAPABILITY_GATE_ATTEMPT,
                SERVE_CAPABILITY_DECISION_RECEIPTS,
                SERVE_CAPABILITY_DATA_INPUTS,
                SERVE_CAPABILITY_DATA_ARGUMENTS,
                SERVE_CAPABILITY_RUN_GC_WORKFLOW,
                SERVE_CAPABILITY_SIGNAL_SCOPE,
                SERVE_CAPABILITY_SIGNAL_START,
                SERVE_CAPABILITY_DATA_MODEL_TYPE,
                SERVE_CAPABILITY_DEFINITION_TAGS,
                SERVE_CAPABILITY_WORKFLOW_DRAFTS,
              ],
            },
          }),
        ),
        auditOpts("admin", "server", "*"),
      );
      break;
    case "workflow.run":
      task = audited(
        confirmed(() =>
          runAdoptingForwardedLocks(
            request.payload.lockHolderTokens,
            () =>
              handleWorkflowRun(
                socket,
                ctx,
                request.id,
                request.payload,
                controller,
                principal,
              ),
          )
        ),
        auditOpts(
          "execution",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "model.method.run":
      task = audited(
        confirmed(() =>
          runAdoptingForwardedLocks(
            request.payload.lockHolderTokens,
            () =>
              handleModelMethodRun(
                socket,
                ctx,
                request.id,
                request.payload,
                controller,
                principal,
              ),
          )
        ),
        auditOpts(
          "execution",
          "model",
          request.payload?.modelIdOrName ?? "*",
          request.payload?.methodName,
        ),
      );
      break;
    case "access.grant.list":
      task = audited(
        handleAccessGrantList(
          socket,
          ctx,
          request.id,
          principal,
          request.payload,
        ),
        auditOpts("access", "access", "*"),
      );
      break;
    case "access.group.list":
      task = audited(
        handleAccessGroupList(
          socket,
          ctx,
          request.id,
          principal,
          request.payload,
        ),
        auditOpts("access", "access", "*"),
      );
      break;
    case "access.group.list-idp":
      task = audited(
        handleAccessGroupListIdp(
          socket,
          ctx,
          request.id,
          principal,
        ),
        auditOpts("access", "access", "*"),
      );
      break;
    case "access.check":
      task = audited(
        handleAccessCheck(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("access", "access", "*"),
      );
      break;
    case "access.can-i":
      task = audited(
        handleAccessCanI(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("access", "access", "*"),
      );
      break;
    case "access.reload":
      task = audited(
        confirmed(() =>
          withSyncGate(
            ctx.syncGate,
            () => handleAccessReload(socket, ctx, request.id, principal),
          )
        ),
        auditOpts("admin", "access", "*"),
      );
      break;
    case "app.list":
      task = handleAppList(socket, ctx, request.id, principal);
      break;
    case "app.launch":
      task = audited(
        handleAppLaunch(socket, ctx, request.id, request.payload, principal),
        auditOpts("data", "app", request.payload.name),
      );
      break;
    case "app.approve":
      task = audited(
        handleAppApprove(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("admin", "app", request.payload.name),
      );
      break;
    case "app.revoke":
      task = audited(
        handleAppRevoke(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("admin", "app", request.payload.name),
      );
      break;
    case "serve.reload":
      task = audited(
        handleServeReload(socket, ctx, request.id, principal),
        auditOpts("admin", "access", "*"),
      );
      break;
    case "data.get":
      task = audited(
        handleDataGet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "data", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "data.query":
      task = audited(
        handleDataQuery(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "data", request.payload?.predicate ?? "*"),
      );
      break;
    case "data.list":
      task = audited(
        handleDataList(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "data", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "data.search":
      task = audited(
        handleDataSearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts(
          "data",
          "data",
          request.payload?.query ?? request.payload?.model ?? "*",
        ),
      );
      break;
    case "model.lifecycle.history":
      task = audited(
        handleModelLifecycleHistory(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "data", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "data.versions":
      task = audited(
        handleDataVersions(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "data", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "data.delete":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleDataDelete(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("data", "data", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "data.rename":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleDataRename(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("data", "data", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "model.search":
      task = audited(
        handleModelSearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("data", "model", request.payload?.query ?? "*"),
      );
      break;
    case "model.method.describe":
      task = audited(
        handleModelMethodDescribe(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "model", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "workflow.search":
      task = traced(() =>
        audited(
          handleWorkflowSearch(
            socket,
            ctx,
            request.id,
            controller,
            principal,
            request.payload,
          ),
          auditOpts("data", "workflow", request.payload?.query ?? "*"),
        )
      );
      break;
    case "workflow.approvals":
      task = traced(() =>
        audited(
          handleWorkflowApprovals(
            socket,
            ctx,
            request.id,
            controller,
            principal,
          ),
          auditOpts("data", "workflow", "*"),
        )
      );
      break;
    case "vault.get":
      task = audited(
        handleVaultGet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("secrets", "vault", "*"),
      );
      break;
    case "vault.put":
      task = audited(
        handleVaultPut(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("secrets", "vault", request.payload?.vaultName ?? "*"),
      );
      break;
    case "vault.delete":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleVaultDelete(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("secrets", "vault", request.payload?.vaultName ?? "*"),
      );
      break;
    case "audit.timeline":
      task = audited(
        handleAuditTimeline(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("admin", "audit", "*"),
      );
      break;
    case "audit.query":
      if (
        !authorizeOrReject(
          socket,
          request.id,
          principal,
          "admin",
          { kind: "access", name: "audit", fields: {} },
          ctx,
        ).allowed
      ) {
        task = Promise.resolve();
        activeRequests.delete(request.id);
        break;
      }
      task = audited(
        (async () => {
          if (!ctx.auditStores || ctx.auditStores.length === 0) {
            send(socket, {
              type: "audit.query",
              id: request.id,
              payload: { events: [], total: 0 },
            });
            return;
          }
          try {
            const queryService = new AuditQueryService(ctx.auditStores[0]);
            const result = await queryService.query(request.payload);
            send(socket, {
              type: "audit.query",
              id: request.id,
              payload: {
                events: result.events as unknown as Record<string, unknown>[],
                cursor: result.cursor,
                total: result.total,
                ...(result.truncated ? { truncated: true } : {}),
              },
            });
          } catch (error) {
            sendError(
              socket,
              request.id,
              "audit_query_failed",
              sanitizeErrorForClient(error),
            );
          }
        })(),
        auditOpts("admin", "access", "audit"),
      );
      break;
    case "audit.verify":
      if (
        !authorizeOrReject(
          socket,
          request.id,
          principal,
          "admin",
          { kind: "access", name: "audit", fields: {} },
          ctx,
        ).allowed
      ) {
        task = Promise.resolve();
        activeRequests.delete(request.id);
        break;
      }
      task = audited(
        (async () => {
          if (!ctx.auditStores || ctx.auditStores.length === 0) {
            send(socket, {
              type: "audit.verify",
              id: request.id,
              payload: {
                valid: true,
                eventsChecked: 0,
                message: "No audit stores configured",
              },
            });
            return;
          }
          try {
            const verifyService = new AuditQueryService(
              ctx.auditStores[0],
              ctx.auditEmitter?.hmacKeyRegistry,
            );
            const verifyResult = await verifyService.verify(
              request.payload.since,
              request.payload.until,
            );
            send(socket, {
              type: "audit.verify",
              id: request.id,
              payload: verifyResult,
            });
          } catch (error) {
            sendError(
              socket,
              request.id,
              "audit_verify_failed",
              sanitizeErrorForClient(error),
            );
          }
        })(),
        auditOpts("admin", "access", "audit"),
      );
      break;
    case "audit.export":
      if (
        !authorizeOrReject(
          socket,
          request.id,
          principal,
          "admin",
          { kind: "access", name: "audit", fields: {} },
          ctx,
        ).allowed
      ) {
        task = Promise.resolve();
        activeRequests.delete(request.id);
        break;
      }
      task = audited(
        (async () => {
          const format = request.payload.format ?? "json";
          if (!ctx.auditStores || ctx.auditStores.length === 0) {
            send(socket, {
              type: "audit.export",
              id: request.id,
              payload: format === "json"
                ? { events: [], format, count: 0 }
                : { data: "", format, count: 0 },
            });
            return;
          }
          try {
            const exportService = new AuditQueryService(ctx.auditStores[0]);
            const filters = {
              since: request.payload.from,
              until: request.payload.to,
              principal: request.payload.principal,
              category: request.payload.category,
              action: request.payload.action,
              outcome: request.payload.outcome,
              resource: request.payload.resource,
            };
            const cefOpts = ctx.auditNamespace
              ? { namespace: ctx.auditNamespace }
              : undefined;
            let totalCount = 0;
            for await (const batch of exportService.queryStream(filters)) {
              if (batch.length === 0) continue;
              const sorted = [...batch].sort((a, b) =>
                a.timestamp.localeCompare(b.timestamp)
              );
              totalCount += sorted.length;
              if (format === "json") {
                const ndjson = sorted
                  .map((e) => JSON.stringify(e))
                  .join("\n");
                send(socket, {
                  type: "audit.export",
                  id: request.id,
                  payload: {
                    data: ndjson,
                    format,
                    count: sorted.length,
                    streaming: true,
                    done: false,
                  },
                });
              } else if (format === "cef") {
                const lines = sorted.map((e) => formatCefLine(e, cefOpts))
                  .join("\n");
                send(socket, {
                  type: "audit.export",
                  id: request.id,
                  payload: {
                    data: lines,
                    format,
                    count: sorted.length,
                    streaming: true,
                    done: false,
                  },
                });
              } else {
                const csvRows = sorted.map(formatAuditCsvRow);
                const csvData = totalCount === sorted.length
                  ? [AUDIT_CSV_HEADER, ...csvRows].join("\n")
                  : csvRows.join("\n");
                send(socket, {
                  type: "audit.export",
                  id: request.id,
                  payload: {
                    data: csvData,
                    format,
                    count: sorted.length,
                    streaming: true,
                    done: false,
                  },
                });
              }
            }
            send(socket, {
              type: "audit.export",
              id: request.id,
              payload: {
                format,
                count: totalCount,
                streaming: true,
                done: true,
              },
            });
          } catch (error) {
            sendError(
              socket,
              request.id,
              "audit_export_failed",
              sanitizeErrorForClient(error),
            );
          }
        })(),
        auditOpts("admin", "access", "audit"),
      );
      break;
    case "commits.subscribe":
      // filtered per commit, as GET changes is: every caller may subscribe and
      // sees only what it may read
      task = handleCommitsSubscribe(
        socket,
        ctx,
        request.id,
        controller.signal,
        principal,
        request.payload,
      );
      break;
    case "commits.head":
      task = handleCommitsHead(socket, ctx, request.id, principal);
      break;
    case "data.subscribe":
      // each change is checked as data.query checks its item's behavior, so
      // a subscriber hears only of data it could read
      task = handleDataSubscribe(
        socket,
        ctx,
        request.id,
        controller.signal,
        principal,
        request.payload,
      );
      break;
    case "audit.subscribe":
      if (
        !authorizeOrReject(
          socket,
          request.id,
          principal,
          "admin",
          { kind: "access", name: "audit", fields: {} },
          ctx,
        ).allowed
      ) {
        task = Promise.resolve();
        activeRequests.delete(request.id);
        break;
      }
      task = audited(
        (() => {
          if (!ctx.auditWebSocketSink) {
            sendError(
              socket,
              request.id,
              "audit_not_configured",
              "Audit subsystem is not enabled",
            );
            return Promise.resolve();
          }
          if (activeSubscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
            sendError(
              socket,
              request.id,
              "subscription_limit",
              `Maximum ${MAX_SUBSCRIPTIONS_PER_CONNECTION} audit subscriptions per connection`,
            );
            return Promise.resolve();
          }
          const filter: AuditSubscriptionFilter = request.payload
            ? {
              categories: request.payload.categories as
                | AuditSubscriptionFilter["categories"]
                | undefined,
              principals: request.payload.principals,
              actions: request.payload.actions,
              outcomes: request.payload.outcomes as
                | AuditSubscriptionFilter["outcomes"]
                | undefined,
              resourceKind: request.payload.resourceKind,
            }
            : {};
          const subscriptionId = crypto.randomUUID();
          ctx.auditWebSocketSink.subscribe({
            id: subscriptionId,
            socket,
            filter,
          });
          activeSubscriptions.add(subscriptionId);

          const reauthTimer = setInterval(() => {
            const result = authorizeOrReject(
              socket,
              subscriptionId,
              principal,
              "admin",
              { kind: "access", name: "audit", fields: {} },
              ctx,
            );
            if (!result.allowed) {
              ctx.auditWebSocketSink!.unsubscribe(subscriptionId);
              activeSubscriptions.delete(subscriptionId);
              clearInterval(reauthTimer);
              subscriptionTimers.delete(subscriptionId);
            }
          }, SUBSCRIPTION_REAUTH_INTERVAL_MS);
          Deno.unrefTimer(reauthTimer);
          subscriptionTimers.set(subscriptionId, reauthTimer);

          send(socket, {
            type: "audit.subscribe",
            id: request.id,
            payload: { subscriptionId },
          });
          return Promise.resolve();
        })(),
        auditOpts("admin", "access", "audit"),
      );
      break;
    case "audit.unsubscribe": {
      const subIds = ctx.auditWebSocketSink
        ? ctx.auditWebSocketSink.subscriptionsForSocket(socket)
        : [];
      for (const subId of subIds) {
        ctx.auditWebSocketSink!.unsubscribe(subId);
        activeSubscriptions.delete(subId);
        const timer = subscriptionTimers.get(subId);
        if (timer) {
          clearInterval(timer);
          subscriptionTimers.delete(subId);
        }
      }
      send(socket, { type: "audit.unsubscribe", id: request.id });
      task = Promise.resolve();
      activeRequests.delete(request.id);
      break;
    }
    case "audit.rotate-key":
      if (
        !authorizeOrReject(
          socket,
          request.id,
          principal,
          "admin",
          { kind: "access", name: "audit", fields: {} },
          ctx,
        ).allowed
      ) {
        task = Promise.resolve();
        activeRequests.delete(request.id);
        break;
      }
      task = audited(
        (async () => {
          if (!ctx.auditEmitter?.hmacKeyRegistry) {
            send(socket, {
              type: "audit.rotate-key",
              id: request.id,
              payload: {
                previousVersion: 0,
                newVersion: 0,
                message: "HMAC is not enabled for this instance",
              },
            });
            return;
          }
          try {
            const rotationResult = await new Promise<{
              previousVersion: number;
              newVersion: number;
              message: string;
            }>((resolve, reject) => {
              hmacRotationLock = hmacRotationLock.then(async () => {
                const registry = ctx.auditEmitter!.hmacKeyRegistry!;
                const previousVersion = registry.currentVersion;
                const rawKey = await generateHmacKeyBytes();
                const newVersion = previousVersion + 1;
                if (ctx.auditVaultService && ctx.auditHmacConfig) {
                  const hex = Array.from(rawKey)
                    .map((b) => b.toString(16).padStart(2, "0"))
                    .join("");
                  await ctx.auditVaultService.put(
                    ctx.auditHmacConfig.vaultName,
                    `${ctx.auditHmacConfig.keyName}-v${newVersion}`,
                    hex,
                  );
                }
                const cryptoKey = await importHmacKey(rawKey);
                registry.addVersion(newVersion, cryptoKey);
                resolve({
                  previousVersion,
                  newVersion,
                  message:
                    `HMAC key rotated from version ${previousVersion} to ${newVersion}`,
                });
              }).catch(reject);
            });
            send(socket, {
              type: "audit.rotate-key",
              id: request.id,
              payload: rotationResult,
            });
          } catch (error) {
            logger.error("HMAC key rotation failed: {error}", {
              error: error instanceof Error ? error.message : String(error),
            });
            sendError(
              socket,
              request.id,
              "audit_rotate_key_failed",
              sanitizeErrorForClient(error),
            );
          }
        })(),
        auditOpts("admin", "audit", "hmac-key"),
      );
      break;
    case "audit.alerts":
      if (
        !authorizeOrReject(
          socket,
          request.id,
          principal,
          "admin",
          { kind: "access", name: "audit", fields: {} },
          ctx,
        ).allowed
      ) {
        task = Promise.resolve();
        activeRequests.delete(request.id);
        break;
      }
      task = audited(
        (() => {
          const engine = ctx.auditEmitter?.alertEngine;
          const rules = engine ? engine.status() : [];
          send(socket, {
            type: "audit.alerts",
            id: request.id,
            payload: { rules },
          });
          return Promise.resolve();
        })(),
        auditOpts("admin", "audit", "alerts"),
      );
      break;
    case "audit.report":
      if (
        !authorizeOrReject(
          socket,
          request.id,
          principal,
          "admin",
          { kind: "access", name: "audit", fields: {} },
          ctx,
        ).allowed
      ) {
        task = Promise.resolve();
        activeRequests.delete(request.id);
        break;
      }
      task = audited(
        (async () => {
          if (!ctx.auditStores || ctx.auditStores.length === 0) {
            send(socket, {
              type: "audit.report",
              id: request.id,
              payload: {
                name: request.payload.name,
                description: "",
                from: request.payload.from,
                to: request.payload.to,
                generatedAt: new Date().toISOString(),
                markdown: "No audit stores configured",
                data: {},
              },
            });
            return;
          }
          const { getComplianceReport } = await import(
            "../domain/serve_audit/audit_compliance_reports.ts"
          );
          const report = getComplianceReport(request.payload.name);
          if (!report) {
            send(socket, {
              type: "audit.report",
              id: request.id,
              payload: {
                name: request.payload.name,
                description: "",
                from: request.payload.from,
                to: request.payload.to,
                generatedAt: new Date().toISOString(),
                markdown: `Unknown report: "${request.payload.name}"`,
                data: { error: `Unknown report: "${request.payload.name}"` },
              },
            });
            return;
          }
          try {
            const reportService = new AuditQueryService(ctx.auditStores[0]);
            const result = await report.execute(reportService, {
              from: request.payload.from,
              to: request.payload.to,
            });
            send(socket, {
              type: "audit.report",
              id: request.id,
              payload: {
                name: result.name,
                description: result.description,
                from: result.from,
                to: result.to,
                generatedAt: result.generatedAt,
                markdown: result.markdown,
                data: result.json,
              },
            });
          } catch (error) {
            sendError(
              socket,
              request.id,
              "audit_report_failed",
              sanitizeErrorForClient(error),
            );
          }
        })(),
        auditOpts("admin", "audit", "report"),
      );
      break;
    case "summarise":
      task = audited(
        handleSummarise(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("data", "data", "*"),
      );
      break;
    case "report.get":
      task = audited(
        handleReportGet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "report", request.payload?.reportName ?? "*"),
      );
      break;
    case "report.search":
      task = audited(
        handleReportSearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("data", "report", "*"),
      );
      break;
    case "report.describe":
      task = audited(
        handleReportDescribe(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "report", request.payload?.reportName ?? "*"),
      );
      break;
    case "report.type.search":
      task = audited(
        handleReportTypeSearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("data", "report", "*"),
      );
      break;
    case "model.get":
      task = audited(
        handleModelGet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "model", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "model.create":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleModelCreate(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "model", request.payload?.name ?? "*"),
      );
      break;
    case "model.delete":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleModelDelete(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "model", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "model.lifecycle.set":
      // takes the model lock, whose shared sync gate is not reentrant, so it is
      // never sync-gated here, as model.method.run is not
      task = audited(
        confirmed(() =>
          handleModelLifecycleSet(
            socket,
            ctx,
            request.id,
            request.payload,
            principal,
          )
        ),
        auditOpts("admin", "model", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "model.output.get":
      task = audited(
        handleModelOutputGet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "data",
          "model",
          request.payload?.outputIdOrModelName ?? "*",
        ),
      );
      break;
    case "model.output.data":
      task = audited(
        handleModelOutputData(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "model", request.payload?.outputIdArg ?? "*"),
      );
      break;
    case "model.output.logs":
      task = audited(
        handleModelOutputLogs(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "model", request.payload?.outputIdArg ?? "*"),
      );
      break;
    case "model.output.search":
      task = traced(() =>
        audited(
          handleModelOutputSearch(
            socket,
            ctx,
            request.id,
            controller,
            principal,
            request.payload,
          ),
          auditOpts("data", "model", request.payload?.query ?? "*"),
        )
      );
      break;
    case "execution.search":
      task = traced(() =>
        audited(
          handleExecutionSearch(
            socket,
            ctx,
            request.id,
            controller,
            principal,
            request.payload,
          ),
          auditOpts("data", "execution", request.payload?.query ?? "*"),
        )
      );
      break;
    case "model.usage.summary":
      task = traced(() =>
        audited(
          handleModelUsageSummary(
            socket,
            ctx,
            request.id,
            controller,
            principal,
            request.payload,
          ),
          auditOpts("data", "model", "*"),
        )
      );
      break;
    case "model.method.history.get":
      task = audited(
        handleModelMethodHistoryGet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "data",
          "model",
          request.payload?.outputIdOrModelName ?? "*",
        ),
      );
      break;
    case "model.method.history.logs":
      task = audited(
        handleModelMethodHistoryLogs(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "data",
          "model",
          request.payload?.outputIdOrModelName ?? "*",
        ),
      );
      break;
    case "model.method.history.search":
      task = traced(() =>
        audited(
          handleModelMethodHistorySearch(
            socket,
            ctx,
            request.id,
            controller,
            principal,
            request.payload,
          ),
          auditOpts("data", "model", request.payload?.query ?? "*"),
        )
      );
      break;
    case "model.validate":
      task = audited(
        handleModelValidate(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts(
          "data",
          "model",
          request.payload?.modelIdOrName ?? "*",
        ),
      );
      break;
    case "model.evaluate":
      task = audited(
        handleModelEvaluate(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts(
          "execution",
          "model",
          request.payload?.modelIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.get":
      task = audited(
        handleWorkflowGet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "data",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.history.get":
      task = traced(() =>
        audited(
          handleWorkflowHistoryGet(
            socket,
            ctx,
            request.id,
            request.payload,
            controller,
            principal,
          ),
          auditOpts(
            "data",
            "workflow",
            request.payload?.workflowIdOrName ?? "*",
          ),
        )
      );
      break;
    case "workflow.history.logs":
      task = traced(() =>
        audited(
          handleWorkflowHistoryLogs(
            socket,
            ctx,
            request.id,
            request.payload,
            controller,
            principal,
          ),
          auditOpts(
            "data",
            "workflow",
            request.payload?.runIdOrWorkflow ?? "*",
          ),
        )
      );
      break;
    case "workflow.history.search":
      task = audited(
        handleWorkflowHistorySearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts(
          "data",
          "workflow",
          request.payload?.query ?? request.payload?.workflow ?? "*",
        ),
      );
      break;
    case "workflow.run.search":
      task = traced(() =>
        audited(
          handleWorkflowRunSearch(
            socket,
            ctx,
            request.id,
            controller,
            principal,
            request.payload,
          ),
          auditOpts("data", "workflow", request.payload?.query ?? "*"),
        )
      );
      break;
    case "workflow.run.summary":
      task = traced(() =>
        audited(
          handleWorkflowRunSummary(
            socket,
            ctx,
            request.id,
            controller,
            principal,
            request.payload,
          ),
          auditOpts("data", "workflow", "*"),
        )
      );
      break;
    case "workflow.schema":
      task = audited(
        handleWorkflowSchema(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "data",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.approve":
      // waits before the gate: a run winding down needs it for its last push
      task = audited(
        confirmed(() =>
          awaitWindingDownRun(
            ctx,
            socket,
            principal,
            request.payload,
            controller.signal,
          ).then(() =>
            withSyncGate(ctx.syncGate, () =>
              handleWorkflowApprove(
                socket,
                ctx,
                request.id,
                request.payload,
                controller,
                principal,
              ))
          )
        ),
        auditOpts("execution", "workflow", request.payload?.runId ?? "*"),
      );
      break;
    case "workflow.reject":
      // waits before the gate: a run winding down needs it for its last push
      task = audited(
        confirmed(() =>
          awaitWindingDownRun(
            ctx,
            socket,
            principal,
            request.payload,
            controller.signal,
          ).then(() =>
            withSyncGate(ctx.syncGate, () =>
              handleWorkflowReject(
                socket,
                ctx,
                request.id,
                request.payload,
                controller,
                principal,
              ))
          )
        ),
        auditOpts("execution", "workflow", request.payload?.runId ?? "*"),
      );
      break;
    case "workflow.signal":
      // not gated: a signal writes one control-plane record and pushes nothing;
      // audited under the wait ID or key-named workflow until the handler
      // authorizes the caller
      task = audited(
        handleWorkflowSignal(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts(
          "execution",
          "workflow",
          "waitId" in request.payload
            ? normalizeWaitId(request.payload.waitId) ?? "invalid"
            : request.payload.workflow,
        ),
      );
      break;
    case "workflow.waits":
      task = audited(
        handleWorkflowWaits(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("data", "workflow", "*"),
      );
      break;
    case "workflow.cancel":
      // Not gated here: the handler waits for an aborted run, which needs the
      // gate for its final push, and gates only its own persisted cancel.
      task = audited(
        confirmed(() =>
          handleWorkflowCancel(
            socket,
            ctx,
            request.id,
            request.payload,
            controller,
            principal,
          )
        ),
        auditOpts("execution", "workflow", request.payload?.runId ?? "*"),
      );
      break;
    case "workflow.recover":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleWorkflowRecover(
              socket,
              ctx,
              request.id,
              request.payload,
              principal,
            ))
        ),
        auditOpts("execution", "workflow", request.payload?.runId ?? "*"),
      );
      break;
    case "workflow.resume":
      task = audited(
        confirmed(() =>
          runAdoptingForwardedLocks(
            request.payload.lockHolderTokens,
            () =>
              handleWorkflowResume(
                socket,
                ctx,
                request.id,
                request.payload,
                controller,
                principal,
              ),
          )
        ),
        auditOpts("execution", "workflow", request.payload?.runId ?? "*"),
      );
      break;
    case "vault.describe":
      task = audited(
        handleVaultDescribe(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("secrets", "vault", "*"),
      );
      break;
    case "vault.inspect":
      task = audited(
        handleVaultInspect(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("secrets", "vault", request.payload?.vaultName ?? "*"),
      );
      break;
    case "vault.list-keys":
      task = audited(
        handleVaultListKeys(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("secrets", "vault", "*"),
      );
      break;
    case "vault.search":
      task = audited(
        handleVaultSearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("secrets", "vault", "*"),
      );
      break;
    case "vault.annotate":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleVaultAnnotate(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("secrets", "vault", request.payload?.vaultName ?? "*"),
      );
      break;
    case "file.read":
      task = audited(
        handleFileRead(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("data", "repo-files", request.payload.path),
      );
      break;
    case "file.list":
      task = audited(
        handleFileList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("data", "repo-files", "*"),
      );
      break;
    case "worker.list":
      task = audited(
        handleWorkerList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("admin", "worker", "*"),
      );
      break;
    case "worker.queue.list":
      task = audited(
        handleWorkerQueueList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "worker", "*"),
      );
      break;
    case "worker.lease.list":
      task = audited(
        handleWorkerLeaseList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("admin", "worker", "*"),
      );
      break;
    case "worker.verify":
      task = audited(
        handleWorkerVerify(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("admin", "worker", "*"),
      );
      break;
    case "worker.prune":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleWorkerPrune(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "worker", "*"),
      );
      break;
    case "workspace.create":
      task = audited(
        handleWorkspaceCreate(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("admin", "workspace", request.payload.name),
      );
      break;
    case "workspace.list":
      task = audited(
        handleWorkspaceList(socket, ctx, request.id, principal),
        auditOpts("admin", "workspace", "*"),
      );
      break;
    case "workspace.get":
      task = audited(
        handleWorkspaceGet(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("admin", "workspace", request.payload.name),
      );
      break;
    case "workspace.suspend":
    case "workspace.resume":
    case "workspace.delete":
      task = audited(
        handleWorkspaceChange(
          request.type,
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("admin", "workspace", request.payload.name),
      );
      break;
    case "workspace.sign-in":
      task = audited(
        handleWorkspaceSignIn(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("auth", "workspace", request.payload.name),
      );
      break;
    case "workspace.log": {
      // audited once the tail is answered, not when a follow ends hours later;
      // a cancel of this id ends the follow
      let follow: WorkspaceLogFollowRun | undefined;
      task = audited(
        handleWorkspaceLog(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
          controller.signal,
        ).then((next) => {
          follow = next;
        }),
        auditOpts("admin", "workspace-log", request.payload.name),
      ).then(async () => {
        if (follow === undefined) return;
        try {
          await follow.run();
        } finally {
          // the request was audited at its tail, so the follow's end must not mark a later one
          clearRequestErrored(socket, request.id);
        }
      }, (error: unknown) => {
        follow?.drop();
        throw error;
      });
      break;
    }
    case "host.get":
      task = audited(
        handleHostGet(socket, ctx, request.id),
        auditOpts("admin", "server", "*"),
      );
      break;
    case "datastore.status":
      task = audited(
        handleDatastoreStatus(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "datastore", "*"),
      );
      break;
    case "datastore.setup.extension":
      task = audited(
        handleDatastoreSetupExtension(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("admin", "datastore", "*"),
      );
      break;
    // a claim is not a commit: its handler confirms it replicated itself
    case "datastore.claim":
      task = audited(
        handleDatastoreClaim(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "admin",
          "datastore",
          auditedAddress(request.payload.address),
        ),
      );
      break;
    case "datastore.release":
      task = audited(
        handleDatastoreRelease(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "datastore", "*"),
      );
      break;
    // a read: not confirmed nor sync-gated
    case "datastore.log":
      task = audited(
        handleDatastoreLog(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("admin", "datastore", "log"),
      );
      break;
    // not confirmed nor sync-gated: a fold changes no record, and its batches
    // commit under the writer fence; only the maintenance timer orders it
    case "datastore.history.compact":
      task = audited(
        handleDatastoreHistoryCompact(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "datastore", "history"),
      );
      break;
    case "vault.migrate":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleVaultMigrate(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "vault", "*"),
      );
      break;
    case "extension.list":
      task = audited(
        handleExtensionList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "extension", "*"),
      );
      break;
    case "extension.search":
      task = audited(
        handleExtensionSearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("admin", "extension", "*"),
      );
      break;
    case "extension.info":
      task = audited(
        handleExtensionInfo(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("admin", "extension", request.payload?.extensionName ?? "*"),
      );
      break;
    case "extension.install":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleExtensionInstall(
              socket,
              ctx,
              request.id,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "extension", "*"),
      );
      break;
    case "extension.pull":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleExtensionPull(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "extension", request.payload?.extensionName ?? "*"),
      );
      break;
    case "extension.rm":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleExtensionRm(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "extension", request.payload?.extensionName ?? "*"),
      );
      break;
    case "extension.outdated":
      task = audited(
        handleExtensionOutdated(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "extension", "*"),
      );
      break;
    case "extension.update":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleExtensionUpdate(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "extension", request.payload?.extensionName ?? "*"),
      );
      break;
    case "doctor.datastores":
      task = audited(
        handleDoctorDatastores(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("admin", "doctor", "*"),
      );
      break;
    case "doctor.vaults":
      task = audited(
        handleDoctorVaults(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "doctor", "*"),
      );
      break;
    case "doctor.secrets":
      task = audited(
        handleDoctorSecrets(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "doctor", "*"),
      );
      break;
    case "doctor.workflows":
      task = audited(
        handleDoctorWorkflows(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "doctor", "*"),
      );
      break;
    case "doctor.extensions":
      task = audited(
        handleDoctorExtensions(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "doctor", "*"),
      );
      break;
    case "run.history":
      task = audited(
        Promise.resolve(handleRunHistory(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        )),
        auditOpts("execution", "run", "*"),
      );
      break;
    case "run.doctor":
      task = audited(
        confirmed(() =>
          handleRunDoctor(
            socket,
            ctx,
            request.id,
            request.payload,
            principal,
          )
        ),
        auditOpts("execution", "run", "*"),
      );
      break;
    case "run.attach":
      task = audited(
        handleRunAttach(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("execution", "run", request.payload?.runId ?? "*"),
      );
      break;
    case "access.integration.list":
      task = audited(
        handleAccessIntegrationList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("access", "access", "swamp/integration"),
      );
      break;
    case "access.delegation.list":
      task = audited(
        handleAccessDelegationList(
          socket,
          ctx,
          request.id,
          request.payload ?? {},
          controller,
          principal,
        ),
        auditOpts("access", "access", "swamp/delegation"),
      );
      break;
    case "access.delegation.end":
      task = audited(
        handleAccessDelegationEnd(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("access", "access", `swamp/delegation/${request.payload.id}`),
      );
      break;
    case "access.token.list":
      task = audited(
        handleAccessTokenList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("access", "access", "*"),
      );
      break;
    case "access.token.revoke":
      task = audited(
        confirmed(() =>
          withServerTokenWriteLock(
            socket,
            ctx,
            request.id,
            principal,
            request.payload.name,
            () =>
              withSyncGate(ctx.syncGate, () =>
                handleAccessTokenRevoke(
                  socket,
                  ctx,
                  request.id,
                  request.payload,
                  controller,
                  principal,
                )),
          )
        ),
        auditOpts("access", "access", "*"),
      );
      break;
    case "access.token.rotate":
      task = audited(
        confirmed(() =>
          withServerTokenWriteLock(
            socket,
            ctx,
            request.id,
            principal,
            request.payload.name,
            () =>
              withSyncGate(ctx.syncGate, () =>
                handleAccessTokenRotate(
                  socket,
                  ctx,
                  request.id,
                  request.payload,
                  controller,
                  principal,
                )),
          )
        ),
        auditOpts("access", "access", "*"),
      );
      break;
    case "access.token.mint":
      task = audited(
        confirmed(() =>
          withServerTokenWriteLock(
            socket,
            ctx,
            request.id,
            principal,
            request.payload.name,
            () =>
              withSyncGate(ctx.syncGate, () =>
                handleAccessTokenMint(
                  socket,
                  ctx,
                  request.id,
                  request.payload,
                  controller,
                  principal,
                )),
          )
        ),
        auditOpts("access", "access", request.payload.name),
      );
      break;
    case "access.token.reveal":
      task = audited(
        handleAccessTokenReveal(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("secrets", "access", request.payload.name),
      );
      break;
    case "model.edit":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleModelEdit(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "model", request.payload?.modelIdOrName ?? "*"),
      );
      break;
    case "model.type.describe":
      task = audited(
        handleModelTypeDescribe(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "model", request.payload?.typeArg ?? "*"),
      );
      break;
    case "model.type.search":
      task = audited(
        handleModelTypeSearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("data", "model", request.payload?.query ?? "*"),
      );
      break;
    case "workflow.create":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleWorkflowCreate(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "workflow", request.payload?.name ?? "*"),
      );
      break;
    case "workflow.create_from_draft":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleWorkflowCreateFromDraft(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "workflow", request.payload?.name ?? "*"),
      );
      break;
    case "workflow.delete":
      task = audited(
        // the handler takes the sync gate per batch of runs
        confirmed(() =>
          handleWorkflowDelete(
            socket,
            ctx,
            request.id,
            request.payload,
            controller,
            principal,
          )
        ),
        auditOpts(
          "admin",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.edit":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleWorkflowEdit(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts(
          "admin",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.validate":
      task = audited(
        handleWorkflowValidate(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "data",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.evaluate":
      task = audited(
        handleWorkflowEvaluate(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "execution",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.trigger.set":
      task = audited(
        handleWorkflowTriggerSet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "admin",
          "workflow",
          request.payload?.workflowName ?? "*",
        ),
      );
      break;
    case "workflow.trigger.get":
      task = audited(
        handleWorkflowTriggerGet(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("data", "workflow", request.payload?.workflowName ?? "*"),
      );
      break;
    case "workflow.trigger.remove":
      task = audited(
        handleWorkflowTriggerRemove(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "admin",
          "workflow",
          request.payload?.workflowName ?? "*",
        ),
      );
      break;
    case "workflow.schedule.pause":
      task = audited(
        handleWorkflowSchedulePause(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "admin",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.schedule.resume":
      task = audited(
        handleWorkflowScheduleResume(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts(
          "admin",
          "workflow",
          request.payload?.workflowIdOrName ?? "*",
        ),
      );
      break;
    case "workflow.schedule.list":
      task = audited(
        handleWorkflowScheduleList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("data", "workflow", "*"),
      );
      break;
    case "vault.create":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleVaultCreate(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "vault", request.payload?.name ?? "*"),
      );
      break;
    case "vault.edit":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleVaultEdit(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "vault", "*"),
      );
      break;
    case "vault.audit-trail":
      task = audited(
        handleVaultAuditTrail(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("secrets", "vault", request.payload?.vaultName ?? "*"),
      );
      break;
    case "vault.read-secret":
      task = audited(
        handleVaultReadSecret(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("secrets", "vault", request.payload?.vaultName ?? "*"),
      );
      break;
    case "vault.type.search":
      task = audited(
        handleVaultTypeSearch(
          socket,
          ctx,
          request.id,
          controller,
          principal,
          request.payload,
        ),
        auditOpts("secrets", "vault", "*"),
      );
      break;
    case "worker.token.create":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleWorkerTokenCreate(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "worker", "*"),
      );
      break;
    case "worker.token.list":
      task = audited(
        handleWorkerTokenList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "worker", "*"),
      );
      break;
    case "worker.token.revoke":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleWorkerTokenRevoke(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "worker", "*"),
      );
      break;
    case "worker.token.reveal":
      task = audited(
        handleWorkerTokenReveal(
          socket,
          ctx,
          request.id,
          request.payload,
          controller,
          principal,
        ),
        auditOpts("secrets", "worker", request.payload.name),
      );
      break;
    case "worker.token.rotate":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleWorkerTokenRotate(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "worker", request.payload.name),
      );
      break;
    case "data.gc":
      task = audited(
        confirmed(() =>
          withGcMutex(ctx, () =>
            // A request cancelled while it waited behind a retention pass
            // is answered as cancelled rather than run once the pass ends.
            controller.signal.aborted
              ? Promise.resolve(
                sendError(
                  socket,
                  request.id,
                  "cancelled",
                  "Operation was cancelled",
                ),
              )
              : withSyncGate(ctx.syncGate, () =>
                handleDataGc(
                  socket,
                  ctx,
                  request.id,
                  request.payload,
                  controller,
                  principal,
                )))
        ),
        auditOpts("admin", "data", "*"),
      );
      break;
    case "data.prune":
      task = audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleDataPrune(
              socket,
              ctx,
              request.id,
              request.payload,
              controller,
              principal,
            ))
        ),
        auditOpts("admin", "data", "*"),
      );
      break;
    case "run.gc":
      task = audited(
        confirmed(() =>
          withGcMutex(ctx, () =>
            // A request cancelled while it waited behind a retention pass
            // is answered as cancelled rather than run once the pass ends.
            controller.signal.aborted
              ? Promise.resolve(
                sendError(
                  socket,
                  request.id,
                  "cancelled",
                  "Operation was cancelled",
                ),
              )
              : withSyncGate(ctx.syncGate, () =>
                handleRunGc(
                  socket,
                  ctx,
                  request.id,
                  request.payload,
                  controller,
                  principal,
                )))
        ),
        auditOpts("admin", "run", "*"),
      );
      break;
    case "datastore.namespace.list":
      task = audited(
        handleDatastoreNamespaceList(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "datastore", "*"),
      );
      break;
    case "cluster.instances":
      task = audited(
        handleClusterInstances(
          socket,
          ctx,
          request.id,
          controller,
          principal,
        ),
        auditOpts("admin", "cluster", "*"),
      );
      break;
    case "serve.config":
      task = audited(
        Promise.resolve(
          handleServeConfig(
            socket,
            ctx,
            request.id,
            principal,
          ),
        ),
        auditOpts("admin", "server", "*"),
      );
      break;
    // validation admits this only on a member; the arm checks again
    case "federation.link.get":
      task = ctx.federationMember === undefined
        ? notAFederationMember()
        : audited(
          handleFederationLinkGet(socket, ctx, request.id, principal),
          auditOpts("admin", "federation", "*"),
        );
      break;
    // validation admits these only on a hub; the arms check again
    case "federation.member.list":
      task = ctx.federationHub === undefined ? notAFederationHub() : audited(
        handleFederationMemberList(socket, ctx, request.id, principal),
        auditOpts("admin", "federation", "*"),
      );
      break;
    case "federation.member.get":
      task = ctx.federationHub === undefined ? notAFederationHub() : audited(
        handleFederationMemberGet(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts(
          "admin",
          "federation",
          federationAuditName(request.payload.name),
        ),
      );
      break;
    case "federation.member.remove":
      task = ctx.federationHub === undefined ? notAFederationHub() : audited(
        confirmed(() =>
          withSyncGate(ctx.syncGate, () =>
            handleFederationMemberRemove(
              socket,
              ctx,
              request.id,
              request.payload,
              principal,
            ))
        ),
        auditOpts(
          "admin",
          "federation",
          federationAuditName(request.payload.name),
        ),
      );
      break;
    case "federation.token.create":
      task = ctx.federationHub === undefined ? notAFederationHub() : audited(
        handleFederationTokenCreate(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts(
          "admin",
          "federation",
          federationAuditName(request.payload.name),
        ),
      );
      break;
    case "federation.token.list":
      task = ctx.federationHub === undefined ? notAFederationHub() : audited(
        handleFederationTokenList(socket, ctx, request.id, principal),
        auditOpts("admin", "federation", "*"),
      );
      break;
    case "federation.share.list":
      task = ctx.federationHub === undefined ? notAFederationHub() : audited(
        handleFederationShareList(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts(
          "admin",
          "federation",
          request.payload?.member === undefined
            ? "*"
            : federationAuditName(request.payload.member),
        ),
      );
      break;
    // audited as the data read; the handler names the share once it resolves one
    case "federation.share.get":
      task = ctx.federationHub === undefined ? notAFederationHub() : audited(
        handleFederationShareGet(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts("data", "data", federationAuditName(request.payload.member)),
      );
      break;
    case "federation.token.revoke":
      task = ctx.federationHub === undefined ? notAFederationHub() : audited(
        handleFederationTokenRevoke(
          socket,
          ctx,
          request.id,
          request.payload,
          principal,
        ),
        auditOpts(
          "admin",
          "federation",
          federationAuditName(request.payload.name),
        ),
      );
      break;
    default: {
      const unhandled = request as { id: string; type: string };
      task = Promise.resolve(
        sendError(
          socket,
          unhandled.id,
          "unsupported_operation",
          `Operation '${unhandled.type}' is not supported by this server version`,
        ),
      );
      break;
    }
  }

  if (control) task = settledWithControl(task, control);

  // settles once the request is answered and never rejects
  return task
    .catch((error: unknown) => {
      logger.error("Unhandled request error for {requestId}: {error}", {
        requestId: request.id,
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => activeRequests.delete(request.id));
}

async function settledWithControl(
  task: Promise<void>,
  control: ControlRecording,
): Promise<void> {
  try {
    await task;
  } catch (error) {
    await control.fail();
    throw error;
  }
  await control.settle();
}

async function handleCancelRun(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  run: import("./active_run_registry.ts").ActiveRun,
  principal: Principal | null,
  control: ControlRecording,
): Promise<void> {
  const resourceKind = run.kind === "method-run" ? "model" : "workflow";
  const resolution = await resolveRunResource(
    ctx,
    resourceKind,
    run.resourceName,
    run.resourceId,
    run.methodName,
    run.resourceType,
  );
  // a refusal is silent, like a cancel of an unknown id, so the reply never
  // confirms the run exists or names its resource; the denial is still audited
  const resource = resolution.status === "failed"
    ? goneRunResource(resourceKind, run.resourceName, run.resourceType)
    : resolution.resource;
  if (isAuthorized(socket, requestId, principal, "run", resource, ctx)) {
    if (resolution.status === "failed") {
      sendError(
        socket,
        requestId,
        "run_cancel_failed",
        sanitizeErrorForClient(resolution.error),
      );
      await control.settle();
      return;
    }
    const cancelled = ctx.activeRunRegistry!.cancel(
      requestId,
      cancelReasonFor(cancelActor(principal, ctx)),
    );
    emitRunCancelAudit(ctx, {
      action: "cancel",
      resourceKind,
      resourceName: requestId,
      principal,
      loginIdentity: getConnectionLoginIdentity(socket),
      client: getConnectionClient(socket),
      sourceIp: getConnectionSourceIp(socket),
      requestId,
      outcome: cancelled ? "success" : "failure",
      detail: `${resourceKind}=${run.resourceName}`,
    });
    await control.finish(
      cancelled
        ? { status: "success" }
        : { status: "user_error", errorType: "run_not_cancelled" },
    );
    return;
  }
  await control.finish({ status: "user_error", errorType: "forbidden" });
}

/**
 * found by the id recorded at registration so a rename cannot point the check
 * at a resource that took the old name; a gone resource uses its recorded name;
 * a failed lookup is never treated as gone
 */
async function resolveRunResource(
  ctx: ConnectionContext,
  resourceKind: "model" | "workflow",
  resourceName: string,
  resourceId: string | undefined,
  methodName?: string,
  resourceType?: string,
): Promise<ResourceResolution> {
  const resolution = await resolveRunTarget(
    ctx,
    resourceKind,
    resourceName,
    resourceId,
    resourceType,
  );
  // a method run is judged with its method, as the run was, so a methods-scoped
  // grant applies to its cancel and attach
  if (!methodName || resolution.status === "failed") return resolution;
  return {
    ...resolution,
    resource: {
      ...resolution.resource,
      fields: { ...resolution.resource.fields, methodName },
    },
  };
}

async function resolveRunTarget(
  ctx: ConnectionContext,
  resourceKind: "model" | "workflow",
  resourceName: string,
  resourceId: string | undefined,
  resourceType: string | undefined,
): Promise<ResourceResolution> {
  const { definitionRepo, workflowRepo } = ctx.repoContext;
  let resolution: ResourceResolution;
  if (resourceKind === "model") {
    resolution = resourceId
      ? await resolveRecordedModel(definitionRepo, resourceId, resourceName)
      : await resolveModelTarget(definitionRepo, resourceName);
  } else {
    resolution = resourceId
      ? await resolveRecordedWorkflow(workflowRepo, resourceId, resourceName)
      : await resolveWorkflowTarget(workflowRepo, resourceName);
  }
  if (resolution.status === "missing") {
    return {
      status: "missing",
      resource: goneRunResource(resourceKind, resourceName, resourceType),
    };
  }
  // a run recorded under a control-plane type stays admin-only whatever its id
  // resolves to now, as data and outputs do
  if (
    resourceKind === "model" && resolution.status !== "failed" &&
    resourceType && isControlPlaneModelType(resourceType) &&
    !isControlPlaneRecordResource(resolution.resource)
  ) {
    return {
      ...resolution,
      resource: controlPlaneRecordResource(resourceType, {
        name: resolution.name,
      }),
    };
  }
  return resolution;
}

/**
 * judged on its recorded name, or for a control-plane model the access resource
 * its recorded type names, so the run stays admin-only
 */
function goneRunResource(
  resourceKind: "model" | "workflow",
  resourceName: string,
  resourceType: string | undefined,
): AccessResource {
  if (
    resourceKind === "model" && resourceType &&
    isControlPlaneModelType(resourceType)
  ) {
    return controlPlaneRecordResource(resourceType, { name: resourceName });
  }
  return unresolvedAccessResource(resourceKind, resourceName);
}

/**
 * a run a planned restart parked is continued here under the same id: the
 * client is told to retry, as for a run on another instance, once it may
 */
async function answerParkedAttach(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  runId: string,
  principal: import("../domain/access/principal.ts").Principal | null,
): Promise<boolean> {
  const store = ctx.handover?.markerStore;
  if (store === undefined || ctx.instanceId === undefined) return false;
  let marker: Awaited<ReturnType<typeof findParkedRun>>;
  let parkedRun: Awaited<
    ReturnType<ConnectionContext["repoContext"]["workflowRunRepo"]["findById"]>
  >;
  try {
    marker = await findParkedRun(store, runId);
    if (marker === undefined) return false;
    parkedRun = await ctx.repoContext.workflowRunRepo.findById(
      createWorkflowId(marker.workflowId),
      createWorkflowRunId(runId),
    );
  } catch (error) {
    logger.warn("Could not read parked run {runId} for attach: {error}", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  // a run serve refused waits for an operator, so the client is not told to retry
  if (
    parkedRun === null ||
    !(parkedRun.awaitsAutomaticContinuation ||
      (parkedRun.isParked && !parkedRunHandled(parkedRun)))
  ) {
    return false;
  }
  const resolution = await resolveRunResource(
    ctx,
    "workflow",
    parkedRun.workflowName,
    marker.workflowId,
  );
  if (
    !authorizeResolved(
      socket,
      requestId,
      principal,
      "run",
      resolution,
      parkedRun.workflowName,
      "workflow",
      ctx,
      "run_attach_failed",
    )
  ) return true;
  send(socket, {
    type: "run.elsewhere",
    id: requestId,
    payload: { runId, instanceId: ctx.instanceId },
  });
  return true;
}

function isRunOf(
  run: ActiveRun,
  principal: Principal | null,
): boolean {
  if (principal === null) return false;
  const caller = principalToString(principal);
  return run.principalId === caller || run.startedBy === caller;
}

async function handleRunAttach(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: { runId: string; afterSeq?: number; eventKinds?: string[] },
  controller: AbortController,
  principal: import("../domain/access/principal.ts").Principal | null,
): Promise<void> {
  const run = ctx.activeRunRegistry?.findForAttach(payload.runId);
  if (!run) {
    if (
      await answerParkedAttach(socket, ctx, requestId, payload.runId, principal)
    ) {
      return;
    }
    if (ctx.controlPlaneStore) {
      const result = await findActiveRunByRunId(
        ctx.controlPlaneStore,
        payload.runId,
      );
      if (result) {
        const resourceKind = result.record.runKind === "method-run"
          ? "model"
          : "workflow";
        const resolution = await resolveRunResource(
          ctx,
          resourceKind,
          result.record.resourceName,
          result.record.resourceId,
          result.record.methodName,
          result.record.resourceType,
        );
        if (
          !authorizeResolved(
            socket,
            requestId,
            principal,
            "run",
            resolution,
            result.record.resourceName,
            resourceKind,
            ctx,
            "run_attach_failed",
          )
        ) return;

        const heartbeatData = await ctx.controlPlaneStore.get(
          `heartbeats/${result.instanceId}`,
        );
        if (heartbeatData) {
          const hb = InstanceHeartbeatService.parseRecord(heartbeatData);
          if (hb && !InstanceHeartbeatService.isStale(hb, ctx.staleTtlMs)) {
            send(socket, {
              type: "run.elsewhere",
              id: requestId,
              payload: {
                runId: payload.runId,
                instanceId: result.instanceId,
              },
            });
            return;
          }
        }
        send(socket, {
          type: "run.interrupted",
          id: requestId,
          payload: {
            runId: payload.runId,
            instanceId: result.instanceId,
            reason: "instance_dead",
          },
        });
        return;
      }
    }
    sendError(
      socket,
      requestId,
      "not_found",
      `No active run with id '${payload.runId}'`,
    );
    return;
  }

  const resourceKind = run.kind === "method-run" ? "model" : "workflow";
  const resolution = await resolveRunResource(
    ctx,
    resourceKind,
    run.resourceName,
    run.resourceId,
    run.methodName,
    run.resourceType,
  );
  if (
    !authorizeResolved(
      socket,
      requestId,
      principal,
      "run",
      resolution,
      run.resourceName,
      resourceKind,
      ctx,
      "run_attach_failed",
    )
  ) return;
  // a workflow run is readable as its logs are once it ends; a method run's
  // events also carry what it returned to its caller alone
  if (
    !isRunOf(run, principal) &&
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      run.kind === "method-run" ? "admin" : "read",
      resolution.resource,
      ctx,
    ).allowed
  ) return;

  send(socket, {
    type: "run.attached",
    id: requestId,
    payload: {
      runId: run.runId,
      kind: run.kind,
      startedAt: run.startedAt.toISOString(),
    },
  });

  await subscribeUntilDetach(
    run.buffer,
    socket,
    requestId,
    controller,
    payload.afterSeq ?? 0,
    run.kind === "method-run" ? undefined : runStreamFor(
      ctx,
      socket,
      principal,
      run.completedRun ?? {},
      controller.signal,
    ),
    payload.eventKinds,
  );
}

/**
 * normalized so no credential, query or fragment reaches the audit log, or `*`
 * when it is not a serve address
 */
function auditedAddress(address: string): string {
  try {
    return normalizeOwnerAddress(address);
  } catch {
    return "*";
  }
}

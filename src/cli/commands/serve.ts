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
  entryRunRecorded,
  PendingRunEntries,
} from "../../serve/pending_run_entries.ts";
import { runCallerAccess } from "../../serve/agent/caller_access.ts";
import { RunningAgents } from "../../domain/agents/running_agents.ts";
import { FIRE_CLAIM_TTL_MS } from "../../serve/fire_claim_ttl.ts";
import { HeadBaseDriver } from "../../infrastructure/datastore_v3/head_base/head_base_driver.ts";
import { InProcessFolder } from "../../infrastructure/datastore_v3/head_base/head_base_folder_port.ts";
import {
  HEAD_BASE_FOLD_DIR,
  HEAD_BASE_SWITCH_ENV,
  HEAD_BASE_TICK_MS,
  removeFoldGeneration,
} from "../../infrastructure/datastore_v3/head_base/head_base_fold.ts";
import { ServeBootTrace } from "../../serve/serve_boot_trace.ts";
import { logBucketWriteRetriesAt } from "../../infrastructure/datastore_v3/bucket_write_retry.ts";
import { IntegrationDirectory } from "../../domain/access/integration_directory.ts";
import {
  delegationSessionName,
  registerDelegationLookup,
} from "../../serve/delegated_token_auth.ts";
import { RESERVED_TOKEN_NAMES } from "../../domain/access/delegated_token.ts";
import {
  borrowsMemberships,
  MemberMembershipIndex,
  MintedSessionRefresh,
  registerMemberMembershipIndex,
  serverTokensOfPrincipal,
} from "../../serve/member_membership_index.ts";
import { DelegationStore } from "../../serve/delegation_store.ts";
import { createRecordLock } from "../../serve/deps.ts";
import {
  createPolicyReleaseWriter,
  PolicyReleasePublisher,
} from "../../serve/policy_release_publisher.ts";
import { PolicyRelease } from "../../domain/access/policy_release.ts";
import {
  POLICY_RELEASE_DATA_NAME,
  POLICY_RELEASE_ID,
  POLICY_RELEASE_MODEL_TYPE,
} from "../../domain/models/access/policy_release_model.ts";
import {
  continueInterruptedRuns,
  type InterruptedRunContinuationCause,
  type InterruptedRunTarget,
} from "../../serve/interrupted_run_continuation.ts";
import { ServeLinkClient } from "../../serve/serve_link_client.ts";
import { DelegationLinkService } from "../../serve/delegation_link_service.ts";
import {
  hostRootWorkspaces,
  hostWorkspacePlacement,
} from "../../serve/host_root_workspaces.ts";
import {
  HOST_ADDRESS_FLAG,
  HOST_CONSOLE_FLAG,
  HOST_WORKSPACES_DIR_FLAG,
  HOSTED_WORKSPACE_FLAG,
  JSON_LOG_LINES_FLAG,
  ROOT_ADDRESS_FLAG,
  ROOT_LISTENER_FLAG,
} from "../../serve/host/serve_process.ts";
import {
  authInfoBody,
  exchangeOffered,
  exchangeTarget,
  handleAuthExchange,
} from "../../serve/auth_exchange_handler.ts";
import { createRootTransport } from "../../serve/root_transport.ts";
import { createSignInCodeRedeemClient } from "../../serve/sign_in_code_redeem_client.ts";
import { AUTH_EXCHANGE_PATH } from "../../serve/protocol.ts";
import { DelegationSyncService } from "../../serve/delegation_sync_service.ts";
import {
  type DelegationRouteDeps,
  handleDelegationRequest,
  matchDelegationRoute,
} from "../../serve/delegation_routes.ts";
import { checkDelegationCapability } from "../../serve/delegation_capability_check.ts";
import { checkPeerCapability } from "../../serve/peer_capability_check.ts";
import {
  createSignalFleetGuard,
  LIFECYCLE_SIGNALS_CAPABILITY,
} from "../../serve/signal_fleet_guard.ts";
import { createSignalSender } from "../../serve/signal_sender.ts";
import { createDelegationAuditor } from "../../serve/delegation_audit.ts";
import { DelegationDirectory } from "../../domain/access/delegation_directory.ts";
import {
  DELEGATION_DATA_NAME,
  DELEGATION_MODEL_TYPE,
} from "../../domain/models/access/delegation_model.ts";
import {
  INTEGRATION_DATA_NAME,
  INTEGRATION_MODEL_TYPE,
} from "../../domain/models/access/integration_model.ts";
import { cachedAppCatalog, serveAppPaths } from "../../serve/app_assets.ts";
import { readHeldPlatforms } from "../../serve/app_platform_assets.ts";
import { ControlPlaneAppApprovalRepository } from "../../infrastructure/persistence/control_plane_app_store.ts";
import { VaultAppLaunchKey } from "../../serve/app_launch_key.ts";
import { FilesystemAppCatalog } from "../../infrastructure/persistence/filesystem_app_catalog.ts";
import { resolveMountedSourceRoots } from "../../infrastructure/persistence/swamp_sources_repository.ts";
import { RunIndexWarmup } from "../../serve/run_index_warmup.ts";
import { EventLoopLagMonitor } from "../../serve/event_loop_lag.ts";
import { HeapPressureMonitor } from "../../serve/heap_pressure_monitor.ts";
import { HeapPressureRestart } from "../../serve/heap_pressure_restart.ts";
import { restartWindowMs, takeRestartTurn } from "../../serve/restart_turn.ts";
import { releaseReplacedBundles } from "../../domain/extensions/bundle_module.ts";
import {
  bundleReplacements,
  loadedBundleCounts,
} from "../../domain/extensions/loaded_bundles.ts";
import { SAFE_RESTART_EXIT_CODE } from "../../domain/serve/managed_serve.ts";
import {
  heapSizeLimitBytes,
  heapUsedBytes,
  liveHeapBytes,
} from "../../infrastructure/runtime/live_heap.ts";
import { RUN_INDEX_CACHE_MAX_RUNS } from "../../infrastructure/persistence/run_index_cache.ts";
import { listWorkflows } from "../../domain/workflows/workflow_listing.ts";
import {
  getDashboardDistDir,
  serveDashboardRoute,
} from "../../serve/dashboard_assets.ts";
import {
  hostedDashboardRedirect,
  hostedPageUrl,
  hostRootDashboardWarning,
  rootDashboardOffResponder,
} from "../../serve/hosted_dashboard_route.ts";
import {
  DashboardThemeStore,
  serveDashboardTheme,
} from "../../serve/dashboard_theme.ts";
import {
  validateNoAuthHttpRequest,
  validateWebSocketOrigin,
} from "../../serve/origin.ts";
import { Command } from "@cliffy/command";
import { resolverEngine } from "../../domain/datastore/datastore_path_resolver.ts";
import type { DatastoreEngine } from "../../domain/datastore/datastore_format.ts";
import {
  createContext,
  type GlobalOptions,
  resolveExtensionsDir,
  resolveRepoDir,
} from "../context.ts";
import { ownExtensionDirs } from "../extension_code_dirs.ts";
import { serveViaHostOptIn } from "../../domain/serve/serve_via_host_gate.ts";
import {
  attachSignalWaits,
  cacheRelativeMarkPath,
  continuationClaimsOver,
  createModelLock,
  createWorkflowRunClaims,
  createWorkflowRunLock,
  libSwampContextForRepo,
  refreshExtensionWorkflowDirs,
  requireInitializedRepoUnlocked,
  resolveRetentionWatermarks,
  resolveSignalWaitSupport,
  runRecordCurrencyOver,
  runsLiveInDatastore,
  tryAcquireModelLock,
} from "../repo_context.ts";
import { closeServeCatalog } from "../v3_teardown.ts";
import {
  createPinnedExtensionInstaller,
  POLLER_RESTORE_REMEDY,
  pullManagedConfigAtBoot,
  restorePinnedExtensions,
} from "../managed_config_sync.ts";
import { transitionalLocalLockfilePath } from "../../infrastructure/persistence/installed_entries.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
  type WorkflowId,
  type WorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  findIneffectiveAdmins,
  findIneffectiveRestrictions,
  type ServeAuthConfig,
} from "../../domain/access/serve_auth_config.ts";
import {
  handleConnection,
  serverRequestPayloadFields,
} from "../../serve/connection.ts";
import {
  cancelSuspendedRunAndPush,
  RUN_CANCEL_GRACE_MS,
  type SuspendedRunCancelResult,
} from "../../serve/suspended_run_cancel.ts";
import {
  decideRunCancel,
  type RunCancelDecision,
  runCancelResource,
  WORKFLOW_CANCEL_COMMAND,
} from "../../serve/run_cancel_authorization.ts";
import {
  callerNestedRunReadDecider,
  readableNestedCascade,
} from "../../serve/handlers/nested_run_redaction.ts";
import type { CancelTargetWorkflow } from "../../libswamp/workflows/cancel_suspended.ts";
import {
  createBehaviorRunAuthorizer,
  createTriggerAuthorizer,
} from "../../serve/trigger_authorizer.ts";
import { timerRunTags } from "../../domain/models/lifecycle_timer.ts";
import {
  triggerId,
  triggerLabel,
  triggerRunTags,
} from "../../domain/models/lifecycle_trigger_firing.ts";
import { LifecycleTriggerService } from "../../serve/lifecycle_trigger_service.ts";
import { onTransitionRecorded } from "../../domain/models/lifecycle_runs.ts";
import { lifecycleTriggerTargetResolver } from "../../serve/lifecycle_trigger_target_resolver.ts";
import {
  lifecycleTriggerDeclarations,
  lifecycleTriggerRecordReader,
  lifecycleTriggerVersionReader,
  lifecycleTriggerWatch,
  lifecycleTriggerWatches,
} from "../../serve/lifecycle_trigger_wiring.ts";
import {
  authorizeTriggerFiring,
  fireTrigger,
} from "../../serve/lifecycle_trigger_actions.ts";
import { reapTriggerFires } from "../../serve/lifecycle_trigger_claims.ts";
import {
  countChainDepth,
  reapTriggerChains,
  triggerChainKey,
} from "../../serve/lifecycle_trigger_chains.ts";
import { findDefinitionByIdOrName } from "../../domain/models/model_lookup.ts";
import { LifecycleTimerIndex } from "../../serve/lifecycle_timer_index.ts";
import { LifecycleTimerService } from "../../serve/lifecycle_timer_service.ts";
import {
  fireAsRegisteredRun,
  lifecycleTimerIndexDeps,
  timerFiringSubject,
} from "../../serve/lifecycle_timer_wiring.ts";
import {
  claimTimerFire,
  reapTimerFires,
} from "../../serve/lifecycle_timer_claims.ts";
import {
  runVaultScopeContext,
  serviceRunVaultScope,
} from "../../serve/run_vault_access_policy.ts";
import {
  captureKeptStores,
  runOutsideAmbientContext,
} from "../../infrastructure/runtime/ambient_context.ts";
import {
  auditLifecycleTimerEvent,
  auditLifecycleTriggerEvent,
  auditScheduledEvent,
  auditWebhookEvent,
  createScheduledRunAuthorizer,
  createWebhookRunAuthorizer,
  emitTriggerDenial,
  LOCAL_SOURCE_IP,
} from "../../serve/trigger_audit.ts";
import { WebhookRejectionCoalescer } from "../../serve/webhook_audit_coalescer.ts";
import {
  FEDERATION_HUB_ROUTES,
  isFederationHubPath,
  routeFederationRequest,
} from "../../serve/federation/hub_routes.ts";
import { buildServeFederationHub } from "./serve_federation_hub.ts";
import { buildServeFederationMember } from "./serve_federation_member.ts";
import { buildServeHostedRepoReporter } from "./serve_hosted_repo_reporter.ts";
import {
  federationHubEnabled,
  federationMemberEnabled,
} from "../../serve/federation/federation_hub.ts";
import {
  serveTeamFacts,
  serveTeamMode,
} from "../../serve/federation/serve_team.ts";
import {
  buildWebhookRouteTable,
  createWebhookRouteApplier,
  type WebhookApplyContext,
  type WebhookRouteTableDeps,
} from "../../serve/webhook_reload.ts";
import {
  type AppliedSettingKey,
  overlayAppliedSettings,
  settingName,
  timedServiceReloadReasons,
} from "../../serve/serve_settings_reload.ts";
import { reloadsOnHangup } from "../../serve/reload_on_hangup.ts";
import {
  createServeSettingsReloader,
  type ReloadFollowUp,
} from "../../serve/serve_settings_reloader.ts";
import { timedServiceFollowUp } from "../../serve/timed_service_reload.ts";
import {
  alertRulesFrom,
  type AuditConfigChanges,
  auditPolicyFrom,
  diffAuditConfig,
  runningAuditConfig,
} from "../../serve/serve_audit_reload.ts";
import {
  emitServeConfigNotLanded,
  emitServeConfigReloaded,
} from "../../serve/serve_config_reload_audit.ts";
import {
  createGrantSettingsReload,
  type GrantReloadPrepared,
} from "../../serve/serve_grant_reload.ts";
import { summarizeServeReload } from "../../serve/serve_reload_summary.ts";
import {
  readProcessCommand,
  readProcessStartTime,
} from "../../infrastructure/process/process_kill.ts";
import {
  pidFileNamesAnotherServe,
  processExists,
  removePidFileIfOurs,
  writeServePidFiles,
} from "../../serve/serve_pid_file.ts";
import {
  checkWebhookRoutesDir,
  loadWebhookRouteFiles,
  shadowedRouteFileMessage,
  snapshotWebhookRoutesDir,
  WebhookRoutesDirPlacementError,
  webhookRouteSourceLabel,
} from "../../serve/webhook_route_files.ts";
import { emitWebhookRoutesApplied } from "../../serve/webhook_route_audit.ts";
import { WebhookRoutesPoller } from "../../serve/webhook_routes_poller.ts";
import { webhookSchemeKeepRefusal } from "../../serve/webhook_verifiers.ts";
import {
  cachedUnlessRejected,
  createTokenAdmissionChecker,
} from "../../serve/token_admission.ts";
import { hasOAuthAccessToken } from "../../serve/oauth_access_token_lookup.ts";
import { withoutVaultAccess } from "../../domain/vaults/run_vault_access.ts";
import { principalToString } from "../../domain/access/principal.ts";
import {
  type ControlAction,
  type ControlTelemetry,
  createControlTelemetry,
  setServeCollectivesSource,
} from "../../serve/telemetry.ts";
import { httpControlOutcome } from "../../serve/control_telemetry.ts";
import {
  beatOnIntegrationChange,
  withReportedIntegrations,
} from "../../serve/club_integration_report.ts";
import {
  LIFECYCLE_TIMER_PRINCIPAL,
  LIFECYCLE_TRIGGER_PRINCIPAL,
  SCHEDULER_PRINCIPAL,
  WEBHOOK_PRINCIPAL,
} from "../../domain/access/service_principal.ts";
import {
  collectClusterInstances,
  redactServeOptions,
} from "../../serve/handlers/admin_handlers.ts";
import {
  type AccessCaller,
  bindAuthenticatedConnection,
  cancelActor,
  cancelReasonFor,
  closeConnectionsForPrincipal,
  type ConnectionContext,
  DELEGATION_ENDED_REASON,
  emitRunCancelAudit,
  emitSystemAuditEvent,
  isCallerAuthorized,
  isRestrictedCommand,
  listTokenSessions,
  MAX_CANCEL_REASON_LENGTH,
  mintedSessionMemberships,
  mintedSessionPrincipals,
  NOT_ADMITTED_REASON,
  refuseIntegrationCaller,
  registerStreamSession,
  removeConnection,
  resolveConnectionCompression,
  sanitizeErrorForClient,
  setConnectionCompression,
  setConnectionSourceIp,
  terminateIntegrationSessions,
  terminateTokenSessions,
  updateCollectivesForPrincipal,
} from "../../serve/handlers/shared.ts";
import {
  DEFAULT_TOKEN_SESSION_REVALIDATION_MS,
  TokenSessionRevalidationService,
} from "../../serve/token_session_revalidation_service.ts";
import {
  DEFAULT_WORKER_TOKEN_REVALIDATION_MS,
  WorkerTokenRevalidationService,
} from "../../serve/worker_token_revalidation_service.ts";
import { subscribeTokenWriteNudges } from "../../serve/token_write_nudges.ts";
import {
  createDeviceAuthDeps,
  createExchangeTokenMinter,
  handleDeviceAuth,
} from "../../serve/device_auth_handler.ts";
import { createDeviceTokenRedemptions } from "../../serve/device_token_redemptions.ts";
import { handleSignInCodeRedeem } from "../../serve/sign_in_code_redeem_handler.ts";
import {
  dashboardSessionLimited,
  handleDashboardSession,
  keepDashboardSessionAlive,
  normalizeDashboardOrigin,
  resolveDashboardSessionForOrigin,
  resolveUpgradeDashboardSession,
} from "../../serve/dashboard_session_handler.ts";
import { DashboardSessionCookie } from "../../serve/dashboard_session_cookie.ts";
import { ControlPlaneDashboardSessionStore } from "../../serve/dashboard_session_store.ts";
import {
  traceHttpRequests,
  withHttpServerSpan,
} from "../../serve/http_request_span.ts";
import {
  OAUTH_RESOLVED_ADMINS_KEY,
  resolveOAuthClientCredentials,
} from "../../serve/oauth_registration.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  serverTokenModel,
  ServerTokenSchema,
} from "../../domain/models/access/server_token_model.ts";
import {
  authenticateDashboardSession,
  authenticateServerToken,
  createServerTokenAuthDeps,
  extractDashboardSessionId,
  extractWebSocketToken,
  readServerTokenRecord,
  setServerTokenRecordRefresh,
  setTokenRefusalNodeState,
  shouldInvalidateDashboardSession,
  tokenRefusedResponse,
} from "../../serve/token_auth.ts";
import {
  addUnknownUsernames,
  usernamesFromServerTokens,
  type UsernamesResolved,
} from "../../serve/known_usernames.ts";
import {
  checkIpBurst,
  checkPrincipalRate,
  failedAttemptKey,
  limitDashboardSessionGuesses,
  limitFailedAttempts,
  recordFailedAttempt,
} from "../../serve/rate_limiter.ts";
import {
  handleSignalHttpRequest,
  hasJsonContentType,
  matchSignalRoute,
} from "../../serve/signal_http.ts";
import {
  handleDatastoreRequest,
  leaseBaseOf,
} from "../../serve/datastore_api.ts";
import { matchDatastoreRoute } from "../../serve/datastore_routes.ts";
import { asTryLock, DatastoreLockLeases } from "../../serve/datastore_locks.ts";
import { setOwnLockGate } from "../../infrastructure/datastore_v3/own_lock_gate.ts";
import {
  ControlPlaneCommandLeaseTtlStore,
  ControlPlaneLeaseStore,
} from "../../infrastructure/datastore_v3/control_plane_lease_store.ts";
import { ControlPlaneQuarantineStore } from "../../infrastructure/datastore_v3/control_plane_quarantine_store.ts";
import { UploadLedger } from "../../infrastructure/datastore_v3/upload_ledger.ts";
import {
  parsePrincipal,
  type Principal,
} from "../../domain/access/principal.ts";
import {
  forgetParkedRun,
  handsOverRuns,
  listParkedRuns,
  parkedRunHandled,
  parkedRunsAreContinuable,
  parkerAsOwner,
  ServeHandover,
} from "../../serve/serve_handover.ts";
import { LeaderSteppingDown } from "../../serve/leader_stepping_down.ts";
import {
  leaderUnreadyReason,
  probeStorage,
  wireLeaderCommitHealth,
} from "../../serve/leader_commit_health.ts";
import {
  executeMethodRunWithLock,
  executeWorkflowWithLocks,
} from "../../serve/deps.ts";
import { DaemonTelemetryFlushService } from "../../serve/telemetry_flush.ts";
import { runDetached, withSpan } from "../../infrastructure/tracing/mod.ts";
import { getActiveTelemetryContext } from "../telemetry_integration.ts";
import { currentAuthGateSession } from "../auth_gate_session.ts";
import {
  createGatePassKeeper,
  GATE_PASS_KEEPER_INTERVAL_MS,
} from "../auth_gate.ts";
import { formatOrchestratorGatePass } from "../../domain/auth/nested_gate_pass.ts";
import { HttpTelemetrySender } from "../../infrastructure/telemetry/http_telemetry_sender.ts";
import { USER_AGENT } from "../load_identity.ts";
import { CapabilityService } from "../../serve/capability_service.ts";
import {
  DEFAULT_GRACE_WINDOW_MS,
  fleetMemberSuffix,
  WorkerGateway,
} from "../../serve/worker_gateway.ts";
import {
  bookkeepingGracePeriodMs,
  DEFAULT_WORKER_GC_GRACE_PERIOD_MS,
  DEFAULT_WORKER_GC_INITIAL_DELAY_MS,
  DEFAULT_WORKER_GC_INTERVAL_MS,
  WorkerGcService,
} from "../../serve/worker_gc_service.ts";
import { createWorkerPruneListing } from "../../serve/worker_prune_listing.ts";
import { serverTokenRecordRefreshOver } from "../../serve/token_record_refresh.ts";
import {
  createBookkeepingRecordQuery,
  createWorkerTokenNameQuery,
  reapEndedBookkeepingRecords,
  type VanishedRecordRow,
} from "../../serve/bookkeeping_gc.ts";
import { resolveAuditStoreRetentionDays } from "../../domain/audit/audit_service.ts";
import { RetentionPolicy } from "../../domain/retention/retention_policy.ts";
import { ServerTokenGcService } from "../../serve/server_token_gc_service.ts";
import {
  createServerTokenGcDeps,
  createServerTokenGcRepos,
} from "../../serve/server_token_gc_deps.ts";
import { dispatchFleetProbe } from "../../serve/fleet_probe_dispatch.ts";
import { DispatchService } from "../../serve/dispatch_service.ts";
import { DispatchRegistry } from "../../serve/dispatch_registry.ts";
import { BundleRegistry } from "../../serve/bundle_registry.ts";
import {
  DataPlane,
  DISPATCH_WRITES_SETTLE_TIMEOUT_MS,
  isDataPlaneRequest,
} from "../../serve/data_plane.ts";
import {
  setRemoteOnlyMode,
  setRemoteStepDispatcher,
} from "../../domain/remote/remote_dispatch.ts";
import { setWorkerPoolReader } from "../../domain/remote/worker_pool.ts";
import { ENROLLMENT_TOKEN_REDEEM_PURPOSE } from "../../domain/models/worker/enrollment_token_model.ts";
import { setEnrollmentTokenWriteOrdering } from "../../domain/models/worker/enrollment_token_write_ordering.ts";
import { createServeWorkerPoolReader } from "../../serve/worker_pool_reader.ts";
import { isDeniedEnvVar } from "../../domain/remote/environment_snapshot.ts";
import {
  enableServeOutput,
  getSwampLogger,
} from "../../infrastructure/logging/logger.ts";
import { ensureSupportedDatastoreFormat } from "../../infrastructure/persistence/datastore_format_guard.ts";
import {
  apiKeySourceName,
  CLUB_API_KEY_FILE_FLAG,
  resolveApiKey,
} from "../../infrastructure/persistence/api_key_source.ts";
import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import { createCurrentWorkspaceLookup } from "../../libswamp/workspace/current_workspace.ts";
import {
  createModelDeleteDeps,
  modelDelete,
} from "../../libswamp/models/delete.ts";
import { createWorkerModelRunDeps } from "../../libswamp/worker/run_deps.ts";
import type { DetachedNestedRunData } from "../../libswamp/workflows/nested_runs.ts";
import {
  type CascadedNestedRunData,
  nestedCascadeFields,
  type NestedCascadeResult,
} from "../../libswamp/workflows/nested_cascade.ts";
import { cascadeEndedRunAndPush } from "../../serve/nested_run_cascade.ts";
import { modelMethodRun } from "../../libswamp/models/run.ts";
import {
  normalizeFireTime,
  type ScheduledExecutionEvent,
  ScheduledExecutionService,
  type TriggerOverride,
} from "../../libswamp/workflows/scheduled_execution.ts";
import {
  ScheduledExecutionLifecycle,
  type SchedulerBuildOptions,
} from "../../serve/scheduled_execution_lifecycle.ts";
import {
  workerPrune,
  type WorkerPruneDeps,
  type WorkerPruneResult,
} from "../../libswamp/worker/prune.ts";
import {
  WORKER_MODEL_TYPE,
  WORKER_STATE_DATA_NAME,
} from "../../domain/models/worker/worker_model.ts";
import {
  isSensitiveHeader,
  parseWebhookFlag,
  readBodyWithLimit,
  resolveExtensionWebhookEndpoints,
  type WebhookEndpoint,
  WebhookService,
} from "../../serve/webhook.ts";
import {
  hasCoLocatedTokenKey,
  TOKEN_SECRETS_VAULT_NAME,
} from "../../domain/vaults/control_plane_vault_provider.ts";
import {
  type AuditConfig,
  loadServeConfig,
  type MergedServeOptions,
  mergeServeOptions,
  parseAuditConfig,
  parseExplicitFlags,
  parseTokenSecretsKeyConfig,
  resolveServePath,
  resolveServeTlsPaths,
  SERVE_CONFIG_PATH,
} from "../../serve/serve_config.ts";
import { createWebhookConfigParser } from "../../serve/webhook_config_parser.ts";
import {
  OAUTH_CLIENT_SECRET_FILE_FLAG,
  resolveOAuthClientSecret,
} from "../../serve/oauth_client_secret_source.ts";
import {
  type ActorIdentity,
  AuditChainState,
  AuditEmitter,
  type AuditSink,
  type AuditStore,
  AuditWal,
} from "../../domain/serve_audit/mod.ts";
import { recoverChainHead } from "../../serve/audit_chain_recovery.ts";
import { StoreSink } from "../../serve/audit_sinks/store_sink.ts";
import { WalSink } from "../../serve/audit_sinks/wal_sink.ts";
import { WebSocketSink } from "../../serve/audit_sinks/websocket_sink.ts";
import { buildExternalAuditSinks } from "../../serve/audit_sinks/external_sinks.ts";
import {
  AlertRuleEngine,
  AuditSinkHotReloader,
  generateHmacKeyBytes,
  type HmacContext,
  HmacKeyRegistry,
  type HmacKeyVersion,
  importHmacKey,
} from "../../domain/serve_audit/mod.ts";
import { RemoteAuditStore } from "../../infrastructure/persistence/remote_audit_store.ts";
import { resolveDatastoreExpressions } from "../datastore_expression_resolver.ts";
import { registerShutdownHandler } from "../../infrastructure/process/shutdown_handlers.ts";
import { setProcessGroupIsolation } from "../../infrastructure/process/process_group_policy.ts";
import { setProcessArgumentParsePolicy } from "../../domain/untrusted_parse.ts";
import { warnIfRunningAsInit } from "../../infrastructure/process/init_process.ts";
import {
  cleanupGraceWithin,
  runShutdownDrain,
  SHUTDOWN_ABORT_GRACE_MS,
} from "../../serve/shutdown_drain.ts";
import {
  interruptShutdownRuns,
  SHUTDOWN_PUSH_TIMEOUT_MS,
  stopHeartbeatAtShutdown,
} from "../../serve/shutdown_interrupt.ts";
import { ShutdownDeadline } from "../../serve/shutdown_deadline.ts";
import {
  runShutdownStep,
  ShutdownStages,
} from "../../serve/shutdown_stages.ts";
import { ServeShutdownRun } from "../../serve/serve_shutdown_run.ts";
import { stdinShutdownTrigger } from "../../serve/stdin_close_trigger.ts";
import { formatListeningLine } from "../../serve/listening_line.ts";
import { createMcpRoute } from "../../serve/mcp/mcp_route.ts";
import { createMcpOAuthRoute } from "../../serve/mcp/oauth/oauth_route.ts";
import { McpOAuthClientPolicy } from "../../domain/access/mcp_oauth_client_policy.ts";
import { IntegrationStore } from "../../serve/integration_store.ts";
import {
  mcpOAuthClientWarnings,
  mcpSettingRefusal,
} from "../../serve/mcp/mcp_setting.ts";
import { splitWorkspaceAddress } from "../../domain/workspace/workspace_address.ts";
import { ServeRunWriteFence } from "../../serve/run_write_fence.ts";
import {
  clearCommittedAtBoot,
  markedRunsStillRunning,
  pushSettledAtBoot,
  readUnpushedInterrupts,
  UNPUSHED_INTERRUPTS_FILE,
  type UnpushedInterrupts,
} from "../../serve/unpushed_interrupts.ts";
import {
  pushBoundOf,
  pushNamespace,
  pushNamespaceCounted,
} from "../../infrastructure/persistence/push_paths.ts";
import { runBoundedSync } from "../../infrastructure/persistence/datastore_sync_coordinator.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { createDefinitionId } from "../../domain/definitions/definition.ts";
import { ActiveRunRegistry } from "../../serve/active_run_registry.ts";
import {
  readinessRefusal,
  refusedUnauthorizable,
  replayAwareGate,
  ServeAdmission,
} from "../../serve/serve_admission.ts";
import { FollowerHold } from "../../serve/follower_hold.ts";
import { checkReusePortListen } from "../../infrastructure/runtime/reuse_port_check.ts";
import {
  type PendingOwnerAlive,
  pendingOwnerLiveness,
  PendingReplaySweep,
  withStoreDeadline,
} from "../../serve/pending_run_owner.ts";
import {
  instanceHeartbeatAlive,
  LeftRunSweep,
  settleLeftWorkflowRun,
  settleMethodRunsLeftAtBoot,
} from "../../serve/left_run_sweep.ts";
import type { PendingRunOwner } from "../../infrastructure/persistence/run_tracker_store.ts";
import type { OrchestratorOwner } from "../../domain/models/worker/orchestrator_owner.ts";
import { RunMetricsTracker } from "../../serve/run_metrics_tracker.ts";
import {
  recordScheduledRunOutcome,
  recordWebhookRunOutcome,
  type TriggerRunMetricsDeps,
} from "../../serve/trigger_run_metrics.ts";
import { ComponentHealthChecker } from "../../serve/component_health_checker.ts";
import { HealthCollector } from "../../serve/health_collector.ts";
import {
  WORKER_PROBE_PATH,
  workerReadinessProbe,
} from "../../serve/worker_readiness.ts";
import { createRetentionHealthProvider } from "../../serve/retention_health.ts";
import { createHealthStreamResponse } from "../../serve/health_stream.ts";
import {
  cachedHealthResourceResolver,
  createHealthResourceResolver,
  healthSnapshotFor,
  readHealthFor,
} from "../../serve/health_snapshot_view.ts";
import {
  type AdminAuthDeps,
  authenticateAdmin,
  authenticateDashboardSessionToken,
  authenticateToken,
  checkDashboardSessionIpBurst,
  createReadAuthorizer,
} from "../../serve/admin_auth.ts";
import {
  deleteActiveRun,
  writeActiveRun,
} from "../../serve/active_run_tracker.ts";
import {
  type ExecutionType,
  RunCancelRegistry,
} from "../../serve/run_cancel_registry.ts";
import { vaultTypeRegistry } from "../../domain/vaults/vault_type_registry.ts";
import { reportRegistry } from "../../domain/reports/report_registry.ts";
import { datastoreTypeRegistry } from "../../domain/datastore/datastore_type_registry.ts";
import { webhookTypeRegistry } from "../../domain/webhooks/webhook_type_registry.ts";
import { auditSinkTypeRegistry } from "../../domain/serve_audit/audit_sink_type_registry.ts";
import { eventSourceTypeRegistry } from "../../domain/event_sources/event_source_type_registry.ts";
import {
  resolveAuditSinkType,
  resolveWebhookType,
} from "../../domain/extensions/extension_auto_resolver.ts";
import { getAutoResolver } from "../../domain/extensions/auto_resolver_context.ts";
import {
  createExtensionDiscoverer,
  isReloading,
  loadTrustedCollectives,
  performServeReload,
  reloadAfterExtensionChange,
  seedPulledTypeSnapshot,
  type ServeReloadOptions,
  serveReloadStatus,
  withExtensionMutation,
} from "../../serve/extension_reload.ts";
import { refreshLocalModelsForRun } from "../../serve/local_model_refresh.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import {
  lookupKeyCollective,
  registerInstance,
  type RegisterInstanceRequest,
  resolveUsername,
  sendInstanceHeartbeat,
} from "../../serve/oauth_client.ts";
import {
  type ClubRegistration,
  setUpClubRegistration,
} from "../../serve/club_registration.ts";
import {
  adminSubjectsOf,
  allowedUsersPartialReason,
  type AllowedUsersReloadPlan,
  planAllowedUsersReload,
  readStoredNameMap,
} from "../../serve/serve_access_list_reload.ts";
import {
  ClubHeartbeatService,
  DEFAULT_CLUB_HEARTBEAT_INTERVAL_MS,
} from "../../serve/club_heartbeat_service.ts";
import {
  MCP_PATH,
  SERVE_ACTION_PATH,
  SERVE_REQUEST_PATH,
} from "../../serve/protocol.ts";
import { handleHttpActionRequest } from "../../serve/http_action_route.ts";
import { handleHttpRequest } from "../../serve/http_request_route.ts";
import {
  type PolicyReloadMode,
  PolicySnapshotLoader,
} from "../../domain/access/policy_snapshot_loader.ts";
import { GrantsDirectoryPoller } from "../../domain/access/grants_directory_poller.ts";
import {
  materializeAdmins,
  migrateGrantDefinitions,
} from "../../domain/access/admin_materializer.ts";
import {
  collectErrors,
  type GrantFileError,
} from "../../domain/access/grant_file.ts";
import {
  readServeGrantFiles,
  repoGrantFileName,
  serveGrantFileUsernames,
} from "../../domain/access/grant_file_loader.ts";
import {
  type GrantUsernameResolver,
  type ParsedGrantSource,
  resolveGrantFileUsernames,
  unresolvableUsernames,
  usernameSubjectsNeedOAuthMessage,
} from "../../domain/access/grant_username_resolution.ts";
import {
  readConditionFindings,
  readConditionTypeLiterals,
  validateGrantCondition,
} from "../../infrastructure/cel/grant_condition_environment.ts";
import { reconcileAllFileGrants } from "../../domain/access/grant_file_reconciler.ts";
import { GRANTS_FILE_SOURCE_NAME } from "../../domain/access/grant_source.ts";
import {
  createGrantWriteCommit,
  createGrantWriteTracking,
} from "../../serve/grant_write_tracking.ts";
import {
  applyGrantConfigAtLead as applyGrantConfigAtLeadSteps,
  applyGrantConfigThenBuildPolicy,
  GrantConfigPublish,
} from "../../serve/grant_config_publish.ts";
import {
  commitsThroughCommitLog,
  runInRootUnitOfWork,
  whenRunCommits,
} from "../../infrastructure/persistence/repo_unit_of_work.ts";
import { withServerTokenLock } from "../../infrastructure/persistence/server_token_lock.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { DefinitionIdIndex } from "../../infrastructure/persistence/definition_id_index.ts";
import { GRANT_MODEL_TYPE } from "../../domain/models/access/grant_model.ts";
import { GROUP_MODEL_TYPE } from "../../domain/models/access/group_model.ts";
import { cleanupEmptyParentDirs } from "../../infrastructure/persistence/directory_cleanup.ts";
import { basename, join, resolve } from "@std/path";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import {
  DEFAULT_STALE_TTL_MS,
  localOwnerLiveness,
  RunTrackerStore,
} from "../../infrastructure/persistence/run_tracker_store.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
  swampPath,
} from "../../infrastructure/persistence/paths.ts";
import { hostWorkspaceStore } from "../../serve/host/workspace_registration.ts";
import { DefaultDatastorePathResolver } from "../../infrastructure/persistence/default_datastore_path_resolver.ts";
import {
  checkTokenHealth,
  cleanupExpiredClaims,
  hydrateLocalCache,
  reconcileRemoteInterruptedRuns,
  replayPendingRuns,
  sweepStaleRecords,
  sweepTokenConsistency,
  teamModeRunLiveness,
  webhookReplayTargets,
} from "../../serve/boot_reconciliation.ts";
import {
  type AccessDataPoller,
  createAccessDataPoller,
  DELEGATION_DATA_SUBDIRS,
  INTEGRATION_DATA_SUBDIRS,
  typeScopedCatalogRefresh,
} from "../../serve/access_data_poller.ts";
import { ConfigPoller } from "../../serve/config_poller.ts";
import { createManagedConfigExtensionReloader } from "../../serve/managed_config_extension_reloader.ts";
import { computeFileContentHashIfExists } from "../../domain/extensions/extension_package_cache.ts";
import { RuntimeDataPoller } from "../../serve/runtime_data_poller.ts";
import { createSyncGate } from "../../serve/sync_gate.ts";
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  InstanceHeartbeatService,
  STOPPED_HEARTBEAT_WRITE_TIMEOUT_MS,
} from "../../serve/instance_heartbeat.ts";
import {
  FOLLOW_HUNG_AFTER_MS,
  ServeLeadership,
  withLeadStepSpan,
} from "../../serve/serve_leadership.ts";
import { FileSystemControlPlaneStore } from "../../infrastructure/persistence/fs_control_plane_store.ts";
import { ControlPlaneSchedulePauseRepository } from "../../infrastructure/persistence/control_plane_schedule_pause_repository.ts";
import { ControlPlaneScheduleStateRepository } from "../../infrastructure/persistence/control_plane_schedule_state_repository.ts";
import {
  firstRecordedSlot,
  SCHEDULED_FOR_TAG,
} from "../../domain/workflows/schedule_catch_up.ts";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import { installUnhandledRejectionGuard } from "../../serve/unhandled_rejection_guard.ts";
import {
  isProcessGone,
  processHostIdentity,
  raiseOpenFileLimitAtStart,
} from "../../infrastructure/runtime/process.ts";
import {
  reapOrphanedWorkflowRuns,
  runRecordFinder,
  settleInterruptedWorkflowRows,
  settleMethodRunRows,
} from "../../domain/workflows/orphaned_run_reaper.ts";
import { requireAuthenticated, requireScope } from "../auth_context.ts";
import {
  isCustomDatastoreConfig,
  resolveLockTimeoutMs,
} from "../../domain/datastore/datastore_config.ts";
import { ContinuedScheduledRuns } from "../../serve/continued_scheduled_runs.ts";
import {
  CancelIntentRecorder,
  serveHolder,
} from "../../domain/workflows/continuation_claim.ts";
import { isAtomicControlPlaneStore } from "../../infrastructure/persistence/control_plane_signal_wait_store.ts";
import {
  ContinuationSweepService,
  type ContinuationSweepStart,
  decideContinuationSweepStart,
  heldSignalSweeper,
  sweepContinuations,
} from "../../serve/continuation_sweep_service.ts";
import { signalStartSweeper } from "../../serve/signal_start.ts";
import { auditTakenSignals } from "../../serve/signal_delivery.ts";
import { FilesystemDatastoreVerifier } from "../../infrastructure/persistence/filesystem_datastore_verifier.ts";
import { YamlVaultConfigRepository } from "../../infrastructure/persistence/yaml_vault_config_repository.ts";
import {
  classifyDatastore,
  classifyVaults,
  resolveDeploymentMode,
  type VaultClassification,
} from "../../domain/serve/deployment_mode.ts";
import { validateEndEntityCert } from "../../infrastructure/runtime/tls_cert_validation.ts";
import {
  compactRetentionQuietly,
  confirmV3Replicated,
  enableV3ServeTeamMode,
  ensureV3BaseFilesOwnerIndexAt,
  holdV3Writer,
  keepV3WriterMarkers,
  onV3CommitOutcome,
  openV3DatastoreAt,
  peekV3DatastoreOwner,
  refreshV3FollowerCopy,
  startV3ReplicationUpkeep,
  v3CommitFeedSource,
  v3CommitMark,
  v3CopyDirAt,
  type V3DatastoreConfig,
  v3DatastoreConfigOf,
  v3DatastoreFor,
  v3FollowerCopyTrails,
  V3MaintenanceTimer,
  v3ReadModelStanding,
  v3ReplicatesAt,
  v3ServeControlPlaneAt,
} from "../../infrastructure/datastore_v3/v3_repo_context.ts";
import {
  holdsCurrentV3WriterLease,
  onV3LeaseLost,
  stopV3WriterRenewal,
  v3WriterFence,
  v3WriterLeaseConfirmed,
  v3WriterLeaseExpiresAt,
  v3WriterLeaseHolder,
} from "../../infrastructure/datastore_v3/v3_writer_lock.ts";
import { importCheckoutControlPlane } from "../../infrastructure/persistence/checkout_control_plane_import.ts";
import {
  importRootControlPlane,
  readRootControlPlane,
  ROOT_IMPORT_SENTINEL,
  type RootControlPlaneRead,
} from "../../infrastructure/persistence/root_control_plane_import.ts";
import { openRootControlPlaneStore } from "../root_control_plane_store.ts";
import { v3EvaluationTrust } from "../../infrastructure/datastore_v3/trusted_evaluations.ts";
import { pushChangedToRemote } from "../../serve/handlers/shared.ts";
import {
  DEFAULT_RETENTION_GC_INITIAL_DELAY_MS,
  DEFAULT_RETENTION_GC_INTERVAL_MS,
  RetentionGcService,
} from "../../serve/retention_gc_service.ts";
import { runRepoRetention } from "../../libswamp/retention/run.ts";
import { loadRunRetentionOverrides } from "../../libswamp/retention/run_overrides.ts";
import type { DeclaredLimitScan } from "../../domain/data/data_lifecycle_service.ts";
import { serveAutoDefinitionRetentionSources } from "../../serve/deps.ts";
import { withSharedSyncGate, withSyncGate } from "../../serve/sync_gate.ts";
import { serveRetentionBatch } from "../../serve/retention_batch.ts";
import { GcMutex } from "../../serve/gc_mutex.ts";
import { takeRetentionCandidate } from "../retention_candidate.ts";
import {
  ownV3SidecarsFromThisProcess,
  setV3ClosingDeadline,
} from "../../infrastructure/datastore_v3/litestream/v3_replication.ts";
import { followerHttpForward } from "../../serve/follower_requests.ts";
import {
  dataPlaneOnFollower,
  forwardDeviceTokenPoll,
  forwardedDashboardOrigin,
  refuseExchangeOnFollower,
} from "../../serve/follower_http_routes.ts";
import { LeaderLink } from "../../serve/leader_link.ts";
import {
  FollowerFeed,
  followerUnreadyReason,
} from "../../serve/follower_feed.ts";
import {
  awaitFirstFollowerCatchUp,
  hostedFollowerGivesUp,
} from "../../serve/follower_ready.ts";
import type { DeviceGrantOptions } from "../../serve/device_grant.ts";
import type { ServeCommitEffects } from "../../serve/serve_commit_effects.ts";
import { wireFollowerPolicy } from "../../serve/follower_policy_wiring.ts";
import {
  applyV3LeaderChanges,
  v3FollowerCopyCursor,
  v3FollowerWalBytes,
} from "../../infrastructure/datastore_v3/serve_feed.ts";
import {
  forwardCredentialOf,
  rememberForwardCredential,
} from "../../serve/follower_forwarder.ts";
import {
  isPeerToken,
  markPeerSocket,
  requestClientAddress,
  TEAM_PEER_HEADER,
  TeamPeerKey,
  withoutTeamPeerHeader,
} from "../../serve/peer_auth.ts";
import {
  advertiseAddressInCleartext,
  followerCleartextRefusal,
  hostedFollowRefusal,
  serializeServeLeader,
  SERVE_LEADER_KEY,
  type ServeLeader,
  unreachableServeLeader,
} from "../../domain/datastore_v3/serve_leader.ts";
import {
  SERVE_WRITER_LEASE_TTL_MS,
  V3_WRITER_BUSY_CODE,
} from "../../domain/datastore_v3/writer_lease.ts";
import { coLocatedTokenKeyWarningFor } from "../../serve/token_key_exposure.ts";
import { reapWebhookDeliveryClaims } from "../../serve/webhook_delivery_claims.ts";
import {
  ADDRESS_DESCRIPTION,
  ADVERTISE_ADDRESS_DESCRIPTION,
  ALLOW_CLEARTEXT_ADVERTISE_DESCRIPTION,
  CLUB_API_KEY_FILE_DESCRIPTION,
  DISPATCH_ENV_ALLOW_HELP,
  OAUTH_CLIENT_SECRET_FILE_DESCRIPTION,
  RESERVED_WORKER_LABELS_HELP,
  SERVE_CA_CERT_DESCRIPTION,
  SERVE_DESCRIPTION,
} from "./serve_options.ts";
import {
  RECONCILIATION_JITTER_MS,
  resolveServeStartupSettings,
  type ServeStartupSettings,
  webhookRouteExtensionDirs,
} from "./serve_startup_settings.ts";
import {
  checkConfigCommand,
  formatGrantFileErrorLines,
} from "./serve_check_config.ts";
import { reloadCommand } from "./serve_reload.ts";
import { daemonCommand } from "./serve_daemon.ts";
import { configuredEventSources } from "../../serve/event_sources/event_source_config.ts";
import {
  createServeEventSources,
  eventSourceHealth,
} from "../../serve/event_sources/event_source_wiring.ts";
import { SourcePlacements } from "../../serve/event_sources/source_placements.ts";
import { SourceRuns } from "../../serve/source_runs.ts";
import { writeServeJsonLine } from "./serve_json_line.ts";
export { checkOAuthClientSecret } from "./serve_check_config.ts";
export {
  assertOffLoopbackSecurity,
  buildServeDaemonEnv,
  collectServeExtraArgs,
  parseContinuationSweepInterval,
  parseDashboardIdleTimeout,
  parseDatastorePollInterval,
  parseMaxSignalWaitTimeout,
  parseShutdownDrainTimeout,
  parseShutdownListenerGrace,
  parseTokenGcSettings,
  parseWebhookRoutesPoll,
  resolveServeStartupSettings,
  validateServeDaemonArgs,
} from "./serve_startup_settings.ts";

// a forward the leader took finishes relaying within this, never past the deadline
const LEADER_LINK_DRAIN_MS = 5_000;

const PENDING_INTERRUPTED_MAX = 10_000;

/** what a reload's prepare phase settled before anything changed */
interface ReloadPrepared extends GrantReloadPrepared {
  allowedUsers?: AllowedUsersReloadPlan;
  nameMapUnread?: boolean;
  audit?: {
    readonly changes: AuditConfigChanges;
    readonly config: AuditConfig | null;
  };
}

/** boot waits for this push before serving, so it is bounded. */
const SETTLED_RUN_PUSH_TIMEOUT_MS = 30_000;

/**
 * the most serve's shutdown waits for a v3 sidecar probe or replacement in
 * flight, within what its deadline has left.
 */
const V3_UPKEEP_STOP_BOUND_MS = 5_000;

const RUN_RECORD_REFRESH_TIMEOUT_MS = 10_000;

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/**
 * outside any ambient run store, whose vault scope, locks or leases Deno could
 * leave a handler in; inside the kept stores serve was built in (its
 * ProcessRuntime), which Deno.serve never carries into a handler
 */
export function unscopedHttpHandler<A extends Deno.Addr>(
  handler: Deno.ServeHandler<A>,
): Deno.ServeHandler<A> {
  const kept = captureKeptStores();
  return (req, info) =>
    runOutsideAmbientContext(() => handler(req, info), kept);
}

const logger = getSwampLogger(["serve"]);

export const CANCEL_GRACE_MS = RUN_CANCEL_GRACE_MS;

export type CancelStatus =
  | "cancelled"
  | "cancellation_requested"
  | "not_found"
  | "conflict";

export interface CancelResult {
  status: CancelStatus;
  executionType: ExecutionType;
  executionId: string;
  message?: string;
  detachedNestedRuns?: DetachedNestedRunData[];
  cancelledNestedRuns?: CascadedNestedRunData[];
  stopRequestedNestedRuns?: CascadedNestedRunData[];
}

export interface CancelDeps {
  cancelRegistry: RunCancelRegistry;
  activeRunRegistry?: ActiveRunRegistry;
  scheduledCancelByRunId?: (id: string) => boolean;
  webhookCancelByRunId?: (id: string) => boolean;
  reason?: string;
  cancelSuspended?: (id: string) => Promise<SuspendedRunCancelResult>;
  cascadeEnded?: (id: string) => Promise<Partial<NestedCascadeResult>>;
  /** a resume can register the run after the caller was decided on its record */
  mayAbortActive?: () => Promise<boolean>;
}

export interface CancelAuthorizationRequest {
  principal: Principal;
  loginIdentity?: ActorIdentity;
  client?: string;
  delegation?: string;
  collectives: readonly string[];
  groups: readonly string[];
  sourceIp: string;
  execution?: { type: ExecutionType; id: string };
}

/** admin reaches every run; run is decided per run, on the leader */
export type CancelAuthority = "admin" | "run";

export function authorizeCancelRequest(
  ctx: Pick<
    ConnectionContext,
    "auditEmitter" | "instanceId" | "resolvedUserNames"
  >,
  policySnapshotLoader:
    | Pick<PolicySnapshotLoader, "decisionService">
    | undefined,
  request: CancelAuthorizationRequest,
): { refusal: Response } | { authority: CancelAuthority } {
  const auditRefusal = (detail: string) =>
    emitRunCancelAudit(ctx, {
      action: request.execution ? "cancel" : "cancel.all",
      resourceKind: request.execution?.type === "method-run"
        ? "model"
        : request.execution
        ? "workflow"
        : "execution",
      resourceName: request.execution?.id ?? "*",
      principal: request.principal,
      loginIdentity: request.loginIdentity,
      client: request.client,
      sourceIp: request.sourceIp,
      requestId: crypto.randomUUID(),
      outcome: "denied",
      detail,
    });
  if (!policySnapshotLoader) {
    auditRefusal("access_not_configured");
    return {
      refusal: Response.json({
        status: "error",
        message:
          "Authorization enforcement is enabled but no policy snapshot is available",
      }, { status: 403 }),
    };
  }
  const decision = policySnapshotLoader.decisionService.decide(
    {
      principal: request.principal,
      collectives: [...request.collectives],
      groups: [...request.groups],
      client: request.client,
      delegation: request.delegation,
      agent: undefined,
    },
    "admin",
    { kind: "access", name: "*", fields: {} },
  );
  if (decision?.effect === "allow") return { authority: "admin" };
  if (request.execution?.type === "workflow-run") return { authority: "run" };
  auditRefusal("admin required");
  return {
    refusal: Response.json({
      status: "error",
      message: "Access denied: cancel requires admin permission",
    }, { status: 403 }),
  };
}

export interface RunCancelRequest {
  req: Request;
  executionType: ExecutionType;
  executionId: string;
  authority: CancelAuthority;
  caller: AccessCaller;
}

/** the leader's answer to a per-run cancel; a follower forwards before this */
export async function respondToRunCancel(
  ctx: ConnectionContext,
  { req, executionType, executionId, authority, caller }: RunCancelRequest,
  { cancelRegistry, activeRunRegistry }: Pick<CancelDeps, "cancelRegistry"> & {
    activeRunRegistry?: ActiveRunRegistry;
  },
): Promise<Response> {
  const requested = await readCancelRequestReason(req);
  if (!requested.ok) {
    return Response.json({
      status: "error",
      message: requested.message,
    }, { status: requested.status });
  }
  const principal = caller.principal;
  const reason = cancelReasonFor(cancelActor(principal, ctx), requested.reason);
  const audit = {
    action: "cancel",
    resourceKind: executionType === "method-run" ? "model" : "workflow",
    resourceName: executionId,
    principal,
    loginIdentity: caller.loginIdentity,
    client: caller.client,
    sourceIp: caller.sourceIp,
    requestId: crypto.randomUUID(),
  };
  const notFound = () =>
    Response.json({
      status: "not_found",
      message: cancelNotFoundMessage(executionType, executionId),
    }, { status: 404 });

  // the gates every WebSocket request passes; bulk and an admin's cancel on
  // these routes do not pass them
  if (authority === "run") {
    if (
      ctx.auditEmitter && ctx.auditFailOpen === false &&
      (ctx.auditWal?.isFull === true ||
        ctx.auditWal?.hasDroppedEvents === true ||
        ctx.auditEmitter.durableStalled)
    ) {
      return Response.json({
        status: "error",
        message:
          "Request rejected: audit subsystem cannot durably record events (fail-secure mode)",
      }, { status: 503 });
    }
    if (
      isRestrictedCommand(
        WORKFLOW_CANCEL_COMMAND,
        ctx.authConfig.restrictedCommands,
      ) &&
      !isCallerAuthorized(
        caller,
        audit.requestId,
        "admin",
        { kind: "access", name: WORKFLOW_CANCEL_COMMAND, fields: {} },
        ctx,
      )
    ) {
      emitRunCancelAudit(ctx, {
        ...audit,
        outcome: "denied",
        detail: "admin required",
      });
      return Response.json({
        status: "error",
        message:
          `Access denied: ${WORKFLOW_CANCEL_COMMAND} is restricted to admins on this server`,
      }, { status: 403 });
    }
    // refused and absent answer alike, so a caller cannot probe which runs exist
    let decision: RunCancelDecision;
    try {
      decision = await decideRunCancel(
        ctx,
        caller,
        executionId,
        audit.requestId,
      );
    } catch (error) {
      emitRunCancelAudit(ctx, {
        ...audit,
        outcome: "failure",
        detail: error instanceof Error ? error.message : String(error),
      });
      return notFound();
    }
    if (decision !== "allowed") {
      emitRunCancelAudit(
        ctx,
        decision === "refused"
          ? { ...audit, outcome: "denied", detail: "run required" }
          : {
            ...audit,
            outcome: "failure",
            detail: cancelNotFoundMessage(executionType, executionId),
          },
      );
      return notFound();
    }
  }

  const mayCancelStored = async (workflow: CancelTargetWorkflow) => {
    if (authority === "admin") return true;
    const resource = await runCancelResource(
      ctx.repoContext.workflowRepo,
      workflow,
    );
    return resource !== undefined &&
      isCallerAuthorized(caller, audit.requestId, "run", resource, ctx);
  };
  const schedulers = [
    ...(ctx.scheduledExecution ? [ctx.scheduledExecution] : []),
    ...(ctx.retiringScheduled?.() ?? []),
  ];
  const webhooks = ctx.webhookRuns;
  let result: CancelResult;
  try {
    result = await cancelExecution(
      executionType,
      executionId,
      {
        cancelRegistry,
        activeRunRegistry,
        reason,
        scheduledCancelByRunId: schedulers.length > 0
          ? (id) => schedulers.some((s) => s.cancelByRunId(id, reason))
          : undefined,
        webhookCancelByRunId: webhooks
          ? (id) => webhooks.cancelByRunId(id, reason)
          : undefined,
        cancelSuspended: (id) =>
          cancelSuspendedRunAndPush(
            ctx,
            { runId: id, reason },
            mayCancelStored,
          ),
        cascadeEnded: (id) => cascadeEndedRunAndPush(ctx, id, reason),
        ...(authority === "run"
          ? {
            mayAbortActive: async () =>
              await decideRunCancel(
                ctx,
                caller,
                executionId,
                audit.requestId,
              ) === "allowed",
          }
          : {}),
      },
    );
  } catch (error) {
    emitRunCancelAudit(ctx, {
      ...audit,
      outcome: "failure",
      detail: error instanceof Error ? error.message : String(error),
    });
    return Response.json({
      status: "error",
      message: sanitizeErrorForClient(error),
    }, { status: 500 });
  }
  const succeeded = result.status === "cancelled" ||
    result.status === "cancellation_requested";
  emitRunCancelAudit(ctx, {
    ...audit,
    outcome: succeeded ? "success" : "failure",
    detail: succeeded ? result.status : result.message,
  });
  if (result.status === "not_found") return notFound();
  if (result.status === "conflict") {
    return Response.json({
      status: result.status,
      message: result.message,
    }, { status: 409 });
  }
  if (authority === "admin") {
    return Response.json(cancelSuccessBody(result, reason));
  }
  const {
    cancelledNestedRuns: _cancelled,
    stopRequestedNestedRuns: _stopping,
    detachedNestedRuns: _detached,
    ...rest
  } = result;
  return Response.json(cancelSuccessBody({
    ...rest,
    ...await readableNestedCascade(
      result,
      callerNestedRunReadDecider(ctx, caller),
    ),
  }, reason));
}

function cancelNotFoundMessage(
  executionType: ExecutionType,
  executionId: string,
): string {
  return `No cancellable ${executionType} with id ${executionId}`;
}

export async function cancelExecution(
  executionType: ExecutionType,
  executionId: string,
  deps: CancelDeps,
  graceMs: number = CANCEL_GRACE_MS,
): Promise<CancelResult> {
  let found = deps.cancelRegistry.cancel(
    executionType,
    executionId,
    deps.reason,
  );
  // Whether the abort went to a run in the active-run registry, which may
  // leave it suspended rather than cancelled.
  let abortedActive = false;
  if (!found && deps.activeRunRegistry) {
    found = deps.activeRunRegistry.cancel(executionId, deps.reason);
    abortedActive = found;
  }
  // Scheduled and webhook runs are aborted without waiting for them to end.
  let foundViaTriggerRun = false;
  if (
    !found && executionType === "workflow-run" && deps.scheduledCancelByRunId
  ) {
    found = deps.scheduledCancelByRunId(executionId);
    foundViaTriggerRun = found;
  }
  if (
    !found && executionType === "workflow-run" && deps.webhookCancelByRunId
  ) {
    found = deps.webhookCancelByRunId(executionId);
    foundViaTriggerRun = found;
  }
  if (
    !found && executionType === "workflow-run" && deps.cancelSuspended
  ) {
    const suspended = await deps.cancelSuspended(executionId);
    switch (suspended.status) {
      case "cancelled":
        return {
          status: "cancelled",
          executionType,
          executionId,
          ...nestedCascadeFields(nestedOf(suspended)),
        };
      case "active":
        // A resume registered the run after the registry miss above.
        if (deps.mayAbortActive && !(await deps.mayAbortActive())) break;
        found = deps.activeRunRegistry?.cancel(executionId, deps.reason) ??
          false;
        abortedActive = found;
        break;
      case "busy":
      case "not_suspended":
        return {
          status: "conflict",
          executionType,
          executionId,
          message: suspended.message,
        };
      case "not_found":
        break;
    }
  }
  if (!found) {
    return {
      status: "not_found",
      executionType,
      executionId,
      message: cancelNotFoundMessage(executionType, executionId),
    };
  }
  const activeRun = deps.activeRunRegistry?.get(executionId);
  if (activeRun || abortedActive) {
    if (activeRun) {
      await Promise.race([
        activeRun.completion,
        new Promise<void>((r) => setTimeout(r, graceMs)),
      ]);
    }
    const confirmed = deps.activeRunRegistry?.get(executionId) === undefined;
    if (!confirmed) {
      return { status: "cancellation_requested", executionType, executionId };
    }
    // A resume can save the run suspended at its next gate just before the
    // abort lands, and still be registered until its final push. Then the
    // abort stopped nothing: cancel the persisted run.
    if (executionType === "workflow-run" && deps.cancelSuspended) {
      const left = await deps.cancelSuspended(executionId);
      if (left.status === "busy") {
        return {
          status: "conflict",
          executionType,
          executionId,
          message: left.message,
        };
      }
      if (left.status === "active") {
        if (deps.mayAbortActive && !(await deps.mayAbortActive())) {
          return {
            status: "not_found",
            executionType,
            executionId,
            message: cancelNotFoundMessage(executionType, executionId),
          };
        }
        deps.activeRunRegistry?.cancel(executionId, deps.reason);
        return { status: "cancellation_requested", executionType, executionId };
      }
      // The persisted cancel cascades; a run the abort ended settled itself
      // and left the nested runs it waited on.
      const nested = left.status === "cancelled"
        ? nestedCascadeFields(nestedOf(left))
        : await deps.cascadeEnded?.(executionId) ?? {};
      return { status: "cancelled", executionType, executionId, ...nested };
    }
    return { status: "cancelled", executionType, executionId };
  }
  if (foundViaTriggerRun) {
    return { status: "cancellation_requested", executionType, executionId };
  }
  return { status: "cancelled", executionType, executionId };
}

export interface CancelAllDeps {
  cancelRegistry: RunCancelRegistry;
  activeRunRegistry?: ActiveRunRegistry;
  scheduledCancelAll?: (reason: string) => number;
  webhookCancelAll?: (reason: string) => number;
}

export function cancelAllExecutions(
  deps: CancelAllDeps,
  typeFilter: ExecutionType | undefined,
  reason: string,
): number {
  let count = deps.cancelRegistry.cancelAll(typeFilter, reason);
  if (deps.activeRunRegistry) {
    count += deps.activeRunRegistry.cancelAll(typeFilter, reason);
  }
  if (!typeFilter || typeFilter === "workflow-run") {
    count += deps.scheduledCancelAll?.(reason) ?? 0;
    count += deps.webhookCancelAll?.(reason) ?? 0;
  }
  return count;
}

export interface BulkCancelRequest {
  req: Request;
  caller: {
    principal: Principal | null;
    loginIdentity?: ActorIdentity;
    client?: string;
    sourceIp: string;
  };
}

/** the leader's answer to a cancel of every execution; a follower forwards first */
export async function respondToBulkCancel(
  ctx: ConnectionContext,
  { req, caller }: BulkCancelRequest,
  deps: CancelAllDeps,
): Promise<{ response: Response; cancelledCount?: number }> {
  const requested = await readBulkCancelBody(req);
  if (!requested.ok) {
    return {
      response: Response.json({
        status: "error",
        message: requested.message,
      }, { status: requested.status }),
    };
  }
  const body = requested.body;
  const typeFilter = typeof body.executionType === "string"
    ? body.executionType
    : undefined;
  if (
    typeFilter && typeFilter !== "workflow-run" &&
    typeFilter !== "method-run"
  ) {
    return {
      response: Response.json({
        status: "error",
        message: "executionType must be 'workflow-run' or 'method-run'",
      }, { status: 400 }),
    };
  }
  const reason = cancelReasonFor(cancelActor(caller.principal, ctx));
  const count = cancelAllExecutions(
    deps,
    typeFilter as ExecutionType | undefined,
    reason,
  );
  emitRunCancelAudit(ctx, {
    action: "cancel.all",
    resourceKind: typeFilter === "method-run"
      ? "model"
      : typeFilter === "workflow-run"
      ? "workflow"
      : "execution",
    resourceName: "*",
    principal: caller.principal,
    loginIdentity: caller.loginIdentity,
    client: caller.client,
    sourceIp: caller.sourceIp,
    requestId: crypto.randomUUID(),
    outcome: "success",
    detail: `count=${count}`,
  });
  return {
    response: Response.json({ status: "cancellation_requested", count }),
    cancelledCount: count,
  };
}

export const MAX_CANCEL_BODY_BYTES = 8 * 1024;

export type CancelRequestReason =
  | { ok: true; reason?: string }
  | { ok: false; status: 400 | 413; message: string };

export async function readCancelRequestReason(
  req: Request,
): Promise<CancelRequestReason> {
  const bytes = await readBodyWithLimit(req, MAX_CANCEL_BODY_BYTES);
  if (bytes === null) {
    return {
      ok: false,
      status: 413,
      message: `Request body exceeds ${MAX_CANCEL_BODY_BYTES} bytes`,
    };
  }
  const text = new TextDecoder().decode(bytes);
  if (text.trim() === "") return { ok: true };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, message: "Request body must be JSON" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      ok: false,
      status: 400,
      message: "Request body must be a JSON object",
    };
  }
  const reason = (body as Record<string, unknown>).reason;
  if (reason === undefined) return { ok: true };
  if (typeof reason !== "string") {
    return { ok: false, status: 400, message: "reason must be a string" };
  }
  if (reason.length > MAX_CANCEL_REASON_LENGTH) {
    return {
      ok: false,
      status: 400,
      message: `reason must be at most ${MAX_CANCEL_REASON_LENGTH} characters`,
    };
  }
  return reason === "" ? { ok: true } : { ok: true, reason };
}

export async function readBulkCancelBody(
  req: Request,
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: 413; message: string }
> {
  const bytes = await readBodyWithLimit(req, MAX_CANCEL_BODY_BYTES);
  if (bytes === null) {
    return {
      ok: false,
      status: 413,
      message: `Request body exceeds ${MAX_CANCEL_BODY_BYTES} bytes`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: true, body: {} };
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? { ok: true, body: parsed as Record<string, unknown> }
    : { ok: true, body: {} };
}

/**
 * a method run records its own cancel reason once the abort stops it, so only a
 * workflow run reports `cancel_reason` here
 */
export function cancelSuccessBody(
  result: CancelResult,
  reason: string,
): Record<string, unknown> {
  return {
    status: result.status,
    executionType: result.executionType,
    executionId: result.executionId,
    ...(result.executionType === "workflow-run" ? { reason } : {}),
    // the caller filters these for anyone but an admin on every resource
    ...(result.cancelledNestedRuns
      ? { cancelledNestedRuns: result.cancelledNestedRuns }
      : {}),
    ...(result.stopRequestedNestedRuns
      ? { stopRequestedNestedRuns: result.stopRequestedNestedRuns }
      : {}),
    ...(result.detachedNestedRuns
      ? { detachedNestedRuns: result.detachedNestedRuns }
      : {}),
  };
}

/**
 * unauthenticated liveness body; it names no schedule, webhook or setting. It
 * stays 200 while draining so a liveness probe never kills a drain
 */
export function legacyHealthBody(
  draining = false,
): { status: "ok" | "draining"; version: "1" } {
  return { status: draining ? "draining" : "ok", version: "1" };
}

function nestedOf(
  cancelled: Partial<NestedCascadeResult>,
): NestedCascadeResult {
  return {
    cancelledNestedRuns: cancelled.cancelledNestedRuns ?? [],
    stopRequestedNestedRuns: cancelled.stopRequestedNestedRuns ?? [],
    detachedNestedRuns: cancelled.detachedNestedRuns ?? [],
  };
}

const HEALTH_SNAPSHOT_MAX_AGE_MS = 1_000;

/**
 * How long a health entry's resolved workflow or model is reused. Bounds how
 * long a tag edit takes to change which entries a non-admin reader sees.
 */
const HEALTH_RESOURCE_CACHE_TTL_MS = 5_000;

/**
 * Validates browser-facing API requests only for the deprecated no-auth mode.
 * Authenticated API requests already require a bearer credential, so applying
 * browser CSRF content rules there would break existing native integrations.
 */
export function validateNoAuthApiRequest(
  req: Request,
  authMode: ServeAuthConfig["mode"],
  bindHost: string,
  tlsEnabled: boolean,
  trustedHosts?: readonly string[],
): { allowed: boolean; reason?: string } {
  const url = new URL(req.url);
  const path = url.pathname;
  if (
    authMode !== "none" ||
    (!path.startsWith("/api/v1/") && !path.startsWith("/internal/"))
  ) {
    return { allowed: true };
  }
  return validateNoAuthHttpRequest(
    req.headers.get("origin"),
    // HTTP/2 carries this authority in :authority, which Deno exposes through
    // Request.url instead of a Host header.
    req.headers.get("host") ?? url.host,
    bindHost,
    tlsEnabled,
    trustedHosts,
  );
}

export { validateWebSocketOrigin };

function forwardedHeaderValue(req: Request, name: string): string | null {
  const value = req.headers.get(name)?.split(",")[0]?.trim();
  return value && value.length > 0 ? value : null;
}

/** Only a proxy serve trusts may declare the prefix it removed. */
export function forwardedPrefixOf(
  req: Request,
  trustProxy: boolean,
): string | undefined {
  return trustProxy
    ? forwardedHeaderValue(req, "x-forwarded-prefix") ?? undefined
    : undefined;
}

export function validateDashboardSessionOrigin(
  req: Request,
  tlsEnabled: boolean,
  trustProxy: boolean,
  trustedHosts?: readonly string[],
): { allowed: boolean; origin?: string; secure: boolean; reason?: string } {
  const origin = req.headers.get("origin");
  if (origin === null) {
    return { allowed: false, secure: false, reason: "missing origin" };
  }
  const normalizedOrigin = normalizeDashboardOrigin(origin);
  if (normalizedOrigin === null) {
    return {
      allowed: false,
      secure: false,
      reason: `malformed origin: ${origin}`,
    };
  }

  const forwardedProtocol = trustProxy
    ? (forwardedHeaderValue(req, "x-forwarded-proto")?.toLowerCase() ?? null)
    : null;
  if (
    forwardedProtocol !== null && forwardedProtocol !== "http" &&
    forwardedProtocol !== "https"
  ) {
    return {
      allowed: false,
      secure: false,
      reason: `invalid forwarded protocol: ${forwardedProtocol}`,
    };
  }
  const protocol = forwardedProtocol ?? (tlsEnabled ? "https" : "http");
  // HTTP/2 carries this authority in :authority, which Deno exposes through
  // Request.url instead of a Host header.
  const requestAuthority = req.headers.get("host") ?? new URL(req.url).host;
  const host = trustProxy
    ? (forwardedHeaderValue(req, "x-forwarded-host") ?? requestAuthority)
    : requestAuthority;
  if (host === null || host.length === 0) {
    return {
      allowed: false,
      secure: protocol === "https",
      reason: "missing host",
    };
  }
  const expected = normalizeDashboardOrigin(`${protocol}://${host}`);
  if (expected !== null && normalizedOrigin === expected) {
    return {
      allowed: true,
      origin: normalizedOrigin,
      secure: protocol === "https",
    };
  }
  if (
    trustedHosts && isTrustedDashboardOrigin(normalizedOrigin, trustedHosts)
  ) {
    return {
      allowed: true,
      origin: normalizedOrigin,
      secure: true,
    };
  }
  return {
    allowed: false,
    secure: protocol === "https",
    reason: `origin does not match request authority: ${origin}`,
  };
}

function isTrustedDashboardOrigin(
  origin: string,
  trustedHosts: readonly string[],
): boolean {
  return trustedHosts.some((trustedHost) => {
    const trustedOrigin = normalizeDashboardOrigin(`https://${trustedHost}`);
    return trustedOrigin !== null && trustedOrigin === origin;
  });
}

// read on every repo, so an unreadable file is refused where no leader link uses it
export async function loadServeCaCerts(
  path: string | undefined,
): Promise<string[] | undefined> {
  return path ? [await readServeCaCert(path)] : undefined;
}

async function readServeCaCert(path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    throw markErrorPaths(
      new UserError(
        `Could not read the CA certificate file '${path}' given by --ca-cert: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
      [path],
    );
  }
}

export async function readTlsFile(
  kind: "certificate" | "private key",
  path: string,
): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) {
      throw markErrorPaths(
        new UserError(`TLS ${kind} file not found: ${path}`),
        [path],
      );
    }
    throw markErrorPaths(
      new UserError(`Failed to read TLS ${kind} file ${path}: ${cause}`),
      [path, ...errorPaths(cause)],
    );
  }
}

export function isUnreachableBindHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "0.0.0.0" || bare === "::" || bare === "localhost" ||
    bare === "::1" || /^127\./.test(bare) || /^::ffff:127\./.test(bare) ||
    /^::ffff:7f[0-9a-f]{2}:/.test(bare) ||
    /^(0+:){7}0*[01]$/.test(bare);
}

/** an operator who bounds the drain also bounds how long shutdown lingers */
export function boundedListenerGraceMs(
  graceMs: number,
  drainTimeoutMs: number,
): number {
  return Math.min(graceMs, drainTimeoutMs);
}

export function listenerGraceElapsed(
  startedAt: number,
  graceMs: number,
  now: () => number = Date.now,
): Promise<void> {
  const left = startedAt + graceMs - now();
  if (left <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, left));
}

/**
 * Whether to warn that `--group-refresh-interval` has no effect. Only an
 * interval the operator supplied (flag, env var or config key) warrants the
 * warning — the unset 4h default must stay silent outside OAuth mode.
 */
export function shouldWarnGroupRefreshIgnored(
  raw: string | undefined,
  intervalMs: number,
  oauthReady: boolean,
): boolean {
  return raw !== undefined && intervalMs > 0 && !oauthReady;
}

// exactly true, as ensureManagedConfigBase decides whether managed config is on
export function teamModeManagedConfigWarning(
  engine: DatastoreEngine,
  managedConfig: unknown,
): string | undefined {
  if (engine !== "v3" || managedConfig === true) return undefined;
  return "Team mode needs managedConfig on this v3 datastore. Without it, behavior definitions stay in each checkout, and serve refuses a workflow run a member drives when its behaviors exist only in their checkout; runs serve starts itself (--server, triggers, schedules) are unaffected, so a serve no member writes through can ignore this. To keep definitions in the datastore, run `swamp datastore config migrate`";
}

export function unclaimedHubWarning(
  engine: DatastoreEngine,
  federationHub: boolean,
  claimed: boolean,
): string | undefined {
  if (engine !== "v3" || !federationHub || claimed) return undefined;
  return "This federation hub's v3 datastore is not claimed: a checkout holding its storage credentials can create and revoke join tokens directly, without admin on access:swamp/federation. To send those writes through serve, stop it and run `swamp datastore claim --address <this serve's address>`; a claim sends every checkout's direct writes through serve, not only these";
}

export const serveCommand = new Command()
  .name("serve")
  .description(SERVE_DESCRIPTION)
  .example("Start server", "swamp serve")
  .example("Custom port", "swamp serve --port 8080")
  .example(
    "Through the background serve host (preview)",
    "swamp serve --via-host",
  )
  .example(
    "Config file",
    "swamp serve --config /etc/swamp/serve.yaml",
  )
  .example(
    "Bind to all interfaces (TLS + auth required)",
    "swamp serve --host 0.0.0.0 --port 3000 --cert-file server.crt --key-file server.key --auth-mode token",
  )
  .example(
    "Headless OAuth (CI / container)",
    "SWAMP_API_KEY=<token> swamp serve --auth-mode oauth --admins dmc --allowed-collectives my-org",
  )
  .example(
    "Headless OAuth with the key in a mounted secret file",
    "swamp serve --auth-mode oauth --club-api-key-file /run/secrets/swamp-api-key --admins dmc --allowed-collectives my-org",
  )
  .option(
    "--repo-dir <dir:string>",
    "Repository directory (env: SWAMP_REPO_DIR)",
  )
  .option(
    "--config <path:string>",
    "Path to serve config file (default: .swamp/serve.yaml; a relative path resolves against the repository)",
  )
  .option(
    "--via-host",
    "Preview: serve this repository through your background serve host instead of on a port of its own. " +
      "Starts the host when none runs, and the address becomes <host address>/w/<name>. " +
      "Ctrl-C stops this repository's serve and leaves the host running (see swamp serve host stop). " +
      "Takes settings from .swamp/serve.yaml and host.yaml only, so other serve flags are refused",
  )
  .option("--port <port:number>", "Port to listen on", { default: 9090 })
  .option("--host <host:string>", "Host to bind to", { default: "127.0.0.1" })
  .option(
    "--address <url:string>",
    `${ADDRESS_DESCRIPTION} (env: SWAMP_SERVE_ADDRESS)`,
  )
  .option(
    "--advertise-address <url:string>",
    `${ADVERTISE_ADDRESS_DESCRIPTION} (env: SWAMP_SERVE_ADVERTISE_ADDRESS)`,
  )
  .option("--allow-cleartext-advertise", ALLOW_CLEARTEXT_ADVERTISE_DESCRIPTION)
  .option(
    "--ca-cert <path:string>",
    `${SERVE_CA_CERT_DESCRIPTION} (env: SWAMP_CA_CERT)`,
  )
  .option("--no-schedule", "Disable scheduled workflow execution")
  .option(
    "--no-lifecycle-timers",
    "Do not fire lifecycle timers (manual method runs are unaffected)",
  )
  .option(
    "--no-lifecycle-triggers",
    "Do not fire lifecycle triggers (manual method runs are unaffected)",
  )
  .option(
    "--no-event-sources",
    "Do not run the event sources in serve.yaml",
  )
  .option(
    "--cert-file <path:string>",
    "Path to PEM-encoded TLS certificate (env: SWAMP_SERVE_CERT_FILE; a relative path resolves against the repository)",
  )
  .option(
    "--key-file <path:string>",
    "Path to PEM-encoded TLS private key (env: SWAMP_SERVE_KEY_FILE; a relative path resolves against the repository)",
  )
  .option(
    "--grants-file <path:string>",
    "Path to an external grants YAML file loaded at startup (a relative path resolves against the repository); its grants are stored with source file:grants-file (env: SWAMP_GRANTS_FILE)",
  )
  .option(
    "--grants-dir <path:string>",
    "Path to an additional directory of grants YAML files, read alongside the repository grants/ directory (a relative path resolves against the repository); their grants are stored with source file:grants-dir/<filename> (env: SWAMP_GRANTS_DIR)",
  )
  .option(
    "--webhook-routes-dir <path:string>",
    "Directory of webhook route files, one route per YAML file, loaded at startup and on 'swamp serve reload' (default: webhook-routes; a relative path resolves against the repository; env: SWAMP_WEBHOOK_ROUTES_DIR)",
  )
  .option(
    "--webhook-routes-poll <duration:string>",
    "Poll the webhook routes directory at this interval and apply changed route files without 'swamp serve reload'; a change goes live once two polls agree, one to two intervals after it lands (default: off; minimum: 1s; env: SWAMP_WEBHOOK_ROUTES_POLL)",
  )
  .option(
    "--grant-reload <mode:string>",
    "Policy snapshot reload mode: manual (default) or auto",
    { default: "manual" },
  )
  .option(
    "--webhook <spec:string>",
    "Register a webhook endpoint: <route>:<workflow>:<secret>[:<scheme>[:<header>[:<prefix>]]]. " +
      "scheme is one of github (default), jira, linear, stripe, slack, generic, " +
      "or a webhook extension type (@collective/name); " +
      "generic requires a header name and accepts an optional value prefix. " +
      "Secret may use @env=VAR to read from an environment variable, " +
      "@file=/path to read from a file, or @vault=<vault>:<key> to read " +
      "from a configured vault (avoids secrets in argv). " +
      "Flag routes replace the serve config's webhooks list and stay fixed " +
      "until serve restarts; list routes under webhooks in serve.yaml to " +
      "change them with 'swamp serve reload'",
    { collect: true },
  )
  .option(
    "--auth-mode <mode:string>",
    "Authentication mode: none (default, deprecated), token, or oauth",
    { default: "none" },
  )
  .option(
    "--admins <principals:string>",
    "Comma-separated admin principals: plain usernames for OAuth mode (e.g. dmc), user:<subject-id> for token mode",
  )
  .option(
    "--allowed-collectives <list:string>",
    "Comma-separated collective slugs for OAuth admission policy",
  )
  .option(
    "--allowed-users <list:string>",
    "Comma-separated swamp-club usernames or user:<sub> subjects for OAuth admission policy",
  )
  .option(
    "--oauth-provider <url:string>",
    "OAuth authorization server URL (default: https://swamp-club.com)",
  )
  .option(
    "--oauth-client-id <id:string>",
    "OAuth client ID (env: SWAMP_OAUTH_CLIENT_ID). When set, serve never " +
      "registers and needs the client's secret from --oauth-client-secret-file " +
      "or its stored copy; when omitted, a client is registered on first start " +
      "(headless with a collective key holding oauth:manage).",
  )
  .option(
    `${OAUTH_CLIENT_SECRET_FILE_FLAG} <path:string>`,
    OAUTH_CLIENT_SECRET_FILE_DESCRIPTION,
  )
  .option(
    `${CLUB_API_KEY_FILE_FLAG} <path:string>`,
    CLUB_API_KEY_FILE_DESCRIPTION,
  )
  .option(
    "--oauth-client-name <name:string>",
    "OAuth client name used during registration (env: SWAMP_OAUTH_CLIENT_NAME). " +
      "Defaults to swamp-serve-{repoName}-{hostname}.",
  )
  .option(
    "--groups-field <field:string>",
    "Userinfo field the collectives are read from (default: collectives)",
  )
  .option(
    "--restricted-model-types <types:string>",
    "Comma-separated behavior types whose behaviors only admins may create, run, edit or delete, along with their data and the workflow steps that run them (e.g. command/shell,@acme/deploy); a leading @ is ignored when matching, so @acme/deploy and acme/deploy are the same entry. Requires --auth-mode token or oauth",
  )
  .option(
    "--restricted-commands <cmds:string>",
    "Comma-separated server commands that require admin authority (e.g. datastore.namespace.list,extension.install); names match exactly. Requires --auth-mode token or oauth",
  )
  .option(
    "--approve-requires-explicit-grant",
    "Require a grant that names approve to decide a manual approval gate; " +
      "a run grant alone no longer implies approve. Off by default. " +
      "Requires --auth-mode token or oauth " +
      "(env: SWAMP_APPROVE_REQUIRES_EXPLICIT_GRANT)",
  )
  .option(
    "--signal-requires-explicit-grant",
    "Require a grant that names signal to deliver a signal to a workflow's wait; " +
      "a run grant alone no longer implies signal. Off by default. " +
      "Requires --auth-mode token or oauth " +
      "(env: SWAMP_SIGNAL_REQUIRES_EXPLICIT_GRANT)",
  )
  .option(
    "--tag-requires-explicit-grant",
    "Require a grant that names tag to change a behavior's or workflow's tags; " +
      "a write grant alone no longer implies tag. Off by default. " +
      "Requires --auth-mode token or oauth " +
      "(env: SWAMP_TAG_REQUIRES_EXPLICIT_GRANT)",
  )
  .option(
    "--steps-require-explicit-grant",
    "Judge each step a workflow run reaches (its behavior, a nested workflow, " +
      "a model.method or runModel call) against the principal that started the " +
      "run, as a direct run is judged; a run grant on the workflow alone no " +
      "longer covers them. Off by default. Requires --auth-mode token or oauth " +
      "(env: SWAMP_STEPS_REQUIRE_EXPLICIT_GRANT)",
  )
  .option(
    "--keep-oauth-client-in-vault",
    "Leave oauth-client-id and oauth-client-secret in the user vault when " +
      "moving OAuth secrets into the datastore, so a vault seeded with them " +
      "serves instances recreated with an empty datastore. Off by default: " +
      "anything that can read that vault can read the client secret " +
      "(env: SWAMP_KEEP_OAUTH_CLIENT_IN_VAULT)",
  )
  .option(
    "--group-refresh-interval <duration:string>",
    "How often to re-fetch IdP group memberships for active server tokens (env: SWAMP_GROUP_REFRESH_INTERVAL). " +
      "Accepts seconds (14400), explicit units (4h, 30m), or 0 to disable. Default: 4h. Requires --auth-mode oauth.",
  )
  .option(
    "--dashboard-idle-timeout <duration:string>",
    "How long a dashboard sign-in may go unused before it ends (env: SWAMP_DASHBOARD_IDLE_TIMEOUT). " +
      "Accepts seconds (86400) or explicit units (24h, 7d), from 1h to 30d; a sign-in still ends 30 days after it began. " +
      "Default: 24h. A change applies to sign-ins made after it.",
  )
  .option(
    "--trust-proxy",
    "Trust the reverse proxy in front: the client IP for rate limiting and audit is the rightmost X-Forwarded-For entry after the trusted proxies, and X-Forwarded-Prefix sets the path prefix workers send their data plane under (enable when behind a reverse proxy)",
  )
  .option(
    "--trusted-proxy-hops <count:integer>",
    "With --trust-proxy, how many proxies in front each append to X-Forwarded-For (default 1). Above 1, the inner proxies must be reachable only through the outer ones, or a client can pick its address",
  )
  .option(
    "--ws-idle-timeout <duration:string>",
    "WebSocket idle timeout — how long the server waits for a pong before closing a client's or worker's connection (env: SWAMP_WS_IDLE_TIMEOUT). " +
      "Accepts seconds (30), explicit units (2m, 5m), or 0 to disable. Default: 30s",
  )
  .option(
    "--queue-timeout <duration:string>",
    "How long a placed step queues for a matching worker before timing out (env: SWAMP_QUEUE_TIMEOUT). " +
      "Accepts seconds (60), explicit units (2m, 10m), or 0 to disable. Default: 10m",
  )
  .option(
    "--verify-on-enroll",
    "Run a fleet probe on each enrolling worker before it becomes schedulable — workers that fail are marked unverified (env: SWAMP_VERIFY_ON_ENROLL)",
  )
  .option(
    "--trusted-hosts <hosts:string>",
    "Comma-separated hostnames or host:port authorities to trust for Host and browser Origin validation when binding off-loopback or serving through a reverse proxy; give a public address on a port other than 443 as host:port " +
      "(e.g. host.docker.internal,host.minikube.internal). " +
      "Preserves the DNS rebinding defense while allowing Docker/Kubernetes worker connections " +
      "(env: SWAMP_TRUSTED_HOSTS)",
  )
  .option(
    "--dispatch-env-allow <names:string>",
    DISPATCH_ENV_ALLOW_HELP,
  )
  .option(
    "--reserved-worker-labels <keys:string>",
    RESERVED_WORKER_LABELS_HELP,
  )
  .option(
    "--detach-runs",
    "Deprecated — HA mode is now detected automatically based on your datastore configuration. " +
      "This flag is accepted for backwards compatibility but has no effect.",
  )
  .option(
    "--heartbeat-interval <duration:string>",
    "How often to write an instance heartbeat to the control-plane store. " +
      "Accepts seconds (30), explicit units (30s, 1m). Default: 30s. " +
      "Only effective with a control-plane-capable datastore (env: SWAMP_HEARTBEAT_INTERVAL)",
  )
  .option(
    "--stale-ttl <duration:string>",
    "How long a heartbeat can go without update before the instance is considered dead. " +
      "Must be at least 2x --heartbeat-interval (values below this are rejected). " +
      "Accepts seconds (90), explicit units (90s, 2m). Default: 90s. " +
      "Only effective with a control-plane-capable datastore (env: SWAMP_STALE_TTL)",
  )
  .option(
    "--reconciliation-interval <duration:string>",
    "How often to scan for dead peer instances and reconcile their orphaned runs. " +
      "Accepts seconds (60), explicit units (60s, 2m). Default: 60s. " +
      "Only effective with a control-plane-capable datastore (env: SWAMP_RECONCILIATION_INTERVAL)",
  )
  .option(
    "--hydration-timeout <duration:string>",
    "Maximum time to wait for initial datastore cache hydration at startup. " +
      "Accepts seconds (60), explicit units (60s, 5m). Default: 60s. " +
      "Increase for large repos where the initial pull takes longer. " +
      "With managedConfig it applies to each of 3 attempts, and startup fails if all of them fail " +
      "(env: SWAMP_HYDRATION_TIMEOUT)",
  )
  .option(
    "--shutdown-drain-timeout <duration:string>",
    "How long shutdown (SIGTERM/SIGINT) waits for in-flight webhook, scheduled and API runs to finish before aborting them. " +
      "Accepts seconds (30), explicit units (30s, 5m), or 0 to abort at once. Default: 30s. " +
      "Keep it below the pod's terminationGracePeriodSeconds minus about 25s (env: SWAMP_SHUTDOWN_DRAIN_TIMEOUT)",
  )
  .option(
    "--shutdown-listener-grace <duration:string>",
    "How long shutdown keeps accepting connections after /ready turns 503, so load balancers stop routing here first. " +
      "The listener closes once this has passed and in-flight runs have drained. " +
      "Raise it above the load balancer's health-check window; it never exceeds --shutdown-drain-timeout. Default: 1s, or 0 with --reuse-port (env: SWAMP_SHUTDOWN_LISTENER_GRACE)",
  )
  .option(
    "--datastore-poll-interval <duration:string>",
    "How often to pull config, access data and runtime data from the remote datastore, " +
      "and to check the managedConfig extension lockfile for changes. " +
      "Accepts seconds (30), explicit units (30s, 1m). Default: 30s. Minimum: 1s. " +
      "Only effective with a remote datastore or managedConfig (env: SWAMP_DATASTORE_POLL_INTERVAL)",
  )
  .option(
    "--continuation-sweep-interval <duration:string>",
    "How often to look for suspended runs that need no further decision and continue them, " +
      "when their workflow's auto-resume policy allows. " +
      "Accepts seconds (30), explicit units (30s, 1m). Default: 30s. 0 disables (env: SWAMP_CONTINUATION_SWEEP_INTERVAL)",
  )
  .option(
    "--max-signal-wait-timeout <duration:string>",
    "The longest timeout a wait_for_signal step may ask for on this server. " +
      "A step that asks for more fails when it would start waiting; a wait already open keeps its deadline. " +
      "Accepts seconds (3600), explicit units (1h, 7d). Default and upper limit: 1y (env: SWAMP_MAX_SIGNAL_WAIT_TIMEOUT)",
  )
  .option(
    "--token-gc-interval <duration:string>",
    "How often to delete revoked server tokens, and expired ones past the grace period. " +
      "Accepts seconds (3600), explicit units (30s, 1h). Default: 1h. 0 disables (env: SWAMP_TOKEN_GC_INTERVAL)",
  )
  .option(
    "--token-gc-grace-period <duration:string>",
    "How long an expired server token is kept before the token GC deletes it. " +
      "Accepts seconds (3600), explicit units (30s, 1h). Default: 1h. 0 deletes at expiry (env: SWAMP_TOKEN_GC_GRACE_PERIOD)",
  )
  .option(
    "--max-concurrent-runs <count:integer>",
    "Maximum number of concurrent detached runs across all principals. Default: 100. " +
      "(env: SWAMP_MAX_CONCURRENT_RUNS)",
  )
  .option(
    "--min-workers <count:integer>",
    "Workers this serve needs to run steps; a remote-only serve needs 1 when unset. Below it, admin health shows " +
      "an unhealthy workers component and reads degraded. Setting it also serves GET /ready/workers, 503 too_few_workers " +
      "below the minimum; /ready never counts workers, so keep load balancers on /ready (env: SWAMP_MIN_WORKERS)",
  )
  .option(
    "--max-concurrent-scheduled-runs <count:integer>",
    "Maximum number of scheduled workflow runs in flight at once. Different " +
      "workflows run together up to this limit; a workflow never overlaps " +
      "itself. Separate from --max-concurrent-runs. Default: 1. " +
      "(env: SWAMP_MAX_CONCURRENT_SCHEDULED_RUNS)",
  )
  .option(
    "--max-concurrent-webhook-runs <count:integer>",
    "Maximum number of webhook workflow runs in flight at once, across all " +
      "routes; deliveries to the same route may overlap. Separate from " +
      "--max-concurrent-runs. Default: 1. " +
      "(env: SWAMP_MAX_CONCURRENT_WEBHOOK_RUNS)",
  )
  .option(
    "--max-concurrent-signal-runs <count:integer>",
    "Maximum workflow runs started by signals executing at once; further " +
      "signals that would start a run are refused until one finishes. " +
      "Default: 20 (env: SWAMP_MAX_CONCURRENT_SIGNAL_RUNS)",
  )
  .option(
    "--max-runs-per-principal <count:integer>",
    "Maximum number of concurrent detached runs per authenticated principal. " +
      "Unset by default (no per-principal limit). (env: SWAMP_MAX_RUNS_PER_PRINCIPAL)",
  )
  .option(
    "--max-run-duration <duration:string>",
    "Maximum wall-clock time a run may execute before being aborted. " +
      "Accepts seconds (3600), explicit units (1h, 30m). Unset by default (no limit). " +
      "(env: SWAMP_MAX_RUN_DURATION)",
  )
  .option(
    "--hot-reload",
    "Enable SIGHUP-based hot-reload for pulled extension bundles and " +
      "trigger overrides from serve.yaml. " +
      "Writes a PID file to .swamp/serve.pid; use 'swamp serve reload' to trigger a reload",
  )
  // for a supervising parent that holds the pipe: no serve.yaml key or env var
  .option(
    "--exit-on-stdin-close",
    "Drain and exit when stdin reaches end of file",
    { hidden: true },
  )
  // the host gives these to its root alone: no serve.yaml key or env var
  .option(
    `${HOST_WORKSPACES_DIR_FLAG} <path:string>`,
    "The host's state folder, which makes this serve the host's root",
    { hidden: true },
  )
  .option(
    `${HOST_ADDRESS_FLAG} <url:string>`,
    "The host's public address, under which each workspace is reached",
    { hidden: true },
  )
  .option(
    HOST_CONSOLE_FLAG,
    "This root's page is the host console",
    { hidden: true },
  )
  // the host gives this to its workspaces: no serve.yaml key or env var
  .option(
    `${ROOT_ADDRESS_FLAG} <url:string>`,
    "The host root's public address, where this workspace redeems sign-in codes",
    { hidden: true },
  )
  .option(
    `${ROOT_LISTENER_FLAG} <url:string>`,
    "The host's plain http listener, where this workspace reaches the root directly",
    { hidden: true },
  )
  .option(
    HOSTED_WORKSPACE_FLAG,
    "This serve is a workspace a host runs, sharing its browser origin with other serves",
    { hidden: true },
  )
  // read from the raw arguments before parsing: no serve.yaml key or env var
  .option(
    JSON_LOG_LINES_FLAG,
    "With --json, write log records to stdout as JSON lines for the host to log",
    { hidden: true },
  )
  .option(
    "--enable-internal-api",
    "Enable the /internal/runs endpoint for full run history access " +
      "(env: SWAMP_ENABLE_INTERNAL_API)",
  )
  .option(
    "--mcp",
    "Answer MCP clients at /mcp with workflow tools that read, start and steer runs, " +
      "as the member signed in with a serve token or, under --auth-mode oauth, " +
      "an OAuth sign-in. Refused with --auth-mode none (env: SWAMP_MCP)",
  )
  .option(
    "--remote-only",
    "Disable local (loopback) execution — all steps must declare placement " +
      "and be dispatched to remote workers. Steps without placement will error " +
      "(env: SWAMP_REMOTE_ONLY)",
  )
  .option(
    "--reuse-port",
    "Listen with SO_REUSEPORT and open the port only once startup completes, so a new serve can start " +
      "beside the old one before it is stopped. Only Linux lets two processes share the port " +
      "(env: SWAMP_REUSE_PORT)",
  )
  .option(
    "--dashboard",
    "Enable the web dashboard at /dashboard (env: SWAMP_DASHBOARD). " +
      "On a standalone serve it shows only this repo, without workspace switching. " +
      "Use swamp start for local workspace switching.",
  )
  .option(
    "--auto-resume",
    "Resume a suspended run once every approval gate on it is decided and every wait for a signal is settled. " +
      "Applies to workflows that declare no inputs; a workflow with inputs " +
      "must set autoResume: true itself, and autoResume: false opts out " +
      "(env: SWAMP_AUTO_RESUME)",
  )
  .option(
    "--restart-on-heap-pressure",
    "Drain and exit 75 once replaced extension versions nearly fill the heap, for a supervisor to start serve again; " +
      "without a supervisor serve stays stopped. Nodes sharing a datastore restart one at a time. " +
      "Off by default: serve only warns (env: SWAMP_RESTART_ON_HEAP_PRESSURE)",
  )
  .example(
    "Enable TLS",
    "swamp serve --cert-file server.crt --key-file server.key",
  )
  .example(
    "Token auth",
    "swamp serve --auth-mode token --admins 'user:abc-123'",
  )
  .example(
    "OAuth auth",
    "swamp serve --auth-mode oauth --admins dmc --allowed-collectives my-org",
  )
  .example(
    "Webhook (secret from env var)",
    "swamp serve --webhook '/hooks/github:my-workflow:@env=WEBHOOK_SECRET'",
  )
  .example(
    "Webhook (secret from file)",
    "swamp serve --webhook '/hooks/github:my-workflow:@file=/run/secrets/webhook'",
  )
  .example(
    "Webhook (secret from vault)",
    "swamp serve --webhook '/hooks/github:my-workflow:@vault=production:webhook-secret'",
  )
  .example(
    "Webhook with a provider scheme",
    "swamp serve --webhook '/hooks/linear:my-workflow:@env=LINEAR_SECRET:linear' " +
      "--webhook '/hooks/custom:my-workflow:@env=CUSTOM_SECRET:generic:X-Signature:sha256='",
  )
  .example(
    "Webhook with an extension scheme",
    "swamp serve --webhook '/hooks/telegram:my-workflow:@env=TELEGRAM_SECRET:@swamp/telegram'",
  )
  .example(
    "Docker workers",
    "swamp serve --host 0.0.0.0 --trusted-hosts host.docker.internal " +
      "--cert-file server.crt --key-file server.key --auth-mode token",
  )
  .action(async function (options: AnyOptions) {
    releaseReplacedBundles();
    const viaHost = serveViaHostOptIn(
      options.viaHost === true,
      (name) => Deno.env.get(name),
    );
    if (viaHost !== null) {
      const { runServeAttach } = await import("./serve_attach.ts");
      return await runServeAttach(options, this.getBaseOptions(true), viaHost);
    }
    using bootTrace = new ServeBootTrace();
    const ctx = createContext(options as GlobalOptions, ["serve"]);
    const repoDir = resolveRepoDir(options.repoDir as string | undefined);
    // Runs here are triggered remotely: nobody at serve's terminal answers a
    // step's prompts, so aborting a run must reach every process it started
    // even when serve runs in the foreground.
    setProcessGroupIsolation("always");
    logBucketWriteRetriesAt("info");
    // remote callers also choose run arguments and inputs, so a refusal stops
    // at the first failing element
    setProcessArgumentParsePolicy("untrusted");
    const isJson = ctx.outputMode === "json";
    if (!isJson) {
      enableServeOutput();
    }
    warnIfRunningAsInit();

    const configFile = loadServeConfig(
      options.config as string | undefined,
      repoDir,
    );
    // The file trigger overrides and webhooks were loaded from. Hot reload
    // and the workflow.trigger handlers re-read it, so they must use the
    // same path, not the default under the repo.
    const serveConfigPath = options.config === undefined
      ? undefined
      : resolveServePath(repoDir, options.config as string);
    const explicitFlags = parseExplicitFlags(Deno.args);
    const merged = resolveServeTlsPaths(
      repoDir,
      mergeServeOptions(configFile, options, explicitFlags),
    );
    const hostedWorkspaces = hostRootWorkspaces(
      {
        dir: options.hostWorkspacesDir as string | undefined,
        address: options.hostAddress as string | undefined,
        console: options.hostConsole as boolean | undefined,
        repoDir,
      },
      Deno.env.toObject(),
      () => ({
        mode: authConfig.mode,
        oauthProvider: authConfig.mode === "oauth"
          ? authConfig.oauthProvider
          : null,
        // oauth replaces authConfig.allowedUsers with resolved subjects; a new
        // workspace starts from the list as configured
        allowedUsers: authConfig.mode === "oauth"
          ? [...allowedUsersConfigured]
          : [...authConfig.allowedUsers],
        allowedCollectives: [...authConfig.allowedCollectives],
        nameCache: { ...oauthNameCache },
      }),
      // the host pins both for its root, so this is the registry the host writes
      () =>
        hostWorkspaceStore({
          dataDir: resolve(getSwampDataDir()),
          configDir: resolve(getSwampConfigDir()),
        }),
      () =>
        hostWorkspacePlacement({
          dataDir: resolve(getSwampDataDir()),
          configDir: resolve(getSwampConfigDir()),
        }),
    );

    const signInExchange = exchangeTarget(
      options.rootAddress as string | undefined,
      options.address as string | undefined,
      options.rootListener as string | undefined,
    );

    const port = merged.port;
    const host = merged.host;
    const certFile = merged.certFile;
    const keyFile = merged.keyFile;

    const {
      authConfig,
      tlsEnabled,
      wsIdleTimeoutSeconds,
      queueTimeoutMs,
      heartbeatIntervalMs,
      staleTtlMs,
      reconciliationIntervalMs,
      shutdownDrainTimeoutMs: startupShutdownDrainTimeoutMs,
      shutdownListenerGraceMs: startupShutdownListenerGraceMs,
      hydrationTimeoutMs,
      datastorePollIntervalMs,
      webhookRoutesPollMs,
      continuationSweepIntervalMs,
      maxSignalWaitTimeoutSeconds,
      tokenGcSettings,
      groupRefreshMs,
      dashboardIdleMs,
      dispatchEnvAllow,
      reservedWorkerLabels,
      maxConcurrentRuns,
      minWorkers: startupMinWorkers,
      maxConcurrentScheduledRuns,
      maxConcurrentWebhookRuns,
      maxConcurrentSignalRuns,
      maxRunsPerPrincipal,
      maxRunDurationMs,
      grantReloadMode,
      ownerAddress,
      advertiseAddress,
    } = resolveServeStartupSettings(merged);
    // the configured entries; OAuth resolves authConfig.admins to subjects
    const startupAdminsConfigured = [...authConfig.admins];
    // reload replaces these; everything that reads them reads them when used
    let shutdownDrainTimeoutMs = startupShutdownDrainTimeoutMs;
    let shutdownListenerGraceMs = startupShutdownListenerGraceMs;
    let minWorkers = startupMinWorkers;
    // each loop reads the interval in force when it next schedules itself
    const liveIntervals = {
      reconciliationMs: reconciliationIntervalMs ?? 60_000,
      continuationSweepMs: continuationSweepIntervalMs,
      tokenGcMs: tokenGcSettings.intervalMs,
      tokenGcGraceMs: tokenGcSettings.gracePeriodMs,
      groupRefreshMs: 0,
      dashboardIdleMs,
    };
    let reconciliationLoopRunning = false;
    let rearmReconciliation = (): void => {};
    if (
      advertiseAddress !== undefined &&
      advertiseAddressInCleartext(advertiseAddress)
    ) {
      logger
        .warn`The advertise address ${advertiseAddress} is plain http to a host that is not loopback: the team's peer key and the credentials followers forward to this node would cross the network unencrypted. Advertise an https address`;
    }
    const heartbeatIntervalRaw = merged.heartbeatInterval;
    const staleTtlRaw = merged.staleTtl;

    let cert: string | undefined;
    let key: string | undefined;
    if (certFile && keyFile) {
      cert = await readTlsFile("certificate", certFile);
      key = await readTlsFile("private key", keyFile);
    }
    const caCerts = await loadServeCaCerts(merged.caCert);
    const signInCodeRedeemer = signInExchange === undefined
      ? undefined
      : createSignInCodeRedeemClient({
        workspace: signInExchange.workspace,
        transport: createRootTransport(signInExchange, { caCerts }),
      });

    if (cert) {
      for (const warning of validateEndEntityCert(cert)) {
        logger.warn("{warning}", { warning: warning.message });
      }
    }
    if (merged.reusePort) {
      checkReusePortListen({ port, hostname: host, cert, key });
    }
    let trustProxy = merged.trustProxy;
    let trustedProxyHops = merged.trustedProxyHops;

    const mcpRefusal = mcpSettingRefusal(merged.mcp, authConfig.mode);
    if (mcpRefusal !== null) throw new UserError(mcpRefusal);

    if (authConfig.mode === "none" && authConfig.admins.length > 0) {
      logger.warn(
        "--admins is set but --auth-mode is {mode} — admins will have no effect",
        { mode: authConfig.mode },
      );
    }

    for (
      const finding of findIneffectiveAdmins({
        mode: authConfig.mode,
        admins: authConfig.admins,
        offersSignInExchange: exchangeOffered(signInExchange, authConfig.mode),
      })
    ) {
      logger.warn("{warning}", { warning: finding.message });
    }

    if (
      authConfig.mode === "none" &&
      authConfig.restrictedModelTypes.length > 0
    ) {
      logger.warn(
        "--restricted-model-types is set but --auth-mode is {mode} — type restrictions will have no effect",
        { mode: authConfig.mode },
      );
    }

    if (
      authConfig.mode === "none" &&
      authConfig.restrictedCommands.length > 0
    ) {
      logger.warn(
        "--restricted-commands is set but --auth-mode is {mode} — command restrictions will have no effect",
        { mode: authConfig.mode },
      );
    }

    if (
      authConfig.mode === "none" && authConfig.approveRequiresExplicitGrant
    ) {
      logger.warn(
        "--approve-requires-explicit-grant is set but --auth-mode is {mode} — approval policy will have no effect",
        { mode: authConfig.mode },
      );
    }

    if (
      authConfig.mode === "none" && authConfig.signalRequiresExplicitGrant
    ) {
      logger.warn(
        "--signal-requires-explicit-grant is set but --auth-mode is {mode} — signal policy will have no effect",
        { mode: authConfig.mode },
      );
    }

    if (
      authConfig.mode === "none" && authConfig.tagRequiresExplicitGrant
    ) {
      logger.warn(
        "--tag-requires-explicit-grant is set but --auth-mode is {mode} — tag policy will have no effect",
        { mode: authConfig.mode },
      );
    }

    if (
      authConfig.mode === "none" && authConfig.stepsRequireExplicitGrant
    ) {
      logger.warn(
        "--steps-require-explicit-grant is set but --auth-mode is {mode} — step policy will have no effect",
        { mode: authConfig.mode },
      );
    }

    if (authConfig.mode === "oauth" || authConfig.mode === "token") {
      requireAuthenticated("swamp serve is a team feature", "serve:*");
      requireScope("serve:*");
    }

    if (authConfig.mode === "none") {
      logger.warn(
        "auth-mode is 'none' — this mode is deprecated and will be removed in a future release. " +
          "Use --auth-mode token for authenticated access. " +
          "See https://swamp-club.com/manual/how-to/swamp-serve/set-up-token-auth",
      );
    }

    // a node advertising itself to a team also trusts its client-facing address
    // (a forwarded session's Origin) and its advertised address (a follower's
    // Host)
    const teamHosts = advertiseAddress === undefined
      ? []
      : [ownerAddress, advertiseAddress]
        .filter((address): address is string => address !== undefined)
        .map((address) => new URL(address).host);
    const trustedHostsFrom = (raw: string | undefined) => {
      const configured = raw
        ? raw.split(",").map((h) => h.trim()).filter((h) => h.length > 0)
        : undefined;
      return configured === undefined && teamHosts.length === 0
        ? undefined
        : [...(configured ?? []), ...teamHosts];
    };
    let trustedHosts = trustedHostsFrom(merged.trustedHosts);

    if (dispatchEnvAllow !== undefined) {
      if (dispatchEnvAllow.length === 0) {
        logger
          .info`dispatch-env-allow is empty: no environment variables ship to workers`;
      } else {
        logger
          .info`dispatch-env-allow: only these environment variables ship to workers: ${
          dispatchEnvAllow.join(", ")
        }`;
      }
      for (const name of dispatchEnvAllow.filter(isDeniedEnvVar)) {
        logger
          .warn`dispatch-env-allow lists ${name}, which never ships to workers`;
      }
    }

    if (reservedWorkerLabels.length > 0) {
      logger
        .info`reserved-worker-labels: a worker may carry ${
        reservedWorkerLabels.join(", ")
      } only with the value its enrollment token supplies`;
    }

    if (merged.reusePort && Deno.build.os !== "linux") {
      logger.warn(
        "--reuse-port: only Linux lets two processes share a port, so on {os} a second serve cannot start beside this one",
        { os: Deno.build.os },
      );
    }
    const rejectionGuard = installUnhandledRejectionGuard();

    raiseOpenFileLimitAtStart(logger);

    bootTrace.phase("config");
    ctx.logger.info`Initializing repository at ${repoDir}`;

    await ownV3SidecarsFromThisProcess();

    const {
      repoDir: resolvedRepoDir,
      repoContext,
      datastoreConfig,
      datastoreResolver: repoDatastoreResolver,
      syncService,
      lockfilePath: managedLockfilePath,
      vaultsDir,
      v3Role,
    } = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: ctx.outputMode,
      // Serve outlives any other writer: once it is done, serve writes again.
      retakeLostV3Lease: true,
      // team mode: a node that finds another serve holding the lease follows
      // it, and leads once that lease expires
      followV3Lease: true,
      // serve writes a claimed datastore as its owner, when its address is the
      // owner's
      v3OwnerCheck: { as: "serve", address: ownerAddress },
      v3LeaseTtlMs: SERVE_WRITER_LEASE_TTL_MS,
    });
    bootTrace.phase("repo_open");
    takeRetentionCandidate();

    // one gate per serve process, shared by pollers, WebSocket mutation
    // handlers and the login mints, so a pull never lands between a local
    // delete and its push
    const syncGate = syncService ? createSyncGate() : undefined;

    const datastoreEngine = resolverEngine(repoDatastoreResolver);

    const v3Location = datastoreEngine === "v3"
      ? await v3DatastoreConfigOf(resolvedRepoDir, datastoreConfig)
      : undefined;
    const v3Maintenance = v3Location !== undefined
      ? new V3MaintenanceTimer(v3DatastoreFor(resolvedRepoDir, v3Location))
      : undefined;
    // only the leader compacts and sweeps; a follower syncs its own files
    const v3Follows = v3Role === "follower";
    let serveLeadership: ServeLeadership | undefined;
    let stopCommitHealth: (() => void) | undefined;
    let serveFollowerFeed: FollowerFeed | undefined;
    let serveHeadBase:
      | { driver: HeadBaseDriver; timer: ReturnType<typeof setInterval> }
      | undefined;
    // the same on every node of a bucket team, so a member's client never sees
    // the feature come and go between replies
    const headBaseOffered = v3Location !== undefined &&
      v3ReplicatesAt(v3Location.path) &&
      Deno.env.get(HEAD_BASE_SWITCH_ENV) !== "off";
    const stopHeadBase = async (): Promise<void> => {
      const running = serveHeadBase;
      serveHeadBase = undefined;
      if (running === undefined) return;
      clearInterval(running.timer);
      await running.driver.stop();
    };
    let serveFollowerEffectsReachNow: (() => () => boolean) | undefined;
    // the leader's timers a follower starts once it first leads; a leader that
    // loses the lead shuts down, which stops them
    const leaderStarts: Array<() => void> = [];
    // Set once the leader's work first starts, at boot or on a promotion
    // whenever it comes, so a start registered after it is never queued.
    let leaderWorkStarted = !v3Follows;
    const startWhenLeading = (start: () => void): void => {
      if (leaderWorkStarted) start();
      else leaderStarts.push(start);
    };
    // Until serve's leadership exists, a node that booted following keeps
    // its gates closed from the first request it takes.
    const isFollowing = (): boolean =>
      serveLeadership !== undefined
        ? serveLeadership.role === "follower"
        : v3Follows;
    if (!v3Follows) v3Maintenance?.start();
    const datastoreApiLedger = new UploadLedger();
    // the advertised address when given; otherwise the listener's, left out
    // when a wildcard or loopback bind names nothing another host can reach,
    // with an IPv6 literal bracketed for the URL
    const leaderAddress = advertiseAddress ??
      (isUnreachableBindHost(host)
        ? undefined
        : `${tlsEnabled ? "https" : "http"}://${
          host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
        }:${port}`);
    // a node with an address of its own is one of a team, whose leader may not
    // have recorded its address yet
    if (
      v3Location !== undefined && v3Follows &&
      (options.hostedWorkspace === true || leaderAddress === undefined)
    ) {
      const other = await unreachableServeLeader({
        lease: () => v3WriterLeaseHolder(v3Location.path),
        leader: () => v3ServeControlPlaneAt(v3Location).get(SERVE_LEADER_KEY),
      });
      if (other !== undefined && options.hostedWorkspace === true) {
        // exits 75, which a host retries without counting a crash
        throw new UserError(hostedFollowRefusal(other), V3_WRITER_BUSY_CODE);
      }
      if (other !== undefined) {
        logger.warn(
          "Another swamp serve ({holder}, pid {pid}) already serves this repository's datastore and publishes no address to follow, so /ready stays 503 until it stops and this serve takes over. Stop that serve, or run swamp serve workspace suspend for its workspace if a serve host runs it",
          { holder: other.holder, pid: other.pid },
        );
      }
    }
    if (v3Location !== undefined && v3Follows) {
      const refusal = await followerCleartextRefusal(
        () => v3ServeControlPlaneAt(v3Location).get(SERVE_LEADER_KEY),
        merged.allowCleartextAdvertise,
      );
      if (refusal !== undefined) throw new UserError(refusal);
    }
    // serve's own model and workflow-run locks for the CLI's serve upstream, so
    // client work and serve runs exclude each other; on v3 the leases live in
    // the control plane under the writer fence so a new leader adopts them
    const keptLeases = v3Location === undefined
      ? undefined
      : new ControlPlaneLeaseStore(v3ServeControlPlaneAt(v3Location));
    const datastoreApiLocks = new DatastoreLockLeases({
      ...(v3Location !== undefined && keptLeases !== undefined
        ? {
          persistence: {
            store: keptLeases,
            leaderFence: () => v3WriterFence(v3Location.path),
            handover: {
              store: keptLeases,
              leads: () => v3WriterLeaseConfirmed(v3Location.path),
            },
          },
          // a node no peer can reach serves alone
          ...(leaderAddress !== undefined
            ? {
              takeoverGrace: {
                store: new ControlPlaneCommandLeaseTtlStore(
                  v3ServeControlPlaneAt(v3Location),
                ),
                leads: () => v3WriterLeaseConfirmed(v3Location.path),
                address: leaderAddress,
              },
            }
            : {}),
        }
        : {}),
      createLock: async (target) =>
        asTryLock(
          target.kind === "model"
            ? await createModelLock(
              datastoreConfig,
              target.modelType,
              target.modelId,
            )
            : await createWorkflowRunLock(datastoreConfig, target.runId),
        ),
    });
    // serve's own runs take a behavior's lock only once no kept lease on it is
    // still being adopted
    if (v3Location !== undefined) {
      setOwnLockGate((lockKey, maxWaitMs) =>
        datastoreApiLocks.whenAdopted(lockKey, maxWaitMs)
      );
    }
    // takes over the leases the previous leader left; a lease whose
    // partition recorded a later fence was superseded and is not adopted
    const adoptKeptLeases = async (
      location: V3DatastoreConfig,
      takeover: boolean,
    ) => {
      await datastoreApiLocks.adopt({
        takeover,
        leaseFenceOf: async (target) =>
          (await leaseBaseOf(
            v3DatastoreFor(resolvedRepoDir, location),
            repoContext.workflowRunRepo,
            target,
          )).leaseFence,
      });
    };
    let v3Replication = v3Location !== undefined && !v3Follows
      ? startV3ReplicationUpkeep(resolvedRepoDir, v3Location)
      : undefined;
    const confirmReplicated = v3Location !== undefined &&
        v3ReplicatesAt(v3Location.path)
      ? ((path: string) => (deadlineAt?: number) =>
        confirmV3Replicated(path, deadlineAt))(v3Location.path)
      : undefined;
    const replicationMark = confirmReplicated !== undefined &&
        v3Location !== undefined
      ? ((path: string) => () => v3CommitMark(path))(v3Location.path)
      : undefined;

    let configPoller: ConfigPoller | null = null;
    let serveCommitEffects: ServeCommitEffects | undefined;
    let accessDataPoller: AccessDataPoller | null = null;
    let policyReleasePublisher: PolicyReleasePublisher | undefined;
    let integrationDataPoller: AccessDataPoller | null = null;
    let delegationDataPoller: AccessDataPoller | null = null;
    let runtimeDataPoller: RuntimeDataPoller | null = null;
    let repoMarker = null;
    try {
      const markerRepo = new RepoMarkerRepository();
      repoMarker = await markerRepo.read(RepoPath.create(resolvedRepoDir));
    } catch {
      // Not in a swamp repo or marker unreadable — resolveModelsDir(null) returns the default
    }
    const managedConfigWarning = teamModeManagedConfigWarning(
      datastoreEngine,
      repoMarker?.datastore?.managedConfig,
    );
    if (managedConfigWarning !== undefined) {
      logger.warn(managedConfigWarning);
    }
    const hubClaimWarning = unclaimedHubWarning(
      datastoreEngine,
      federationHubEnabled(merged.federation),
      v3Location !== undefined &&
        peekV3DatastoreOwner(resolvedRepoDir, v3Location) !== undefined,
    );
    if (hubClaimWarning !== undefined) logger.warn(hubClaimWarning);
    const extensionLockfilePath = managedLockfilePath;

    const dispatchRegistry = new DispatchRegistry();
    const capabilityService = new CapabilityService({
      repoDir: resolvedRepoDir,
      repoContext,
      dispatches: dispatchRegistry,
    });
    const instanceId = crypto.randomUUID();
    const serveHandover = new ServeHandover(instanceId);
    const leaderSteppingDown = new LeaderSteppingDown();
    const pendingRunOwner: PendingRunOwner = {
      instanceId,
      pid: Deno.pid,
      host: processHostIdentity(),
    };
    const bundleRegistry = new BundleRegistry();
    const dispatchService = new DispatchService({
      repoDir: resolvedRepoDir,
      repoContext,
      dispatches: dispatchRegistry,
      bundles: bundleRegistry,
      queueTimeoutMs,
      dispatchEnvAllow,
      owner: pendingRunOwner,
    });
    let verifyOnEnroll = merged.verifyOnEnroll;
    const gateSession = currentAuthGateSession();
    const gatePassKeeper = gateSession
      ? createGatePassKeeper(
        gateSession.deps,
        gateSession.outcome.kind === "pass"
          ? gateSession.outcome.handoff
          : undefined,
      )
      : undefined;
    // Armed detached so the keeper's checks never join swamp.cli's trace.
    runDetached(() => gatePassKeeper?.start(GATE_PASS_KEEPER_INTERVAL_MS));
    // bound once boot builds the owner check below
    const workerOwnerCheck: { alive?: PendingOwnerAlive } = {};
    const sourceRuns = new SourceRuns();
    const workerGateway = new WorkerGateway({
      workerOwnerAlive: (owner) =>
        workerOwnerCheck.alive?.(owner) ?? Promise.resolve(true),
      acceptsWorkers: () => !isFollowing(),
      owner: pendingRunOwner,
      repoDir: resolvedRepoDir,
      repoContext,
      capabilityService,
      sourceRuns,
      ...(syncService
        ? {
          pushWorkerRecords: () =>
            withSyncGate(syncGate, () =>
              pushNamespace(
                syncService,
                isCustomDatastoreConfig(datastoreConfig)
                  ? datastoreConfig.namespace
                  : undefined,
                pushBoundOf(datastoreConfig),
              )),
        }
        : {}),
      onWorkerIdle: (worker) => dispatchService.notifyWorkerIdle(worker),
      onGraceExpired: (worker) => dispatchService.notifyGraceExpired(worker),
      onWorkerRemoved: (worker) => {
        sourcePlacements.workerRemoved(worker);
        dispatchService.notifyWorkerRemoved(worker);
      },
      onWorkerEnrolled: (worker) =>
        dispatchService.notifyWorkerEnrolled(worker),
      onWorkerDraining: (worker) =>
        dispatchService.notifyWorkerDraining(worker),
      onWorkerVerifyFailed: (worker) =>
        dispatchService.notifyWorkerVerifyFailed(worker),
      // reload changes it; each enrollment reads the one in force
      get verifyOnEnroll() {
        return verifyOnEnroll;
      },
      reservedLabelKeys: reservedWorkerLabels,
      gatePass: () => {
        const pass = gatePassKeeper?.current();
        return pass ? formatOrchestratorGatePass(pass) : undefined;
      },
      readTokenSecret: async (vaultName, secretKey, purpose) =>
        await (await VaultService.fromRepository(resolvedRepoDir, {
          vaultsDir,
        }))
          .get(
            vaultName,
            secretKey,
            purpose === "verify"
              ? "serve:worker-token-verify"
              : purpose === "redeem"
              ? ENROLLMENT_TOKEN_REDEEM_PURPOSE
              : "serve:worker-token-rotate",
          ),
      verifyWorker: async (workerName) => {
        const probe = await dispatchFleetProbe(
          dispatchService,
          repoContext.unifiedDataRepo,
          workerName,
          "verify-on-enroll",
          AbortSignal.timeout(60_000),
        );
        if (probe.status === "pass") {
          return { ok: true };
        }
        return {
          ok: false,
          failureReason: probe.status === "error"
            ? probe.error ?? "probe error"
            : (probe.failures ?? []).join("; ") || "probe failed",
        };
      },
    });
    const sourcePlacements = new SourcePlacements({
      gateway: workerGateway,
      runs: sourceRuns,
      bundles: bundleRegistry,
      holdMs: DEFAULT_GRACE_WINDOW_MS,
      now: Date.now,
    });
    dispatchService.bindGateway(workerGateway);
    setRemoteStepDispatcher(dispatchService);
    setEnrollmentTokenWriteOrdering((fn) =>
      workerGateway.orderTokenMethodRun(fn)
    );
    setWorkerPoolReader(createServeWorkerPoolReader({
      gateway: workerGateway,
      query: (predicate, options) =>
        repoContext.dataQueryService.query(predicate, options),
      namespace: repoContext.unifiedDataRepo.namespace,
      queueTimeoutMs: () => dispatchService.queueTimeoutMs,
    }));
    if (merged.remoteOnly) {
      setRemoteOnlyMode(true);
      logger.info(
        "Remote-only mode enabled — all steps require explicit placement",
      );
    }
    if (maxSignalWaitTimeoutSeconds !== undefined) {
      logger.info(
        "Longest wait_for_signal timeout: {seconds}s — a step that asks for more fails when it would start waiting",
        { seconds: maxSignalWaitTimeoutSeconds },
      );
    }
    if (merged.autoResume) {
      logger.info(
        "Auto-resume enabled — runs resume once every approval gate is decided and every wait for a signal is settled, for workflows that declare no inputs (a workflow with inputs must set autoResume: true)",
      );
    }
    const dataPlane = new DataPlane({
      repoDir: resolvedRepoDir,
      repoContext,
      // same default vault as run deps, so a worker's sensitive write lands in
      // the vault the pre-run check approved
      createVaultService: () =>
        VaultService.fromRepository(resolvedRepoDir, {
          defaultVaultName: repoMarker?.defaultVault,
        }),
      sessions: workerGateway.sessions,
      dispatches: dispatchRegistry,
      bundles: bundleRegistry,
      sourceRuns,
      workerReads: capabilityService,
      onFirstWrite: (dispatch) => dispatchService.recordFirstWrite(dispatch),
    });
    dispatchService.setOnDispatchEnd((dispatchId) =>
      dataPlane.releaseDispatch(dispatchId)
    );
    dispatchService.setWrittenVersionsSource((dispatchId) =>
      dataPlane.writtenVersions(dispatchId, DISPATCH_WRITES_SETTLE_TIMEOUT_MS)
    );

    // boot and the config poller fetch pinned extensions by one rule
    const restorePinned = (
      options: {
        signal?: AbortSignal;
        logFailures?: boolean;
        remedy?: string;
      } = {},
    ) =>
      withSpan(
        "swamp.serve.extension_restore",
        {},
        () =>
          restorePinnedExtensions({
            repoDir: resolvedRepoDir,
            lockfilePath: extensionLockfilePath,
            localLockfilePath: transitionalLocalLockfilePath(
              resolvedRepoDir,
              repoMarker,
              extensionLockfilePath,
            ),
            install: createPinnedExtensionInstaller(
              resolvedRepoDir,
              extensionLockfilePath,
            ),
            ...options,
          }),
      );
    // pull config/ and auto-definitions/ before loading extensions: loaders scan
    // managed dirs, and model resolution needs definitions prior serve instances
    // created. v3 has no sync service but still restores pulled sources here.
    if (repoMarker?.datastore?.managedConfig) {
      await pullManagedConfigAtBoot({
        syncService,
        namespace: isCustomDatastoreConfig(datastoreConfig)
          ? datastoreConfig.namespace
          : undefined,
        catalogInvalidate: () => repoContext.catalogStore.invalidate(),
        extensionWorkflowRepo: repoContext.extensionWorkflowRepo,
        repoDir: resolvedRepoDir,
        lockfilePath: extensionLockfilePath,
        restoreMissingExtensions: async () => {
          await restorePinned();
        },
      });
    }
    // The extension set the registries load below. The config poller reloads
    // only when the tier lockfile's hash moves away from it. An unreadable
    // lockfile leaves the baseline to the poller's first poll.
    const bootLockfileHash = repoMarker?.datastore?.managedConfig
      ? await computeFileContentHashIfExists(extensionLockfilePath).catch(() =>
        undefined
      )
      : undefined;
    const recordPulledTypes = () =>
      seedPulledTypeSnapshot(resolvedRepoDir, extensionLockfilePath)
        .catch((error: unknown) => {
          logger.warn(
            "Could not record the pulled extension types at boot; an extension removed before the next reload may stay registered until serve restarts: {error}",
            { error: error instanceof Error ? error.message : String(error) },
          );
        });
    await recordPulledTypes();

    // shared by serve reload and the config poller so a polled-in extension
    // registers its workflows without a manual reload; rescan is bound after
    // the scheduler starts
    const scheduledWorkflows: { rescan?: () => Promise<void> } = {};
    const extWorkflowRepo = repoContext.extensionWorkflowRepo;
    const reloadExtensionWorkflows = extWorkflowRepo
      ? async (): Promise<number> => {
        const count = await refreshExtensionWorkflowDirs(
          extWorkflowRepo,
          resolvedRepoDir,
          extensionLockfilePath,
        );
        await scheduledWorkflows.rescan?.();
        return count;
      }
      : undefined;

    await Promise.all([
      modelRegistry.ensureLoaded(),
      vaultTypeRegistry.ensureLoaded(),
      datastoreTypeRegistry.ensureLoaded(),
      reportRegistry.ensureLoaded(),
      webhookTypeRegistry.ensureLoaded(),
      auditSinkTypeRegistry.ensureLoaded(),
      eventSourceTypeRegistry.ensureLoaded(),
    ]);
    await recordPulledTypes();
    // the first check of local models records their current state so the first
    // run does not pay for it
    await refreshLocalModelsForRun();
    bootTrace.phase("extensions");
    // an auto-install takes its turn with that refresh and hot-reload, so a
    // run's refresh never rebundles a half-installed extension
    getAutoResolver()?.setInstallScheduler(withExtensionMutation);
    // an auto-installed extension's workflows are found without a reload
    if (reloadExtensionWorkflows) {
      getAutoResolver()?.setAfterInstall(reloadExtensionWorkflows);
    }

    if (authConfig.mode !== "none") {
      const findings = findIneffectiveRestrictions({
        restrictedModelTypes: merged.restrictedModelTypes,
        restrictedCommands: merged.restrictedCommands,
        requestTypes: new Set(
          serverRequestPayloadFields({
            federationHub: federationHubEnabled(merged.federation),
            federationMember: federationMemberEnabled(merged.federation),
          }).keys(),
        ),
        isKnownModelType: (type) => modelRegistry.has(type),
      });
      for (const finding of findings) {
        logger.warn("{warning}", { warning: finding.message });
      }
    }

    const datastoreClass = classifyDatastore(
      isCustomDatastoreConfig(datastoreConfig)
        ? {
          customType: datastoreConfig.type,
          hasControlPlane: v3Location !== undefined ||
            !!syncService?.capabilities?.().controlPlane,
        }
        : { customType: undefined, hasControlPlane: false },
    );

    let vaultClass: VaultClassification = { kind: "none" };
    try {
      const vaultRepo = new YamlVaultConfigRepository(resolvedRepoDir);
      const vaults = await vaultRepo.findAll();
      vaultClass = classifyVaults(vaults.map((v) => v.type));
    } catch (e: unknown) {
      logger.warn("Could not probe vault configuration: {error}", {
        error: e instanceof Error ? e.message : String(e),
      });
    }

    const deploymentMode = resolveDeploymentMode(datastoreClass, vaultClass);

    if (datastoreClass.kind === "remote") {
      const cpLabel = datastoreClass.hasControlPlane
        ? "available"
        : "not available";
      logger.info(
        `Datastore: ${datastoreClass.type} (control-plane: ${cpLabel})`,
      );
    } else {
      logger.info("Datastore: filesystem");
    }
    if (vaultClass.kind === "remote") {
      logger.info(`Vault: ${vaultClass.type}`);
    }
    for (const warning of deploymentMode.warnings) {
      logger.warn(warning);
    }
    if (deploymentMode.mode === "durable") {
      logger.info("Mode: durable — runs survive instance replacement");
    } else if (deploymentMode.mode === "durable (limited)") {
      logger.info(
        "Mode: durable (limited) — runs survive but secret-dependent workflows may fail",
      );
    } else {
      logger.info("Mode: local — runs survive process restart");
    }

    const modelsDir = join(resolvedRepoDir, "models");
    const autoDefDir = repoContext.autoDefinitionsDir;
    const grantTypeDir = GRANT_MODEL_TYPE.toDirectoryPath();
    const grantSourceDir = join(modelsDir, grantTypeDir);
    const migrationResult = await migrateGrantDefinitions(
      grantSourceDir,
      join(autoDefDir, grantTypeDir),
    );
    if (migrationResult.moved > 0) {
      logger
        .info`Migrated ${migrationResult.moved} grant definition(s) from models/ to .swamp/auto-definitions/`;
      await cleanupEmptyParentDirs(
        join(grantSourceDir, "_placeholder"),
        modelsDir,
      );
    }

    const tokenTypeDir = SERVER_TOKEN_MODEL_TYPE.toDirectoryPath();
    const tokenSourceDir = join(modelsDir, tokenTypeDir);
    const tokenMigrationResult = await migrateGrantDefinitions(
      tokenSourceDir,
      join(autoDefDir, tokenTypeDir),
    );
    if (tokenMigrationResult.moved > 0) {
      logger
        .info`Migrated ${tokenMigrationResult.moved} server-token definition(s) from models/ to .swamp/auto-definitions/`;
      await cleanupEmptyParentDirs(
        join(tokenSourceDir, "_placeholder"),
        modelsDir,
      );
    }

    // mark each migrated file by path and push once: a bare markDirty() would
    // walk the whole cache, and marking destination directories would delete
    // remotely any definition a partial startup pull left missing
    const migratedPaths = [
      ...migrationResult.movedPaths,
      ...tokenMigrationResult.movedPaths,
    ];
    if (syncService && migratedPaths.length > 0) {
      const namespace = isCustomDatastoreConfig(datastoreConfig)
        ? datastoreConfig.namespace
        : undefined;
      for (const path of migratedPaths) {
        await repoContext.markDirty?.(path);
      }
      await syncService.pushChanged({ namespace });
    }

    const caps = syncService?.capabilities?.();
    const hasRemoteControlPlane = !!(caps?.controlPlane &&
      syncService?.controlPlaneStore) || v3Location !== undefined;

    if (!hasRemoteControlPlane) {
      if (heartbeatIntervalMs !== undefined) {
        logger.warn(
          "--heartbeat-interval has no effect without a control-plane-capable datastore",
        );
      }
      if (staleTtlMs !== undefined) {
        logger.warn(
          "--stale-ttl has no effect without a control-plane-capable datastore",
        );
      }
      if (reconciliationIntervalMs !== undefined) {
        logger.warn(
          "--reconciliation-interval has no effect without a control-plane-capable datastore",
        );
      }
    }

    // The access and runtime pollers start whenever a sync service exists,
    // and the config poller whenever managedConfig is active, so this is a
    // different gate from the control-plane flags above.
    if (
      !syncService && !repoMarker?.datastore?.managedConfig &&
      datastorePollIntervalMs !== undefined
    ) {
      logger.warn(
        "--datastore-poll-interval has no effect without a remote datastore or managedConfig",
      );
    }

    if (hasRemoteControlPlane) {
      const effectiveStaleTtl = staleTtlMs ?? DEFAULT_STALE_TTL_MS;
      const effectiveHeartbeat = heartbeatIntervalMs ??
        DEFAULT_HEARTBEAT_INTERVAL_MS;
      if (effectiveStaleTtl < effectiveHeartbeat * 2) {
        const staleTtlLabel = staleTtlRaw ?? `${DEFAULT_STALE_TTL_MS}ms`;
        const heartbeatLabel = heartbeatIntervalRaw ??
          `${DEFAULT_HEARTBEAT_INTERVAL_MS}ms`;
        throw new UserError(
          `--stale-ttl (${staleTtlLabel}) must be at least 2x --heartbeat-interval (${heartbeatLabel}), ` +
            "otherwise live instances will appear stale",
        );
      }
    }

    if (hasRemoteControlPlane) {
      logger.info(
        "HA: detached runs, pending-run durability, instance heartbeat, continuous reconciliation",
      );
    } else {
      logger.info(
        "HA: detached runs, pending-run durability (no remote control-plane — heartbeat and reconciliation disabled)",
      );
    }

    // Bind namespace and migrate control-plane records before creating the
    // store that all downstream consumers share. The S3/GCS extensions
    // capture controlPrefixPath at controlPlaneStore() construction time
    // for list(), so the store must be created after namespace binding.
    const serveNamespace = isCustomDatastoreConfig(datastoreConfig)
      ? datastoreConfig.namespace
      : undefined;
    let runRecordsCurrentAtBoot = !isCustomDatastoreConfig(datastoreConfig) ||
      v3Location !== undefined;
    if (hasRemoteControlPlane && syncService) {
      let rootRecords: ReadonlyMap<string, Uint8Array> = new Map();
      let rootReadErrors: RootControlPlaneRead["errors"] = [];
      const rootStore = serveNamespace
        ? openRootControlPlaneStore(resolvedRepoDir, datastoreConfig)
        : undefined;
      if (rootStore) {
        ({ records: rootRecords, errors: rootReadErrors } =
          await readRootControlPlane(rootStore));
      }

      // a managedConfig instance has no state but its datastore, so it retries
      // a failed hydration then refuses to start rather than serve from a
      // partial cache
      const hydrationSignal = () => AbortSignal.timeout(hydrationTimeoutMs);
      const hydration = await hydrateLocalCache({
        syncService,
        catalogInvalidate: () => repoContext.catalogStore.invalidate(),
        namespace: serveNamespace,
        ...(repoMarker?.datastore?.managedConfig
          ? { required: { attemptSignal: hydrationSignal } }
          : { signal: hydrationSignal() }),
      });
      runRecordsCurrentAtBoot = hydration.ok;

      if (serveNamespace && rootReadErrors.length > 0) {
        const namespacedStore = syncService.controlPlaneStore!();
        const sentinel = await namespacedStore.get(ROOT_IMPORT_SENTINEL);
        if (sentinel) {
          for (const { prefix, error } of rootReadErrors) {
            logger.debug(
              "Root read failed for {prefix} (migration already complete): {error}",
              { prefix, error: error.message },
            );
          }
        } else {
          throw new Error(
            `Cannot complete namespace migration: root control-plane read failed for ` +
              `${rootReadErrors.map((e) => e.prefix).join(", ")}: ` +
              rootReadErrors[0].error.message,
          );
        }
      }

      if (serveNamespace && rootStore && rootReadErrors.length === 0) {
        const imported = await importRootControlPlane(
          rootRecords,
          syncService.controlPlaneStore!(),
        );
        if (imported.created > 0) {
          logger.info(
            "Migrated {count} control-plane record(s) from root to namespace {namespace}",
            { count: imported.created, namespace: serveNamespace },
          );
        }
        if (imported.tokenSecretsSkipped > 0) {
          logger.warn(
            "{count} token secret(s) at the datastore root were not imported into namespace {namespace}: the namespace or the root uses an external token key, which the import cannot re-encrypt with, or a secret did not decrypt under the root's key. Mint those tokens again in the namespace.",
            {
              namespace: serveNamespace,
              count: imported.tokenSecretsSkipped,
            },
          );
        }
      }

      // The namespace move copies root token-secrets but never deletes them.
      // With an external key configured, a co-located key left at the root
      // still decrypts every token secret minted before the move.
      if (
        serveNamespace &&
        configFile?.["token-secrets"] !== undefined &&
        hasCoLocatedTokenKey(rootRecords)
      ) {
        logger.error(
          "The datastore root still holds a co-located token encryption key and token secrets under _control/token-secrets/, copied into namespace {namespace} but never removed. Anyone with read access to the datastore can decrypt every token secret that existed before the namespace move. Delete _control/token-secrets/ at the datastore root once no swamp serve without a namespace uses it, then rotate those tokens.",
          { namespace: serveNamespace },
        );
      }
    }

    // every reload path refreshes it, so webhook deliveries judge trust on the
    // list in force rather than the one serve started with
    let trustedCollectives: readonly string[] = await loadTrustedCollectives(
      resolvedRepoDir,
    );
    const trustedCollectivesUpdater = (next: readonly string[]) => {
      trustedCollectives = next;
    };

    // set once serve is listening; declared here so the poller never reads it
    // before it exists
    let sharedServeReloadOptions:
      | ((context: WebhookApplyContext) => ServeReloadOptions)
      | undefined = undefined;
    if (repoMarker?.datastore?.managedConfig) {
      const extensionDiscoverer = createExtensionDiscoverer({
        lockfilePath: extensionLockfilePath,
        repoDir: resolvedRepoDir,
      });
      configPoller = new ConfigPoller({
        syncService,
        syncGate,
        pollIntervalMs: datastorePollIntervalMs,
        catalogInvalidate: () => repoContext.catalogStore.invalidate(),
        lockfileHash: () =>
          computeFileContentHashIfExists(extensionLockfilePath),
        baselineLockfileHash: bootLockfileHash,
        extensionReloader: createManagedConfigExtensionReloader({
          // a follower cannot be reached by extension install --server, which
          // lands on the leader
          restore: (signal) =>
            restorePinned({
              signal,
              logFailures: false,
              remedy: POLLER_RESTORE_REMEDY,
            }),
          reload: async () => {
            // the shared options exist once serve is listening; a poll before
            // then reloads extensions only
            const result = await performServeReload(
              resolvedRepoDir,
              extensionLockfilePath,
              sharedServeReloadOptions?.({ trigger: "poll" }) ?? {
                extensionDiscoverer,
                workflowReloader: reloadExtensionWorkflows,
                trustedCollectivesUpdater,
              },
            );
            if (result.success && result.reloadedCount > 0) {
              logger.info(
                "Config poller: reloaded {count} extension type(s)",
                { count: result.reloadedCount },
              );
            }
            const status = serveReloadStatus(result);
            // A successful reload's errors are soft (one discoverer failed)
            // and logged here. A failed reload's go to the poller, which
            // warns only on its first and last attempt.
            if (status === "ok") {
              for (const err of result.errors) {
                logger.warn`Config poller extension reload: ${err}`;
              }
            }
            return {
              status,
              errors: status === "failed" ? result.errors : [],
            };
          },
        }),
        namespace: serveNamespace,
      });
      configPoller.start();
    }

    // create the control-plane store after namespace binding: ensureBound()
    // resolves controlPrefixPath lazily to {namespace}/_control/ instead of the
    // root
    let controlPlaneStore: ControlPlaneStore;
    if (v3Location !== undefined) {
      // shared by every serve node of the datastore; what the checkout kept
      // before team mode moves in once, so an upgrade keeps server tokens and
      // dashboard sessions
      const shared = v3ServeControlPlaneAt(v3Location);
      await importCheckoutControlPlane(
        new FileSystemControlPlaneStore(swampPath(resolvedRepoDir)),
        shared,
      );
      controlPlaneStore = shared;
      logger.info(
        "Control-plane store: the v3 datastore, shared by its serve nodes",
      );
      // a node that leads from boot adopts the explicit leases kept before it
      // before it listens; a follower adopts them when it takes the lead
      if (!v3Follows) await adoptKeptLeases(v3Location, false);
    } else if (hasRemoteControlPlane && syncService?.controlPlaneStore) {
      controlPlaneStore = syncService.controlPlaneStore();
      logger.info("Control-plane store: remote datastore");
    } else {
      controlPlaneStore = new FileSystemControlPlaneStore(
        swampPath(resolvedRepoDir),
      );
      logger.info("Control-plane store: local filesystem fallback");
    }

    const signalWaitSupport = resolveSignalWaitSupport(
      datastoreConfig,
      syncService,
      {
        namespaceBound: true,
        runsInDatastore: runsLiveInDatastore(
          new DefaultDatastorePathResolver(resolvedRepoDir, datastoreConfig),
        ),
        v3: v3Location,
      },
    );
    // only evaluations with no forwarded writer run with --last-evaluated on a
    // v3 datastore, which team members' clients forward to
    if (v3Location !== undefined) {
      repoContext.takesForwardedRunRecords = true;
      repoContext.workflowRunRepo.recordsAreForwarded = true;
      repoContext.evaluationTrust = v3EvaluationTrust(
        v3DatastoreFor(resolvedRepoDir, v3Location),
        repoContext,
      );
    }
    repoContext.retentionWatermarks = resolveRetentionWatermarks(
      datastoreConfig,
      syncService,
      { namespaceBound: true, v3: v3Location },
    );
    attachSignalWaits(
      repoContext,
      signalWaitSupport.supported
        ? {
          ...signalWaitSupport,
          maxTimeoutSeconds: maxSignalWaitTimeoutSeconds,
        }
        : signalWaitSupport,
    );

    // serve-internal secrets live in an encrypted control-plane vault; with a
    // serve.yaml token-secrets block the key comes from that vault, never the
    // datastore, and serve refuses to start if it cannot be read
    const { initializeControlPlaneVault } = await import(
      "../../domain/vaults/control_plane_vault_init.ts"
    );
    const { provider: tokenSecretsProvider } =
      await initializeControlPlaneVault(
        controlPlaneStore,
        hasRemoteControlPlane,
        {
          tokenSecretsKey: parseTokenSecretsKeyConfig(
            configFile,
            serveConfigPath ?? SERVE_CONFIG_PATH,
          ),
          vaultService: () =>
            VaultService.fromRepository(resolvedRepoDir, {
              defaultVaultName: repoMarker?.defaultVault,
            }),
        },
      );

    const teamPeerKey = v3Location !== undefined
      ? new TeamPeerKey(tokenSecretsProvider)
      : undefined;

    const healthResult = await checkTokenHealth({
      tokenSecretsProvider,
      hasRemoteControlPlane,
    });

    // a shared control plane keeps token secrets in the datastore: a co-located
    // key lets read access decrypt every secret, and in team mode write access
    // sign a leader record that followers forward credentials to; warn, never refuse
    const tokenKeyWarning = await coLocatedTokenKeyWarningFor(
      controlPlaneStore,
      {
        sharedControlPlane: hasRemoteControlPlane,
        team: v3Location !== undefined &&
          (advertiseAddress !== undefined || v3Follows),
      },
    );
    if (tokenKeyWarning !== undefined) logger.warn(tokenKeyWarning);

    const refreshTokenRecord = serverTokenRecordRefreshOver(
      datastoreConfig,
      syncService,
      repoContext,
      (fn) => withSyncGate(syncGate, fn),
    );
    setServerTokenRecordRefresh(refreshTokenRecord);
    await sweepTokenConsistency({
      repoContext,
      tokenSecretsProvider,
      ...(refreshTokenRecord ? { refreshRecord: refreshTokenRecord } : {}),
      knownUndecryptable: new Set(healthResult.undecryptable),
      probeVaultSecret: async (vaultName, secretKey) => {
        try {
          const vs = await VaultService.fromRepository(resolvedRepoDir, {
            defaultVaultName: repoMarker?.defaultVault,
          });
          await vs.get(vaultName, secretKey, "serve:token-consistency-probe");
          return true;
        } catch {
          return false;
        }
      },
    });

    // Only OAuth mode uses the collective key, so a misconfigured key source
    // must not stop serve from starting in none or token mode.
    const clubApiKey = authConfig.mode === "oauth"
      ? resolveApiKey() ?? null
      : null;
    // the name map reload resolves allowed-users against, once startup has it
    let oauthNameCache: Record<string, string> | undefined;
    let storeOauthNameCache:
      | ((cache: Record<string, string>) => Promise<void>)
      | undefined;
    // undefined when the vault cannot answer, so nothing is written back
    let readOauthNameCache:
      | (() => Promise<Record<string, string> | undefined>)
      | undefined;
    let allowedUsersConfigured: readonly string[] = [];
    let allowedUsersDeferred = false;
    const oauthClientName = merged.oauthClientName ??
      `swamp-serve-${basename(resolvedRepoDir)}-${Deno.hostname()}`.slice(
        0,
        128,
      );

    // read before the OAuth block so a username a grant file names first gets a
    // lookup token; no literal reader here, since the policy snapshot loader
    // reports type spellings and a second read would warn twice
    const grantFiles = await readServeGrantFiles(resolvedRepoDir, {
      grantsFile: merged.grantsFile,
      grantsDir: merged.grantsDir,
      validateCondition: validateGrantCondition,
    });
    const grantFileUsernames = serveGrantFileUsernames(grantFiles);

    let oauthClientSecret = "";
    let oauthClientSupplied = false;
    const resolvedUserNames: Record<string, string> = {};
    // Names OAuth logins and their tokens give, so a user admitted through a
    // collective or group is named like a configured one.
    const rememberUsernames: UsernamesResolved = (usernamesBySub) =>
      Object.assign(resolvedUserNames, usernamesBySub);
    // A token only names a user serve does not know yet; see
    // addUnknownUsernames.
    const rememberTokenUsernames: UsernamesResolved = (usernamesBySub) =>
      addUnknownUsernames(resolvedUserNames, usernamesBySub);
    // Outside OAuth mode a user principal is the username itself (token
    // auth) or there is none, so a username: subject cannot be resolved.
    let endStartupGrantLookups = (): void => {};
    let grantUsernameResolver: GrantUsernameResolver = unresolvableUsernames(
      usernameSubjectsNeedOAuthMessage(authConfig.mode),
    );
    // a hosted workspace's log is read by callers who may not see a code, so the host is told instead
    const reportsGrants = options.hostedWorkspace === true && isJson;
    const grantPrompt = async (
      log: (url: string, userCode: string) => void,
    ): Promise<
      Pick<DeviceGrantOptions, "onPending" | "onEnded" | "expiredCode">
    > => {
      if (!reportsGrants) {
        return { onPending: ({ url, userCode }) => log(url, userCode) };
      }
      const { hostedGrantPrompt } = await import(
        "../../serve/hosted_grant_prompt.ts"
      );
      return hostedGrantPrompt(writeServeJsonLine);
    };
    if (authConfig.mode === "oauth") {
      const oauthVaultService = await VaultService.fromRepository(
        resolvedRepoDir,
        { defaultVaultName: repoMarker?.defaultVault },
      );
      const { createOAuthSecretReader } = await import(
        "../../serve/oauth_secret_migration.ts"
      );
      let credentials;
      try {
        const suppliedClientSecret = resolveOAuthClientSecret(
          options.oauthClientSecretFile as string | undefined,
        );
        oauthClientSupplied = suppliedClientSecret !== undefined;
        const readOAuthSecret = createOAuthSecretReader(
          oauthVaultService,
          TOKEN_SECRETS_VAULT_NAME,
          { clientSupplied: oauthClientSupplied },
        );
        credentials = await resolveOAuthClientCredentials(
          {
            getVaultSecret: (_v, k) => readOAuthSecret(k),
            putVaultSecret: (_v, k, val) =>
              oauthVaultService.put(TOKEN_SECRETS_VAULT_NAME, k, val),
            registerClient: async (providerUrl, signal) => {
              if (clubApiKey) {
                const { registerClientWithApiKey } = await import(
                  "../../infrastructure/http/oauth_client_registration.ts"
                );
                const result = await registerClientWithApiKey(
                  providerUrl,
                  clubApiKey,
                  oauthClientName,
                  signal,
                );
                return {
                  clientId: result.clientId,
                  clientSecret: result.clientSecret,
                  accessToken: null,
                };
              }

              const { runDeviceGrant } = await import(
                "../../serve/device_grant.ts"
              );
              const { BOOTSTRAP_CLIENT_ID } = await import(
                "../../serve/oauth_registration.ts"
              );
              const tokenResponse = await runDeviceGrant({
                providerUrl,
                clientId: BOOTSTRAP_CLIENT_ID,
                failure: "OAuth bootstrap failed",
                ...await grantPrompt((url, userCode) =>
                  logger.info(
                    "First-time OAuth setup — visit {uri} and verify code: {code}",
                    { uri: url, code: userCode },
                  )
                ),
              });

              const resp = await fetch(
                `${providerUrl}/api/auth/oauth2/register`,
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "authorization": `Bearer ${tokenResponse.accessToken}`,
                  },
                  body: JSON.stringify({
                    client_name: oauthClientName,
                    redirect_uris: ["http://localhost"],
                    grant_types: ["authorization_code"],
                    scope: "openid profile email collectives",
                  }),
                  // the caller's signal has run through the wait for approval
                  signal: AbortSignal.timeout(60_000),
                },
              );
              if (!resp.ok) {
                const body = await resp.text().catch(() => "");
                throw new Error(
                  `OAuth client registration failed: ${resp.status} ${resp.statusText}${
                    body ? ` — ${body}` : ""
                  }`,
                );
              }
              const data = await resp.json();
              return {
                clientId: data.client_id as string,
                clientSecret: data.client_secret as string,
                accessToken: tokenResponse.accessToken,
              };
            },
          },
          authConfig.oauthProvider,
          TOKEN_SECRETS_VAULT_NAME,
          authConfig.oauthClientId,
          suppliedClientSecret,
          AbortSignal.timeout(300_000),
        );
      } catch (err) {
        if (err instanceof UserError) throw err;
        throw new UserError(
          `OAuth bootstrap: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      authConfig.oauthClientId = credentials.clientId;
      oauthClientSecret = credentials.clientSecret;
      logger.info(
        "OAuth client credentials resolved (clientId: {clientId})",
        { clientId: credentials.clientId },
      );

      const {
        assertAccessListsUsable,
        chooseResolutionMode,
        listUncachedNames,
        personalCollectivesAmongResolved,
        resolveAccessLists,
      } = await import("../../serve/oauth_access_list_resolution.ts");
      const cachedMap = credentials.resolvedAdmins ?? {};
      const resolutionMode = chooseResolutionMode(
        authConfig.admins,
        authConfig.allowedUsers,
        cachedMap,
      );

      let accessToken = credentials.accessToken;

      const { createOAuthGrantUsernameResolver, vaultGrantUsernamePinStore } =
        await import("../../serve/oauth_grant_username_pins.ts");
      const grantPinStore = vaultGrantUsernamePinStore({
        list: () => oauthVaultService.list(TOKEN_SECRETS_VAULT_NAME),
        get: (k) =>
          oauthVaultService.get(
            TOKEN_SECRETS_VAULT_NAME,
            k,
            "serve:grant-usernames",
          ),
        put: (k, val) =>
          oauthVaultService.put(TOKEN_SECRETS_VAULT_NAME, k, val),
      });
      const storedGrantPins = await grantPinStore.read();
      const newGrantNames = grantFileUsernames.filter((name) =>
        !Object.hasOwn(storedGrantPins.pinned, name) &&
        !Object.hasOwn(storedGrantPins.missing, name)
      );

      if (
        (resolutionMode === "full" || newGrantNames.length > 0) &&
        !accessToken
      ) {
        const missingNames = [
          ...listUncachedNames(
            authConfig.admins,
            authConfig.allowedUsers,
            cachedMap,
          ),
          ...newGrantNames.map((name) => `username:${name}`),
        ].join(", ");

        if (clubApiKey) {
          logger.info(
            "Using {source} to resolve admin/allowed-user usernames: {admins}",
            { source: apiKeySourceName(), admins: missingNames },
          );
          accessToken = clubApiKey;
        } else {
          logger.info(
            "OAuth user config changed — device grant required to resolve: {admins}",
            { admins: missingNames },
          );
          if (!reportsGrants) {
            logger.info(
              "A serve run by a process manager cannot complete a device grant; set SWAMP_API_KEY or --club-api-key-file so it can look usernames up",
            );
          }

          const { runDeviceGrant } = await import(
            "../../serve/device_grant.ts"
          );
          const { BOOTSTRAP_CLIENT_ID } = await import(
            "../../serve/oauth_registration.ts"
          );
          const tokenResponse = await runDeviceGrant({
            providerUrl: authConfig.oauthProvider,
            clientId: BOOTSTRAP_CLIENT_ID,
            failure: "OAuth re-registration failed",
            ...await grantPrompt((url, userCode) =>
              logger.info(
                "Visit {uri} and verify code: {code}",
                { uri: url, code: userCode },
              )
            ),
          });
          accessToken = tokenResponse.accessToken;
        }
      }

      const { resolveUsername } = await import(
        "../../serve/oauth_client.ts"
      );
      const { storeResolvedAdmins } = await import(
        "../../serve/oauth_registration.ts"
      );
      const resolution = await resolveAccessLists({
        admins: authConfig.admins,
        allowedUsers: authConfig.allowedUsers,
        cache: cachedMap,
        mode: resolutionMode,
        resolve: resolutionMode === "cached"
          ? null
          : (username) =>
            resolveUsername(
              authConfig.oauthProvider,
              username,
              accessToken!,
              AbortSignal.timeout(10_000),
            ),
        providerUrl: authConfig.oauthProvider,
        now: () => new Date().toISOString(),
      });

      for (const resolvedEntry of resolution.resolved) {
        const { kind, username, sub, fromCache } = resolvedEntry;
        if (kind === "admin") {
          logger.info(
            fromCache
              ? "Using cached admin resolution: {username} → user:{sub}"
              : "Resolved admin {username} to user:{sub}",
            { username, sub },
          );
        } else {
          logger.info(
            fromCache
              ? "Using cached allowed-user resolution: {username} → {sub}"
              : "Resolved allowed-user {username} to {sub}",
            { username, sub },
          );
        }
      }
      for (const u of resolution.unresolved) {
        if (u.kind === "admin") {
          if (u.reason !== undefined) {
            logger
              .error`Skipping admin ${u.entry}: ${u.reason}. Fix the name in --admins / auth.admins, or remove it.`;
          } else {
            logger
              .error`Skipping admin ${u.entry}: not found on ${authConfig.oauthProvider} since ${u.notFoundSince}. It stays skipped until removed from --admins / auth.admins. If the account exists now (swamp serve check-config), remove the name, restart, then add it back.`;
          }
        } else if (u.reason !== undefined) {
          logger
            .error`Skipping allowed-user ${u.entry}: ${u.reason}. Fix the name in --allowed-users / auth.allowed-users, or remove it.`;
        } else {
          logger
            .error`Skipping allowed-user ${u.entry}: not found on ${authConfig.oauthProvider} since ${u.notFoundSince}. It stays skipped until removed from --allowed-users / auth.allowed-users. If the account exists now (swamp serve check-config), remove the name, restart, then add it back.`;
        }
      }

      // matched against names already resolved: startup makes no lookups of its own
      for (
        const personal of personalCollectivesAmongResolved(
          authConfig.allowedCollectives,
          resolution.resolved,
        )
      ) {
        logger.warn(
          "Allowed collective {slug} is the personal collective of user {username}: swamp-club leaves personal collectives out of OAuth logins, so it admits no one. Add {username} to --allowed-users / auth.allowed-users to admit that user.",
          { slug: personal.slug, username: personal.username },
        );
      }

      // Refuse to start before persisting or applying anything, so a
      // refused start can never leave behind an unusable cache.
      assertAccessListsUsable(
        {
          admins: authConfig.admins,
          allowedUsers: authConfig.allowedUsers,
          allowedCollectives: authConfig.allowedCollectives,
        },
        resolution,
        authConfig.oauthProvider,
      );

      storeOauthNameCache = (cache) =>
        storeResolvedAdmins(
          {
            putVaultSecret: (_v, k, val) =>
              oauthVaultService.put(TOKEN_SECRETS_VAULT_NAME, k, val),
          },
          TOKEN_SECRETS_VAULT_NAME,
          cache,
        );
      // Written in either mode: dropping a removed name's record is what
      // lets it be looked up fresh if it is added back.
      if (resolution.cacheChanged) await storeOauthNameCache(resolution.cache);
      oauthNameCache = resolution.cache;
      allowedUsersConfigured = [...authConfig.allowedUsers];
      readOauthNameCache = () =>
        readStoredNameMap({
          list: () => oauthVaultService.list(TOKEN_SECRETS_VAULT_NAME),
          get: (key) =>
            oauthVaultService.get(
              TOKEN_SECRETS_VAULT_NAME,
              key,
              "serve:oauth-resolve",
            ),
        }, OAUTH_RESOLVED_ADMINS_KEY);

      authConfig.admins.splice(
        0,
        authConfig.admins.length,
        ...resolution.admins,
      );
      authConfig.allowedUsers.splice(
        0,
        authConfig.allowedUsers.length,
        ...resolution.allowedUsers,
      );
      // names recorded on earlier OAuth logins come first so a token minted
      // without one names a user who has logged in; freshly resolved names
      // replace them; a failed read only warns since names just label callers
      try {
        const tokenRecords = await repoContext.dataQueryService.query(
          `modelType == "${SERVER_TOKEN_MODEL_TYPE.normalized}" && name == "token-main"`,
          { loadAttributes: true },
        ) as import("../../domain/data/data_record.ts").DataRecord[];
        rememberUsernames(usernamesFromServerTokens(
          tokenRecords.flatMap((record) => {
            const parsed = ServerTokenSchema.safeParse(record.attributes);
            return parsed.success ? [parsed.data] : [];
          }),
        ));
      } catch (error) {
        logger.warn(
          "Could not read server tokens to learn user names; users admitted through a collective or group are shown by id until their next login: {error}",
          { error: error instanceof Error ? error.message : String(error) },
        );
      }
      Object.assign(resolvedUserNames, resolution.usernamesBySub);

      // Startup looks new grant-file usernames up with the token it has.
      // Once serve is running only the collective key can, since a reload
      // cannot complete a device grant.
      let grantLookupToken = accessToken ?? clubApiKey;
      grantUsernameResolver = createOAuthGrantUsernameResolver({
        store: grantPinStore,
        providerUrl: authConfig.oauthProvider,
        lookup: () => {
          const token = grantLookupToken;
          if (!token) return null;
          return (username, signal) =>
            resolveUsername(
              authConfig.oauthProvider,
              username,
              token,
              AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            );
        },
        noLookupMessage:
          "not looked up: a running serve looks new usernames up only with a collective API key (SWAMP_API_KEY or --club-api-key-file). Restart serve to look it up. Until then this file keeps its stored grants; it is tried again when it changes or serve restarts",
        onRecorded: (event) => {
          if (event.kind === "pinned") {
            logger
              .info`Pinned grant file username ${event.username} to user:${event.sub}`;
          } else if (event.kind === "missing") {
            logger
              .error`Grant file username ${event.username} not found on ${authConfig.oauthProvider}; recorded as missing`;
          } else {
            logger
              .info`Forgot grant file username ${event.username}: no grant file names it`;
          }
        },
      });
      endStartupGrantLookups = () => {
        grantLookupToken = clubApiKey;
      };
    }

    const autoDefRepo = new YamlDefinitionRepository(
      resolvedRepoDir,
      undefined,
      autoDefDir,
      false,
      repoContext.markDirty,
    );
    const grantWrites = createGrantWriteTracking(
      repoContext.definitionRepo,
      autoDefRepo,
      repoContext.unifiedDataRepo,
      repoContext.eventBus,
    );
    const commitGrantWrites = createGrantWriteCommit(syncGate, grantWrites, {
      syncService,
      markDirty: repoContext.markDirty,
      namespace: serveNamespace,
    });

    const grantsDir = join(resolvedRepoDir, "grants");
    if (grantFiles.repoUnreadable) throw grantFiles.repoUnreadable.cause;
    const grantFileErrors = collectErrors(grantFiles.repo);

    if (grantFileErrors.length > 0) {
      throw new UserError(
        `Grant file validation failed — refusing to start:\n${
          formatGrantFileErrorLines(
            grantFileErrors.map((e) => ({
              ...e,
              filename: repoGrantFileName(e.filename),
            })),
          )
        }`,
      );
    }

    const parsedGrantSources = new Map<string, ParsedGrantSource>();
    for (const [filename, result] of grantFiles.repo) {
      parsedGrantSources.set(filename, {
        filename: repoGrantFileName(filename),
        entries: result.entries,
      });
    }

    const externalGrantsFilePath = grantFiles.grantsFile?.path;
    if (grantFiles.grantsFile) {
      const load = grantFiles.grantsFile;
      if (load.status === "missing") {
        throw markErrorPaths(
          new UserError(`External grants file not found: ${load.path}`),
          [load.path],
        );
      }
      if (load.status === "unreadable") {
        throw markErrorPaths(
          new UserError(
            `Failed to read external grants file ${load.path}: ${load.cause}`,
          ),
          [load.path, ...errorPaths(load.cause)],
        );
      }
      const externalResult = load.file.result;
      if (externalResult !== null) {
        if (externalResult.errors.length > 0) {
          throw new UserError(
            `External grants file validation failed — refusing to start:\n${
              formatGrantFileErrorLines(externalResult.errors)
            }`,
          );
        }
        parsedGrantSources.set(GRANTS_FILE_SOURCE_NAME, {
          filename: load.file.path,
          entries: externalResult.entries,
        });
        logger
          .info`Loaded ${externalResult.entries.length} grant(s) from external file ${load.file.path}`;
      } else {
        logger
          .info`External grants file ${load.file.path} is empty — no external grants added`;
      }
    }

    const grantsDirLoad = grantFiles.grantsDir;
    const externalGrantsDirPath = grantsDirLoad &&
        grantsDirLoad.status !== "same-as-repo"
      ? grantsDirLoad.path
      : undefined;
    if (grantsDirLoad?.status === "same-as-repo") {
      logger
        .info`Grants directory ${grantsDirLoad.configured} is the repository grants directory — its files are read once, from there`;
    }
    if (grantsDirLoad?.status === "missing") {
      throw markErrorPaths(
        new UserError(
          `External grants directory not found: ${grantsDirLoad.path}`,
        ),
        [grantsDirLoad.path],
      );
    }
    if (grantsDirLoad?.status === "unreadable") {
      throw markErrorPaths(
        new UserError(
          `Failed to read external grants directory ${grantsDirLoad.path}: ${grantsDirLoad.cause}`,
        ),
        [grantsDirLoad.path, ...errorPaths(grantsDirLoad.cause)],
      );
    }
    if (grantsDirLoad?.status === "loaded") {
      let totalLoaded = 0;
      for (const file of grantsDirLoad.files) {
        if (file.readError !== undefined) {
          throw markErrorPaths(
            new UserError(
              `Failed to read grants file ${file.path}: ${file.readError}`,
            ),
            [file.path, ...errorPaths(file.readError)],
          );
        }
        const parsed = file.result;
        if (parsed === null) continue;
        if (parsed.errors.length > 0) {
          throw new UserError(
            `Grants directory file validation failed — refusing to start:\n${
              formatGrantFileErrorLines(parsed.errors)
            }`,
          );
        }
        parsedGrantSources.set(file.sourceName, {
          filename: file.path,
          entries: parsed.entries,
        });
        totalLoaded += parsed.entries.length;
      }

      if (totalLoaded > 0) {
        logger
          .info`Loaded ${totalLoaded} grant(s) from ${grantsDirLoad.files.length} file(s) in external grants directory ${grantsDirLoad.path}`;
      } else {
        logger
          .info`External grants directory ${grantsDirLoad.path} contains no grants`;
      }
    }

    // the resolver records what it looked up before answering, so a name first
    // seen missing stays recorded although startup refuses here
    const grantUsernameResolution = await resolveGrantFileUsernames(
      parsedGrantSources,
      grantUsernameResolver,
      { complete: true },
    );
    endStartupGrantLookups();
    const grantUsernameErrors: GrantFileError[] = [];
    const validEntries = new Map<
      string,
      import("../../domain/access/grant_file.ts").GrantFileEntry[]
    >();
    for (const [source, resolved] of grantUsernameResolution.sources) {
      for (const error of resolved.errors) grantUsernameErrors.push(error);
      validEntries.set(source, resolved.entries);
    }
    if (grantUsernameErrors.length > 0) {
      throw new UserError(
        `Grant file username resolution failed — refusing to start:\n${
          formatGrantFileErrorLines(grantUsernameErrors)
        }`,
      );
    }
    Object.assign(resolvedUserNames, grantUsernameResolution.usernamesBySub);

    // publish the grant config commits before serving as leader: a follower
    // restoring the published head without them loads a policy with no grants;
    // the wait is bounded and unconfirmed commits ship with the next sync
    const grantConfigPublish = new GrantConfigPublish({
      confirmReplicated,
      timeoutMs: resolveLockTimeoutMs,
    });
    const publishGrantConfig = () => grantConfigPublish.publish();

    // one unit under the exclusive sync gate: a pull landing between these
    // writes and their push can undo them; a failed push only warns, since
    // local policy is right; only the leader applies grant config
    const applyGrantConfig = async (): Promise<void> => {
      const { materializeResult, fileReconcileResult } =
        await commitGrantWrites(
          async () => ({
            materializeResult: await materializeAdmins(
              authConfig.mode,
              authConfig.admins,
              grantWrites.adminGrantStore,
            ),
            fileReconcileResult: await reconcileAllFileGrants(
              validEntries,
              grantWrites.fileGrantStore,
            ),
          }),
        );

      if (
        materializeResult.created > 0 || materializeResult.updated > 0 ||
        materializeResult.revoked > 0 || materializeResult.reactivated > 0
      ) {
        logger
          .info`Admin grants materialized: ${materializeResult.created} created, ${materializeResult.updated} updated, ${materializeResult.revoked} revoked, ${materializeResult.reactivated} reactivated, ${materializeResult.unchanged} unchanged`;
      }

      if (
        fileReconcileResult.totalCreated > 0 ||
        fileReconcileResult.totalUpdated > 0 ||
        fileReconcileResult.totalRevoked > 0 ||
        fileReconcileResult.totalReactivated > 0
      ) {
        logger
          .info`File grants reconciled (${fileReconcileResult.filesProcessed} file(s)): ${fileReconcileResult.totalCreated} created, ${fileReconcileResult.totalUpdated} updated, ${fileReconcileResult.totalRevoked} revoked, ${fileReconcileResult.totalReactivated} reactivated, ${fileReconcileResult.totalUnchanged} unchanged`;
      }
    };
    if (v3Follows) {
      logger.info(
        "Grant config is applied by the serve node that leads the datastore",
      );
    } else {
      await applyGrantConfig();
      await publishGrantConfig();
    }

    const integrationDirectory = new IntegrationDirectory(
      repoContext.unifiedDataRepo,
      { eventBus: repoContext.eventBus },
    );
    const delegationDirectory = new DelegationDirectory(
      repoContext.unifiedDataRepo,
      { eventBus: repoContext.eventBus },
    );
    registerDelegationLookup(repoContext, delegationDirectory);
    // only OAuth sign-ins carry memberships, so only there can a minted token
    // borrow them
    const memberMembershipIndex = authConfig.mode === "oauth"
      ? new MemberMembershipIndex({
        readTokens: (principalId) =>
          serverTokensOfPrincipal(repoContext, principalId),
        links: () => delegationDirectory.all(),
        isStanding: (record) =>
          delegationDirectory.standingOf(record.id).kind === "standing",
      })
      : undefined;
    if (memberMembershipIndex !== undefined) {
      registerMemberMembershipIndex(repoContext, memberMembershipIndex);
    }
    // empty until a run starts one, and an unknown agent is refused
    const runningAgents = new RunningAgents();
    const policySnapshotLoader = new PolicySnapshotLoader(
      repoContext.unifiedDataRepo,
      repoContext.eventBus,
      grantReloadMode as PolicyReloadMode,
      {
        runImpliesApprove: !authConfig.approveRequiresExplicitGrant,
        runImpliesSignal: !authConfig.signalRequiresExplicitGrant,
        writeImpliesTag: !authConfig.tagRequiresExplicitGrant,
        integrations: integrationDirectory,
        delegations: delegationDirectory,
        agents: runningAgents,
        ...(memberMembershipIndex !== undefined
          ? {
            rememberedMemberships: (principal) =>
              principal.principal.kind === "user"
                ? memberMembershipIndex.cached(
                  `user:${principal.principal.id}`,
                )?.remembered
                : undefined,
          }
          : {}),
      },
      readConditionTypeLiterals,
      readConditionFindings,
    );
    // a v3 leader publishes the policy it enforces, and its followers enforce
    // that release; created here, so its writes never join a caller's unit
    if (v3Location !== undefined) {
      const publisher = new PolicyReleasePublisher({
        fence: () => v3WriterFence(v3Location.path),
        write: createPolicyReleaseWriter({
          repoDir: resolvedRepoDir,
          repoContext,
          lock: createRecordLock(
            resolvedRepoDir,
            repoContext,
            datastoreConfig,
            syncService,
            syncGate,
          ),
          confirmReplicated,
        }),
      });
      policyReleasePublisher = publisher;
      policySnapshotLoader.onBuilt((release) => publisher.offer(release));
    }
    // created before the boot load so on a filesystem datastore it fingerprints
    // the access data first, and a peer write landing after the load still
    // reads as a change
    accessDataPoller = await createAccessDataPoller({
      syncService,
      syncGate,
      pollIntervalMs: datastorePollIntervalMs,
      policySnapshotLoader,
      catalogRefresh: typeScopedCatalogRefresh(
        repoContext.dataQueryService,
        repoContext.catalogStore,
        [GRANT_MODEL_TYPE, GROUP_MODEL_TYPE],
      ),
      namespace: serveNamespace,
      datastoreConfig,
      datastoreEngine,
      datastoreResolver: repoDatastoreResolver,
      eventBus: repoContext.eventBus,
    });
    integrationDataPoller = await createAccessDataPoller({
      syncService,
      syncGate,
      pollIntervalMs: datastorePollIntervalMs,
      policySnapshotLoader: integrationDirectory,
      catalogRefresh: typeScopedCatalogRefresh(
        repoContext.dataQueryService,
        repoContext.catalogStore,
        [INTEGRATION_MODEL_TYPE],
      ),
      namespace: serveNamespace,
      datastoreConfig,
      datastoreEngine,
      datastoreResolver: repoDatastoreResolver,
      eventBus: repoContext.eventBus,
      subdirs: INTEGRATION_DATA_SUBDIRS,
      reloadEveryCycle: true,
      reloading: "integration directory",
      dataNames: [INTEGRATION_DATA_NAME],
      modelTypes: [INTEGRATION_MODEL_TYPE.normalized],
    });
    delegationDataPoller = await createAccessDataPoller({
      syncService,
      syncGate,
      pollIntervalMs: datastorePollIntervalMs,
      policySnapshotLoader: delegationDirectory,
      catalogRefresh: typeScopedCatalogRefresh(
        repoContext.dataQueryService,
        repoContext.catalogStore,
        [DELEGATION_MODEL_TYPE],
      ),
      namespace: serveNamespace,
      datastoreConfig,
      datastoreEngine,
      datastoreResolver: repoDatastoreResolver,
      eventBus: repoContext.eventBus,
      subdirs: DELEGATION_DATA_SUBDIRS,
      reloadEveryCycle: true,
      reloading: "delegation directory",
      dataNames: [DELEGATION_DATA_NAME],
      modelTypes: [DELEGATION_MODEL_TYPE.normalized],
    });
    await integrationDirectory.reload();
    await delegationDirectory.reload();
    // an older node answers a delegated token by looking up a server token of
    // its prefix's name, so one existing would authenticate there
    for (const reserved of RESERVED_TOKEN_NAMES) {
      const found = await readServerTokenRecord(repoContext, reserved).then(
        () => true,
        () => false,
      );
      if (found) {
        logger.warn(
          "A server token is named {name}, which delegated credentials use; revoke it before linking anyone",
          { name: reserved },
        );
      }
    }
    await policySnapshotLoader.load();
    logger.info("Policy snapshot loaded (reload mode: {mode})", {
      mode: grantReloadMode,
    });
    logger.info(
      authConfig.approveRequiresExplicitGrant
        ? "Approval policy: deciding an approval gate requires a grant that names approve"
        : "Approval policy: a run grant also permits deciding approval gates",
    );
    logger.info(
      authConfig.signalRequiresExplicitGrant
        ? "Signal policy: delivering a signal requires a grant that names signal"
        : "Signal policy: a run grant also permits delivering signals",
    );
    logger.info(
      authConfig.tagRequiresExplicitGrant
        ? "Tag policy: changing a behavior's or workflow's tags requires a grant that names tag"
        : "Tag policy: a write grant also permits changing tags",
    );

    // built whatever the reload mode: a node taking the lead reconciles the
    // grant sources as they are then, and a reload can change the mode or sources
    const grantsDirectoryPoller = new GrantsDirectoryPoller({
      grantsDir,
      externalGrantsFile: externalGrantsFilePath,
      externalGrantsDir: externalGrantsDirPath,
      validateCondition: validateGrantCondition,
      usernameResolver: grantUsernameResolver,
      onUsernamesResolved: (usernamesBySub) =>
        Object.assign(resolvedUserNames, usernamesBySub),
      fileGrantStore: grantWrites.fileGrantStore,
      policySnapshotLoader,
      // a node without the lease writes nothing; the change is retried at its
      // next poll. checked by lease, not role, which still reads follower
      // while a node takes the lead
      commitReconcile: async (reconcile) => {
        if (
          v3Location !== undefined &&
          !holdsCurrentV3WriterLease(v3Location.path)
        ) {
          return "deferred";
        }
        await commitGrantWrites(reconcile);
      },
    });
    if (grantReloadMode === "auto") await grantsDirectoryPoller.start();
    bootTrace.phase("access");
    const grantSettingsReload = createGrantSettingsReload({
      repoDir: resolvedRepoDir,
      authConfig,
      initialAdminsConfigured: startupAdminsConfigured,
      policySnapshotLoader,
      poller: grantsDirectoryPoller,
      adminGrantStore: grantWrites.adminGrantStore,
      initialSources: {
        externalGrantsFile: externalGrantsFilePath,
        externalGrantsDir: externalGrantsDirPath,
      },
      validateCondition: validateGrantCondition,
      commitGrantWrites,
      leadsGrantWrites: () =>
        v3Location === undefined || holdsCurrentV3WriterLease(v3Location.path),
      publishGrantConfig,
      oauthNameCache: () => oauthNameCache,
      // runs on reload, after the connection context exists
      setAccessReloadSources: (sources) => {
        connectionCtx.grantsFile = sources.externalGrantsFile;
        connectionCtx.grantsDir = sources.externalGrantsDir;
      },
    });
    const applyGrantConfigAtLead = () =>
      applyGrantConfigAtLeadSteps({
        commit: () =>
          commitGrantWrites(async () => {
            await materializeAdmins(
              authConfig.mode,
              authConfig.admins,
              grantWrites.adminGrantStore,
              grantSettingsReload.leadOptions(),
            );
          }),
        reconcile: () => grantsDirectoryPoller.reconcileNow({ lead: true }),
        publish: grantConfigPublish,
      });

    accessDataPoller?.start();
    integrationDataPoller?.start();
    delegationDataPoller?.start();

    if (syncService) {
      runtimeDataPoller = new RuntimeDataPoller({
        syncService,
        syncGate,
        pollIntervalMs: datastorePollIntervalMs,
        catalogInvalidate: () => repoContext.catalogStore.invalidate(),
        onPulled: async (changedFiles) => {
          await workerGateway.reassertAfterPull(changedFiles);
        },
        namespace: serveNamespace,
      });
      runtimeDataPoller.start();
    }

    // read when the cancel happens: the claim store is resolved later in boot
    const cancelIntents = new CancelIntentRecorder(
      async (runId, reason, signal) => {
        const claims = repoContext.continuationClaims;
        if (!claims || (claims.usable && !(await claims.usable()))) return;
        signal.throwIfAborted();
        await claims.store.recordCancel({
          runId,
          requestedAt: new Date().toISOString(),
          reason: reason.slice(0, 512),
        });
      },
      (runId, error) =>
        logger.warn(
          "Recording the cancel of run {runId} failed; the run was aborted anyway: {error}",
          {
            runId,
            error: error instanceof Error ? error.message : String(error),
          },
        ),
    );
    const cancelRegistry = new RunCancelRegistry(cancelIntents);
    const detachRuns = merged.detachRuns;
    const followerStanding = () =>
      v3Location === undefined || serveLeadership?.role === "leader"
        ? undefined
        : v3ReadModelStanding(resolvedRepoDir, v3Location);
    // a read that spans a reset may have seen rolled-back rows
    const rollbackGuard = () => {
      const before = followerStanding();
      return () => {
        const after = followerStanding();
        return before === undefined || after === undefined ||
          (before.handle === after.handle && before.resets === after.resets);
      };
    };
    const followerHold = new FollowerHold({
      role: () => serveLeadership?.role,
      followsAtBoot: v3Follows,
      settlingCause: () =>
        v3Location === undefined
          ? undefined
          : v3ReadModelStanding(resolvedRepoDir, v3Location).cause,
      policySuspect: () => serveCommitEffects?.policySuspect() ?? false,
    });
    const admission = new ServeAdmission({
      rebuilding: () => followerHold.holding(),
    });
    // a follower's copy cannot check a credential until its first catch-up
    if (v3Follows) admission.holdAuthorization();
    const activeRunRegistry = new ActiveRunRegistry({
      maxConcurrent: maxConcurrentRuns,
      maxPerPrincipal: maxRunsPerPrincipal,
      maxRunDurationMs,
      cancelIntents,
    });
    // closed by shutdown for the runs it interrupts, so an executor that
    // outlived the abort grace cannot save over them
    const runWriteFence = new ServeRunWriteFence();

    if (detachRuns) {
      logger.warn(
        "The --detach-runs flag is deprecated and has no effect — HA mode is determined automatically by your datastore configuration; see startup mode log for details",
      );
    }

    // a node that took the lease at boot records itself as leader before
    // listening: a stalled former leader judges peers by the record and would
    // otherwise count this node gone
    if (v3Location !== undefined && !v3Follows) {
      const fence = v3WriterFence(v3Location.path);
      if (fence !== undefined) {
        try {
          const record: ServeLeader = {
            instanceId,
            fence,
            ...(leaderAddress !== undefined ? { address: leaderAddress } : {}),
            since: new Date().toISOString(),
          };
          const proof = await teamPeerKey?.prove(record).catch((error) => {
            logger
              .warn`Signing this serve node's leader record failed; followers forward nothing to it until it is signed: ${error}`;
            return undefined;
          });
          await controlPlaneStore.put(
            SERVE_LEADER_KEY,
            serializeServeLeader(
              proof === undefined ? record : { ...record, proof },
            ),
          );
        } catch (error) {
          logger.warn`Recording this serve node as the leader failed: ${error}`;
        }
      }
    }
    // A resume takes its continuation claims as this instance so peers can tell
    // live from dead claims; a synced datastore without a shared store gets
    // none.
    repoContext.continuationClaims =
      isAtomicControlPlaneStore(controlPlaneStore) &&
        (hasRemoteControlPlane || !isCustomDatastoreConfig(datastoreConfig) ||
          v3Location !== undefined)
        ? continuationClaimsOver(controlPlaneStore, serveHolder(instanceId), {
          staleMs: staleTtlMs ?? DEFAULT_STALE_TTL_MS,
        })
        : undefined;
    // on a synced datastore a resume uses this instance's own copy, so a run
    // serve continues itself is compared with the remote first where the remote
    // can be read without replacing the copy
    const runRecordsSynced = isCustomDatastoreConfig(datastoreConfig) &&
      v3Location === undefined &&
      runsLiveInDatastore(
        new DefaultDatastorePathResolver(resolvedRepoDir, datastoreConfig),
      );
    const parkedRunsContinuable = parkedRunsAreContinuable(
      repoContext.continuationClaims !== undefined,
      runRecordsSynced,
    );
    serveHandover.useMarkerStore(
      parkedRunsContinuable ? controlPlaneStore : undefined,
    );
    repoContext.runRecordCurrency = runRecordsSynced
      ? runRecordCurrencyOver(
        datastoreConfig,
        syncService,
        (run) =>
          repoContext.workflowRunRepo.getPath(
            createWorkflowId(run.workflowId),
            createWorkflowRunId(run.runId),
          ),
      )
      : undefined;
    // a reload replaces the list's contents in place, so the getter stays current
    setServeCollectivesSource(() => authConfig.allowedCollectives);
    const clubSetup = authConfig.mode === "oauth"
      ? setUpClubRegistration({
        providerUrl: authConfig.oauthProvider,
        oauthClientId: authConfig.oauthClientId,
        apiKey: clubApiKey,
        allowedCollectives: () => authConfig.allowedCollectives,
        lookupKeyCollective,
        build: (oauthClientId, collectiveSlugs) =>
          withReportedIntegrations({
            oauthClientId,
            instanceId,
            collectiveSlugs,
            hostname: Deno.hostname(),
            version: VERSION,
            deploymentMode: deploymentMode.mode,
          }, integrationDirectory),
      })
      : undefined;
    const clubRegistration = clubSetup && "registration" in clubSetup
      ? clubSetup.registration
      : undefined;
    const clubSkipReason = clubSetup && "skipReason" in clubSetup
      ? clubSetup.skipReason
      : clubRegistration?.skipReason();
    const registerWithClub = async (
      registration: ClubRegistration,
      accessToken: string,
      signal: AbortSignal,
    ): Promise<RegisterInstanceRequest> => {
      const request = await registration.request(signal);
      await registerInstance(
        authConfig.oauthProvider,
        accessToken,
        request,
        signal,
      );
      return request;
    };
    let clubRegisteredIntegrations: RegisterInstanceRequest["integrations"];
    if (clubSkipReason !== undefined) {
      logger.info(
        "Not registering this serve instance with swamp-club: {reason}",
        { reason: clubSkipReason },
      );
    } else if (clubRegistration !== undefined) {
      try {
        // one deadline covers the key's collective lookup and the registration
        const request = await registerWithClub(
          clubRegistration,
          clubRegistration.apiKey,
          AbortSignal.timeout(30_000),
        );
        clubRegisteredIntegrations = request.integrations;
        logger.info(
          "Registered serve instance with swamp-club (clientId: {clientId}, collectives: {collectives})",
          {
            clientId: clubRegistration.oauthClientId,
            collectives: request.collectiveSlugs.join(", "),
          },
        );
      } catch (err) {
        logger.warn(
          "Failed to register serve instance with swamp-club, will retry at the next heartbeat: {error}",
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    }

    if (authConfig.mode === "oauth") {
      const {
        createTokenMigrationLockDeps,
        migrateTokenSecrets,
        recoverOAuthAccessTokens,
      } = await import("../../serve/token_secret_migration.ts");
      const { createResourceWriter } = await import(
        "../../domain/models/data_writer.ts"
      );
      const migrationVaultService = await VaultService.fromRepository(
        resolvedRepoDir,
        { defaultVaultName: repoMarker?.defaultVault },
      );
      // The pollers are already running, so each token's pull, write and
      // push runs under the sync gate as well as its name lock.
      const migrationLockDeps = createTokenMigrationLockDeps({
        datastoreConfig,
        repoContext,
        syncService,
        syncGate,
      });
      await migrateTokenSecrets({
        tokenSecretsVaultName: TOKEN_SECRETS_VAULT_NAME,
        vaultService: migrationVaultService,
        dataQueryService: repoContext.dataQueryService,
        updateTokenVaultName: async (tokenName, newVaultName, currentAttrs) => {
          const def = await repoContext.definitionRepo.findByName(
            SERVER_TOKEN_MODEL_TYPE,
            tokenName,
          );
          if (!def) {
            throw new Error(
              `Definition not found for token '${tokenName}' — skipping migration`,
            );
          }
          const updated = {
            ...currentAttrs,
            vaultName: newVaultName,
          };
          const { writeResource } = createResourceWriter(
            repoContext.unifiedDataRepo,
            SERVER_TOKEN_MODEL_TYPE,
            def.id,
            serverTokenModel.resources!,
            undefined,
            undefined,
            undefined,
            undefined,
            tokenName,
          );
          await writeResource(
            "token",
            "token-main",
            updated as Record<string, unknown>,
          );
        },
        ...migrationLockDeps,
      });

      // Before the first collective refresh and token GC sweep, which read
      // and delete these keys.
      await recoverOAuthAccessTokens({
        tokenSecretsVaultName: TOKEN_SECRETS_VAULT_NAME,
        vaultService: migrationVaultService,
        dataQueryService: repoContext.dataQueryService,
        userVaultName: migrationVaultService.implicitUserVaultName(),
        ...migrationLockDeps,
      });

      const { migrateOAuthSecrets } = await import(
        "../../serve/oauth_secret_migration.ts"
      );
      await migrateOAuthSecrets(
        migrationVaultService,
        TOKEN_SECRETS_VAULT_NAME,
        {
          keepClientInUserVault: merged.keepOauthClientInVault,
          clientSupplied: oauthClientSupplied,
        },
      );
    }

    let heartbeatService: InstanceHeartbeatService | undefined;
    let workerGcService: WorkerGcService | undefined;
    // Assigned once below, after the connection context exists; declared
    // here because the shutdown path above that point disposes it.
    // deno-lint-ignore prefer-const
    let retentionGcService: RetentionGcService | undefined;
    let serverTokenGcService: ServerTokenGcService | undefined;
    let continuationSweepService: ContinuationSweepService | undefined;
    let continuationSweepBootPassOnly = false;
    // built late in boot; a reload before then reports these as not landed
    const lateTimedServices: {
      decideSweepStart?: (intervalMs: number) => ContinuationSweepStart;
      buildSweep?: (afterBoot: boolean) => ContinuationSweepService;
      buildTokenGc?: () => Promise<ServerTokenGcService>;
    } = {};
    const runIndexWarmup = new RunIndexWarmup({
      listWorkflowIds: async () =>
        (await listWorkflows(repoContext.workflowRepo)).map((w) => w.id),
      countRunRecords: (id, signal) =>
        repoContext.workflowRunRepo.countRunRecords(
          createWorkflowId(id),
          signal,
        ),
      directRuns: repoContext.outputRepo.directRuns,
      maxRuns: RUN_INDEX_CACHE_MAX_RUNS,
      warm: (id, signal) =>
        repoContext.workflowRunRepo.runIndexSnapshot(
          createWorkflowId(id),
          signal,
        ),
    });

    logger.info("Boot: reaping stale runs via tracker");
    const runTracker = RunTrackerStore.fromSwampDir(
      swampPath(resolvedRepoDir),
      {
        whenRunCommits: (runId, change) =>
          whenRunCommits(repoContext, runId, change),
      },
    );
    const scrubbedHeaders = runTracker.scrubPendingRunHeaders(
      isSensitiveHeader,
    );
    if (scrubbedHeaders > 0) {
      logger.info(
        "Scrubbed sensitive headers from {count} existing pending run(s)",
        { count: scrubbedHeaders },
      );
    }
    const reapedRuns = runTracker.reapStaleRuns(
      DEFAULT_STALE_TTL_MS,
      instanceId,
    );
    for (const run of reapedRuns) {
      logger.warn`Reaped stale ${run.runKind} run ${run.id} (${
        run.methodName ?? run.workflowName ?? "unknown"
      })`;
    }
    const deadPidRuns = runTracker.reapDeadProcessRuns(instanceId);
    for (const run of deadPidRuns) {
      logger.warn`Reaped dead-process ${run.runKind} run ${run.id} (${
        run.methodName ?? run.workflowName ?? "unknown"
      })`;
    }

    logger.info("Boot: reconciling workflow run state");
    // the tracker is the liveness authority and the YAML entity is the run
    // record; legacy runs fall back to PID liveness; runs are reconciled
    // whatever their age since a run can wait at a gate longer than any window
    const runningRuns = await repoContext.workflowRunRepo.findGlobalByStatus(
      "running",
    );
    bootTrace.phase("running_runs_found");
    // settled runs are pushed so the datastore does not keep them running; one
    // deadline bounds the gate wait and the push together, and a push that gets
    // the gate past it is skipped
    const pushSettledRuns = syncService
      ? async () => {
        await runBoundedSync(
          "settled workflow runs",
          "push",
          SETTLED_RUN_PUSH_TIMEOUT_MS,
          (signal) =>
            withSharedSyncGate(syncGate, async () => {
              signal.throwIfAborted();
              await pushNamespaceCounted(syncService, serveNamespace, signal);
            }),
        );
      }
      : undefined;
    // a dead instance's run records are brought from the datastore before
    // reconciliation settles them; the refresh writes into the cache, so it
    // takes the pull lane
    const syncedCachePath = isCustomDatastoreConfig(datastoreConfig)
      ? datastoreConfig.cachePath
      : undefined;
    const loginMint = {
      ...(syncedCachePath !== undefined
        ? {
          toMarkPath: (absPath: string) =>
            cacheRelativeMarkPath(absPath, syncedCachePath, resolvedRepoDir),
        }
        : {}),
      redemptions: createDeviceTokenRedemptions(),
    };
    const refreshRunRecord = runRecordsSynced && syncService?.hydrateFile &&
        syncedCachePath !== undefined
      ? async (workflowId: WorkflowId, runId: WorkflowRunId) => {
        const relPath = cacheRelativeMarkPath(
          repoContext.workflowRunRepo.getPath(workflowId, runId),
          syncedCachePath,
          resolvedRepoDir,
        );
        if (relPath === undefined) return;
        // The deadline covers the wait for the pull lane too.
        await runBoundedSync(
          "workflow run record",
          "pull",
          RUN_RECORD_REFRESH_TIMEOUT_MS,
          (signal) =>
            withSharedSyncGate(
              syncGate,
              async () => {
                signal.throwIfAborted();
                await syncService.hydrateFile!(relPath, { signal });
              },
              "pull",
            ),
        );
      }
      : undefined;
    const resolveWorkflowId = async (name: string) =>
      (await repoContext.workflowRepo.findByName(name))?.id;
    const unpushedMarkerPath = swampPath(
      resolvedRepoDir,
      UNPUSHED_INTERRUPTS_FILE,
    );
    let unpushedAtBoot: UnpushedInterrupts = { present: false };
    const commitsSettledRuns = commitsThroughCommitLog(repoContext);
    if (pushSettledRuns || commitsSettledRuns) {
      try {
        unpushedAtBoot = await readUnpushedInterrupts(unpushedMarkerPath);
      } catch (error) {
        logger.warn(
          "Boot: could not read the record of unpushed interrupted workflow runs: {error}",
          { error: error instanceof Error ? error.message : String(error) },
        );
      }
    }
    // Read by id: a record the boot pull put back to running is not in the
    // status index under that status, so the reap would not see it.
    for (
      const marked of await markedRunsStillRunning(
        unpushedAtBoot,
        (workflowId, runId) =>
          repoContext.workflowRunRepo.findById(workflowId, runId),
      )
    ) {
      if (!runningRuns.some(({ run }) => run.id === marked.run.id)) {
        runningRuns.push(marked);
      }
    }
    // only instances with a remote control plane write heartbeats
    const heartbeatStore = hasRemoteControlPlane
      ? controlPlaneStore
      : undefined;
    const ownerLiveness = (
      unjudgedOwner: "alive" | "gone",
      readsHostHeartbeat = false,
    ) =>
      pendingOwnerLiveness({
        instanceId,
        unjudgedOwner,
        readsHostHeartbeat,
        ...(heartbeatStore ? { controlPlaneStore: heartbeatStore } : {}),
        ...(staleTtlMs !== undefined ? { staleTtlMs } : {}),
      });
    const bootOwnerAlive = ownerLiveness("gone");
    const sweepOwnerAlive = ownerLiveness("alive");
    workerOwnerCheck.alive = sweepOwnerAlive;
    // queued and parked runs only: serve beats before it queues or parks any
    const bootRunOwnerAlive = ownerLiveness("gone", true);
    const sweepRunOwnerAlive = ownerLiveness("alive", true);
    // the sweep can run while workers enroll: it is ordered with enrollments,
    // and a worker the gateway holds is never settled
    const workerWrites = {
      serialize: <T>(fn: () => Promise<T>) =>
        workerGateway.serializeWorkerWrites(fn),
      holds: (name: string) => workerGateway.worker(name) !== null,
    };
    // owners whose leases, queued dispatches and worker records the sweep left
    // to them; the replay pass settles each one's records once it is gone
    const deferredRecordOwners = new Map<string, OrchestratorOwner>();
    const reapedAtBoot = new Set(reapedRuns.map((run) => run.id));
    // the boot reap and method-run settle run in root units so saves stage into
    // a root, not signalChange's fallback; only the leader settles at boot, and
    // a new leader settles what others left
    const settleLeftRuns = async (
      runningRuns: Awaited<
        ReturnType<typeof repoContext.workflowRunRepo.findGlobalByStatus>
      >,
    ): Promise<void> => {
      let bootReaped = 0;
      const reapResult = await runInRootUnitOfWork(
        repoContext,
        {
          flush: pushSettledRuns
            ? () =>
              pushSettledAtBoot({
                reaped: bootReaped,
                marker: unpushedAtBoot,
                markerPath: unpushedMarkerPath,
                push: pushSettledRuns,
              })
            : commitsSettledRuns
            ? () =>
              clearCommittedAtBoot({
                marker: unpushedAtBoot,
                markerPath: unpushedMarkerPath,
              })
            : undefined,
          pushWhen: "completed",
        },
        async () => {
          const result = await reapOrphanedWorkflowRuns(
            runningRuns,
            async (wid, r) => {
              await repoContext.workflowRunRepo.save(wid, r);
              runTracker.markSettled(r.id, "server_crash");
            },
            (wid, r) => repoContext.workflowRunRepo.findStepStarts(wid, r.id),
            (runId) => {
              const tracked = runTracker.findById(runId);
              return tracked
                ? { status: tracked.status, instanceId: tracked.instanceId }
                : null;
            },
            isProcessGone,
            instanceId,
            // in team mode only the leader runs work, so a run any other
            // instance left running is dead whatever its heartbeat says, since
            // its commits are fenced
            v3Location !== undefined
              ? teamModeRunLiveness(instanceId, controlPlaneStore).isAlive
              : hasRemoteControlPlane
              ? async (id) => {
                const data = await controlPlaneStore.get(`heartbeats/${id}`);
                if (data === null) return false;
                // an instance that stopped without pushing its interrupted runs
                // leaves a stopped record; a merely stale one is left to
                // reconciliation
                const record = InstanceHeartbeatService.parseRecord(data);
                return record === null ||
                  !InstanceHeartbeatService.isStopped(record);
              }
              : undefined,
            { judgeForeignRows: v3Location !== undefined },
          );
          bootReaped = result.reaped;
          return result;
        },
      );
      if (reapResult.reaped > 0) {
        logger.warn(
          "Boot: {reaped} workflow run(s) interrupted by crash — serve continues each one that is safe to repeat once boot settles; each one it leaves is logged with the 'swamp workflow recover --server <url>' command that decides it",
          { reaped: reapResult.reaped },
        );
      }
      bootTrace.phase("workflow_runs_reaped");

      // method runs a dead owner left running on this host, judged on host and
      // pid not instance id, since this serve's id is new; best-effort, an
      // unsettled row is left for the doctor
      try {
        const settledMethodRuns = await runInRootUnitOfWork(
          repoContext,
          { flush: undefined },
          () =>
            settleMethodRunsLeftAtBoot({
              outputRepo: repoContext.outputRepo,
              runTracker,
              instanceId,
              reapedAtBoot,
              judgeForeignRows: v3Location !== undefined,
            }),
        );
        if (settledMethodRuns.length > 0) {
          logger.warn(
            "Boot: cancelled {count} method run(s) whose owning process is gone",
            { count: settledMethodRuns.length },
          );
        }
      } catch (error) {
        logger.warn(
          "Boot: could not settle method runs whose owning process is gone: {error}",
          { error: error instanceof Error ? error.message : String(error) },
        );
      }

      bootTrace.phase("method_runs_settled");
      logger.info("Boot: sweeping stale records");
      const swept = await sweepStaleRecords({
        repoContext,
        ownerAlive: bootOwnerAlive,
        workerWrites,
      });
      // a promoted leader's own records are live by definition, not a peer's
      const peers = swept.deferredOwners.filter((owner) =>
        owner.instanceId !== instanceId
      );
      for (const owner of peers) {
        deferredRecordOwners.set(owner.instanceId, owner);
      }
      if (peers.length > 0) {
        logger.info(
          "Boot: left the records of {count} live serve process(es) to them; settling them once each stops",
          { count: peers.length },
        );
      }
      if (swept.leases + swept.pendingDispatches + swept.workers > 0) {
        logger.info(
          "Boot reconciliation: swept {leases} lease(s), {pendingDispatches} pending dispatch(es), {workers} worker(s)",
          {
            leases: swept.leases,
            pendingDispatches: swept.pendingDispatches,
            workers: swept.workers,
          },
        );
      }
    };
    if (!v3Follows) await settleLeftRuns(runningRuns);
    bootTrace.phase("runs_settled");

    const datastoreResolver = new DefaultDatastorePathResolver(
      resolvedRepoDir,
      datastoreConfig,
    );
    const gcMutex = new GcMutex();
    const eventLoopLag = new EventLoopLagMonitor();
    // authorizing what a request reads finds the owning definitions here, not
    // by scanning every definition per request
    const definitionIndex = new DefinitionIdIndex(repoContext.definitionRepo);
    // direct-type name lookups and lookups by id read the index, not a walk
    // of every definition
    repoContext.definitionRepo.useNameIndex(definitionIndex);
    repoContext.definitionRepo.useIdIndex(definitionIndex);
    repoContext.definitionRepo.observeSaves((path) =>
      definitionIndex.noteWritten(path)
    );
    // a follower's route to its team's leader: writes it takes pass on through
    // it with the caller's own credentials
    const leaderLink = v3Location === undefined ? undefined : new LeaderLink({
      leader: () => connectionCtx.followerGate?.leader(),
      get trustProxy() {
        return trustProxy;
      },
      peerToken: () => teamPeerKey?.cachedToken(),
      ...(caCerts === undefined ? {} : { caCerts }),
    });
    const datastoreQuarantine = new ControlPlaneQuarantineStore(
      controlPlaneStore,
    );
    const admissionVaults = cachedUnlessRejected(() =>
      VaultService.fromRepository(resolvedRepoDir, {
        defaultVaultName: repoMarker?.defaultVault,
      })
    );
    // read at call time from the shared auth config, so later list changes apply
    const tokenAdmission = authConfig.mode === "oauth"
      ? createTokenAdmissionChecker({
        lists: () => authConfig,
        hasStoredLogin: (token) =>
          withoutVaultAccess(async () =>
            await hasOAuthAccessToken({
              tokenSecrets: tokenSecretsProvider,
              vaults: admissionVaults,
            }, token)
          ),
      })
      : null;
    const appCatalog = new FilesystemAppCatalog({
      repoDir: resolvedRepoDir,
      sourceDirs: () => resolveMountedSourceRoots(resolvedRepoDir),
    });
    const appRouteCatalog = cachedAppCatalog(appCatalog);
    // a registry that cannot be read leaves the dashboard naming it default
    const workspaceName = await createCurrentWorkspaceLookup(resolvedRepoDir)()
      .then((found) => found?.name)
      .catch((error: unknown) => {
        logger.debug`Workspace name lookup failed: ${String(error)}`;
        return undefined;
      });
    const connectionCtx: import("../../serve/connection.ts").ConnectionContext =
      {
        handover: serveHandover,
        signalStartOwner: pendingRunOwner,
        steppingDown: leaderSteppingDown,
        tokenAdmission,
        runningAgents,
        integrationDirectory,
        delegationDirectory,
        repoDir: resolvedRepoDir,
        ...(workspaceName !== undefined ? { workspaceName } : {}),
        repoContext,
        gcMutex,
        eventLoopLag,
        definitionIndex,
        ...(v3Location !== undefined
          ? { quarantine: datastoreQuarantine }
          : {}),
        ...(v3Maintenance !== undefined
          ? { v3HistoryCompaction: v3Maintenance }
          : {}),
        explicitLeases: () =>
          datastoreApiLocks.list().filter((lease) => lease.explicit).map((
            lease,
          ) => ({
            lockKey: lease.lockKey,
            principal: lease.principal,
            expiresAt: lease.expiresAt,
          })),
        ...(ownerAddress !== undefined && { ownerAddress }),
        datastoreConfig,
        datastoreResolver,
        syncService,
        syncGate,
        runWriteFence,
        ...(confirmReplicated !== undefined && { confirmReplicated }),
        ...(replicationMark !== undefined && { replicationMark }),
        ...(v3Location !== undefined && { holdRepliesUntilCommitted: true }),
        workerGateway,
        policySnapshotLoader,
        authConfig,
        cancelRegistry,
        activeRunRegistry,
        ...(maxConcurrentSignalRuns !== undefined && {
          maxConcurrentSignalRuns,
        }),
        admission,
        runTracker,
        dispatchService,
        controlPlaneStore,
        appDeps: {
          catalog: appCatalog,
          approvals: new ControlPlaneAppApprovalRepository(controlPlaneStore),
          launchKey: new VaultAppLaunchKey(tokenSecretsProvider),
          now: () => new Date(),
          platforms: () => readHeldPlatforms(),
        },
        defaultVault: repoMarker?.defaultVault,
        instanceId,
        staleTtlMs,
        grantsFile: externalGrantsFilePath,
        grantsDir: externalGrantsDirPath,
        hotReload: merged.hotReload,
        serveConfigPath,
        // Always the same object, even while empty: names learned once serve
        // is running are added to it.
        resolvedUserNames,
        grantUsernameResolver,
        serveOptions: merged,
        ...(hostedWorkspaces !== undefined ? { hostedWorkspaces } : {}),
        vaultsDir,
        managedDefinitionsDir: repoMarker?.datastore?.managedConfig
          ? join(datastoreResolver.resolvePath("config"), "models")
          : undefined,
        ...(leaderLink !== undefined ? { leaderLink } : {}),
        // a node that booted following refuses writes from the first request it
        // takes, before its leadership names the leader
        ...(v3Follows
          ? {
            followerGate: {
              role: "follower" as const,
              leader: () => undefined,
              isStale: () => false,
            },
          }
          : {}),
      };
    connectionCtx.runCallerAccess = runCallerAccess(connectionCtx);
    auditTakenSignals(connectionCtx);
    capabilityService.setAudit(() => {
      const emitter = connectionCtx.auditEmitter;
      if (emitter === undefined || connectionCtx.instanceId === undefined) {
        return undefined;
      }
      return { emitter, instanceId: connectionCtx.instanceId };
    });
    dataPlane.setAudit(() => {
      const emitter = connectionCtx.auditEmitter;
      if (emitter === undefined || connectionCtx.instanceId === undefined) {
        return undefined;
      }
      return {
        emitter,
        instanceId: connectionCtx.instanceId,
        // The fail-secure gate every other audited request passes.
        refuseRequests: () =>
          connectionCtx.auditFailOpen === false &&
          (connectionCtx.auditWal?.isFull === true ||
            connectionCtx.auditWal?.hasDroppedEvents === true ||
            emitter.durableStalled),
      };
    });

    const ac = new AbortController();
    // closes the listener ahead of ac, whose audit sinks must outlive the drain
    const listenerAc = new AbortController();
    // passes start only after boot replay, which defines replayLeftByPeers
    const pendingReplaySweep = new PendingReplaySweep({
      replay: () => replayLeftByPeers(),
    });

    const auditConfig = parseAuditConfig(configFile);
    if (auditConfig) {
      const auditStoresWithConfig: {
        store: AuditStore;
        entry: (typeof auditConfig.stores)[number];
      }[] = [];
      for (const entry of auditConfig.stores) {
        if (entry.type && entry.config) {
          await datastoreTypeRegistry.ensureLoaded();
          await datastoreTypeRegistry.ensureTypeLoaded(entry.type);
          const typeInfo = datastoreTypeRegistry.get(entry.type);
          if (!typeInfo?.createProvider) {
            throw new UserError(
              `Audit store target "${entry.target}": datastore type "${entry.type}" is not registered or has no provider`,
            );
          }
          const resolvedConfig = await resolveDatastoreExpressions(
            entry.config as Record<string, unknown>,
            { repoDir: resolvedRepoDir },
          );
          const provider = typeInfo.createProvider(resolvedConfig);
          const tmpCachePath = join(
            resolvedRepoDir,
            ".swamp",
            `audit-cache-${entry.target}`,
          );
          // a dedicated audit datastore is a datastore too: refuse one marked
          // with a format this binary cannot read before writing to it
          await ensureSupportedDatastoreFormat(resolvedRepoDir, {
            type: entry.type,
            config: resolvedConfig,
            datastorePath: provider.resolveDatastorePath(resolvedRepoDir),
            cachePath: tmpCachePath,
          }, { resolveProvider: () => Promise.resolve(provider) });
          const syncService = provider.createSyncService?.(
            resolvedRepoDir,
            tmpCachePath,
          );
          const store = syncService?.controlPlaneStore?.();
          if (!store) {
            throw new UserError(
              `Audit store target "${entry.target}": datastore type "${entry.type}" does not support control-plane storage`,
            );
          }
          auditStoresWithConfig.push({
            store: new RemoteAuditStore(store, `audit/${entry.target}/`),
            entry,
          });
          logger.info(
            "Audit target {target}: dedicated {type} datastore",
            { target: entry.target, type: entry.type },
          );
        } else if (controlPlaneStore) {
          auditStoresWithConfig.push({
            store: new RemoteAuditStore(
              controlPlaneStore,
              `_audit/${entry.target}/`,
            ),
            entry,
          });
          logger.warn(
            "Audit target {target}: using shared control-plane store (configure type + config for a dedicated audit store)",
            { target: entry.target },
          );
        } else {
          logger.warn(
            "Audit target {target}: skipped — no control-plane store available and no dedicated store configured",
            { target: entry.target },
          );
        }
      }
      const auditStores = auditStoresWithConfig.map((s) => s.store);
      if (auditStores.length > 0) {
        // A store without its own retention.days keeps the repo's audit
        // retention (.swamp.yaml garbageCollection) when `automatic` is on,
        // read once at boot: a change to it needs a serve restart.
        const repoAuditPolicy = RetentionPolicy.fromConfig(
          repoMarker?.garbageCollection,
        );
        const repoAuditRetentionMs = repoAuditPolicy.automatic
          ? repoAuditPolicy.retentionMs("audit")
          : undefined;
        const storesWithRetention = auditStoresWithConfig.map(
          ({ store, entry }) => {
            const retentionDays = resolveAuditStoreRetentionDays(
              (entry as { retention?: { days?: number } })?.retention?.days,
              repoAuditRetentionMs,
            );
            return retentionDays ? { store, retentionDays } : store;
          },
        );
        const storeSink = new StoreSink({
          stores: storesWithRetention,
          batchSize: auditConfig.batchSize,
          flushIntervalMs: auditConfig.flushIntervalMs,
          signal: ac.signal,
        });

        const walDir = resolve(resolvedRepoDir, auditConfig.walDir);
        const wal = new AuditWal({
          dir: walDir,
          maxWalBytes: auditConfig.walMaxBytes,
        });
        await wal.initialize();
        const walSink = new WalSink({
          wal,
          downstream: storeSink,
          checkpointIntervalMs: auditConfig.flushIntervalMs,
        });

        const policy = auditPolicyFrom(auditConfig);

        let highestSeq = -1;
        let highestDigest = "";
        for (const segName of wal.listSegments()) {
          const events = await wal.readSegment(segName);
          for (const event of events) {
            const e = event as unknown as Record<string, unknown>;
            if (
              typeof e.sequence === "number" && typeof e.digest === "string" &&
              e.sequence > highestSeq
            ) {
              highestSeq = e.sequence;
              highestDigest = e.digest as string;
            }
          }
        }

        const replayed = await walSink.replay();
        if (replayed > 0) {
          logger.info(
            "Queued {count} WAL event(s) from previous session for audit store delivery",
            { count: replayed },
          );
        }

        let chainState: AuditChainState | undefined;
        const savedChainState = await wal.loadChainState();
        if (savedChainState) {
          chainState = new AuditChainState(
            savedChainState.sequence,
            savedChainState.previousDigest,
          );
        }
        if (highestSeq > (chainState?.sequence ?? -1)) {
          chainState = new AuditChainState(highestSeq, highestDigest);
          logger.info(
            "Chain state advanced from WAL segments: sequence {seq}",
            { seq: highestSeq },
          );
        }
        if (!chainState) {
          const reconstructed = await recoverChainHead(auditStores[0]);
          if (reconstructed) {
            chainState = new AuditChainState(
              reconstructed.sequence,
              reconstructed.previousDigest,
            );
            logger.info(
              "Reconstructed chain state from store: sequence {seq}",
              { seq: reconstructed.sequence },
            );
          }
        }

        const webSocketSink = new WebSocketSink();
        let openedAuditVault: VaultService | undefined;
        const openAuditVault = async (): Promise<VaultService | undefined> => {
          if (openedAuditVault) return openedAuditVault;
          try {
            openedAuditVault = await VaultService.fromRepository(
              resolvedRepoDir,
              { defaultVaultName: repoMarker?.defaultVault },
            );
          } catch {
            logger.warn("Could not initialize vault for audit sinks/HMAC");
          }
          return openedAuditVault;
        };
        const auditVaultService = auditConfig.hmacEnabled
          ? await openAuditVault()
          : undefined;
        const sinkOptions = {
          openVault: openAuditVault,
          signal: ac.signal,
          namespace: serveNamespace,
          extensions: {
            resolveType: (type: string) =>
              resolveAuditSinkType(type, getAutoResolver()),
            trustedCollectives: () => trustedCollectives,
          },
        };
        const externalSinks = await buildExternalAuditSinks(
          auditConfig.sinks,
          { ...sinkOptions, skipFailed: auditConfig.failOpen },
        );
        for (const sink of externalSinks) {
          logger.info("Audit sink enabled: {sink}", { sink: sink.name });
        }
        const auditSinks: AuditSink[] = [
          walSink,
          webSocketSink,
          ...externalSinks,
        ];

        let hmacContext: HmacContext | undefined;
        let hmacKeyRegistry: HmacKeyRegistry | undefined;
        if (auditConfig.hmacEnabled && auditVaultService) {
          try {
            const vaultName = auditConfig.hmacVault;
            const keyName = auditConfig.hmacKey;
            let rawKey: string | null = null;
            try {
              rawKey = await auditVaultService.get(vaultName, keyName);
            } catch {
              // key doesn't exist yet
            }
            if (!rawKey) {
              const newKey = await generateHmacKeyBytes();
              const hex = Array.from(newKey).map((b) =>
                b.toString(16).padStart(2, "0")
              ).join("");
              await auditVaultService.put(vaultName, keyName, hex);
              rawKey = hex;
              logger.info("Generated HMAC key in vault {vault}:{key}", {
                vault: vaultName,
                key: keyName,
              });
            }
            if (!/^[0-9a-f]+$/i.test(rawKey) || rawKey.length % 2 !== 0) {
              throw new Error(
                `HMAC key in vault ${vaultName}:${keyName} is not valid hex (must be even-length hex string)`,
              );
            }
            const keyBytes = new Uint8Array(
              rawKey.match(/.{2}/g)!.map((h) => parseInt(h, 16)),
            );
            const cryptoKey = await importHmacKey(keyBytes);
            const hmacKeyVersions: HmacKeyVersion[] = [{
              version: 1,
              key: cryptoKey,
            }];
            let versionNum = 2;
            const maxVersionScan = 1000;
            while (versionNum <= maxVersionScan) {
              let versionedHex: string;
              try {
                versionedHex = await auditVaultService.get(
                  vaultName,
                  `${keyName}-v${versionNum}`,
                );
              } catch {
                break;
              }
              if (
                !/^[0-9a-f]+$/i.test(versionedHex) ||
                versionedHex.length % 2 !== 0
              ) {
                logger.warn(
                  "HMAC key version {version} in vault has invalid hex, skipping",
                  { version: versionNum },
                );
                versionNum++;
                continue;
              }
              const versionedBytes = new Uint8Array(
                versionedHex.match(/.{2}/g)!.map((h) => parseInt(h, 16)),
              );
              const versionedKey = await importHmacKey(versionedBytes);
              hmacKeyVersions.push({
                version: versionNum,
                key: versionedKey,
              });
              versionNum++;
            }
            const currentVersion =
              hmacKeyVersions[hmacKeyVersions.length - 1].version;
            hmacContext = {
              key: hmacKeyVersions[hmacKeyVersions.length - 1].key,
              keyVersion: currentVersion,
            };
            hmacKeyRegistry = new HmacKeyRegistry(hmacKeyVersions);
            logger.info(
              "HMAC enabled for audit events with {count} key version(s) (current: v{version})",
              { count: hmacKeyVersions.length, version: currentVersion },
            );
          } catch (error: unknown) {
            logger.error(
              "Failed to initialize HMAC for audit — events will NOT be HMAC-signed: {error}",
              {
                error: error instanceof Error ? error.message : String(error),
              },
            );
          }
        }

        connectionCtx.auditEmitter = new AuditEmitter({
          sinks: auditSinks,
          policy,
          chainState,
          hmacContext,
          hmacKeyRegistry,
        });
        connectionCtx.auditStores = auditStores;
        connectionCtx.auditPolicy = policy;
        connectionCtx.auditFailOpen = auditConfig.failOpen;
        connectionCtx.auditWal = wal;
        connectionCtx.auditWebSocketSink = webSocketSink;
        connectionCtx.auditNamespace = serveNamespace;
        if (auditVaultService && auditConfig.hmacEnabled) {
          connectionCtx.auditVaultService = auditVaultService;
          connectionCtx.auditHmacConfig = {
            vaultName: auditConfig.hmacVault,
            keyName: auditConfig.hmacKey,
          };
        }

        const sinkReloader = new AuditSinkHotReloader(
          connectionCtx.auditEmitter,
          [walSink, webSocketSink],
          externalSinks,
        );
        connectionCtx.auditSinkReloader = async (validated) => {
          const reloadedConfig = validated !== undefined
            ? validated
            : loadServeConfig(
              options.config as string | undefined,
              resolvedRepoDir,
            );
          const reloadedSinks = parseAuditConfig(reloadedConfig)?.sinks ?? [];
          return await sinkReloader.reload(() =>
            buildExternalAuditSinks(reloadedSinks, sinkOptions)
          );
        };

        if (auditConfig.alerts.length > 0) {
          const alertConfigs = alertRulesFrom(auditConfig);
          connectionCtx.auditEmitter!.alertEngine = new AlertRuleEngine(
            alertConfigs,
          );
          logger.info("Audit alert engine enabled with {count} rule(s)", {
            count: alertConfigs.length,
          });
        }

        logger.info(
          "Audit pipeline enabled with {count} store target(s), {sinkCount} sink(s), WAL at {walDir}",
          { count: auditStores.length, sinkCount: auditSinks.length, walDir },
        );

        emitSystemAuditEvent(
          connectionCtx,
          "instance.start",
          `version=${VERSION}`,
        );
      }
    }

    const serveTeam = () =>
      serveTeamFacts({
        mode: serveTeamMode({
          v3: v3Location !== undefined,
          hasRemoteControlPlane,
        }),
        following: isFollowing,
        heartbeats: heartbeatStore,
        staleTtlMs,
      });
    // declared before the federation services, whose first beat may read them
    let isReady = false;
    // Set when SIGTERM/SIGINT starts the shutdown; /ready reports 503 from
    // then on so load balancers stop routing here while runs drain.
    let shuttingDown = false;
    const shareExtensionDirs = [
      ...ownExtensionDirs({
        repoDir: resolvedRepoDir,
        marker: repoMarker,
        extensionsDir: resolveExtensionsDir(
          options.extensionsDir as string | undefined,
        ),
      }).byKind.values(),
    ].flat();
    const federationHub = buildServeFederationHub({
      merged,
      ownExtensionDirs: shareExtensionDirs,
      serveYamlVersion: configFile?.version ?? 1,
      repoDir: resolvedRepoDir,
      repoContext,
      store: controlPlaneStore,
      datastoreConfig,
      datastoreEngine,
      lockfilePath: extensionLockfilePath,
      settings: () => connectionCtx.serveOptions ?? merged,
      auditEmitter: () => connectionCtx.auditEmitter,
      instanceId,
      startedAt: new Date().toISOString(),
      team: serveTeam,
      ready: () => isReady && !shuttingDown,
      flush: () => pushChangedToRemote(connectionCtx),
    });
    if (federationHub) {
      const { sweeper, selfRecord } = federationHub;
      connectionCtx.federationHub = federationHub.hub;
      startWhenLeading(() => sweeper.start());
      selfRecord.start(startWhenLeading);
    }
    const federationMember = buildServeFederationMember({
      merged,
      ownExtensionDirs: shareExtensionDirs,
      serveYamlVersion: configFile?.version ?? 1,
      repoDir: resolvedRepoDir,
      repoContext,
      store: controlPlaneStore,
      tokenSecrets: tokenSecretsProvider,
      datastoreConfig,
      datastoreEngine,
      lockfilePath: extensionLockfilePath,
      settings: () => connectionCtx.serveOptions ?? merged,
      instanceId,
      startedAt: new Date().toISOString(),
      caCerts,
      teamMode: serveTeamMode({
        v3: v3Location !== undefined,
        hasRemoteControlPlane,
      }),
      team: serveTeam,
      liveWorkers: () =>
        workerGateway.workers().filter((worker) => worker.connected).map((
          worker,
        ) => ({
          swampVersion: worker.swampVersion,
          labelKeys: Object.keys(worker.labels),
        })),
      ready: () => isReady && !shuttingDown,
    });
    if (federationMember) {
      connectionCtx.federationMember = {
        links: federationMember.links,
        configuredHubUrl: federationMember.hubUrl,
        joinTokenFileSet: federationMember.joinTokenFileSet,
      };
    }
    const hostedRepoReporter = buildServeHostedRepoReporter({
      hostedWorkspace: options.hostedWorkspace === true,
      json: isJson,
      writeLine: writeServeJsonLine,
      serveYamlVersion: configFile?.version ?? 1,
      repoDir: resolvedRepoDir,
      repoContext,
      datastoreConfig,
      datastoreEngine,
      lockfilePath: extensionLockfilePath,
      settings: () => connectionCtx.serveOptions ?? merged,
    });
    const reportRepoToHost = () => hostedRepoReporter?.report();

    let telemetryFlushService: DaemonTelemetryFlushService | null = null;
    const enableSchedule = merged.schedule;
    const webhookFlags: string[] = merged.webhook ?? [];

    logger.info("Boot: starting scheduler");
    let triggerOverrides: Map<string, TriggerOverride> | undefined;
    if (merged.triggerOverrides) {
      triggerOverrides = new Map(Object.entries(merged.triggerOverrides));
    }

    // scheduled and webhook runs have no client behind them; they run as
    // built-in service principals and are authorized per run
    const triggerAuthorizer = createTriggerAuthorizer({
      authMode: authConfig.mode,
      policySnapshotLoader,
      workflowRepo: repoContext.workflowRepo,
    });

    // only the leader runs a fire; a follower leaves its slot to it, as does a
    // leader whose lease was just taken over and has not ticked since
    const leadsScheduledFires = (): boolean =>
      !isFollowing() &&
      (v3Location === undefined || holdsCurrentV3WriterLease(v3Location.path));
    // refreshed each time a scheduler is built; replay reads it
    let configuredCronWorkflows: ReadonlySet<string> = new Set();
    // kept here, so every scheduler built sees the runs serve continued
    const continuedScheduledRuns = new ContinuedScheduledRuns(() => {
      try {
        scheduler.current()?.admitQueued();
      } catch (error) {
        logger.warn("Scheduled run queue stalled: {error}", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    connectionCtx.continuedScheduledRuns = continuedScheduledRuns;
    const pendingRuns = new PendingRunEntries({
      runTracker,
      ...(controlPlaneStore ? { controlPlaneStore } : {}),
    });
    // where runs live in the datastore, a missing record shows that a run
    // never started, so what started it is kept until its record is saved
    const keepsUntilSaved = repoContext.signalWaits?.supported === true &&
      repoContext.signalWaits.localRunAbsenceIsAuthoritative === true;
    // assigned once the replay it shares with boot is built
    let replayOwnPendingCron = (
      _service: ScheduledExecutionService,
      _createdBefore: string,
      _signal: AbortSignal,
    ): Promise<number> => Promise.resolve(0);
    const buildScheduledExecution = (
      options: SchedulerBuildOptions,
    ): ScheduledExecutionService =>
      new ScheduledExecutionService({
        workflowRepo: repoContext.workflowRepo,
        repoDir: resolvedRepoDir,
        triggerOverrides: options.triggerOverrides,
        maxConcurrentRuns: options.maxConcurrentRuns,
        busyElsewhere: options.busyElsewhere,
        cancelIntents,
        continuing: (identity) => continuedScheduledRuns.holds(identity),
        onRunSettled: options.onRunSettled,
        initiatedBy: principalToString(SCHEDULER_PRINCIPAL),
        authorizeRun: createScheduledRunAuthorizer(
          triggerAuthorizer,
          connectionCtx,
        ),
        executeWorkflow: (input, signal, onEvent, onAccepted) =>
          executeWorkflowWithLocks(
            resolvedRepoDir,
            repoContext,
            datastoreConfig,
            { ...input, instanceId, handover: serveHandover.forRun() },
            signal,
            onEvent,
            syncService,
            runTracker,
            {
              syncGate,
              triggerSource: "schedule",
              initiatedBy: input.initiatedBy,
              vaultAccess: serviceRunVaultScope(
                runVaultScopeContext(connectionCtx),
                SCHEDULER_PRINCIPAL,
              ),
              defaultVault: repoMarker?.defaultVault,
              runWriteFence,
              ...(onAccepted ? { onAccepted } : {}),
            },
          ),
        heldPendingIds: pendingRuns.held,
        keepsUntilSaved,
        pendingRunHook: {
          enqueue: async (queued) => {
            const entry = { ...queued, owner: pendingRunOwner };
            runTracker.enqueuePendingRun(entry);
            if (controlPlaneStore) {
              try {
                await controlPlaneStore.put(
                  `pending-runs/${entry.id}`,
                  new TextEncoder().encode(JSON.stringify(entry)),
                );
              } catch (err: unknown) {
                logger.warn(
                  "Control-plane dual-write failed for cron pending run {id}: {error}",
                  {
                    id: entry.id,
                    error: err instanceof Error ? err.message : String(err),
                  },
                );
              }
            }
          },
          delete: (id) => pendingRuns.forget(id),
        },
        activeRunHook: controlPlaneStore && instanceId
          ? {
            write: (runId: string, resourceName: string, runKind: string) => {
              writeActiveRun(controlPlaneStore, instanceId, runId, {
                resourceName,
                runKind: runKind as
                  | "workflow-run"
                  | "workflow-resume"
                  | "method-run",
                startedAt: new Date().toISOString(),
              });
            },
            delete: (runId: string) => {
              deleteActiveRun(controlPlaneStore, instanceId, runId);
            },
          }
          : undefined,
        schedulePauses: new ControlPlaneSchedulePauseRepository(
          controlPlaneStore,
        ),
        scheduleState: new ControlPlaneScheduleStateRepository(
          controlPlaneStore,
          { canWrite: leadsScheduledFires },
        ),
        latestScheduledSlot: (workflowId, signal, notAfter) =>
          firstRecordedSlot(
            repoContext.workflowRunRepo.findByTimeTagLatestFirst(
              workflowId,
              SCHEDULED_FOR_TAG,
              signal,
            ),
            principalToString(SCHEDULER_PRINCIPAL),
            notAfter,
          ),
        cronFireDedup: controlPlaneStore?.putIfAbsent
          ? async (workflowId, fireTime) => {
            if (!leadsScheduledFires()) return false;
            const key = `fire-records/${workflowId}/${
              normalizeFireTime(fireTime)
            }`;
            const data = new TextEncoder().encode(
              JSON.stringify({
                instanceId,
                claimedAt: new Date().toISOString(),
              }),
            );
            return await controlPlaneStore!.putIfAbsent!(key, data);
          }
          : undefined,
      });
    // the scheduler emits events during turnOn, so the tracker must exist first
    const runMetricsTracker = new RunMetricsTracker();
    const triggerRunMetrics: TriggerRunMetricsDeps = {
      metrics: runMetricsTracker,
      startedAt: (runId) => runTracker.findById(runId)?.startedAt,
    };
    const onScheduledEvent = (event: ScheduledExecutionEvent): void => {
      // Audit and record metrics before the output branch so --json mode does too.
      auditScheduledEvent(connectionCtx, event);
      recordScheduledRunOutcome(triggerRunMetrics, event);
      if (isJson) {
        writeServeJsonLine(JSON.stringify(event));
      } else {
        switch (event.kind) {
          case "schedule_registered":
            logger.info(
              "Scheduled workflow {name} ({cron})",
              { name: event.workflowName, cron: event.cronExpression },
            );
            break;
          case "schedule_unregistered":
            logger.info(
              "Unregistered scheduled workflow {name}",
              { name: event.workflowName },
            );
            break;
          case "schedule_fired":
            logger.info(
              "Running scheduled workflow {name}",
              { name: event.workflowName },
            );
            break;
          case "schedule_skipped":
            if (event.paused) {
              if (event.paused.reason === undefined) {
                logger.info(
                  "Skipped scheduled workflow {name}: paused",
                  { name: event.workflowName },
                );
              } else {
                logger.info(
                  "Skipped scheduled workflow {name}: paused ({reason})",
                  { name: event.workflowName, reason: event.paused.reason },
                );
              }
            } else if (event.dedupSkip) {
              logger.info(
                "Skipped scheduled workflow {name}: {reason}",
                { name: event.workflowName, reason: event.reason },
              );
            } else {
              logger.warn(
                "Skipped scheduled workflow {name}: {reason}",
                { name: event.workflowName, reason: event.reason },
              );
            }
            break;
          case "schedule_completed":
            logger.info(
              "Scheduled workflow {name} completed (run: {runId})",
              { name: event.workflowName, runId: event.runId },
            );
            break;
          case "schedule_suspended":
            logger.info(
              "Scheduled workflow {name} suspended awaiting approval (run: {runId})",
              { name: event.workflowName, runId: event.runId },
            );
            break;
          case "schedule_failed":
            logger.error(
              "Scheduled workflow {name} failed: {error}",
              { name: event.workflowName, error: event.error },
            );
            break;
        }
      }
    };
    const scheduler = new ScheduledExecutionLifecycle<
      ScheduledExecutionService
    >(
      {
        build: buildScheduledExecution,
        start: async (service) => {
          configuredCronWorkflows = new Set(
            (await repoContext.workflowRepo.findAll())
              .filter((w) => w.schedule)
              .map((w) => w.name),
          );
          await service.start(onScheduledEvent);
        },
        publish: (service) => {
          connectionCtx.scheduledExecution = service ?? undefined;
        },
        leads: () => leaderWorkStarted && leadsScheduledFires(),
        replayOwnCron: (service, createdBefore, signal) =>
          replayOwnPendingCron(service, createdBefore, signal),
        maxConcurrentRuns: maxConcurrentScheduledRuns,
      },
    );
    connectionCtx.retiringScheduled = () => scheduler.retiring();

    if (!merged.lifecycleTimers) logger.info("Lifecycle timers are off");
    const lifecycleTimers = merged.lifecycleTimers
      ? new LifecycleTimerService({
        index: new LifecycleTimerIndex(
          lifecycleTimerIndexDeps(modelRegistry, repoContext),
        ),
        leads: () => leaderWorkStarted && leadsScheduledFires(),
        now: () => new Date(),
        claim: (key) =>
          controlPlaneStore
            ? claimTimerFire(controlPlaneStore, key, instanceId)
            : Promise.resolve("unsupported"),
        release: (key) =>
          controlPlaneStore ? controlPlaneStore.delete(key) : Promise.resolve(),
        authorize: (due) =>
          createBehaviorRunAuthorizer({
            authMode: authConfig.mode,
            policySnapshotLoader,
            findBehavior: (idOrName) =>
              findDefinitionByIdOrName(repoContext.definitionRepo, idOrName),
            restrictedModelTypes: connectionCtx.authConfig.restrictedModelTypes,
          })(
            LIFECYCLE_TIMER_PRINCIPAL,
            due.entry.behavior.id,
            due.armed.timer.run,
          ),
        onDenied: (due, authorization) =>
          emitTriggerDenial(
            connectionCtx,
            LIFECYCLE_TIMER_PRINCIPAL,
            {
              ...authorization,
              workflowIdOrName: authorization.behaviorIdOrName,
            },
            LOCAL_SOURCE_IP,
            { timer: due.armed.name, dueAt: due.armed.dueAt.toISOString() },
          ),
        fire: (due, signal) =>
          fireAsRegisteredRun(
            activeRunRegistry,
            timerFiringSubject(due),
            principalToString(LIFECYCLE_TIMER_PRINCIPAL),
            signal,
            (runSignal, onEvent) =>
              executeMethodRunWithLock(
                resolvedRepoDir,
                repoContext,
                datastoreConfig,
                syncService,
                {
                  modelType: due.entry.behavior.type,
                  modelId: due.entry.behavior.id,
                },
                {
                  modelIdOrName: due.entry.behavior.id,
                  byId: true,
                  methodName: due.armed.timer.run,
                  inputs: {},
                  lastEvaluated: false,
                  runtimeTags: timerRunTags(due.armed.name, due.armed.dueAt),
                  initiatedBy: principalToString(LIFECYCLE_TIMER_PRINCIPAL),
                  instanceId,
                  anchor: {
                    state: due.armed.timer.in,
                    version: due.entry.version ?? 0,
                  },
                },
                runSignal,
                onEvent,
                {
                  syncGate,
                  vaultAccess: serviceRunVaultScope(
                    runVaultScopeContext(connectionCtx),
                    LIFECYCLE_TIMER_PRINCIPAL,
                  ),
                  runTracker,
                  defaultVault: repoMarker?.defaultVault,
                },
              ),
          ),
        audit: (event) => auditLifecycleTimerEvent(connectionCtx, event),
        reap: (superseded) =>
          controlPlaneStore
            ? reapTimerFires(controlPlaneStore, new Date(), superseded)
            : Promise.resolve(0),
      })
      : undefined;
    lifecycleTimers?.start();

    if (!merged.lifecycleTriggers) logger.info("Lifecycle triggers are off");
    const signalFleetGuard = createSignalFleetGuard({
      check: () =>
        checkPeerCapability(
          hasRemoteControlPlane ? controlPlaneStore : undefined,
          { staleTtlMs, capability: LIFECYCLE_SIGNALS_CAPABILITY },
        ),
    });
    const lifecycleTriggers = merged.lifecycleTriggers
      ? new LifecycleTriggerService({
        leads: () => leaderWorkStarted && leadsScheduledFires(),
        now: () => new Date(),
        watched: lifecycleTriggerWatches(modelRegistry, repoContext),
        watchOf: lifecycleTriggerWatch(modelRegistry, repoContext),
        declarations: () => lifecycleTriggerDeclarations(modelRegistry),
        resolveTargets: lifecycleTriggerTargetResolver(
          modelRegistry,
          repoContext,
          resolvedRepoDir,
        ),
        readRecord: lifecycleTriggerRecordReader(repoContext),
        ...lifecycleTriggerVersionReader(repoContext),
        claim: (key) =>
          controlPlaneStore
            ? claimTimerFire(controlPlaneStore, key, instanceId)
            : Promise.resolve("unsupported"),
        release: (key) =>
          controlPlaneStore ? controlPlaneStore.delete(key) : Promise.resolve(),
        isClaimed: async (key, signal) =>
          controlPlaneStore
            ? await controlPlaneStore.get(key, { signal }) !== null
            : false,
        authorize: (firing) =>
          authorizeTriggerFiring(
            firing,
            (behaviorId, method) =>
              createBehaviorRunAuthorizer({
                authMode: authConfig.mode,
                policySnapshotLoader,
                findBehavior: (idOrName) =>
                  findDefinitionByIdOrName(
                    repoContext.definitionRepo,
                    idOrName,
                  ),
                restrictedModelTypes:
                  connectionCtx.authConfig.restrictedModelTypes,
              })(LIFECYCLE_TRIGGER_PRINCIPAL, behaviorId, method),
          ),
        onDenied: (firing, authorization) =>
          emitTriggerDenial(
            connectionCtx,
            LIFECYCLE_TRIGGER_PRINCIPAL,
            {
              ...authorization,
              workflowIdOrName: authorization.behaviorIdOrName,
            },
            LOCAL_SOURCE_IP,
            { trigger: triggerLabel(firing.trigger), event: firing.event },
          ),
        fire: (firing, signal) =>
          fireTrigger(firing, signal, {
            sender: createSignalSender(connectionCtx),
            fleetGuard: signalFleetGuard,
            currentDefinition: (behavior) =>
              repoContext.definitionRepo.findById(
                ModelType.create(behavior.type),
                createDefinitionId(behavior.id),
              ),
            behaviorType: (type) => modelRegistry.getOrLoad(type),
            run: (firing, method, signal) =>
              fireAsRegisteredRun(
                activeRunRegistry,
                {
                  behavior: firing.behavior,
                  method,
                  label: triggerLabel(firing.trigger),
                },
                principalToString(LIFECYCLE_TRIGGER_PRINCIPAL),
                signal,
                (runSignal, onEvent) =>
                  executeMethodRunWithLock(
                    resolvedRepoDir,
                    repoContext,
                    datastoreConfig,
                    syncService,
                    {
                      modelType: firing.behavior.type,
                      modelId: firing.behavior.id,
                    },
                    {
                      modelIdOrName: firing.behavior.id,
                      byId: true,
                      methodName: method,
                      inputs: {},
                      lastEvaluated: false,
                      runtimeTags: triggerRunTags(
                        firing.trigger,
                        firing.event,
                        {
                          id: firing.chainId,
                          depth: firing.depth,
                        },
                      ),
                      initiatedBy: principalToString(
                        LIFECYCLE_TRIGGER_PRINCIPAL,
                      ),
                      instanceId,
                      ...(firing.anchor ? { anchor: firing.anchor } : {}),
                    },
                    runSignal,
                    onEvent,
                    {
                      syncGate,
                      vaultAccess: serviceRunVaultScope(
                        runVaultScopeContext(connectionCtx),
                        LIFECYCLE_TRIGGER_PRINCIPAL,
                      ),
                      runTracker,
                      defaultVault: repoMarker?.defaultVault,
                    },
                  ),
              ),
          }),
        audit: (event) => auditLifecycleTriggerEvent(connectionCtx, event),
        ...(isJson
          ? {
            onSignalLost: (event) => writeServeJsonLine(JSON.stringify(event)),
          }
          : {}),
        ...(controlPlaneStore
          ? {
            countRepeat: (firing) =>
              countChainDepth(
                controlPlaneStore,
                triggerChainKey(
                  firing.chainId,
                  firing.behavior.id,
                  triggerId(firing.trigger),
                ),
                firing.depth,
              ),
          }
          : {}),
        reap: async () =>
          controlPlaneStore
            ? await reapTriggerFires(controlPlaneStore, new Date()) +
              await reapTriggerChains(controlPlaneStore, new Date())
            : 0,
      })
      : undefined;
    const stopNoticingTransitions = lifecycleTriggers
      ? onTransitionRecorded((transition) =>
        lifecycleTriggers.noteTransition(transition)
      )
      : undefined;
    lifecycleTriggers?.start();
    if (!merged.eventSourcesEnabled) logger.info("Event sources are off");
    const eventSources = createServeEventSources({
      ctx: connectionCtx,
      settings: merged,
      repoDir: resolvedRepoDir,
      datastoreConfig,
      defaultVault: repoMarker?.defaultVault,
      leads: () => leaderWorkStarted && leadsScheduledFires(),
      trustedCollectives: () => trustedCollectives,
      placements: sourcePlacements,
      ...(isJson ? { writeJsonLine: writeServeJsonLine } : {}),
    });
    if (enableSchedule) {
      if (triggerOverrides && triggerOverrides.size > 0) {
        logger.info(
          "Loaded {count} trigger override(s) from serve.yaml",
          { count: triggerOverrides.size },
        );
      }
      await scheduler.turnOn(triggerOverrides, { atBoot: true });
    }

    // Wire workflow reloader for hot-reload. Built here (cli layer) so the
    // serve handlers never import from src/cli/.
    scheduledWorkflows.rescan = async () => {
      if (connectionCtx.scheduledExecution) {
        await connectionCtx.scheduledExecution.rescanWorkflows();
      }
    };
    connectionCtx.workflowReloader = reloadExtensionWorkflows;

    // a hot-reload serve reloads itself after its own extension changes, with
    // the same scope as the config poller: serve.yaml is not re-read, so
    // unrelated pending config edits never apply
    if (merged.hotReload) {
      const changeDiscoverer = createExtensionDiscoverer({
        lockfilePath: extensionLockfilePath,
        repoDir: resolvedRepoDir,
      });
      connectionCtx.extensionChangeReloader = () =>
        reloadAfterExtensionChange(resolvedRepoDir, extensionLockfilePath, {
          extensionDiscoverer: changeDiscoverer,
          workflowReloader: reloadExtensionWorkflows,
          trustedCollectivesUpdater,
          onReloaded: reportRepoToHost,
        });
    }

    let collectiveRefreshService:
      | import("../../serve/collective_refresh_service.ts").CollectiveRefreshService
      | null = null;
    const groupRefreshRaw = merged.groupRefreshInterval;

    liveIntervals.groupRefreshMs = groupRefreshMs;

    if (
      shouldWarnGroupRefreshIgnored(
        groupRefreshRaw,
        groupRefreshMs,
        authConfig.mode === "oauth" && Boolean(oauthClientSecret),
      )
    ) {
      logger.warn(
        "--group-refresh-interval is set but --auth-mode oauth is not configured; group refresh is disabled",
      );
    }

    const groupRefreshRunnable = authConfig.mode === "oauth" &&
      Boolean(oauthClientSecret);
    const buildCollectiveRefresh = async (): Promise<
      import("../../serve/collective_refresh_service.ts").CollectiveRefreshService
    > => {
      const vaultService = await VaultService.fromRepository(
        resolvedRepoDir,
        { defaultVaultName: repoMarker?.defaultVault },
      );

      const {
        CollectiveRefreshService,
      } = await import("../../serve/collective_refresh_service.ts");
      const {
        getUserInfo,
      } = await import("../../serve/oauth_client.ts");
      const { lookupOAuthAccessToken } = await import(
        "../../serve/oauth_access_token_lookup.ts"
      );

      return new CollectiveRefreshService({
        get intervalMs() {
          return liveIntervals.groupRefreshMs;
        },
        oauthProvider: authConfig.oauthProvider,
        // reload changes it; each refresh reads the one in force
        get groupsField() {
          return authConfig.groupsField;
        },
        getUserInfo,
        listActiveTokens: async () => {
          const records = await repoContext.dataQueryService.query(
            `modelType == "${SERVER_TOKEN_MODEL_TYPE.normalized}" && name == "token-main"`,
            { loadAttributes: true },
          ) as import("../../domain/data/data_record.ts").DataRecord[];
          const tokens:
            import("../../serve/collective_refresh_service.ts").ActiveTokenInfo[] =
              [];
          for (const record of records) {
            const parsed = ServerTokenSchema.safeParse(record.attributes);
            if (!parsed.success || parsed.data.state !== "active") continue;
            if (Date.parse(parsed.data.expiresAt) <= Date.now()) continue;
            tokens.push({
              name: parsed.data.name,
              principalId: parsed.data.principalId,
              vaultName: parsed.data.vaultName,
              collectives: parsed.data.collectives,
              groups: parsed.data.groups,
            });
          }
          return tokens;
        },
        getAccessToken: (token) => lookupOAuthAccessToken(vaultService, token),
        updateTokenCollectives: async (tokenName, collectives, groups) => {
          // the leader's refresh writes it; a follower still updates its own
          // connections
          if (isFollowing()) return;
          const { createResourceWriter } = await import(
            "../../domain/models/data_writer.ts"
          );
          const def = await repoContext.definitionRepo.findByName(
            SERVER_TOKEN_MODEL_TYPE,
            tokenName,
          );
          if (!def) return;
          const { writeResource } = createResourceWriter(
            repoContext.unifiedDataRepo,
            SERVER_TOKEN_MODEL_TYPE,
            def.id,
            serverTokenModel.resources!,
            undefined,
            undefined,
            undefined,
            undefined,
            tokenName,
          );
          const record = await repoContext.dataQueryService.query(
            `modelType == "${SERVER_TOKEN_MODEL_TYPE.normalized}" && name == "token-main" && modelName == "${tokenName}"`,
            { loadAttributes: true },
          ) as import("../../domain/data/data_record.ts").DataRecord[];
          if (record.length === 0) return;
          const parsed = ServerTokenSchema.safeParse(record[0].attributes);
          if (!parsed.success) return;
          const updated = { ...parsed.data, collectives, groups };
          // root unit of work with no push, so the write stages into it instead
          // of reaching the hook through signalChange's fallback
          await runInRootUnitOfWork(
            repoContext,
            { flush: undefined },
            () =>
              writeResource(
                "token",
                "token-main",
                updated as unknown as Record<string, unknown>,
              ),
          );
        },
        revokeToken: async (tokenName) => {
          if (isFollowing()) return;
          const { createResourceWriter } = await import(
            "../../domain/models/data_writer.ts"
          );
          const def = await repoContext.definitionRepo.findByName(
            SERVER_TOKEN_MODEL_TYPE,
            tokenName,
          );
          if (!def) return;
          const { writeResource } = createResourceWriter(
            repoContext.unifiedDataRepo,
            SERVER_TOKEN_MODEL_TYPE,
            def.id,
            serverTokenModel.resources!,
            undefined,
            undefined,
            undefined,
            undefined,
            tokenName,
          );
          const record = await repoContext.dataQueryService.query(
            `modelType == "${SERVER_TOKEN_MODEL_TYPE.normalized}" && name == "token-main" && modelName == "${tokenName}"`,
            { loadAttributes: true },
          ) as import("../../domain/data/data_record.ts").DataRecord[];
          if (record.length === 0) return;
          const parsed = ServerTokenSchema.safeParse(record[0].attributes);
          if (!parsed.success) return;
          const revoked = {
            ...parsed.data,
            state: "revoked" as const,
            revokedAt: new Date().toISOString(),
          };
          // root unit of work with no push, so the write stages into it instead
          // of reaching the hook through signalChange's fallback
          await runInRootUnitOfWork(
            repoContext,
            { flush: undefined },
            () =>
              writeResource(
                "token",
                "token-main",
                revoked as unknown as Record<string, unknown>,
              ),
          );
        },
        updateConnectionCollectives: (principalId, collectives, groups) => {
          updateCollectivesForPrincipal(principalId, collectives, groups);
          memberMembershipIndex?.forget(principalId);
        },
        closeConnectionsForPrincipal,
        onUsernamesResolved: rememberUsernames,
      });
    };
    if (groupRefreshMs > 0 && groupRefreshRunnable) {
      collectiveRefreshService = await buildCollectiveRefresh();
      collectiveRefreshService.start();
    }

    // Token and OAuth modes both authenticate sessions with server tokens.
    // Re-check them so a revoke, rotation or expiry — here, on a peer, or
    // from the CLI — ends sessions already open with the token.
    let tokenSessionRevalidationService:
      | TokenSessionRevalidationService
      | null = null;
    if (authConfig.mode !== "none") {
      tokenSessionRevalidationService = new TokenSessionRevalidationService({
        intervalMs: DEFAULT_TOKEN_SESSION_REVALIDATION_MS,
        listTokenSessions,
        readToken: (name) => readServerTokenRecord(repoContext, name),
        readSecret: async (vaultName, secretKey) =>
          await (await createServerTokenAuthDeps(resolvedRepoDir, repoContext))
            .readSecret(vaultName, secretKey),
        delegationStanding: (id) => delegationDirectory.standingOf(id).kind,
        delegationPerson: (id) => delegationDirectory.recordOf(id)?.person,
        admission: tokenAdmission,
        paused: () => admission.rebuilding(),
        rollbackGuard,
        terminateSessions: (name, options) =>
          terminateTokenSessions(name, {
            ...options,
            initiatedBy: "system",
            audit: {
              emitter: connectionCtx.auditEmitter,
              instanceId: connectionCtx.instanceId,
            },
          }),
      });
      tokenSessionRevalidationService.start();
    }

    const mintedSessionRefresh = memberMembershipIndex !== undefined
      ? new MintedSessionRefresh({
        index: memberMembershipIndex,
        principals: mintedSessionPrincipals,
        current: mintedSessionMemberships,
        apply: (principalId, collectives, groups) =>
          updateCollectivesForPrincipal(principalId, collectives, groups, true),
      })
      : undefined;
    mintedSessionRefresh?.start();

    // links need swamp-club's consent page, so only an oauth-mode serve with
    // its own client credentials offers them
    const recordLock = createRecordLock(
      resolvedRepoDir,
      repoContext,
      datastoreConfig,
      syncService,
      syncGate,
    );
    const delegationStore = new DelegationStore({
      repoDir: resolvedRepoDir,
      repoContext,
      lock: recordLock,
      confirmReplicated,
      directory: delegationDirectory,
    });
    const serveLinkClient = authConfig.mode === "oauth" &&
        authConfig.oauthClientId !== undefined && oauthClientSecret !== ""
      ? new ServeLinkClient({
        baseUrl: authConfig.oauthProvider,
        clientId: authConfig.oauthClientId,
        clientSecret: oauthClientSecret,
      })
      : undefined;
    const delegationAudit = createDelegationAuditor(connectionCtx);
    connectionCtx.delegationStore = delegationStore;
    connectionCtx.delegationAudit = delegationAudit;
    const delegationRouteDeps: DelegationRouteDeps = {
      admission: tokenAdmission,
      integrations: integrationDirectory,
      directory: delegationDirectory,
      store: delegationStore,
      client: () => serveLinkClient,
      capability: (name) =>
        checkDelegationCapability(
          hasRemoteControlPlane ? controlPlaneStore : undefined,
          { staleTtlMs, ...(name !== undefined ? { capability: name } : {}) },
        ),
      get followerGate() {
        return connectionCtx.followerGate;
      },
      leaderLink,
      audit: delegationAudit,
    };
    const delegationLinkService = new DelegationLinkService({
      store: delegationStore,
      directory: delegationDirectory,
      integrations: integrationDirectory,
      client: () => serveLinkClient,
      admission: {
        allowedCollectives: authConfig.allowedCollectives,
        allowedUsers: authConfig.allowedUsers,
      },
      isLeader: () => connectionCtx.followerGate?.role !== "follower",
      audit: delegationAudit,
    });
    delegationLinkService.start();
    // only a confirmed leader reads swamp-club's feed; followers apply what it writes
    const delegationSyncService = new DelegationSyncService({
      store: delegationStore,
      directory: delegationDirectory,
      client: () => serveLinkClient,
      isLeader: () => {
        const gate = connectionCtx.followerGate;
        return gate === undefined ||
          (gate.role === "leader" && gate.leadUnconfirmed?.() !== true);
      },
      audit: delegationAudit,
    });
    delegationSyncService.start();

    integrationDirectory.onNarrowed((changes) => {
      for (const { id, reason } of changes) {
        terminateIntegrationSessions(id, {
          code: 4003,
          reason: `Session ended: integration ${reason}`,
          cause: `integration-${reason}`,
          initiatedBy: "system",
          audit: {
            emitter: connectionCtx.auditEmitter,
            instanceId: connectionCtx.instanceId,
          },
        });
      }
    });
    // every node closes an ended delegation's sockets and streams as soon as
    // its directory sees the end; requests already decide afresh
    delegationDirectory.onEnded((ended) => {
      for (const { id } of ended) {
        terminateTokenSessions(delegationSessionName(id), {
          code: 4003,
          reason: DELEGATION_ENDED_REASON,
          cause: "delegation-ended",
          initiatedBy: "system",
          audit: {
            emitter: connectionCtx.auditEmitter,
            instanceId: connectionCtx.instanceId,
          },
        });
      }
    });
    // a person snapshot from swamp-club can drop the collective admission
    // reads, so their sockets close now rather than at the next revalidation
    delegationDirectory.onPersonChanged((ids) => {
      if (tokenAdmission === null) return;
      for (const id of ids) {
        const person = delegationDirectory.recordOf(id)?.person;
        if (
          person === undefined || tokenAdmission.delegation(person).admitted
        ) continue;
        terminateTokenSessions(delegationSessionName(id), {
          code: 4003,
          reason: NOT_ADMITTED_REASON,
          cause: "not-admitted",
          initiatedBy: "system",
          audit: {
            emitter: connectionCtx.auditEmitter,
            instanceId: connectionCtx.instanceId,
          },
        });
      }
    });

    // Enrollment tokens revoked or rotated from the CLI, a workflow step or a
    // peer never reach this gateway; re-check them to deliver or cut off.
    const workerTokenRevalidationService = new WorkerTokenRevalidationService({
      intervalMs: DEFAULT_WORKER_TOKEN_REVALIDATION_MS,
      listBoundTokens: () => workerGateway.boundTokens(),
      readTokens: () => workerGateway.readTokenRecords(),
      revokeToken: (name, cause, options) =>
        workerGateway.revokeToken(name, cause, options),
      deliverRotation: async (name, token) => {
        await workerGateway.deliverCurrentMint(name, token);
      },
      paused: () => admission.rebuilding(),
      rollbackGuard,
    });
    workerTokenRevalidationService.start();
    const unsubscribeTokenWriteNudges = subscribeTokenWriteNudges(
      repoContext.eventBus,
      workerTokenRevalidationService,
    );

    let clubHeartbeatService: ClubHeartbeatService | null = null;
    const startClubHeartbeat = (
      registration: ClubRegistration,
    ): ClubHeartbeatService => {
      const service = new ClubHeartbeatService({
        providerUrl: authConfig.oauthProvider,
        oauthClientId: registration.oauthClientId,
        instanceId,
        intervalMs: DEFAULT_CLUB_HEARTBEAT_INTERVAL_MS,
        getAccessToken: () => Promise.resolve(registration.apiKey),
        sendHeartbeat: sendInstanceHeartbeat,
        reportedIntegrations: () => integrationDirectory.reported(),
        reregister: (accessToken, signal) =>
          registerWithClub(registration, accessToken, signal),
      });
      service.start();
      return service;
    };
    // started even when the boot registration failed: its 404 registers again
    if (clubRegistration !== undefined && clubSkipReason === undefined) {
      clubHeartbeatService = startClubHeartbeat(clubRegistration);
    }
    beatOnIntegrationChange(integrationDirectory, () => clubHeartbeatService);
    // a change between registering and subscribing would otherwise wait for the next beat
    if (
      clubHeartbeatService &&
      JSON.stringify(integrationDirectory.reported()) !==
        JSON.stringify(clubRegisteredIntegrations)
    ) {
      clubHeartbeatService.beatNow();
    }

    const webhookSourceIsCliFlags = webhookFlags.length > 0;
    const parseWebhookConfigs = createWebhookConfigParser({
      openVaults: () =>
        VaultService.fromRepository(
          resolvedRepoDir,
          { defaultVaultName: repoMarker?.defaultVault },
        ),
      resolveType: (type) => resolveWebhookType(type, getAutoResolver()),
      trustedCollectives: () => trustedCollectives,
    });
    let flagEndpoints: WebhookEndpoint[] = [];
    if (webhookSourceIsCliFlags) {
      const vaultService = await VaultService.fromRepository(
        resolvedRepoDir,
        { defaultVaultName: repoMarker?.defaultVault },
      );
      flagEndpoints = await resolveExtensionWebhookEndpoints(
        await Promise.all(
          webhookFlags.map((f) => parseWebhookFlag(f, vaultService)),
        ),
        (type) => resolveWebhookType(type, getAutoResolver()),
        trustedCollectives,
      );
    }
    let webhookRoutesDir = resolveServePath(
      resolvedRepoDir,
      merged.webhookRoutesDir,
    );
    const webhookRouteTableDeps: WebhookRouteTableDeps = {
      source: webhookSourceIsCliFlags ? "flag" : "config",
      parse: parseWebhookConfigs,
      flagEndpoints,
      // re-checked on every load: a symlinked routes dir can arrive with a reload
      loadRouteFiles: async () => {
        await checkWebhookRoutesDir(
          webhookRoutesDir,
          webhookRouteExtensionDirs(resolvedRepoDir, repoMarker),
        );
        return await loadWebhookRouteFiles(webhookRoutesDir);
      },
      keepRefusal: (endpoint) =>
        webhookSchemeKeepRefusal(
          endpoint.route,
          endpoint.verifier,
          trustedCollectives,
        ),
    };
    const initialWebhookRoutes = await buildWebhookRouteTable(
      webhookRouteTableDeps,
      webhookSourceIsCliFlags ? [] : merged.webhookConfigs ?? [],
    );
    const endpoints = [...initialWebhookRoutes.endpoints];
    // built with no routes too, so a reload can add the first one
    const webhookService = new WebhookService({
      handover: serveHandover,
      cancelIntents,
      acceptsRuns: () => !isFollowing(),
      startupComplete: () => admission.phase !== "starting",
      shuttingDown: () => admission.phase === "draining",
      // a team's next leader replays it from the control plane
      queuesForNextLeader: () =>
        serveLeadership?.role === "leader" && serveHandover.begun,
      pendingRunOwner,
      ...(leaderLink !== undefined ? { leaderLink } : {}),
      repoDir: resolvedRepoDir,
      repoContext,
      datastoreConfig,
      endpoints,
      syncService,
      syncGate,
      runTracker,
      instanceId,
      controlPlaneStore,
      pendingRuns,
      keepsUntilSaved,
      initiatedBy: principalToString(WEBHOOK_PRINCIPAL),
      defaultVault: repoMarker?.defaultVault,
      runWriteFence,
      authorizeRun: createWebhookRunAuthorizer(
        triggerAuthorizer,
        connectionCtx,
      ),
      createVaultAccess: () =>
        serviceRunVaultScope(
          runVaultScopeContext(connectionCtx),
          WEBHOOK_PRINCIPAL,
        ),
      maxConcurrentRuns: maxConcurrentWebhookRuns,
      trustedCollectives: () => trustedCollectives,
    });

    const webhookRejections = new WebhookRejectionCoalescer();
    connectionCtx.webhookRuns = webhookService;
    webhookService.setEventHandler((event) => {
      // Audit and record metrics before the output branch so --json mode does too.
      auditWebhookEvent(connectionCtx, event, webhookRejections);
      recordWebhookRunOutcome(triggerRunMetrics, event);
      if (isJson) {
        writeServeJsonLine(JSON.stringify(event));
      } else {
        switch (event.kind) {
          case "webhook_received":
            logger.info(
              "Webhook received on {route} for workflow {workflow}",
              { route: event.route, workflow: event.workflowName },
            );
            break;
          case "webhook_rejected":
            logger.warn(
              "Webhook rejected on {route}: {reason}",
              { route: event.route, reason: event.reason },
            );
            break;
          case "webhook_queued":
            logger.info(
              "Webhook queued workflow {workflow} (run: {runId})",
              { workflow: event.workflowName, runId: event.runId },
            );
            break;
          case "webhook_completed":
            logger.info(
              "Webhook workflow {workflow} completed (run: {runId})",
              { workflow: event.workflowName, runId: event.runId },
            );
            break;
          case "webhook_failed":
            logger.error(
              "Webhook workflow {workflow} failed: {error}",
              { workflow: event.workflowName, error: event.error },
            );
            break;
        }
      }
    });

    for (const ep of webhookService.listEndpoints()) {
      if (isJson) {
        writeServeJsonLine(JSON.stringify({
          kind: "webhook_registered",
          route: ep.route,
          workflow: ep.workflowIdOrName,
          scheme: ep.scheme,
          source: ep.source,
          ...(ep.file !== undefined ? { file: ep.file } : {}),
        }));
      } else {
        logger.info(
          "Webhook registered: {route} → {workflow} (scheme: {scheme}, source: {source})",
          {
            route: ep.route,
            workflow: ep.workflowIdOrName,
            scheme: ep.scheme,
            source: webhookRouteSourceLabel(ep),
          },
        );
      }
    }
    if (initialWebhookRoutes.directoryError !== undefined) {
      if (isJson) {
        writeServeJsonLine(JSON.stringify({
          kind: "webhook_routes_dir_refused",
          message: initialWebhookRoutes.directoryError,
        }));
      } else {
        logger.error("{message}", {
          message: initialWebhookRoutes.directoryError,
        });
      }
    }
    for (const skipped of initialWebhookRoutes.skipped) {
      if (isJson) {
        writeServeJsonLine(JSON.stringify({
          kind: "webhook_route_skipped",
          route: skipped.route,
          workflow: skipped.workflow,
          message: skipped.message,
        }));
      } else {
        logger.warn("{message}", { message: skipped.message });
      }
    }
    for (const refused of initialWebhookRoutes.refused) {
      if (isJson) {
        writeServeJsonLine(JSON.stringify({
          kind: "webhook_route_file_refused",
          file: refused.file,
          ...(refused.route !== undefined ? { route: refused.route } : {}),
          message: refused.message,
        }));
      } else {
        logger.error("{message}", { message: refused.message });
      }
    }
    for (const shadow of initialWebhookRoutes.shadowed) {
      if (isJson) {
        writeServeJsonLine(JSON.stringify({
          kind: "webhook_route_shadowed",
          file: shadow.file,
          route: shadow.route,
          by: shadow.by,
        }));
      } else {
        logger.warn("{message}", { message: shadowedRouteFileMessage(shadow) });
      }
    }

    const webhookRouteApplier = createWebhookRouteApplier({
      ...webhookRouteTableDeps,
      service: webhookService,
      initialTable: initialWebhookRoutes,
      onApplied: (record) =>
        emitWebhookRoutesApplied({
          auditEmitter: connectionCtx.auditEmitter,
          instanceId: connectionCtx.instanceId,
        }, record),
    });
    webhookRouteApplier.announceStartup();
    const webhookUpdater = webhookRouteApplier.update;
    connectionCtx.webhookUpdater = webhookUpdater;

    // every node polls: a follower forwards only the routes in its own table
    let webhookRoutesPoller: WebhookRoutesPoller | null = null;
    const createWebhookRoutesPoller = (
      intervalMs: number,
    ): WebhookRoutesPoller =>
      new WebhookRoutesPoller({
        intervalMs,
        // the snapshot never reads a directory the loader refuses to read
        snapshot: async () => {
          try {
            await checkWebhookRoutesDir(
              webhookRoutesDir,
              webhookRouteExtensionDirs(resolvedRepoDir, repoMarker),
            );
          } catch (error) {
            if (error instanceof WebhookRoutesDirPlacementError) {
              return "refused-placement";
            }
            throw error;
          }
          return await snapshotWebhookRoutesDir(webhookRoutesDir);
        },
        apply: () => webhookRouteApplier.reapplyRouteFiles({ trigger: "poll" }),
        pending: () => webhookRouteApplier.retryPending(),
      });
    const announceWebhookRoutesPoller = (
      poller: WebhookRoutesPoller,
      intervalMs: number,
    ): void => {
      poller.start();
      if (isJson) {
        writeServeJsonLine(JSON.stringify({
          kind: "webhook_routes_poll_started",
          directory: webhookRoutesDir,
          intervalMs,
        }));
      } else {
        logger.info(
          "Polling webhook routes directory {directory} every {interval}s",
          {
            directory: webhookRoutesDir,
            interval: intervalMs / 1000,
          },
        );
      }
    };
    if (webhookRoutesPollMs !== undefined) {
      webhookRoutesPoller = createWebhookRoutesPoller(webhookRoutesPollMs);
      announceWebhookRoutesPoller(webhookRoutesPoller, webhookRoutesPollMs);
    }
    connectionCtx.trustedCollectivesUpdater = trustedCollectivesUpdater;
    connectionCtx.webhookAdmissionSnapshots = () =>
      webhookService.admissionSnapshots();

    const wsUpgradeOpts: Deno.UpgradeWebSocketOptions = {};
    if (wsIdleTimeoutSeconds !== undefined) {
      wsUpgradeOpts.idleTimeout = wsIdleTimeoutSeconds;
    }

    let enableInternalApi = merged.enableInternalApi;
    let mcpEnabled = merged.mcp;
    let mcpOAuthPolicy = McpOAuthClientPolicy.parse(merged.mcpOAuth);
    let applyMcpOAuthPolicy = (): Promise<void> => Promise.resolve();
    let warnMcpOAuthClients = (
      _settings: { readonly mcp: boolean; readonly mcpOAuth?: unknown },
    ): void => {};
    const serverStartedAt = Date.now();
    setTokenRefusalNodeState(() => ({
      uptimeSeconds: Math.round((Date.now() - serverStartedAt) / 1000),
      ready: isReady && !shuttingDown,
      role: serveLeadership?.role ?? "single",
      ...(serveFollowerFeed !== undefined
        ? { catchUp: serveFollowerFeed.describeCatchUp() }
        : {}),
    }));

    const componentHealthChecker = new ComponentHealthChecker({
      checkDatastore: async (_signal) => {
        if (isCustomDatastoreConfig(datastoreConfig)) {
          await datastoreTypeRegistry.ensureTypeLoaded(datastoreConfig.type);
          const typeInfo = datastoreTypeRegistry.get(datastoreConfig.type);
          if (typeInfo?.createProvider) {
            const provider = typeInfo.createProvider(datastoreConfig.config);
            const verifier = provider.createVerifier();
            return await verifier.verify();
          }
          return {
            healthy: false,
            message: "No provider available for datastore type",
            latencyMs: 0,
            datastoreType: datastoreConfig.type,
          };
        }
        const verifier = new FilesystemDatastoreVerifier(datastoreConfig.path);
        return await verifier.verify();
      },
    });

    const heapPressureRestart = new HeapPressureRestart({
      enabled: () =>
        (connectionCtx.serveOptions ?? merged).restartOnHeapPressure,
      shuttingDown: () => shuttingDown,
      takeTurn: () =>
        takeRestartTurn({
          store: controlPlaneStore,
          instanceId,
          windowMs: restartWindowMs(shutdownDrainTimeoutMs),
        }),
      restart: async () => {
        Deno.exitCode = SAFE_RESTART_EXIT_CODE;
        await startShutdown();
      },
    });
    const heapPressure = new HeapPressureMonitor({
      heapUsedBytes,
      heapSizeLimitBytes,
      liveHeapBytes,
      bundles: loadedBundleCounts,
      bundleReplacements,
      onLevelChange: (reading) => heapPressureRestart.levelChanged(reading),
      onRestartNeeded: (reading) => {
        heapPressureRestart.restartNeeded(reading).catch((error: unknown) => {
          logger.error("Shutdown error: {error}", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
      onError: (error) => {
        logger.debug("Heap pressure check failed: {error}", {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });

    const healthCollector = new HealthCollector({
      instanceId,
      deploymentMode: deploymentMode.mode,
      startedAt: serverStartedAt,
      isReady: () => isReady,
      activeRunRegistry: activeRunRegistry ?? null,
      metricsTracker: runMetricsTracker,
      componentChecker: componentHealthChecker,
      workerProvider: workerGateway,
      // reload turns scheduling on and off, so each collect reads it
      get scheduleProvider() {
        return scheduler.current();
      },
      get scheduleEnabled() {
        return scheduler.enabled();
      },
      webhookProvider: webhookService,
      webhookRouteFilesProvider: () => {
        const { skipped: _skipped, ...routeFiles } = webhookRouteApplier
          .status();
        return {
          directory: webhookRoutesDir,
          poll: webhookRoutesPoller?.status() ?? null,
          ...routeFiles,
        };
      },
      webhookSkippedRoutesProvider: () => webhookRouteApplier.status().skipped,
      heapProvider: () => heapPressure.reading(),
      eventSourcesProvider: () => eventSourceHealth(eventSources.status()),
      lifecycleTriggersProvider: () => ({
        enabled: merged.lifecycleTriggers,
        looked: lifecycleTriggers?.looked ?? false,
        types: merged.lifecycleTriggers
          ? [...lifecycleTriggerDeclarations(modelRegistry).types].sort()
          : [],
      }),
      remoteOnly: merged.remoteOnly,
      // a follower relays each worker to its leader's pool
      workerRequirement: () =>
        isFollowing()
          ? undefined
          : { remoteOnly: merged.remoteOnly, minWorkers },
      // read at most once a minute: the watermarks may live on a remote control
      // plane
      retentionProvider: createRetentionHealthProvider({
        readConfig: async () =>
          (await new RepoMarkerRepository().read(
            RepoPath.create(resolvedRepoDir),
          ))?.garbageCollection,
        watermarks: repoContext.retentionWatermarks,
      }),
      // any valid token may read health, so one collection serves every reader
      // and stream tick for a second
      snapshotMaxAgeMs: HEALTH_SNAPSHOT_MAX_AGE_MS,
      onHealthTransition: (previous, current) => {
        emitSystemAuditEvent(
          connectionCtx,
          "health.transition",
          `${previous}->${current}`,
        );
      },
    });

    connectionCtx.healthCollector = healthCollector;

    const healthResources = cachedHealthResourceResolver(
      createHealthResourceResolver(repoContext),
      { ttlMs: HEALTH_RESOURCE_CACHE_TTL_MS },
    );
    const healthReadDeps = {
      collect: (signal: AbortSignal) => healthCollector.collect(signal),
      resources: healthResources,
      signal: listenerAc.signal,
    };

    const adminAuthDeps: AdminAuthDeps = {
      authMode: authConfig.mode,
      tokenAdmission,
      repoDir: resolvedRepoDir,
      repoContext,
      policySnapshotLoader,
      auditEmitter: connectionCtx.auditEmitter,
      instanceId,
      resolvedUserNames: connectionCtx.resolvedUserNames,
      onUsernamesResolved: rememberTokenUsernames,
    };

    const dashboardEnabled = merged.dashboard;
    let dashboardDistDir = dashboardEnabled ? getDashboardDistDir() : null;
    const dashboardThemes = new DashboardThemeStore(resolvedRepoDir);
    const rootDashboardOff = rootDashboardOffResponder(() =>
      logger.warn("{warning}", {
        warning: hostRootDashboardWarning(
          serveConfigPath ?? resolveServePath(repoDir, SERVE_CONFIG_PATH),
        ),
      })
    );

    const hostedAddress = options.hostedWorkspace === true &&
        ownerAddress !== undefined
      ? splitWorkspaceAddress(ownerAddress)
      : null;
    if (dashboardEnabled && !isJson) {
      if (hostedAddress !== null) {
        logger.info("Dashboard served by the host's root at {url}", {
          url: hostedPageUrl(hostedAddress),
        });
      } else {
        const scheme = tlsEnabled ? "https" : "http";
        logger.info("Dashboard enabled at {url}", {
          url: `${scheme}://${host}:${port}/dashboard`,
        });
      }
    }
    if (mcpEnabled && !isJson) {
      logger.info("MCP endpoint enabled at {url}", {
        url: `${
          ownerAddress ?? `${tlsEnabled ? "https" : "http"}://${host}:${port}`
        }${MCP_PATH}`,
      });
    }

    // each value is read where it is used, so new runs, requests and sockets
    // take it; nothing already running is changed
    const applyRunLimits = (next: ServeStartupSettings) =>
      activeRunRegistry.setLimits({
        maxConcurrent: next.maxConcurrentRuns,
        maxPerPrincipal: next.maxRunsPerPrincipal,
        maxRunDurationMs: next.maxRunDurationMs,
      });
    // reload applies these itself after the settings commit
    const appliedByReloadStage = () => {};
    // read per request from the overlaid serveOptions
    const appliedByOverlay = () => {};
    // in place: consumers hold these arrays
    const replaceList = (target: string[], next: readonly string[]) => {
      target.length = 0;
      for (const entry of next) target.push(entry);
    };
    // removals always apply; a name not resolvable now waits for the next reload
    const applyAllowedUsers = (
      startup: ServeStartupSettings,
      prepared: ReloadPrepared,
    ) => {
      const plan = prepared.allowedUsers;
      if (!plan) {
        replaceList(authConfig.allowedUsers, startup.authConfig.allowedUsers);
        return;
      }
      replaceList(authConfig.allowedUsers, plan.allowedUsers);
      oauthNameCache = { ...plan.cache };
      allowedUsersConfigured = [...startup.authConfig.allowedUsers];
      allowedUsersDeferred = plan.deferred.length > 0;
      rememberUsernames(plan.usernamesBySub);
      const partial = allowedUsersPartialReason(plan);
      return partial === undefined ? undefined : { partial };
    };
    let serveOptionsBeforeReload: MergedServeOptions | undefined;
    const timedServiceFollowUps = (
      startup: ServeStartupSettings,
      next: MergedServeOptions,
      applied: readonly AppliedSettingKey[],
    ): ReloadFollowUp[] => {
      const followUps: ReloadFollowUp[] = [];
      if (applied.includes("schedule")) {
        followUps.push({
          name: next.schedule
            ? "Starting the scheduler"
            : "Stopping the scheduler",
          settings: ["schedule"],
          run: () =>
            next.schedule
              ? scheduler.turnOn(
                next.triggerOverrides
                  ? new Map(Object.entries(next.triggerOverrides))
                  : undefined,
              )
              : scheduler.turnOff(),
        });
      }
      if (applied.includes("mcpOAuth")) {
        followUps.push({
          name: "Narrowing MCP apps' integrations to the allowlist",
          run: () => applyMcpOAuthPolicy(),
        });
      }
      const add = (followUp: ReloadFollowUp | undefined) => {
        if (followUp) followUps.push(followUp);
      };
      const closed = () => shuttingDown;
      if (applied.includes("groupRefreshInterval")) {
        add(timedServiceFollowUp({
          name: "the group refresh",
          settings: ["groupRefreshInterval"],
          get: () => collectiveRefreshService,
          set: (service) => collectiveRefreshService = service,
          build: buildCollectiveRefresh,
          // every node refreshes its own connections, as at boot
          start: (service) => service.start(),
          stop: (service) => service.dispose(),
          closed,
        }, startup.groupRefreshMs > 0 && groupRefreshRunnable));
      }
      if (applied.includes("tokenGcInterval")) {
        add(timedServiceFollowUp({
          name: "the server token GC",
          settings: ["tokenGcInterval", "tokenGcGracePeriod"],
          get: () => serverTokenGcService ?? null,
          set: (service) => serverTokenGcService = service ?? undefined,
          build: () => {
            const build = lateTimedServices.buildTokenGc;
            if (!build) throw new Error("serve is still starting");
            return build();
          },
          start: (service) => startWhenLeading(() => service.start()),
          stop: (service) => service.dispose(),
          closed,
        }, startup.tokenGcSettings.intervalMs > 0));
      }
      if (applied.includes("continuationSweepInterval")) {
        const intervalMs = startup.continuationSweepIntervalMs;
        const running = continuationSweepService !== undefined;
        // a sweep this datastore cannot start after boot is reported, not built
        const startable = !continuationSweepBootPassOnly &&
          lateTimedServices.decideSweepStart?.(intervalMs) === "start";
        add(timedServiceFollowUp({
          name: "the continuation sweep",
          settings: ["continuationSweepInterval"],
          get: () => continuationSweepService ?? null,
          set: (service) => continuationSweepService = service ?? undefined,
          build: () => {
            const build = lateTimedServices.buildSweep;
            if (!build) throw new Error("serve is still starting");
            return build(true);
          },
          start: (service) => startWhenLeading(() => service.start()),
          stop: (service) => service.dispose(),
          closed,
        }, intervalMs > 0 && (running || startable)));
      }
      if (applied.includes("webhookRoutesPoll")) {
        const intervalMs = startup.webhookRoutesPollMs;
        add(timedServiceFollowUp({
          name: "the webhook routes poller",
          settings: ["webhookRoutesPoll"],
          get: () => webhookRoutesPoller,
          set: (poller) => webhookRoutesPoller = poller,
          build: () => {
            if (intervalMs === undefined) {
              throw new Error("the webhook routes poll is off");
            }
            return createWebhookRoutesPoller(intervalMs);
          },
          // every node polls, as at boot
          start: (poller) => announceWebhookRoutesPoller(poller, intervalMs!),
          stop: (poller) => poller.stop(),
          closed,
        }, intervalMs !== undefined));
      }
      return followUps;
    };
    let runningAudit = parseAuditConfig(configFile);
    const settingsReloader = createServeSettingsReloader<
      ServeStartupSettings,
      ReloadPrepared
    >({
      initialConfig: configFile,
      explicitFlags,
      envLookup: (name) => Deno.env.get(name),
      load: () =>
        loadServeConfig(options.config as string | undefined, repoDir),
      merge: (file) =>
        resolveServeTlsPaths(
          repoDir,
          mergeServeOptions(file, options, explicitFlags),
        ),
      // startup's own checks, so a file startup would refuse changes nothing
      resolve: resolveServeStartupSettings,
      prepare: async ({ file, merged: next, startup }, toApply) => {
        const prepared: ReloadPrepared = {};
        const nextAudit = parseAuditConfig(file);
        prepared.audit = {
          changes: diffAuditConfig(runningAudit, nextAudit),
          config: nextAudit,
        };
        if (
          authConfig.mode !== "none" &&
          (toApply.includes("restrictedModelTypes") ||
            toApply.includes("restrictedCommands"))
        ) {
          for (
            const finding of findIneffectiveRestrictions({
              restrictedModelTypes: next.restrictedModelTypes,
              restrictedCommands: next.restrictedCommands,
              requestTypes: new Set(
                serverRequestPayloadFields({
                  federationHub: federationHub !== undefined,
                  federationMember: federationMember !== undefined,
                }).keys(),
              ),
              isKnownModelType: (type) => modelRegistry.has(type),
            })
          ) {
            logger.warn("{warning}", { warning: finding.message });
          }
        }
        Object.assign(
          prepared,
          await grantSettingsReload.prepare(next, startup, toApply),
        );
        // a closed allowed-users list admits only the admins, so a removed
        // admin must leave it too
        const adminsRemoved = (prepared.admins?.removedSubjects.length ?? 0) >
          0;
        if (
          authConfig.mode === "oauth" && oauthNameCache !== undefined &&
          (toApply.includes("allowedUsers") ||
            toApply.includes("allowedCollectives") || adminsRemoved)
        ) {
          const apiKey = clubApiKey;
          const stored = await readOauthNameCache?.();
          prepared.nameMapUnread = stored === undefined;
          prepared.allowedUsers = await planAllowedUsersReload({
            configured: startup.authConfig.allowedUsers,
            previouslyConfigured: allowedUsersConfigured,
            allowedCollectives: startup.authConfig.allowedCollectives,
            adminSubjects: adminSubjectsOf(
              prepared.admins?.inForce ?? authConfig.admins,
            ),
            stored: stored ?? oauthNameCache,
            cache: oauthNameCache,
            resolve: apiKey
              ? (name, signal) =>
                resolveUsername(
                  authConfig.oauthProvider,
                  name,
                  apiKey,
                  AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
                )
              : null,
            now: () => new Date().toISOString(),
          });
        }
        return prepared;
      },
      notRunning: ({ startup, merged: next }) => {
        const reasons = timedServiceReloadReasons({
          scheduling: {
            running: scheduler.enabled(),
            turnsOn: next.schedule,
          },
          dataPollers: [
            configPoller,
            accessDataPoller,
            integrationDataPoller,
            delegationDataPoller,
            runtimeDataPoller,
          ].some((poller) => poller !== null),
          reconciliationLoop: reconciliationLoopRunning,
          sweep: {
            running: continuationSweepService !== undefined,
            bootPassOnly: continuationSweepBootPassOnly,
            staysOn: startup.continuationSweepIntervalMs > 0,
            startDecision: lateTimedServices.decideSweepStart?.(
              startup.continuationSweepIntervalMs,
            ) ?? "serve_starting",
          },
          groupRefresh: {
            running: collectiveRefreshService !== null,
            staysOn: startup.groupRefreshMs > 0,
            runnable: groupRefreshRunnable,
          },
        });
        return { ...reasons, ...grantSettingsReload.notRunning(startup) };
      },
      pending: () => allowedUsersDeferred ? ["allowedUsers"] : [],
      extraChanges: (prepared) =>
        prepared.audit?.changes ?? { applied: [], needsRestart: [] },
      // runs after the reload's own audit event, so the old policy decides it
      commitExtra: (prepared) => {
        const audit = prepared.audit;
        const emitter = connectionCtx.auditEmitter;
        if (!audit?.config || !emitter) return [];
        const notes: string[] = [];
        if (audit.changes.applied.includes("audit.policy")) {
          const policy = auditPolicyFrom(audit.config);
          emitter.setPolicy(policy);
          connectionCtx.auditPolicy = policy;
        }
        if (audit.changes.applied.includes("audit.alerts")) {
          emitter.alertEngine = audit.config.alerts.length > 0
            ? new AlertRuleEngine(alertRulesFrom(audit.config))
            : undefined;
          notes.push(
            "Audit alert rules reloaded; each rule's window and cooldown start again",
          );
        }
        if (audit.changes.applied.includes("audit.fail-open")) {
          connectionCtx.auditFailOpen = audit.config.failOpen;
        }
        return notes;
      },
      appliers: {
        dashboard: ({ merged }) => {
          dashboardDistDir = merged.dashboard ? getDashboardDistDir() : null;
          rootDashboardOff.rearm();
        },
        enableInternalApi: ({ merged }) => {
          enableInternalApi = merged.enableInternalApi;
        },
        mcp: ({ merged }) => {
          // auth mode needs a restart, so the startup mode still holds
          const refusal = mcpSettingRefusal(merged.mcp, authConfig.mode);
          if (refusal !== null) logger.warn("{warning}", { warning: refusal });
          mcpEnabled = refusal === null && merged.mcp;
          warnMcpOAuthClients(merged);
        },
        mcpOAuth: ({ merged }) => {
          // serve.yaml was validated on load, so this parse does not refuse
          mcpOAuthPolicy = McpOAuthClientPolicy.parse(merged.mcpOAuth);
          warnMcpOAuthClients(merged);
        },
        autoResume: appliedByOverlay,
        restartOnHeapPressure: appliedByOverlay,
        wsIdleTimeout: ({ startup }) => {
          if (startup.wsIdleTimeoutSeconds === undefined) {
            delete wsUpgradeOpts.idleTimeout;
          } else {
            wsUpgradeOpts.idleTimeout = startup.wsIdleTimeoutSeconds;
          }
        },
        maxSignalWaitTimeout: ({ startup }) => {
          const signalWaits = repoContext.signalWaits;
          if (signalWaits?.supported) {
            repoContext.signalWaits = {
              ...signalWaits,
              maxTimeoutSeconds: startup.maxSignalWaitTimeoutSeconds,
            };
          }
        },
        shutdownDrainTimeout: ({ startup }) => {
          shutdownDrainTimeoutMs = startup.shutdownDrainTimeoutMs;
        },
        maxConcurrentRuns: ({ startup }) => applyRunLimits(startup),
        minWorkers: ({ startup }) => {
          minWorkers = startup.minWorkers;
        },
        maxRunsPerPrincipal: ({ startup }) => applyRunLimits(startup),
        maxRunDuration: ({ startup }) => applyRunLimits(startup),
        queueTimeout: ({ startup }) =>
          dispatchService.setQueueTimeoutMs(startup.queueTimeoutMs),
        triggerOverrides: appliedByReloadStage,
        webhookConfigs: appliedByReloadStage,
        eventSources: appliedByReloadStage,
        eventSourcesEnabled: appliedByReloadStage,
        allowedUsers: ({ startup }, prepared) =>
          applyAllowedUsers(startup, prepared),
        allowedCollectives: ({ startup }, prepared) => {
          replaceList(
            authConfig.allowedCollectives,
            startup.authConfig.allowedCollectives,
          );
          // an emptied collectives list must close an allowed-users list
          // whose names are all deferred
          applyAllowedUsers(startup, prepared);
        },
        restrictedModelTypes: ({ startup }) =>
          replaceList(
            authConfig.restrictedModelTypes,
            startup.authConfig.restrictedModelTypes,
          ),
        restrictedCommands: ({ startup }) =>
          replaceList(
            authConfig.restrictedCommands,
            startup.authConfig.restrictedCommands,
          ),
        groupsField: ({ startup }) => {
          authConfig.groupsField = startup.authConfig.groupsField;
        },
        datastorePollInterval: ({ startup }) => {
          for (
            const poller of [
              configPoller,
              accessDataPoller,
              integrationDataPoller,
              delegationDataPoller,
              runtimeDataPoller,
            ]
          ) {
            poller?.setPollIntervalMs(startup.datastorePollIntervalMs);
          }
        },
        reconciliationInterval: ({ startup }) => {
          liveIntervals.reconciliationMs = startup.reconciliationIntervalMs ??
            60_000;
          rearmReconciliation();
        },
        // a service the reload turns on or off is started or stopped in a
        // follow-up, which reads these intervals
        // 0 keeps the old interval: a pass before the stop must not loop
        continuationSweepInterval: ({ startup }) => {
          if (startup.continuationSweepIntervalMs > 0) {
            liveIntervals.continuationSweepMs =
              startup.continuationSweepIntervalMs;
            continuationSweepService?.rearm();
          }
        },
        tokenGcInterval: ({ startup }) => {
          if (startup.tokenGcSettings.intervalMs > 0) {
            liveIntervals.tokenGcMs = startup.tokenGcSettings.intervalMs;
            serverTokenGcService?.rearm();
          }
        },
        tokenGcGracePeriod: ({ startup }) => {
          liveIntervals.tokenGcGraceMs = startup.tokenGcSettings.gracePeriodMs;
        },
        dashboardIdleTimeout: ({ startup }) => {
          liveIntervals.dashboardIdleMs = startup.dashboardIdleMs;
        },
        groupRefreshInterval: ({ startup }) => {
          if (startup.groupRefreshMs > 0) {
            liveIntervals.groupRefreshMs = startup.groupRefreshMs;
            collectiveRefreshService?.rearm();
          }
        },
        schedule: appliedByReloadStage,
        maxConcurrentScheduledRuns: ({ startup }) =>
          scheduler.setMaxConcurrentRuns(startup.maxConcurrentScheduledRuns),
        webhookRoutesPoll: ({ startup }) => {
          if (startup.webhookRoutesPollMs !== undefined) {
            webhookRoutesPoller?.setIntervalMs(startup.webhookRoutesPollMs);
          }
        },
        trustProxy: ({ merged: next }) => {
          trustProxy = next.trustProxy;
        },
        trustedProxyHops: ({ merged: next }) => {
          trustedProxyHops = next.trustedProxyHops;
        },
        trustedHosts: ({ merged: next }) => {
          trustedHosts = trustedHostsFrom(next.trustedHosts);
        },
        dispatchEnvAllow: ({ startup }) =>
          dispatchService.setDispatchEnvAllow(startup.dispatchEnvAllow),
        verifyOnEnroll: ({ merged: next }) => {
          verifyOnEnroll = next.verifyOnEnroll;
        },
        // the next route load and poll read the new directory
        webhookRoutesDir: ({ merged: next }) => {
          webhookRoutesDir = resolveServePath(
            resolvedRepoDir,
            next.webhookRoutesDir,
          );
        },
        maxConcurrentWebhookRuns: ({ startup }) =>
          webhookService.setMaxConcurrentRuns(
            startup.maxConcurrentWebhookRuns,
          ),
        maxConcurrentSignalRuns: ({ startup }) => {
          connectionCtx.maxConcurrentSignalRuns =
            startup.maxConcurrentSignalRuns;
        },
        shutdownListenerGrace: ({ startup }) => {
          shutdownListenerGraceMs = startup.shutdownListenerGraceMs;
        },
        approveRequiresExplicitGrant:
          grantSettingsReload.appliers.approveRequiresExplicitGrant,
        signalRequiresExplicitGrant:
          grantSettingsReload.appliers.signalRequiresExplicitGrant,
        tagRequiresExplicitGrant:
          grantSettingsReload.appliers.tagRequiresExplicitGrant,
        stepsRequireExplicitGrant:
          grantSettingsReload.appliers.stepsRequireExplicitGrant,
        grantReload: grantSettingsReload.appliers.grantReload,
        grantsFile: grantSettingsReload.appliers.grantsFile,
        grantsDir: grantSettingsReload.appliers.grantsDir,
        // a closed allowed-users list admits only the admins, so it follows them
        admins: (candidate, prepared) => {
          const result = grantSettingsReload.appliers.admins(
            candidate,
            prepared,
          );
          if (prepared.allowedUsers) {
            applyAllowedUsers(candidate.startup, prepared);
          }
          return result;
        },
      },
      beforeCommit: (report, context) =>
        emitServeConfigReloaded(
          {
            auditEmitter: connectionCtx.auditEmitter,
            instanceId: connectionCtx.instanceId,
          },
          context,
          report,
        ),
      // only what was applied, so the config and health views never show a
      // value this process has not adopted
      afterCommit: ({ merged: nextMerged }, applied, prepared) => {
        if (prepared.audit) {
          runningAudit = runningAuditConfig(
            runningAudit,
            prepared.audit.config,
            prepared.audit.changes,
          );
        }
        serveOptionsBeforeReload = connectionCtx.serveOptions ?? merged;
        const live = overlayAppliedSettings(
          serveOptionsBeforeReload,
          nextMerged,
          applied,
        );
        connectionCtx.serveOptions = {
          ...live,
          ...(prepared.allowedUsers
            ? { allowedUsers: prepared.allowedUsers.namesInForce.join(",") }
            : {}),
          // an added admin waits for a restart, so it is not shown in force
          ...(prepared.admins
            ? {
              admins: grantSettingsReload.adminsConfigured.length > 0
                ? grantSettingsReload.adminsConfigured.join(",")
                : undefined,
            }
            : {}),
        };
      },
      notLanded: (settings, _report, context) => {
        const before = serveOptionsBeforeReload;
        const live = connectionCtx.serveOptions;
        if (before && live) {
          const restored: Record<string, unknown> = { ...live };
          for (const key of settings) restored[key] = before[key];
          connectionCtx.serveOptions =
            restored as unknown as MergedServeOptions;
        }
        emitServeConfigNotLanded(
          {
            auditEmitter: connectionCtx.auditEmitter,
            instanceId: connectionCtx.instanceId,
          },
          context,
          settings.map(settingName),
        );
      },
      followUps: ({ startup, merged: next }, prepared, applied) => {
        const followUps: ReloadFollowUp[] = [];
        for (
          const followUp of timedServiceFollowUps(startup, next, applied)
        ) {
          followUps.push(followUp);
        }
        for (
          const followUp of grantSettingsReload.followUps(
            startup,
            prepared,
            applied,
          )
        ) {
          followUps.push(followUp);
        }
        if (federationHub && applied.length > 0) {
          const { selfRecord } = federationHub;
          followUps.push({
            name: "Refreshing the hub's own member record",
            run: () => selfRecord.refresh(),
          });
        }
        if (applied.includes("maxConcurrentWebhookRuns")) {
          followUps.push({
            name: "Starting queued webhook runs",
            run: () => Promise.resolve(webhookService.admitQueued()),
          });
        }
        const plan = prepared.allowedUsers;
        const store = storeOauthNameCache;
        if (plan?.cacheChanged && store) {
          followUps.push({
            name: "Saving the resolved user names",
            run: () =>
              prepared.nameMapUnread
                ? Promise.reject(
                  new Error(
                    "the stored name map could not be read, so it was left as it was",
                  ),
                )
                : store({ ...plan.cache }),
          });
        }
        const registration = clubRegistration;
        // a collective key registers under its own collective whatever is admitted
        if (
          applied.includes("allowedCollectives") &&
          registration?.dependsOnAllowedCollectives
        ) {
          followUps.push({
            name: "swamp-club re-registration",
            run: async () => {
              const reason = registration.skipReason();
              if (reason !== undefined) {
                logger.info(
                  "No longer registering this serve instance with swamp-club: {reason}",
                  { reason },
                );
                const stopped = clubHeartbeatService;
                clubHeartbeatService = null;
                stopped?.stop();
                await stopped?.settled();
                return;
              }
              // started first, so its 404 can retry when swamp-club holds no registration
              clubHeartbeatService ??= startClubHeartbeat(registration);
              await registerWithClub(
                registration,
                registration.apiKey,
                AbortSignal.timeout(30_000),
              );
            },
          });
        }
        return followUps;
      },
    });
    const buildServeReloadOptions = (
      webhookContext: WebhookApplyContext,
    ): ServeReloadOptions => ({
      triggerOverrideUpdater: scheduler.current()
        ? (overrides: ReadonlyMap<string, TriggerOverride>) =>
          scheduler.current()?.updateTriggerOverrides(overrides) ??
            Promise.resolve(0)
        : undefined,
      workflowReloader: connectionCtx.workflowReloader,
      extensionDiscoverer: createExtensionDiscoverer({
        lockfilePath: extensionLockfilePath,
        repoDir: resolvedRepoDir,
      }),
      webhookUpdater,
      webhookContext,
      trustedCollectivesUpdater,
      configPath: serveConfigPath,
      settingsReloader,
      ...(connectionCtx.auditSinkReloader
        ? { auditSinkReloader: connectionCtx.auditSinkReloader }
        : {}),
      eventSourceReloader: () =>
        eventSources.reconcile(
          configuredEventSources(connectionCtx.serveOptions ?? merged),
        ),
      onReloaded: reportRepoToHost,
    });
    connectionCtx.serveReloadOptions = buildServeReloadOptions;
    sharedServeReloadOptions = buildServeReloadOptions;

    const wsScheme = tlsEnabled ? "wss" : "ws";
    const dashboardSessions = new ControlPlaneDashboardSessionStore(
      controlPlaneStore,
      { idleMs: () => liveIntervals.dashboardIdleMs },
    );
    const dashboardCookie = DashboardSessionCookie.forServe(
      ownerAddress,
      options.hostedWorkspace === true,
    );
    // both reload appliers pass the same merged settings; warn once per reload
    let warnedFor: object | undefined;
    warnMcpOAuthClients = (settings) => {
      // a workspace under a host's /w/ offers no OAuth, so its list is moot
      if (hostedAddress !== null || settings === warnedFor) return;
      warnedFor = settings;
      for (
        const warning of mcpOAuthClientWarnings({
          mcp: settings.mcp,
          authMode: authConfig.mode,
          policy: McpOAuthClientPolicy.parse(settings.mcpOAuth),
        })
      ) logger.warn("{warning}", { warning });
    };
    warnMcpOAuthClients(merged);
    const mcpOAuthRoute = createMcpOAuthRoute({
      enabled: () => mcpEnabled && authConfig.mode === "oauth",
      policy: () => mcpOAuthPolicy,
      baseUrl: () => ({
        trustProxy,
        tlsEnabled,
        bindHost: host,
        trustedHosts: trustedHosts ?? [],
      }),
      links: delegationRouteDeps,
      advance: (id) => delegationLinkService.advance(id),
      integrationStore: new IntegrationStore({
        repoDir: resolvedRepoDir,
        repoContext,
        lock: recordLock,
        confirmReplicated,
        directory: integrationDirectory,
      }),
      audit: {
        emitter: connectionCtx.auditEmitter,
        instanceId: connectionCtx.instanceId,
      },
    });
    applyMcpOAuthPolicy = () => mcpOAuthRoute.applyPolicy();
    const mcpRoute = createMcpRoute({
      ctx: connectionCtx,
      enabled: () => mcpEnabled,
      oauthBase: (req) => mcpOAuthRoute.base(req),
      authenticate: (token, sourceIp, audience) =>
        authenticateServerToken(
          token,
          resolvedRepoDir,
          repoContext,
          tokenAdmission,
          {
            emitter: connectionCtx.auditEmitter,
            instanceId: connectionCtx.instanceId,
            sourceIp,
            ingress: "mcp",
            ...(audience !== undefined ? { audience } : {}),
            oauthClientAllowed: (integrationId, oauth) =>
              mcpOAuthPolicy.admitsSignIn(integrationId, oauth),
            resolvedUserNames: connectionCtx.resolvedUserNames,
            onUsernamesResolved: rememberTokenUsernames,
          },
        ),
      origin: () => ({ bindHost: host, tlsEnabled, trustedHosts }),
      readHealth: (principal) =>
        readHealthFor(
          createReadAuthorizer(principal, adminAuthDeps),
          healthReadDeps,
        ),
      ...(hostedAddress !== null
        ? {
          workspace: hostedAddress.name,
          hostAddress: hostedAddress.hostAddress,
        }
        : hostedWorkspaces !== undefined && ownerAddress !== undefined
        ? { hostAddress: ownerAddress }
        : {}),
    });
    const authenticateDashboardHealth = async (
      req: Request,
      clientAddr: string,
    ) => {
      if (adminAuthDeps.authMode === "none") {
        return await authenticateToken(req, clientAddr, adminAuthDeps);
      }
      const authHeader = req.headers.get("authorization");
      if (authHeader?.startsWith("Bearer ")) {
        return await authenticateToken(req, clientAddr, adminAuthDeps);
      }
      const sessionId = extractDashboardSessionId(req, dashboardCookie.name);
      if (sessionId === null) {
        return await authenticateToken(req, clientAddr, adminAuthDeps);
      }
      const ipBurst = checkDashboardSessionIpBurst(clientAddr);
      if (!ipBurst.ok) {
        return {
          ok: false as const,
          response: ipBurst.response,
        };
      }
      const session = await resolveDashboardSessionForOrigin(
        sessionId,
        req.headers.get("origin") ??
          req.headers.get("x-swamp-dashboard-origin"),
        dashboardSessions,
      );
      if (session === null) {
        return {
          ok: false as const,
          response: new Response("Unauthorized: dashboard session required", {
            status: 401,
          }),
        };
      }
      const authenticated = await authenticateDashboardSessionToken(
        req,
        ipBurst.clientAddr,
        adminAuthDeps,
        session,
      );
      if (!authenticated.ok && authenticated.invalidateSession) {
        await dashboardSessions.delete(session.id);
      }
      return authenticated;
    };
    const serveOptions: Deno.ServeTcpOptions & {
      cert?: string;
      key?: string;
    } = {
      port,
      hostname: host,
      signal: listenerAc.signal,
      reusePort: merged.reusePort,
      cert,
      key,
      onListen({ hostname, port: listenPort }) {
        if (isJson) {
          writeServeJsonLine(formatListeningLine({
            host: hostname,
            port: listenPort,
            url: `${wsScheme}://${hostname}:${listenPort}`,
            schedulingEnabled: enableSchedule,
            detachRuns: true,
            mode: deploymentMode.mode,
            authMode: authConfig.mode,
            mcp: mcpEnabled,
          }));
        } else {
          logger.info("WebSocket API server listening on {url}", {
            url: `${wsScheme}://${hostname}:${listenPort}`,
          });
        }
      },
    };
    // the requests a follower passes on to its leader with no check of its own
    const forwardsToLeaderUnchecked = (req: Request): boolean => {
      if (leaderLink === undefined || !isFollowing()) return false;
      if (leaderLink.address() !== undefined && isDataPlaneRequest(req)) {
        return true;
      }
      if (webhookService.matchesEndpoint(req)) return true;
      return Boolean(federationHub) &&
        isFederationHubPath(new URL(req.url).pathname);
    };
    // /ready's refusal, in its order; undefined when /ready answers 200
    const unreadyResponse = async (): Promise<Response | undefined> => {
      // ahead of shutting_down: the step-down it starts is a shutdown
      const cannotCommit = connectionCtx.commitHealth?.cannotCommit();
      if (cannotCommit !== undefined) {
        return Response.json(
          {
            status: "cannot_commit",
            reason: leaderUnreadyReason(cannotCommit),
            instanceId,
          },
          { status: 503 },
        );
      }
      if (shuttingDown) {
        return Response.json(
          { status: "shutting_down", instanceId },
          { status: 503 },
        );
      }
      if (!isReady) {
        return Response.json(
          { status: "not_ready", instanceId },
          { status: 503 },
        );
      }
      const rebuilding = readinessRefusal(admission);
      if (rebuilding !== undefined) {
        return Response.json(
          { status: rebuilding, instanceId },
          { status: 503 },
        );
      }
      if (serveLeadership?.leadLost() === true) {
        return Response.json(
          { status: "lead_lost", instanceId },
          { status: 503 },
        );
      }
      const broken = serveLeadership?.role === "follower" &&
          serveFollowerFeed !== undefined && v3Location !== undefined
        ? followerUnreadyReason({
          localApplyFailures: serveFollowerFeed.localApplyFailures,
          walBytes: await v3FollowerWalBytes(resolvedRepoDir, v3Location),
        })
        : undefined;
      if (broken !== undefined) {
        return Response.json(
          { status: "follower_broken", reason: broken, instanceId },
          { status: 503 },
        );
      }
      // a team node's only: no other node takes over a single node's lease
      const unready = serveFollowerFeed !== undefined
        ? serveLeadership?.unreadyStatus()
        : undefined;
      if (unready !== undefined) {
        return Response.json({ ...unready, instanceId }, { status: 503 });
      }
      return undefined;
    };
    const serveHandler: Deno.ServeHandler<Deno.NetAddr> = unscopedHttpHandler(
      traceHttpRequests(async (req, info) => {
        // a request a team follower forwarded carries the team's peer token,
        // making the follower a trusted proxy for it
        const resolvedClientAddress = requestClientAddress(
          req.headers,
          info.remoteAddr.hostname,
          Boolean(trustProxy),
          trustedProxyHops,
          (header) => teamPeerKey?.verifyCached(header) === true,
        );
        const clientAddress = () => resolvedClientAddress;
        const fromTeamPeer = teamPeerKey?.verifyCached(
          req.headers.get(TEAM_PEER_HEADER) ?? "",
        ) === true;

        if (authConfig.mode !== "none" && !admission.authorizes()) {
          const notReady = refusedUnauthorizable(req, {
            forwardsToLeader: forwardsToLeaderUnchecked(req),
            cause: admission.notReadyCause(),
          });
          if (notReady !== undefined) return notReady;
        }

        const upgrade = req.headers.get("upgrade") ?? "";
        // Once the client address is taken, the team's peer token goes no
        // further: no webhook payload, hook or record downstream sees it.
        // An upgrade keeps its request (the upgrade needs it); its headers
        // are never passed on or kept.
        if (upgrade.toLowerCase() !== "websocket") {
          req = withoutTeamPeerHeader(req);
        }
        if (upgrade.toLowerCase() === "websocket") {
          const remoteAddr = clientAddress();
          // Read before any upgrade below, which closes the request's headers.
          const forwardedPrefix = forwardedPrefixOf(req, Boolean(trustProxy));

          const originCheck = validateWebSocketOrigin(
            req.headers.get("origin"),
            req.headers.get("host"),
            host,
            tlsEnabled,
            trustedHosts,
          );
          if (!originCheck.allowed) {
            logger.warn(
              "WebSocket upgrade rejected: {reason} from {ip}",
              { reason: originCheck.reason, ip: remoteAddr },
            );
            return new Response(
              `Forbidden: ${originCheck.reason}`,
              { status: 403 },
            );
          }

          if (authConfig.mode !== "none") {
            const extracted = extractWebSocketToken(req);
            // A team peer's feed socket authenticates with the peer key, only
            // reads the commit feed, and is checked before the IP burst.
            if (extracted !== null && isPeerToken(extracted.token)) {
              if (
                teamPeerKey === undefined ||
                !(await teamPeerKey.verify(extracted.token))
              ) {
                const failedBurst = checkIpBurst(remoteAddr);
                const failedKey = failedAttemptKey(extracted.token, remoteAddr);
                const failedRate = recordFailedAttempt(failedKey);
                logger.warn(
                  "WebSocket peer auth rejected from {ip}",
                  { ip: remoteAddr },
                );
                if (!failedBurst.allowed || !failedRate.allowed) {
                  return new Response("Too Many Requests", {
                    status: 429,
                    headers: {
                      "Retry-After": String(
                        Math.max(
                          failedBurst.allowed
                            ? 0
                            : failedBurst.retryAfterSeconds,
                          failedRate.allowed ? 0 : failedRate.retryAfterSeconds,
                        ),
                      ),
                    },
                  });
                }
                return new Response("Unauthorized: invalid peer key", {
                  status: 401,
                });
              }
              const { socket, response } = Deno.upgradeWebSocket(
                req,
                extracted.transport === "subprotocol"
                  ? {
                    ...wsUpgradeOpts,
                    protocol: `bearer.${extracted.token}`,
                  }
                  : wsUpgradeOpts,
              );
              markPeerSocket(socket);
              setConnectionSourceIp(socket, remoteAddr);
              handleConnection(
                socket,
                connectionCtx,
                null,
                forwardedPrefix,
              );
              return response;
            }
            const dashboardSessionId = extracted === null
              ? extractDashboardSessionId(req, dashboardCookie.name)
              : null;
            // an upgrade that presents nothing costs no lookup, so it is
            // refused before it can spend the IP burst
            if (extracted === null && dashboardSessionId === null) {
              logger.warn(
                "WebSocket auth rejected: no token provided from {ip}",
                { ip: remoteAddr },
              );
              return new Response("Unauthorized: token required", {
                status: 401,
              });
            }
            const ipBurst = checkIpBurst(remoteAddr);
            if (!ipBurst.allowed) {
              logger.warn("WebSocket IP burst rate-limited from {ip}", {
                ip: remoteAddr,
              });
              return new Response("Too Many Requests", {
                status: 429,
                headers: {
                  "Retry-After": String(ipBurst.retryAfterSeconds),
                },
              });
            }

            const upgradeSession = dashboardSessionId === null
              ? null
              : await resolveUpgradeDashboardSession(
                dashboardSessionId,
                req.headers.get("origin"),
                dashboardSessions,
              );
            if (upgradeSession?.kind === "unknown") {
              logger.warn(
                "WebSocket dashboard session rejected: unknown session from {ip}",
                { ip: remoteAddr },
              );
              return new Response(
                "Unauthorized: dashboard session expired",
                {
                  status: 401,
                },
              );
            }
            if (upgradeSession?.kind === "originMismatch") {
              logger.warn(
                "WebSocket dashboard session rejected: origin mismatch from {ip}",
                { ip: remoteAddr },
              );
              return new Response(
                "Forbidden: dashboard session origin mismatch",
                {
                  status: 403,
                },
              );
            }
            const dashboardSession = upgradeSession?.kind === "session"
              ? upgradeSession.session
              : null;

            let rateLimitCredential: string;
            let transport: "bearer" | "subprotocol" | "query" | "cookie";
            if (extracted) {
              rateLimitCredential = extracted.token;
              transport = extracted.transport;
            } else {
              rateLimitCredential = `${dashboardSession!.tokenName}.${
                dashboardSession!.id
              }`;
              transport = "cookie";
            }

            const rlKey = failedAttemptKey(rateLimitCredential, remoteAddr);
            logger.debug(
              "WebSocket token received via {transport} from {ip}",
              { transport, ip: remoteAddr },
            );
            const auditContext = {
              emitter: connectionCtx.auditEmitter,
              instanceId: connectionCtx.instanceId,
              sourceIp: remoteAddr,
              ingress: `websocket:${transport}`,
              resolvedUserNames: connectionCtx.resolvedUserNames,
              onUsernamesResolved: rememberTokenUsernames,
            };
            const guarded = await limitFailedAttempts(
              rlKey,
              () =>
                extracted
                  ? authenticateServerToken(
                    extracted.token,
                    resolvedRepoDir,
                    repoContext,
                    tokenAdmission,
                    auditContext,
                  )
                  : authenticateDashboardSession(
                    dashboardSession!,
                    repoContext,
                    tokenAdmission,
                    auditContext,
                  ),
            );
            if (guarded.limited) {
              logger.warn(
                "WebSocket auth rate-limited for {key} from {ip}",
                { key: rlKey, ip: remoteAddr },
              );
              return new Response("Too Many Requests", {
                status: 429,
                headers: {
                  "Retry-After": String(guarded.retryAfterSeconds),
                },
              });
            }
            const result = guarded.result;
            if (!result.ok) {
              if (
                dashboardSession !== null &&
                shouldInvalidateDashboardSession(result.reason)
              ) {
                await dashboardSessions.delete(dashboardSession.id);
              }
              logger.warn(
                "WebSocket auth rejected for {key} from {ip} ({reason}): {error}",
                {
                  key: rlKey,
                  ip: remoteAddr,
                  reason: result.reason,
                  error: result.error,
                },
              );
              return tokenRefusedResponse();
            }
            const principal = parsePrincipal(result.principalId);
            const upgradeOpts = transport === "subprotocol"
              ? {
                ...wsUpgradeOpts,
                protocol: `bearer.${extracted!.token}`,
              }
              : wsUpgradeOpts;
            // Read before the upgrade, which closes the request's headers.
            const forwardCredential = leaderLink === undefined
              ? undefined
              : forwardCredentialOf(
                req,
                extracted
                  ? { kind: "bearer", token: extracted.token }
                  : { kind: "cookie" },
                remoteAddr,
                trustProxy,
              );
            const { socket, response } = Deno.upgradeWebSocket(
              req,
              upgradeOpts,
            );
            bindAuthenticatedConnection(socket, result);
            setConnectionSourceIp(socket, remoteAddr);
            setConnectionCompression(
              socket,
              resolveConnectionCompression(req.url),
            );
            socket.addEventListener("close", () => removeConnection(socket));
            if (dashboardSession !== null) {
              keepDashboardSessionAlive(
                socket,
                dashboardSession,
                dashboardSessions,
              );
            }
            if (forwardCredential !== undefined) {
              rememberForwardCredential(socket, forwardCredential);
            }
            handleConnection(
              socket,
              connectionCtx,
              principal,
              forwardedPrefix,
            );
            return response;
          }
          const forwardCredential = leaderLink === undefined
            ? undefined
            : forwardCredentialOf(
              req,
              { kind: "none" },
              remoteAddr,
              trustProxy,
            );
          const { socket, response } = Deno.upgradeWebSocket(
            req,
            wsUpgradeOpts,
          );
          setConnectionSourceIp(socket, remoteAddr);
          setConnectionCompression(
            socket,
            resolveConnectionCompression(req.url),
          );
          if (forwardCredential !== undefined) {
            rememberForwardCredential(socket, forwardCredential);
          }
          handleConnection(
            socket,
            connectionCtx,
            null,
            forwardedPrefix,
          );
          return response;
        }

        // a follower passes the worker data plane on to the leader, which holds
        // the workers' session credentials and authenticates them
        if (
          leaderLink !== undefined && isFollowing() && isDataPlaneRequest(req)
        ) {
          const forwarded = await dataPlaneOnFollower(
            req,
            leaderLink,
            clientAddress(),
          );
          if (forwarded !== undefined) return forwarded;
        }
        const dataPlaneResponse = await dataPlane.handle(
          req,
          clientAddress(),
        );
        if (dataPlaneResponse) return dataPlaneResponse;

        // members authenticate with their own secret and are not browsers, so
        // this precedes the no-auth Origin check, as webhooks do
        if (federationHub) {
          const federationResponse = await routeFederationRequest(req, {
            hub: federationHub.hub,
            clientAddress,
            audit: federationHub.audit,
            ...(leaderLink !== undefined
              ? {
                leader: {
                  isFollowing,
                  forward: (forwarded, forwardOptions) =>
                    leaderLink.forward(forwarded, forwardOptions),
                },
              }
              : {}),
          });
          if (federationResponse) return federationResponse;
        }

        if (req.method === "POST") {
          const webhookResponse = await webhookService.handleRequest(
            req,
            clientAddress(),
          );
          if (webhookResponse) return webhookResponse;
        }

        const apiUrl = new URL(req.url);
        const requestTrust = validateNoAuthApiRequest(
          req,
          authConfig.mode,
          host,
          tlsEnabled,
          trustedHosts,
        );
        if (!requestTrust.allowed) {
          logger.warn(
            "No-auth HTTP API request rejected: {reason} from {ip}",
            { reason: requestTrust.reason, ip: clientAddress() },
          );
          const forbidden = new Response(
            `Forbidden: ${requestTrust.reason}`,
            {
              status: 403,
            },
          );
          // refused before handleDatastoreRequest, which opens a datastore route's span
          return matchDatastoreRoute(apiUrl.pathname) === undefined
            ? forbidden
            : await withHttpServerSpan(req, () => forbidden);
        }

        const datastoreRoute = matchDatastoreRoute(apiUrl.pathname);
        if (datastoreRoute !== undefined) {
          return await handleDatastoreRequest(
            req,
            datastoreRoute,
            clientAddress(),
            {
              ctx: connectionCtx,
              v3: v3Location !== undefined
                ? v3DatastoreFor(resolvedRepoDir, v3Location)
                : undefined,
              ledger: datastoreApiLedger,
              ...(serveHeadBase !== undefined
                ? { headBase: serveHeadBase.driver }
                : {}),
              headBaseOffered,
              locks: datastoreApiLocks,
              ...(v3Location !== undefined
                ? { quarantine: datastoreQuarantine }
                : {}),
              authenticate: (token, sourceIp) =>
                authenticateServerToken(
                  token,
                  resolvedRepoDir,
                  repoContext,
                  tokenAdmission,
                  {
                    emitter: connectionCtx.auditEmitter,
                    instanceId: connectionCtx.instanceId,
                    sourceIp,
                    ingress: "http-datastore",
                    resolvedUserNames: connectionCtx.resolvedUserNames,
                    onUsernamesResolved: rememberTokenUsernames,
                  },
                ),
            },
          );
        }

        const delegationRoute = matchDelegationRoute(apiUrl.pathname);
        if (delegationRoute !== undefined) {
          return await handleDelegationRequest(
            req,
            delegationRoute,
            clientAddress(),
            delegationRouteDeps,
          );
        }

        const oauthResponse = await mcpOAuthRoute.handle(
          req,
          clientAddress(),
          { fromTeamPeer },
        );
        if (oauthResponse !== null) return oauthResponse;

        if (apiUrl.pathname === MCP_PATH) {
          return await mcpRoute.handle(req, clientAddress(), { fromTeamPeer });
        }

        if (apiUrl.pathname === SERVE_ACTION_PATH) {
          return await handleHttpActionRequest(req, clientAddress(), {
            ctx: connectionCtx,
            authenticate: (token, sourceIp) =>
              authenticateServerToken(
                token,
                resolvedRepoDir,
                repoContext,
                tokenAdmission,
                {
                  emitter: connectionCtx.auditEmitter,
                  instanceId: connectionCtx.instanceId,
                  sourceIp,
                  ingress: "http-action",
                  resolvedUserNames: connectionCtx.resolvedUserNames,
                  onUsernamesResolved: rememberTokenUsernames,
                },
              ),
          });
        }

        if (apiUrl.pathname === SERVE_REQUEST_PATH) {
          return await handleHttpRequest(req, clientAddress(), {
            ctx: connectionCtx,
            authenticate: (token, sourceIp) =>
              authenticateServerToken(
                token,
                resolvedRepoDir,
                repoContext,
                tokenAdmission,
                {
                  emitter: connectionCtx.auditEmitter,
                  instanceId: connectionCtx.instanceId,
                  sourceIp,
                  ingress: "http-request",
                  resolvedUserNames: connectionCtx.resolvedUserNames,
                  onUsernamesResolved: rememberTokenUsernames,
                },
              ),
            dashboardSession: {
              sessions: dashboardSessions,
              cookieName: dashboardCookie.name,
              authenticate: (session, sourceIp) =>
                authenticateDashboardSession(
                  session,
                  repoContext,
                  tokenAdmission,
                  {
                    emitter: connectionCtx.auditEmitter,
                    instanceId: connectionCtx.instanceId,
                    sourceIp,
                    ingress: "http-request:cookie",
                    resolvedUserNames: connectionCtx.resolvedUserNames,
                    onUsernamesResolved: rememberTokenUsernames,
                  },
                ),
            },
          });
        }

        if (req.method === "POST") {
          const url = apiUrl;
          const cancelMatch = url.pathname.match(
            /^\/api\/v1\/cancel\/(workflow-run|method-run)\/([^/]+)$/,
          );
          const isBulkCancel = url.pathname === "/api/v1/cancel";
          let cancelAuditPrincipal: ReturnType<typeof parsePrincipal> | null =
            null;
          let cancelLoginIdentity: ActorIdentity | undefined;
          let cancelClient: string | undefined;
          let cancelCollectives: readonly string[] = [];
          let cancelGroups: readonly string[] = [];
          // with no auth there is no caller to decide on, as on every route
          let cancelAuthority: CancelAuthority = "admin";
          let cancelControl: ControlTelemetry | undefined;
          const cancelAction: ControlAction = cancelMatch
            ? cancelMatch[1] === "method-run" ? "method cancel" : "cancel"
            : "cancel all";
          const cancelRemoteAddr = clientAddress();
          const signalRoute = matchSignalRoute(url.pathname);
          if (signalRoute !== undefined) {
            return await handleSignalHttpRequest(
              req,
              signalRoute,
              cancelRemoteAddr,
              {
                ctx: connectionCtx,
                authenticate: (token, sourceIp) =>
                  authenticateServerToken(
                    token,
                    resolvedRepoDir,
                    repoContext,
                    tokenAdmission,
                    {
                      emitter: connectionCtx.auditEmitter,
                      instanceId: connectionCtx.instanceId,
                      sourceIp,
                      ingress: "http-signal",
                      resolvedUserNames: connectionCtx.resolvedUserNames,
                      onUsernamesResolved: rememberTokenUsernames,
                    },
                  ),
              },
            );
          }
          if (cancelMatch || isBulkCancel) {
            if (authConfig.mode !== "none") {
              const authHeader = req.headers.get("authorization");
              const token = authHeader?.startsWith("Bearer ")
                ? authHeader.slice(7)
                : null;
              if (!token) {
                return new Response("Unauthorized: token required", {
                  status: 401,
                });
              }
              const cancelIpBurst = checkIpBurst(cancelRemoteAddr);
              if (!cancelIpBurst.allowed) {
                return new Response("Too Many Requests", {
                  status: 429,
                  headers: {
                    "Retry-After": String(cancelIpBurst.retryAfterSeconds),
                  },
                });
              }
              const cancelGuarded = await limitFailedAttempts(
                failedAttemptKey(token, cancelRemoteAddr),
                () =>
                  authenticateServerToken(
                    token,
                    resolvedRepoDir,
                    repoContext,
                    tokenAdmission,
                    {
                      emitter: connectionCtx.auditEmitter,
                      instanceId: connectionCtx.instanceId,
                      sourceIp: cancelRemoteAddr,
                      ingress: "http-cancel",
                      resolvedUserNames: connectionCtx.resolvedUserNames,
                      onUsernamesResolved: rememberTokenUsernames,
                    },
                  ),
              );
              if (cancelGuarded.limited) {
                return new Response("Too Many Requests", {
                  status: 429,
                  headers: {
                    "Retry-After": String(cancelGuarded.retryAfterSeconds),
                  },
                });
              }
              const authResult = cancelGuarded.result;
              if (!authResult.ok) {
                return tokenRefusedResponse();
              }

              const cancelPrincipal = parsePrincipal(authResult.principalId);
              cancelAuditPrincipal = cancelPrincipal;
              cancelLoginIdentity = authResult.oauthIdentity;
              cancelClient = authResult.client;
              cancelCollectives = authResult.collectives;
              cancelGroups = authResult.groups;
              cancelControl = createControlTelemetry(cancelAction, {
                initiatedBy: principalToString(cancelPrincipal),
                client: authResult.client,
              });
              const authorization = authorizeCancelRequest(
                connectionCtx,
                policySnapshotLoader,
                {
                  principal: cancelPrincipal,
                  loginIdentity: authResult.oauthIdentity,
                  client: authResult.client,
                  delegation: authResult.delegation,
                  collectives: authResult.collectives,
                  groups: authResult.groups,
                  sourceIp: cancelRemoteAddr,
                  execution: cancelMatch
                    ? {
                      type: cancelMatch[1] as ExecutionType,
                      id: cancelMatch[2],
                    }
                    : undefined,
                },
              );
              if ("refusal" in authorization) {
                await cancelControl.finish(
                  httpControlOutcome(authorization.refusal.status),
                );
                return authorization.refusal;
              }
              cancelAuthority = authorization.authority;
            } else {
              cancelControl = createControlTelemetry(cancelAction, {
                initiatedBy: "ghost",
              });
            }
            if (authConfig.mode === "none" && !hasJsonContentType(req)) {
              await cancelControl.finish(httpControlOutcome(415));
              return Response.json({
                status: "error",
                message: "Content-Type must be application/json",
              }, { status: 415 });
            }
            // a follower passes a cancel to the leader, where the run is, with
            // the caller's own credentials once authenticated; a retryable 503
            // when no leader is reachable. only within the cancel route
            const cancelForwarded = followerHttpForward(
              "workflow.cancel",
              req,
              connectionCtx,
              { clientIp: cancelRemoteAddr },
            );
            if (cancelForwarded !== undefined) {
              cancelControl.discard();
              return await cancelForwarded;
            }
          }
          if (cancelMatch) {
            const cancelResponse = await respondToRunCancel(
              connectionCtx,
              {
                req,
                executionType: cancelMatch[1] as ExecutionType,
                executionId: cancelMatch[2],
                authority: cancelAuthority,
                caller: {
                  principal: cancelAuditPrincipal,
                  collectives: cancelCollectives,
                  groups: cancelGroups,
                  sourceIp: cancelRemoteAddr,
                  loginIdentity: cancelLoginIdentity,
                  client: cancelClient,
                  agent: undefined,
                },
              },
              { cancelRegistry, activeRunRegistry },
            );
            await cancelControl?.finish(
              httpControlOutcome(cancelResponse.status),
            );
            return cancelResponse;
          }
          if (url.pathname === "/api/v1/cancel") {
            const bulk = await respondToBulkCancel(
              connectionCtx,
              {
                req,
                caller: {
                  principal: cancelAuditPrincipal,
                  loginIdentity: cancelLoginIdentity,
                  client: cancelClient,
                  sourceIp: cancelRemoteAddr,
                },
              },
              {
                cancelRegistry,
                activeRunRegistry,
                scheduledCancelAll: (r) =>
                  [scheduler.current(), ...scheduler.retiring()].reduce(
                    (count, service) =>
                      count + (service?.cancelAllRuns(r) ?? 0),
                    0,
                  ),
                webhookCancelAll: (r) => webhookService.cancelAllRuns(r),
              },
            );
            await cancelControl?.finish(
              httpControlOutcome(bulk.response.status, bulk.cancelledCount),
            );
            return bulk.response;
          }
        }

        if (req.method === "GET") {
          const url = new URL(req.url);
          if (url.pathname === "/api/v1/health") {
            const auth = await authenticateDashboardHealth(
              req,
              clientAddress(),
            );
            if (!auth.ok) return auth.response;
            return Response.json(
              await readHealthFor(
                createReadAuthorizer(auth.authResult, adminAuthDeps),
                healthReadDeps,
              ),
            );
          }

          // SSE health stream, bound to its token session so revoking,
          // rotating or expiring the token ends it
          if (url.pathname === "/api/v1/health/stream") {
            const auth = await authenticateDashboardHealth(
              req,
              clientAddress(),
            );
            if (!auth.ok) return auth.response;
            const token = auth.token;
            const reader = createReadAuthorizer(
              auth.authResult,
              adminAuthDeps,
            );

            return createHealthStreamResponse({
              collect: async (signal) => ({
                ...await healthSnapshotFor(
                  await healthCollector.collect(signal),
                  reader,
                  healthResources,
                ),
                ...(dashboardDistDir
                  ? { themeVersion: await dashboardThemes.version() }
                  : {}),
              }),
              intervalParam: url.searchParams.get("interval"),
              lastEventId: req.headers.get("Last-Event-ID"),
              serverSignal: listenerAc.signal,
              requestSignal: req.signal,
              // Auth mode none has no token, so there is no session to bind
              // and no per-token cap: that mode is unauthenticated by design.
              registerSession: token === null
                ? undefined
                : (closer) =>
                  registerStreamSession({
                    name: token.name,
                    createdAt: token.createdAt,
                    principalId: auth.authResult.principalId,
                    client: auth.authResult.client,
                    ...(borrowsMemberships({
                        ...auth.authResult,
                        tokenName: token.name,
                      })
                      ? {
                        borrowed: {
                          collectives: auth.authResult.collectives,
                          groups: auth.authResult.groups,
                        },
                      }
                      : {}),
                  }, {
                    sourceIp: auth.clientAddr,
                    close: (code, reason) => closer.close(code, reason),
                  }),
            });
          }

          if (url.pathname === "/api/v1/cluster/instances") {
            const auth = await authenticateAdmin(
              req,
              clientAddress(),
              adminAuthDeps,
            );
            if (!auth.ok) return auth.response;

            const instances = await collectClusterInstances({
              controlPlaneStore,
              healthCollector,
              instanceId,
              staleTtlMs,
              serveOptions: connectionCtx.serveOptions ?? merged,
              signal: listenerAc.signal,
            });

            return Response.json({ instances });
          }

          if (url.pathname === "/api/v1/serve/config") {
            const auth = await authenticateAdmin(
              req,
              clientAddress(),
              adminAuthDeps,
            );
            if (!auth.ok) return auth.response;

            return Response.json({
              config: redactServeOptions(connectionCtx.serveOptions ?? merged),
            });
          }

          if (url.pathname === "/internal/runs") {
            if (!enableInternalApi) {
              return new Response("Not found", { status: 404 });
            }
            const auth = await authenticateAdmin(
              req,
              clientAddress(),
              adminAuthDeps,
            );
            if (!auth.ok) return auth.response;
            const limitParam = url.searchParams.get("limit");
            const offsetParam = url.searchParams.get("offset");
            const limit = limitParam !== null
              ? Math.max(1, Math.min(10000, parseInt(limitParam, 10) || 100))
              : 100;
            const offset = offsetParam !== null
              ? Math.max(0, parseInt(offsetParam, 10) || 0)
              : 0;
            const allRuns = runTracker.findAll();
            const paged = allRuns.slice(offset, offset + limit);
            return Response.json({
              total: allRuns.length,
              limit,
              offset,
              runs: paged.map((r) => ({
                id: r.id,
                runKind: r.runKind,
                modelType: r.modelType,
                methodName: r.methodName,
                workflowName: r.workflowName,
                pid: r.pid,
                hostname: r.hostname,
                status: r.status,
                startedAt: r.startedAt.toISOString(),
                heartbeatAt: r.heartbeatAt.toISOString(),
                initiatedBy: r.initiatedBy,
                instanceId: r.instanceId,
              })),
            });
          }
        }

        const authPath = new URL(req.url).pathname;
        const isDeviceAuthRequest = authPath === "/auth/device" ||
          authPath === "/auth/device/token";
        const isDashboardDeviceRequest =
          authPath === "/auth/dashboard/device" ||
          authPath === "/auth/dashboard/device/token";
        const isDashboardSessionRequest =
          authPath === "/auth/dashboard/session" || isDashboardDeviceRequest;
        const dashboardRemoteAddr = clientAddress();
        // the session route has its own guess limit, so traffic on other
        // routes never refuses a restore
        if (isDashboardDeviceRequest && authConfig.mode !== "none") {
          const dashboardRateCheck = checkIpBurst(dashboardRemoteAddr);
          if (!dashboardRateCheck.allowed) {
            logger.warn("Dashboard session IP burst rate-limited from {ip}", {
              ip: dashboardRemoteAddr,
            });
            return new Response("Too Many Requests", {
              status: 429,
              headers: {
                "Retry-After": String(dashboardRateCheck.retryAfterSeconds),
              },
            });
          }
        }
        let deviceAuthDeps:
          | ReturnType<typeof createDeviceAuthDeps>
          | undefined;
        let deviceRemoteAddr: string | undefined;
        if (authConfig.mode === "oauth" && authConfig.oauthClientId) {
          deviceRemoteAddr = clientAddress();
          if (isDeviceAuthRequest) {
            const deviceRateCheck = checkIpBurst(deviceRemoteAddr);
            if (!deviceRateCheck.allowed) {
              return new Response(
                JSON.stringify({ error: "Too Many Requests" }),
                {
                  status: 429,
                  headers: {
                    "content-type": "application/json",
                    "Retry-After": String(deviceRateCheck.retryAfterSeconds),
                  },
                },
              );
            }
          }
          deviceAuthDeps = createDeviceAuthDeps(
            { ...authConfig, oauthClientId: authConfig.oauthClientId },
            oauthClientSecret,
            resolvedRepoDir,
            repoContext,
            repoMarker?.defaultVault,
            syncService,
            serveNamespace,
            syncGate,
            connectionCtx.auditEmitter,
            connectionCtx.instanceId,
            deviceRemoteAddr,
            connectionCtx.resolvedUserNames,
            connectionCtx.confirmReplicated,
            rememberUsernames,
            loginMint,
          );
        }
        const deviceForwarded = forwardDeviceTokenPoll(
          req,
          connectionCtx,
          clientAddress(),
          (request) =>
            validateDashboardSessionOrigin(
              request,
              tlsEnabled,
              trustProxy,
              trustedHosts,
            ),
        );
        if (deviceForwarded !== undefined) return await deviceForwarded;
        if (isDashboardSessionRequest && authConfig.mode !== "none") {
          const vouchedOrigin = forwardedDashboardOrigin(req, fromTeamPeer);
          const dashboardOrigin = vouchedOrigin ??
            validateDashboardSessionOrigin(
              req,
              tlsEnabled,
              trustProxy,
              trustedHosts,
            );
          const dashboardSessionResponse = await handleDashboardSession(req, {
            cookie: dashboardCookie,
            secure: dashboardOrigin.secure,
            originAllowed: (request) => {
              if (vouchedOrigin !== undefined) return true;
              const allowed = validateDashboardSessionOrigin(
                request,
                tlsEnabled,
                trustProxy,
                trustedHosts,
              );
              if (!allowed.allowed) {
                logger.warn(
                  "Dashboard session request rejected: {reason} from {ip}",
                  {
                    reason: allowed.reason,
                    ip: dashboardRemoteAddr,
                  },
                );
              }
              return allowed.allowed;
            },
            sessions: dashboardSessions,
            deviceAuthDeps,
            limitGuesses: async (attempt) => {
              const guarded = await limitDashboardSessionGuesses(
                dashboardRemoteAddr,
                attempt,
              );
              if (guarded.limited) {
                logger.warn(
                  "Dashboard session guesses rate-limited from {ip}",
                  { ip: dashboardRemoteAddr },
                );
              }
              return guarded;
            },
            authenticateToken: async (token) => {
              const guarded = await limitFailedAttempts(
                failedAttemptKey(token, dashboardRemoteAddr),
                () =>
                  authenticateServerToken(
                    token,
                    resolvedRepoDir,
                    repoContext,
                    tokenAdmission,
                    {
                      emitter: connectionCtx.auditEmitter,
                      instanceId: connectionCtx.instanceId,
                      sourceIp: dashboardRemoteAddr,
                      ingress: "dashboard-session",
                      resolvedUserNames: connectionCtx.resolvedUserNames,
                      onUsernamesResolved: rememberTokenUsernames,
                    },
                  ),
              );
              if (guarded.limited) {
                return dashboardSessionLimited(guarded.retryAfterSeconds);
              }
              const result = guarded.result;
              if (!result.ok) {
                return {
                  ok: false,
                  response: tokenRefusedResponse(),
                };
              }
              if (
                refuseIntegrationCaller(
                  {
                    principal: parsePrincipal(result.principalId),
                    collectives: result.collectives,
                    groups: result.groups,
                    sourceIp: dashboardRemoteAddr,
                    loginIdentity: result.oauthIdentity,
                    client: result.client,
                    delegation: result.delegation,
                    agent: undefined,
                  },
                  crypto.randomUUID(),
                  "dashboard-session",
                  connectionCtx,
                )
              ) {
                return {
                  ok: false,
                  response: new Response(
                    "Forbidden: an integration token can't start a dashboard session",
                    { status: 403 },
                  ),
                };
              }
              const rate = checkPrincipalRate(result.principalId);
              if (!rate.allowed) {
                return dashboardSessionLimited(rate.retryAfterSeconds);
              }
              return {
                ok: true,
                tokenName: result.tokenName,
                tokenCreatedAt: result.tokenCreatedAt,
              };
            },
            authenticateSession: async (session) => {
              const guarded = await limitFailedAttempts(
                failedAttemptKey(
                  `${session.tokenName}.${session.id}`,
                  dashboardRemoteAddr,
                ),
                () =>
                  authenticateDashboardSession(
                    session,
                    repoContext,
                    tokenAdmission,
                    {
                      emitter: connectionCtx.auditEmitter,
                      instanceId: connectionCtx.instanceId,
                      sourceIp: dashboardRemoteAddr,
                      ingress: "dashboard-session",
                      resolvedUserNames: connectionCtx.resolvedUserNames,
                      onUsernamesResolved: rememberTokenUsernames,
                    },
                  ),
              );
              if (guarded.limited) {
                return dashboardSessionLimited(guarded.retryAfterSeconds);
              }
              const result = guarded.result;
              if (!result.ok) {
                return {
                  ok: false,
                  invalidateSession: shouldInvalidateDashboardSession(
                    result.reason,
                  ),
                  response: tokenRefusedResponse(),
                };
              }
              const rate = checkPrincipalRate(result.principalId);
              if (!rate.allowed) {
                return dashboardSessionLimited(rate.retryAfterSeconds);
              }
              return {
                ok: true,
                tokenName: result.tokenName,
                tokenCreatedAt: result.tokenCreatedAt,
              };
            },
          });
          if (dashboardSessionResponse !== null) {
            return dashboardSessionResponse;
          }
        }

        if (deviceAuthDeps) {
          const deviceAuthResponse = await handleDeviceAuth(
            req,
            deviceAuthDeps,
          );
          if (deviceAuthResponse) return deviceAuthResponse;
        }

        // the code alone reaches this route; the caller's root token never does
        if (authPath === AUTH_EXCHANGE_PATH) {
          const offered = signInCodeRedeemer !== undefined &&
            exchangeOffered(signInExchange, authConfig.mode);
          if (offered) {
            const exchangeRateCheck = checkIpBurst(clientAddress());
            if (!exchangeRateCheck.allowed) {
              return new Response(
                JSON.stringify({ error: "too_many_requests" }),
                {
                  status: 429,
                  headers: {
                    "content-type": "application/json",
                    "Retry-After": String(exchangeRateCheck.retryAfterSeconds),
                  },
                },
              );
            }
          }
          const exchangeRefusal = offered
            ? refuseExchangeOnFollower(connectionCtx.followerGate)
            : undefined;
          if (exchangeRefusal !== undefined) return exchangeRefusal;
          const exchangeResponse = await handleAuthExchange(
            req,
            offered
              ? {
                mode: authConfig.mode as "token" | "oauth",
                admissionLists: () => authConfig,
                redeemer: signInCodeRedeemer,
                mint: createExchangeTokenMinter(
                  resolvedRepoDir,
                  repoContext,
                  repoMarker?.defaultVault,
                  syncService,
                  serveNamespace,
                  syncGate,
                  connectionCtx.confirmReplicated,
                  undefined,
                  loginMint,
                ),
                sourceIp: clientAddress(),
                auditEmitter: connectionCtx.auditEmitter,
                instanceId: connectionCtx.instanceId,
                onUsernamesResolved: rememberUsernames,
              }
              : null,
          );
          if (exchangeResponse) return exchangeResponse;
        }

        // never forwarded: the codes it redeems live in this process
        if (connectionCtx.hostedWorkspaces !== undefined) {
          const redeemResponse = await handleSignInCodeRedeem(req, {
            codes: connectionCtx.hostedWorkspaces.signInCodes,
            sourceIp: clientAddress(),
            auditEmitter: connectionCtx.auditEmitter,
            instanceId: connectionCtx.instanceId,
          });
          if (redeemResponse) return redeemResponse;
        }

        if (
          req.method === "GET" && new URL(req.url).pathname === "/auth/info"
        ) {
          const authInfo = authInfoBody(
            authConfig,
            exchangeOffered(signInExchange, authConfig.mode),
            {
              hostRoot: connectionCtx.hostedWorkspaces !== undefined,
              console: connectionCtx.hostedWorkspaces?.console === true,
            },
          );
          return new Response(JSON.stringify(authInfo), {
            headers: { "content-type": "application/json" },
          });
        }

        // public like /auth/info: the login page wears the theme
        if (dashboardDistDir) {
          const theme = await serveDashboardTheme(req, dashboardThemes);
          if (theme) return theme;
        }

        // Readiness endpoint — returns 200 only after full startup and
        // before shutdown begins, and never for a follower broken on its own
        if (req.method === "GET" && new URL(req.url).pathname === "/ready") {
          return await unreadyResponse() ?? Response.json({
            status: "ready",
            mode: deploymentMode.mode,
            instanceId,
          });
        }

        // never a load balancer's check: workers enroll through the listener
        // that /ready keeps in rotation
        if (
          req.method === "GET" &&
          new URL(req.url).pathname === WORKER_PROBE_PATH
        ) {
          return await workerReadinessProbe(req, {
            instanceId,
            minWorkers: () => minWorkers,
            workers: () => workerGateway.workers(),
            unready: unreadyResponse,
            ...(leaderLink !== undefined && isFollowing()
              ? {
                forwardToLeader: (forwarded: Request) =>
                  leaderLink.forward(forwarded, {
                    clientIp: clientAddress(),
                    nameLeader: false,
                  }),
              }
              : {}),
          });
        }

        if (req.method === "GET") {
          const url = new URL(req.url);
          if (url.pathname === "/" || url.pathname === "/health") {
            return Response.json(legacyHealthBody(shuttingDown));
          }
        }

        if (connectionCtx.appDeps) {
          const appResponse = await serveAppPaths(req, {
            ...connectionCtx.appDeps,
            catalog: appRouteCatalog,
            trustProxy,
            // a hosted workspace's pages come from the root, its app files from here
            offered: dashboardDistDir !== null ||
              options.hostedWorkspace === true,
          });
          if (appResponse) return appResponse;
        }

        // a host's root serves its workspaces' pages, whatever their own setting
        if (hostedAddress !== null) {
          const redirect = hostedDashboardRedirect(req, hostedAddress);
          if (redirect) return redirect;
        } else if (
          connectionCtx.hostedWorkspaces !== undefined && !dashboardDistDir
        ) {
          const off = rootDashboardOff.respond(req);
          if (off) return off;
        }

        if (dashboardDistDir) {
          const dashboardResponse = await serveDashboardRoute(
            dashboardDistDir,
            req,
          );
          if (dashboardResponse) return dashboardResponse;
        }

        return new Response("Not found", { status: 404 });
      }, federationHub ? FEDERATION_HUB_ROUTES : undefined),
    );
    const listen = () => Deno.serve(serveOptions, serveHandler);
    // with reuse-port a process that is not ready must not take a share of
    // the connections, so it listens only once startup completes
    let server = merged.reusePort ? undefined : listen();

    const hotReload = merged.hotReload;
    if (hotReload && Deno.build.os === "windows") {
      throw new UserError(
        "--hot-reload is not supported on Windows (SIGHUP is unavailable). " +
          "Use 'swamp serve reload --server' instead.",
      );
    }
    const reloadOnHangup = reloadsOnHangup({
      os: Deno.build.os,
      hotReload,
      stdinIsTerminal: Deno.stdin.isTerminal(),
    });
    const pidPath = reloadOnHangup
      ? swampPath(resolvedRepoDir, "serve.pid")
      : null;

    let latePidWrite: Promise<void> | undefined;
    const writePidFile = async (path: string, required: boolean) => {
      try {
        await writeServePidFiles(path, {
          pid: Deno.pid,
          startTime: await readProcessStartTime(Deno.pid),
          executable: basename(Deno.execPath()),
        });
        logger.info`SIGHUP reloads this serve, PID file written to ${path}`;
      } catch (err) {
        // --hot-reload asked for the local reload; without it a read-only repo
        // must not stop a serve that only gained the option
        if (required) throw err;
        logger
          .warn`Could not write ${path}, so swamp serve reload works here only with --server: ${err}`;
      }
    };

    if (reloadOnHangup && pidPath) {
      const leftToAnother = v3Follows &&
        await pidFileNamesAnotherServe(pidPath, Deno.pid, {
          processExists,
          startTime: readProcessStartTime,
          command: readProcessCommand,
        });
      if (leftToAnother) {
        logger
          .info`${pidPath} names the serve this one follows, so swamp serve reload without --server reaches that one until this serve takes over`;
        startWhenLeading(() => {
          if (!shuttingDown) latePidWrite = writePidFile(pidPath, false);
        });
      } else {
        await writePidFile(pidPath, hotReload);
      }

      Deno.addSignalListener("SIGHUP", () => {
        if (isReloading()) {
          logger.warn("Reload already in progress, ignoring SIGHUP");
          return;
        }
        logger.info("SIGHUP received, reloading...");
        performServeReload(
          resolvedRepoDir,
          extensionLockfilePath,
          buildServeReloadOptions({ trigger: "signal" }),
        )
          .then((result) => {
            const summary = summarizeServeReload(result);
            for (const line of summary.info) logger.info`${line}`;
            for (const line of summary.warn) logger.warn`${line}`;
            for (const line of summary.error) logger.error`${line}`;
          })
          .catch((err) => {
            logger.error`Unexpected error during reload: ${err}`;
          });
      });
    }

    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      isReady = false;
      // in the same turn as shuttingDown, with no await before it: once /ready
      // answers shutting_down, no trigger may be acknowledged
      admission.beginDraining();
      // the lease is released only at exit; followers start trying it now
      if (serveLeadership?.role === "leader") leaderSteppingDown.begin();
      // runs park at their next step boundary within the drain; with no drain
      // the abort below settles them
      runShutdownStep("run handover", () => {
        if (
          handsOverRuns(shutdownDrainTimeoutMs, parkedRunsContinuable)
        ) {
          dispatchService.beginHandover();
          serveHandover.begin();
        }
      });
      // a write still going would land after the removal
      await latePidWrite;
      // a stale file would point swamp serve reload at whatever process
      // reuses this pid
      if (pidPath) await removePidFileIfOurs(pidPath, Deno.pid);
      // its pass in flight is waited on below, within the shutdown deadline
      runShutdownStep(
        "pending replay sweep halt",
        () => pendingReplaySweep.halt(),
      );
      // stopped first so it lets go of its load in flight instead of competing
      // with the drain; waited on after the drain, which does not wait for that
      // load
      runShutdownStep("run index warm-up stop", () => runIndexWarmup.stop());
      runShutdownStep("event loop lag", () => eventLoopLag.stop());
      runShutdownStep("heap pressure", () => heapPressure.stop());
      runShutdownStep("stopping line", () => {
        if (isJson) {
          writeServeJsonLine(JSON.stringify({ status: "stopping" }));
        }
        if (shutdownDrainTimeoutMs > 0) {
          logger.info`Shutting down, draining in-flight runs for up to ${
            shutdownDrainTimeoutMs / 1000
          }s...`;
        } else {
          logger.info`Shutting down, aborting in-flight runs immediately...`;
        }
      });
      const drainStarted = Date.now();
      // every later stage takes its bound from this one deadline, so neither a
      // slow bucket nor a stalled background pass holds shutdown past the drain
      // timeout plus a fixed margin
      const shutdownDeadline = ShutdownDeadline.forShutdown(
        drainStarted,
        shutdownDrainTimeoutMs,
      );
      const stages = new ShutdownStages(shutdownDeadline, {
        onTimedOut: (stage, waitedMs) => {
          if (isJson) {
            writeServeJsonLine(JSON.stringify({
              status: "shutdown_stage_timed_out",
              stage,
              waitedMs,
            }));
          }
        },
      });
      // first, and before the drain: from here on no event starts a run
      await stages.run("event sources", () => eventSources.stop());
      // before the drain, so a pass that claims a run cannot race it
      await stages.run("pending replay sweep", () => pendingReplaySweep.stop());
      await stages.run(
        "lifecycle timers",
        () => lifecycleTimers?.stop() ?? Promise.resolve(),
      );
      await stages.run(
        "lifecycle triggers",
        () => {
          stopNoticingTransitions?.();
          return lifecycleTriggers?.stop() ?? Promise.resolve();
        },
      );
      let remaining: Awaited<ReturnType<typeof runShutdownDrain>> = [];
      try {
        remaining = await runShutdownDrain({
          webhookService,
          scheduledExecution: scheduler,
          activeRunRegistry: activeRunRegistry ?? null,
          drainTimeoutMs: shutdownDrainTimeoutMs,
          abortGraceMs: SHUTDOWN_ABORT_GRACE_MS,
          // the abort grace and the interrupted run push come after this wait
          cleanupGraceMs: () =>
            cleanupGraceWithin(
              shutdownDeadline.left(),
              SHUTDOWN_ABORT_GRACE_MS + SHUTDOWN_PUSH_TIMEOUT_MS,
            ),
          onAborting: (undrained) => {
            if (isJson) {
              writeServeJsonLine(
                JSON.stringify({ status: "aborting", undrained }),
              );
            }
          },
        });
      } catch (error) {
        // runs it did not settle may still be writing
        keepV3WriterMarkers();
        logger.error`Shutdown: drain failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
      // a run still going past the abort grace may still be writing, so on v3
      // the next command must recover what it leaves uncommitted
      if (
        (activeRunRegistry?.size ?? 0) > 0 ||
        (webhookService?.hasUnsettledRuns() ?? false) ||
        scheduler.hasUnsettledRuns()
      ) {
        keepV3WriterMarkers();
      }
      // closing the listener ends every open WebSocket, so it waits for the
      // drain, and for the grace load balancers need to see /ready turn 503;
      // the stages below run meanwhile, so the grace never lengthens shutdown
      const listenerClosed = listenerGraceElapsed(
        drainStarted,
        boundedListenerGraceMs(shutdownListenerGraceMs, shutdownDrainTimeoutMs),
      ).then(() => listenerAc.abort());
      // before the pollers stop: the push of the interrupted runs takes the
      // shared sync gate, as a run's post-run push does
      let unpushedRunIds: readonly string[] = [];
      await stages.run("interrupted run push", async () => {
        const interruptResult = await interruptShutdownRuns(remaining, {
          repoContext,
          syncService,
          namespace: serveNamespace,
          syncGate,
          runWriteFence,
          runTracker,
          unpushedMarkerPath,
          pushTimeoutMs: shutdownDeadline.remaining(SHUTDOWN_PUSH_TIMEOUT_MS),
          onInterrupted: (runId) => {
            if (isJson) {
              writeServeJsonLine(
                JSON.stringify({ status: "interrupted", runId }),
              );
            }
            logger.info`Interrupted workflow run ${runId} (server shutdown)`;
          },
          onCancelled: (runId) => {
            if (isJson) {
              writeServeJsonLine(
                JSON.stringify({ status: "cancelled", runId }),
              );
            }
            logger
              .info`Saved cancelled workflow run ${runId}: shutdown cut off its cleanup`;
          },
        });
        unpushedRunIds = interruptResult.unpushed ?? [];
      }, "awaited");
      runShutdownStep("interrupt_push_failed line", () => {
        if (isJson && unpushedRunIds.length > 0) {
          writeServeJsonLine(JSON.stringify({
            status: "interrupt_push_failed",
            runIds: unpushedRunIds,
          }));
        }
      });
      await stages.run("run index warm-up", () => runIndexWarmup.finished());
      await stages.run("definition index sweep", () => definitionIndex.close());
      // members renew and release their leases until the listener closes
      runShutdownStep("datastore API grants", () => datastoreApiLocks.stop());
      if (workerGcService) {
        const service = workerGcService;
        await stages.run("worker GC", () => service.dispose());
      }
      // on v3 a pass's compaction and chunk sweep must never overlap the
      // closing compaction and lease release, so it is awaited there; dispose
      // aborts them, so the wait ends at their next batch or storage call
      if (retentionGcService) {
        const service = retentionGcService;
        await stages.run(
          "retention GC",
          () => service.dispose(),
          v3Location === undefined ? "left" : "awaited",
        );
      }
      if (serverTokenGcService) {
        const service = serverTokenGcService;
        await stages.run("server token GC", () => service.dispose());
      }
      // on v3 a sweep or record write in flight finishes before the lease is
      // released, so it never overlaps the next leader's writes
      if (federationHub) {
        const { sweeper, selfRecord, hub } = federationHub;
        await stages.run(
          "federation hub",
          async () => {
            await sweeper.stop();
            await selfRecord.stop();
            await hub.settled();
          },
          v3Location === undefined ? "left" : "awaited",
        );
      }
      if (federationMember) {
        const { service } = federationMember;
        await stages.run("federation member", () => service.stop(), "left");
      }
      if (hostedRepoReporter) {
        await stages.run("repo report", () => hostedRepoReporter.stop());
      }
      // Before the heartbeat stops: a claim taken by a pass in flight must
      // still be a live instance's.
      if (continuationSweepService) {
        const service = continuationSweepService;
        await stages.run(
          "continuation sweep",
          () => service.dispose(),
          "awaited",
        );
      }
      // No promotion during teardown: the lease is released below. stop() ends
      // a promotion in flight between its steps and aborts a follower refresh
      // before its restore is installed.
      stopCommitHealth?.();
      await stages.run("head base", stopHeadBase);
      if (serveLeadership) {
        const leadership = serveLeadership;
        await stages.run("leadership", () => leadership.stop(), "awaited");
      }
      if (serveCommitEffects) {
        const effects = serveCommitEffects;
        await stages.run("commit effects", () => effects.stop(), "awaited");
      }
      if (leaderLink) {
        const link = leaderLink;
        await stages.run(
          "leader link",
          () => link.drain(shutdownDeadline.left(LEADER_LINK_DRAIN_MS)),
          "awaited",
        );
      }
      if (heartbeatService) {
        const service = heartbeatService;
        await stages.run(
          "stopped heartbeat",
          () =>
            stopHeartbeatAtShutdown(service, {
              store: controlPlaneStore,
              instanceId,
              aborted: remaining,
              unpushed: unpushedRunIds,
              writeTimeoutMs: shutdownDeadline.remaining(
                STOPPED_HEARTBEAT_WRITE_TIMEOUT_MS,
              ),
            }),
          "awaited",
        );
      }
      // Stop revalidation before the gateway it cuts workers off from.
      await stages.run(
        "worker token revalidation",
        () => {
          unsubscribeTokenWriteNudges();
          return workerTokenRevalidationService.dispose();
        },
      );
      // written now: the listener closes the worker sockets after the store closes
      await stages.run(
        "worker records",
        () => workerGateway.recordShutdownDepartures(),
      );
      runShutdownStep("worker gateway", () => workerGateway.dispose());
      if (collectiveRefreshService) {
        const service = collectiveRefreshService;
        await stages.run("collective refresh", () => service.dispose());
      }
      if (tokenSessionRevalidationService) {
        const service = tokenSessionRevalidationService;
        await stages.run("token session revalidation", () => service.dispose());
      }
      if (mintedSessionRefresh) {
        const service = mintedSessionRefresh;
        await stages.run("minted session memberships", () => service.dispose());
      }
      await stages.run(
        "delegation links",
        () => delegationLinkService.stop(),
      );
      await stages.run(
        "delegation sync",
        () => delegationSyncService.stop(),
      );
      if (clubHeartbeatService) {
        const heartbeat = clubHeartbeatService;
        runShutdownStep("swamp-club heartbeat stop", () => heartbeat.stop());
        await stages.run("swamp-club heartbeat", () => heartbeat.settled());
      }
      if (grantsDirectoryPoller) {
        const poller = grantsDirectoryPoller;
        await stages.run("grants poller", () => poller.close());
      }
      if (accessDataPoller) {
        const poller = accessDataPoller;
        await stages.run("access data poller", () => poller.stop());
      }
      if (policyReleasePublisher) {
        const publisher = policyReleasePublisher;
        await stages.run("policy release publisher", () => publisher.stop());
      }
      if (integrationDataPoller) {
        const poller = integrationDataPoller;
        await stages.run("integration data poller", () => poller.stop());
      }
      if (delegationDataPoller) {
        const poller = delegationDataPoller;
        await stages.run("delegation data poller", () => poller.stop());
      }
      if (runtimeDataPoller) {
        const poller = runtimeDataPoller;
        await stages.run("runtime data poller", () => poller.stop());
      }
      if (configPoller) {
        const poller = configPoller;
        await stages.run("config poller", () => poller.stop());
      }
      // a catalog rebuild still walking would write to the catalog closed below;
      // capped so one large model's walk cannot take the closing sync's time
      await stages.run(
        "catalog backfill",
        () => repoContext.dataQueryService.stopBackfills({ waitMs: 2_000 }),
      );
      if (webhookRoutesPoller) {
        const poller = webhookRoutesPoller;
        await stages.run("webhook routes poller", () => poller.stop());
      }
      await stages.run(
        "policy snapshot loader",
        () => policySnapshotLoader.dispose(),
      );
      await stages.run(
        "integration directory",
        () => integrationDirectory.dispose(),
      );
      await stages.run(
        "delegation directory",
        () => delegationDirectory.dispose(),
      );
      // a tick's chunk sweep must never overlap the closing compaction and
      // lease release; stop() aborts it, so the wait ends at its next batch or
      // storage call
      if (v3Maintenance) {
        const maintenance = v3Maintenance;
        await stages.run(
          "v3 maintenance",
          () => maintenance.stop(),
          "awaited",
        );
      }
      // a lead's grant config confirm waits on the replication stopped below;
      // it caps itself at the lock timeout
      await stages.run(
        "grant config publish",
        () => grantConfigPublish.settled(),
        "awaited",
      );
      // no sidecar replacement runs past here; the closing sync and lease
      // release get what the shutdown deadline has left when each starts
      if (v3Replication) {
        const replication = v3Replication;
        await stages.run("v3 replication", () =>
          replication.stop({
            waitMs: shutdownDeadline.remaining(V3_UPKEEP_STOP_BOUND_MS),
          }), "awaited");
      }
      runShutdownStep(
        "v3 closing deadline",
        () => setV3ClosingDeadline(shutdownDeadline),
      );
      // final telemetry flush after runs drain so their entries are included;
      // before ac.abort(), which releases the CLI's own teardown flush: one cut
      // off at the deadline may overlap it and resend a batch
      if (telemetryFlushService) {
        const service = telemetryFlushService;
        await stages.run("telemetry flush", () => service.stop(), "floor");
      }
      if (gatePassKeeper) {
        const keeper = gatePassKeeper;
        await stages.run("gate pass keeper", () => keeper.stop());
      }
      // one stage, so close never runs beside a flush that timed out
      const auditEmitter = connectionCtx.auditEmitter;
      if (auditEmitter) {
        await stages.run("audit", async () => {
          emitSystemAuditEvent(connectionCtx, "instance.stop");
          await auditEmitter.flush();
          await auditEmitter.close();
          if (connectionCtx.auditWal) {
            await connectionCtx.auditWal.saveChainState(
              auditEmitter.chainState.snapshot(),
            );
          }
        }, "floor");
      }
      runShutdownStep(
        "unhandled rejection guard",
        () => rejectionGuard.dispose(),
      );
      runShutdownStep("process-wide serve state", () => {
        setWorkerPoolReader(null);
        setRemoteStepDispatcher(null);
        setEnrollmentTokenWriteOrdering(null);
        setTokenRefusalNodeState(undefined);
        setServerTokenRecordRefresh(undefined);
        setRemoteOnlyMode(false);
      });
      await stages.run("listener", () => listenerClosed, "awaited");
      // no caller hears of a lease changed after this, and the writer lease is
      // still held
      await stages.run(
        "datastore API locks",
        () => datastoreApiLocks.dispose(),
        "floor",
      );
      runShutdownStep("own lock gate", () => setOwnLockGate(undefined));
      ac.abort();
      if (pidPath) await removePidFileIfOurs(pidPath, Deno.pid);
      runShutdownStep("stopped line", () => {
        if (isJson) {
          writeServeJsonLine(JSON.stringify({ status: "stopped" }));
        }
      });
    };
    // a listen failure that a failed shutdown's exit would otherwise drop
    let listenFailure: unknown;
    // every trigger shares one run, which the action waits for before closing
    // the catalog the shutdown stages still use
    const shutdownRun = new ServeShutdownRun({
      body: shutdown,
      onEscaped: (error) => {
        // runs and background passes shutdown never stopped may still write
        keepV3WriterMarkers();
        const messageOf = (cause: unknown) =>
          cause instanceof Error ? cause.message : String(cause);
        const message = messageOf(error);
        // each report on its own, so a broken stdout never silences stderr
        runShutdownStep("shutdown_failed line", () => {
          if (isJson) {
            writeServeJsonLine(
              JSON.stringify({ status: "shutdown_failed", error: message }),
            );
          }
        });
        runShutdownStep("shutdown failure log", () => {
          if (listenFailure !== undefined) {
            logger.error`Serve could not listen: ${messageOf(listenFailure)}`;
          }
          logger.error`Shutdown failed, exiting at once: ${message}`;
        });
      },
      // a code already set, such as lost lead's 75, keeps its restart meaning
      exit: (code) => Deno.exit(Deno.exitCode || code),
    });
    const startShutdown = () => shutdownRun.start();
    registerShutdownHandler({
      handler: () => {
        startShutdown().catch((e) =>
          logger.error("Shutdown error: {error}", {
            error: e instanceof Error ? e.message : String(e),
          })
        );
      },
      includePosixSignals: !reloadOnHangup,
    });
    // not awaited: a stdin left open after a SIGTERM drain must not hold the process
    void stdinShutdownTrigger(
      options.exitOnStdinClose === true,
      () => Deno.stdin.readable,
      startShutdown,
    );
    if (reloadOnHangup) {
      // SIGHUP reloads (above); SIGTERM still shuts down
      if (Deno.build.os !== "windows") {
        Deno.addSignalListener("SIGTERM", () => {
          startShutdown().catch((e) =>
            logger.error("Shutdown error: {error}", {
              error: e instanceof Error ? e.message : String(e),
            })
          );
        });
      }
    }

    // on a v3 datastore only the leader runs work: a peer that still records
    // active runs is gone however fresh its heartbeat, since its commits are
    // fenced; a follower with none is left
    const isPeerGone = v3Location !== undefined
      ? teamModeRunLiveness(
        instanceId,
        controlPlaneStore,
        staleTtlMs,
        () => v3WriterFence(v3Location.path),
      ).isPeerGone
      : undefined;
    const reconcileRemoteAtLead = async (): Promise<void> => {
      const remoteReaped = await reconcileRemoteInterruptedRuns({
        controlPlaneStore,
        instanceId,
        runTracker,
        staleTtlMs,
        ...(isPeerGone !== undefined && { isPeerGone }),
        workflowRunRepo: repoContext.workflowRunRepo,
        markDirty: repoContext.markDirty,
        outputRepo: repoContext.outputRepo,
        ...(refreshRunRecord !== undefined && { refreshRunRecord }),
        ...(pushSettledRuns !== undefined && { pushReaped: pushSettledRuns }),
        resolveWorkflowId,
      });
      if (remoteReaped > 0) {
        logger
          .info`Reaped ${remoteReaped} run(s) from dead remote instance(s)`;
      }

      const deadPidRunsRemote = runTracker.reapDeadProcessRuns(instanceId);
      for (const run of deadPidRunsRemote) {
        logger.warn`Reaped dead-process ${run.runKind} run ${run.id} (${
          run.methodName ?? run.workflowName ?? "unknown"
        })`;
      }
    };
    if (hasRemoteControlPlane && !v3Follows) await reconcileRemoteAtLead();
    bootTrace.phase("services");

    // interrupted workflow rows whose record is not running would otherwise be
    // kept by retention for good
    const settledRows = await settleInterruptedWorkflowRows(
      runTracker,
      runRecordFinder(repoContext.workflowRunRepo, repoContext.workflowRepo),
    );
    if (settledRows > 0) {
      logger.info(
        "Boot: updated {count} run history row(s) to match their workflow run's record",
        { count: settledRows },
      );
    }

    const sweepStore = controlPlaneStore
      ? withStoreDeadline(controlPlaneStore)
      : undefined;
    const replayedRuns = new Set<string>();
    const findRunRecord = runRecordFinder(
      repoContext.workflowRunRepo,
      repoContext.workflowRepo,
    );
    const judgesPending = {
      pendingRuns,
      ...(keepsUntilSaved
        ? {
          isRecorded: entryRunRecorded(
            findRunRecord,
            repoContext.workflowRunRepo,
          ),
        }
        : {}),
      ...(confirmReplicated !== undefined
        ? { confirmSaved: () => confirmReplicated() }
        : {}),
    };
    const replayPending = async (
      deferred: Set<string>,
      sweep = false,
      readRemote = true,
    ): Promise<number> => {
      // read at replay time: a reload may have changed the routes since boot
      const webhookTargets = webhookReplayTargets(webhookService);
      return await replayPendingRuns({
        runTracker,
        webhookService,
        scheduledExecution: scheduler.current() ?? undefined,
        controlPlaneStore: sweep ? sweepStore : controlPlaneStore,
        configuredWebhookWorkflows: webhookTargets.workflows,
        configuredWebhookRoutes: webhookTargets.routes,
        configuredCronWorkflows,
        keepCronRuns: scheduler.ranScheduler(),
        ownerAlive: sweep ? sweepRunOwnerAlive : bootRunOwnerAlive,
        deferred,
        claimAs: pendingRunOwner,
        replayedRuns,
        ...judgesPending,
        sweep,
        readRemote,
      });
    };
    replayOwnPendingCron = (service, createdBefore, signal) =>
      replayPendingRuns({
        runTracker,
        scheduledExecution: service,
        controlPlaneStore,
        configuredWebhookWorkflows: new Set(),
        configuredWebhookRoutes: new Set(),
        configuredCronWorkflows,
        claimAs: pendingRunOwner,
        ownCronOnly: true,
        ...judgesPending,
        createdBefore,
        signal,
      });
    // the control plane is listed on one pass in 12, about once a minute
    let sweepPasses = 0;
    const settleRecordsOfGoneOwners = async (): Promise<void> => {
      for (const owner of [...deferredRecordOwners.values()]) {
        if (await sweepOwnerAlive(owner)) continue;
        const swept = await sweepStaleRecords({
          repoContext,
          onlyOwner: owner.instanceId,
          workerWrites,
        });
        // a failed save is retried on the next pass rather than left to boot
        if (swept.failed === 0) deferredRecordOwners.delete(owner.instanceId);
        logger.info(
          "Settled {leases} lease(s), {pendingDispatches} pending dispatch(es) and {workers} worker(s) a stopped serve process left",
          {
            leases: swept.leases,
            pendingDispatches: swept.pendingDispatches,
            workers: swept.workers,
          },
        );
      }
    };
    const leftRunClaims = createWorkflowRunClaims(datastoreConfig);
    const leftRunSweep = new LeftRunSweep({
      instanceId,
      here: localOwnerLiveness,
      runTracker,
      settleRun: (row) =>
        settleLeftWorkflowRun({
          repoContext,
          runTracker,
          runClaims: leftRunClaims,
          findRecord: findRunRecord,
        }, row),
      settleMethodRuns: async (rows) => {
        await runInRootUnitOfWork(
          repoContext,
          { flush: undefined },
          () => settleMethodRunRows(repoContext.outputRepo, runTracker, rows),
        );
      },
      ...(hasRemoteControlPlane && sweepStore !== undefined
        ? { instanceAlive: instanceHeartbeatAlive(sweepStore, staleTtlMs) }
        : {}),
    });
    const settleRunsLeftSinceBoot = async (): Promise<void> => {
      if (
        shuttingDown || isFollowing() ||
        (v3Location !== undefined &&
          !holdsCurrentV3WriterLease(v3Location.path))
      ) return;
      const settled = await leftRunSweep.pass();
      if (settled.length === 0) return;
      logger.warn(
        "Interrupted {count} workflow run(s) whose process, in another container or on another host, stopped reporting",
        { count: settled.length },
      );
      await pushSettledRuns?.().catch((error: unknown) => {
        logger
          .warn`Pushing the interrupted workflow run(s) failed; the next push carries them: ${error}`;
      });
      await continueInterruptedAtLead("sweep", settled);
    };
    const replayLeftByPeers = async (): Promise<void> => {
      await settleRunsLeftSinceBoot().catch((error) => {
        logger
          .warn`Settling the runs a stopped process left failed; retrying on a later pass: ${error}`;
      });
      await settleRecordsOfGoneOwners().catch((error) => {
        logger
          .warn`Settling the records a stopped serve process left failed; retrying on the next pass: ${error}`;
      });
      sweepPasses++;
      const replayed = await replayPending(
        new Set<string>(),
        true,
        sweepPasses % 12 === 0,
      );
      if (replayed > 0) {
        logger
          .info`Replayed ${replayed} pending run(s) a stopped serve process left`;
      }
    };
    // judged again by the continuation sweep; a full pass replaces it
    const pendingInterrupted = new Map<string, InterruptedRunTarget>();
    // one pass at a time: two passes of this serve share its claims
    let continuationPass: Promise<void> = Promise.resolve();
    const continueInterruptedAtLead = (
      cause: InterruptedRunContinuationCause,
      targets?: readonly InterruptedRunTarget[],
    ): Promise<void> => {
      continuationPass = continuationPass.then(() =>
        runContinuationPass(cause, targets)
      );
      return continuationPass;
    };
    const runContinuationPass = async (
      cause: InterruptedRunContinuationCause,
      targets?: readonly InterruptedRunTarget[],
    ): Promise<void> => {
      // a process handing its runs over continues none of them itself
      if (shuttingDown) return;
      // removed before the pass, so a run handed back during it stays
      const judged = targets ?? [...pendingInterrupted.values()];
      for (const target of judged) pendingInterrupted.delete(target.runId);
      try {
        const { continued, deferred } = await continueInterruptedRuns(
          connectionCtx,
          cause,
          {
            targets,
            parkerAlive: (parker) => {
              const owner = parkerAsOwner(parker);
              if (owner === undefined) return Promise.resolve(false);
              return cause === "boot" || cause === "lead"
                ? bootRunOwnerAlive(owner)
                : sweepRunOwnerAlive(owner);
            },
            onDeferredLater: (target) => {
              if (pendingInterrupted.size < PENDING_INTERRUPTED_MAX) {
                pendingInterrupted.set(target.runId, target);
              }
            },
          },
        );
        for (const target of deferred) {
          if (pendingInterrupted.size >= PENDING_INTERRUPTED_MAX) break;
          pendingInterrupted.set(target.runId, target);
        }
        if (continued.length > 0) {
          logger
            .info`Continued ${continued.length} interrupted run(s) automatically`;
        }
        const markers = serveHandover.markerStore;
        if (markers !== undefined) {
          for (const runId of continued) await forgetParkedRun(markers, runId);
        }
      } catch (err: unknown) {
        logger.warn(
          "Continuing interrupted runs failed: {error}. Recover them with 'swamp workflow recover <workflow> --server <url>'",
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    };
    // runs a process that started before this one parked after this one's boot
    // pass: listed by marker, judged once their parker has gone
    const continueParkedAfterBoot = async (): Promise<void> => {
      const store = serveHandover.markerStore;
      if (store === undefined) return;
      try {
        const due: InterruptedRunTarget[] = [];
        for (const marker of await listParkedRuns(store)) {
          if (pendingInterrupted.has(marker.runId)) continue;
          const owner = parkerAsOwner(marker.parker);
          if (owner !== undefined && await sweepRunOwnerAlive(owner)) continue;
          due.push({ workflowId: marker.workflowId, runId: marker.runId });
        }
        if (due.length === 0) return;
        await continueInterruptedAtLead("sweep", due);
        // a pass that judged nothing (shutdown, an unusable claim store, a
        // failed read) leaves the record parked, so its marker stays
        for (const target of due) {
          const run = await repoContext.workflowRunRepo.findById(
            createWorkflowId(target.workflowId),
            createWorkflowRunId(target.runId),
          );
          if (parkedRunHandled(run)) await forgetParkedRun(store, target.runId);
        }
      } catch (error) {
        logger.warn(
          "Listing runs parked by a stopped serve process failed; retrying on the next pass: {error}",
          { error: error instanceof Error ? error.message : String(error) },
        );
      }
    };
    const replayPendingAtLead = async (): Promise<void> => {
      const deferred = new Set<string>();
      const replayed = await replayPending(deferred);
      if (replayed > 0) {
        logger.info`Replayed ${replayed} pending run(s) from previous process`;
      }
      if (deferred.size > 0) {
        logger
          .info`Left ${deferred.size} pending run(s) to the live serve process that queued them; replaying them once it stops`;
      }
      pendingReplaySweep.start();
    };
    // before anything is queued: on this host a live pid without a heartbeat
    // counts as gone
    if (hasRemoteControlPlane) {
      const scheme = tlsEnabled ? "https" : "http";
      const serveAddress = `${scheme}://${host}:${port}`;
      heartbeatService = new InstanceHeartbeatService(
        controlPlaneStore,
        instanceId,
        {
          ...(heartbeatIntervalMs ? { intervalMs: heartbeatIntervalMs } : {}),
          address: serveAddress,
          staleTtlMs: staleTtlMs ?? DEFAULT_STALE_TTL_MS,
        },
      );
      await heartbeatService.start();
      logger.info`Instance heartbeat started (id: ${instanceId})`;
    }
    if (!v3Follows) {
      await replayPendingAtLead();
      // before the catch-up, so a continued scheduled run holds off its slot
      await continueInterruptedAtLead("boot");
      // after the replay, so a replayed run queues ahead of a catch-up
      scheduler.current()?.startCatchUp();
      lifecycleTimers?.queueLead();
      lifecycleTriggers?.queueLead();
      eventSources.lead();
    }
    scheduler.markBootReplayed();

    if (hasRemoteControlPlane) {
      reconciliationLoopRunning = true;
      let knownPeerIds: Set<string> | null = null;
      const runReconciliationTick = async () => {
        try {
          // A follower settles nothing, nor does a leader whose lease was taken
          // over and has not ticked since: it would misjudge the new leader
          // gone.
          const interruptedNow: InterruptedRunTarget[] = [];
          const reaped = isFollowing() ||
              (v3Location !== undefined &&
                !holdsCurrentV3WriterLease(v3Location.path))
            ? 0
            : await reconcileRemoteInterruptedRuns({
              onRunInterrupted: (runId, workflowId) =>
                interruptedNow.push({ runId, workflowId }),
              controlPlaneStore,
              instanceId,
              runTracker,
              staleTtlMs,
              ...(isPeerGone !== undefined && { isPeerGone }),
              workflowRunRepo: repoContext.workflowRunRepo,
              markDirty: repoContext.markDirty,
              outputRepo: repoContext.outputRepo,
              ...(refreshRunRecord !== undefined && { refreshRunRecord }),
              ...(pushSettledRuns !== undefined &&
                { pushReaped: pushSettledRuns }),
              resolveWorkflowId,
            });
          if (reaped > 0) {
            logger
              .info`Continuous reconciliation reaped ${reaped} run(s)`;
          }
          if (interruptedNow.length > 0) {
            await continueInterruptedAtLead("reconciliation", interruptedNow);
          }
        } catch (err: unknown) {
          logger.warn(
            "Continuous reconciliation failed: {error}",
            { error: err instanceof Error ? err.message : String(err) },
          );
        }
        try {
          await cleanupExpiredClaims({
            controlPlaneStore,
          });
        } catch (err: unknown) {
          logger.warn(
            "Reconciliation claim cleanup failed: {error}",
            { error: err instanceof Error ? err.message : String(err) },
          );
        }
        try {
          const keys = await controlPlaneStore.list("heartbeats/");
          const currentPeerIds = new Set<string>();
          for (const key of keys) {
            const parts = key.split("/");
            if (parts.length >= 2) currentPeerIds.add(parts[1]);
          }
          if (knownPeerIds !== null) {
            for (const id of currentPeerIds) {
              if (!knownPeerIds.has(id)) {
                emitSystemAuditEvent(
                  connectionCtx,
                  "instance.join",
                  `instanceId=${id}`,
                );
              }
            }
            for (const id of knownPeerIds) {
              if (!currentPeerIds.has(id)) {
                emitSystemAuditEvent(
                  connectionCtx,
                  "instance.leave",
                  `instanceId=${id}`,
                );
              }
            }
          }
          knownPeerIds = currentPeerIds;
        } catch (err: unknown) {
          logger.warn(
            "Peer delta check failed: {error}",
            { error: err instanceof Error ? err.message : String(err) },
          );
        }
      };
      // undefined while a tick runs: it schedules the next one itself
      let reconciliationTimer: ReturnType<typeof setTimeout> | undefined;
      const scheduleReconciliation = () => {
        const jitter = new Uint32Array(1);
        crypto.getRandomValues(jitter);
        const jitterMs = (jitter[0] / 0xFFFFFFFF) * RECONCILIATION_JITTER_MS;
        const timer = setTimeout(
          () => {
            reconciliationTimer = undefined;
            runReconciliationTick().catch(() => {}).finally(
              scheduleReconciliation,
            );
          },
          liveIntervals.reconciliationMs + jitterMs,
        );
        reconciliationTimer = timer;
        Deno.unrefTimer(timer);
      };
      rearmReconciliation = () => {
        if (reconciliationTimer === undefined) return;
        clearTimeout(reconciliationTimer);
        scheduleReconciliation();
      };
      scheduleReconciliation();
      logger.info("Continuous reconciliation timer started");
    }

    // team mode on a v3 datastore: the node holding the writer lease leads, the
    // others follow and take the lead once its lease expires; a new leader
    // starts the leader timers and settles what others left
    if (v3Location !== undefined) {
      const location = v3Location;
      // The boot already did a leader's work for a node that took the
      // lease at start.
      let bootLead = !v3Follows;
      const leaderStepOnce = async (
        what: string,
        step: () => Promise<void>,
      ) => {
        try {
          await withLeadStepSpan(what, step);
        } catch (error) {
          logger.warn`Taking the lead: ${what} failed: ${error}`;
        }
      };
      // every commit this node sees, its own and the leader's feed, keeps the
      // access policy and extensions current; a follower answers a commit only
      // once its effects are applied
      const feedSource = v3CommitFeedSource(resolvedRepoDir, location);
      const followerPolicy = wireFollowerPolicy({
        source: feedSource,
        reloadPolicy: () => policySnapshotLoader.load(),
        reloadIntegrations: () => integrationDirectory.reload(),
        reloadDelegations: () => delegationDirectory.reload(),
        checkConfig: () => configPoller?.pollNow(),
        isFollower: () => connectionCtx.followerGate?.role === "follower",
        standing: () =>
          connectionCtx.followerGate?.role === "follower"
            ? v3ReadModelStanding(resolvedRepoDir, location)
            : undefined,
        releases: {
          leaderFence: () => connectionCtx.followerGate?.leader()?.fence,
          narrowRelease: () => policySnapshotLoader.narrowRelease(),
          applyRelease: async () => {
            const content = await repoContext.unifiedDataRepo.getContent(
              POLICY_RELEASE_MODEL_TYPE,
              POLICY_RELEASE_ID,
              POLICY_RELEASE_DATA_NAME,
            );
            if (content === null) {
              throw new Error("no policy release is stored");
            }
            await policySnapshotLoader.applyRelease(
              PolicyRelease.parse(
                JSON.parse(new TextDecoder().decode(content)),
              ),
            );
          },
        },
      });
      connectionCtx.commitFeed = followerPolicy.commitFeed;
      connectionCtx.peerFeedFollowers = { count: 0 };
      serveCommitEffects = followerPolicy.effects;
      serveCommitEffects.start();
      // A follower follows the leader's commit feed, with the team's peer
      // key, in place of restoring its copy on every tick.
      let markRefreshed = (): void => {};
      const followerFeed = leaderLink !== undefined && teamPeerKey !== undefined
        ? new FollowerFeed({
          link: leaderLink,
          peerToken: () => teamPeerKey.token(),
          copyCursor: () => v3FollowerCopyCursor(resolvedRepoDir, location),
          apply: (changes) =>
            applyV3LeaderChanges(resolvedRepoDir, location, changes),
          onFresh: () => {
            markRefreshed();
            serveCommitEffects?.poke();
          },
          onLeaderGoing: (after) => serveLeadership?.leaderGoing(after),
        })
        : undefined;
      if (followerFeed !== undefined) {
        connectionCtx.feedBarrier = followerPolicy.barrier(() =>
          followerFeed.barrier()
        );
        // a read from a caller whose copy is past this one's waits on it before
        // it is refused as behind
        connectionCtx.followerCatchUp = () => followerFeed.caughtUp();
        serveFollowerFeed = followerFeed;
        serveFollowerEffectsReachNow = () => followerPolicy.effectsReachNow();
      }
      const leadership = new ServeLeadership({
        instanceId,
        ...(leaderAddress !== undefined ? { address: leaderAddress } : {}),
        ...(followerFeed !== undefined ? { feed: followerFeed } : {}),
        ...(leaderLink !== undefined
          ? {
            abortForwards: () => leaderLink.abortForwards(),
            leaderNamed: (id: string) => leaderLink.leaderNamed(id),
          }
          : {}),
        ...(teamPeerKey !== undefined
          ? {
            prove: (leader: ServeLeader) => teamPeerKey.prove(leader),
            trust: (leader: ServeLeader) => teamPeerKey.trusts(leader),
          }
          : {}),
        lease: {
          holdsCurrent: () => holdsCurrentV3WriterLease(location.path),
          confirmed: () => v3WriterLeaseConfirmed(location.path),
          fence: () => v3WriterFence(location.path),
          currentFence: async () =>
            (await v3WriterLeaseHolder(location.path))?.fence,
          expiresAt: () => v3WriterLeaseExpiresAt(location.path),
          onLost: (listener) =>
            onV3LeaseLost((path) => {
              if (path === resolve(location.path)) listener();
            }),
          take: (followSignal) =>
            holdV3Writer(location, resolvedRepoDir, {
              retakeLost: true,
              follow: true,
              ...(followSignal === undefined ? {} : { followSignal }),
              abandonFollowAfterMs: FOLLOW_HUNG_AFTER_MS,
              ownerCheck: { as: "serve", address: ownerAddress },
              ttlMs: SERVE_WRITER_LEASE_TTL_MS,
            }),
        },
        store: controlPlaneStore,
        refreshCopy: async (signal) => {
          await refreshV3FollowerCopy(resolvedRepoDir, location, signal);
          serveCommitEffects?.poke();
        },
        copyTrails: () => v3FollowerCopyTrails(resolvedRepoDir, location),
        onLead: async (stopped) => {
          // a leader never folds a head base, nor waits on a fold's copy in flight
          if (serveHeadBase !== undefined) {
            clearInterval(serveHeadBase.timer);
            serveHeadBase.driver.abandon();
          }
          if (bootLead) {
            bootLead = false;
            return;
          }
          // a promotion that shutdown stops runs no further step: the lease
          // is released beside it
          const leaderStep = (what: string, step: () => Promise<void>) =>
            stopped() ? Promise.resolve() : leaderStepOnce(what, step);
          // Before its role flips: what its takeover restored reaches the
          // catalog and policy before it leads on them.
          await leaderStep(
            "applying the commits the takeover restored",
            async () => {
              await connectionCtx.commitFeed?.datastore.catchUp();
              serveCommitEffects?.poke();
              await serveCommitEffects?.settled();
            },
          );
          if (stopped()) return;
          // armed detached so the leader's timers never join the takeover's trace
          runDetached(() => {
            v3Maintenance?.start(openV3DatastoreAt(resolvedRepoDir, location));
            v3Replication ??= startV3ReplicationUpkeep(
              resolvedRepoDir,
              location,
            );
          });
          // Before any lease request or commit is taken as leader.
          await adoptKeptLeases(location, true);
          leaderWorkStarted = true;
          for (const start of leaderStarts.splice(0)) runDetached(start);
          await leaderStep(
            "settling the runs left running",
            async () =>
              await settleLeftRuns(
                await repoContext.workflowRunRepo.findGlobalByStatus("running"),
              ),
          );
          await leaderStep(
            "reconciling other instances' runs",
            reconcileRemoteAtLead,
          );
          await leaderStep("replaying pending runs", replayPendingAtLead);
          await leaderStep(
            "continuing interrupted runs",
            () => continueInterruptedAtLead("lead"),
          );
          // a takeover releases held changes, as a restart does: a follower's
          // policy was the old leader's release, not the latest grants
          await applyGrantConfigThenBuildPolicy({
            applyGrantConfig: applyGrantConfigAtLead,
            loader: policySnapshotLoader,
            step: leaderStep,
          });
        },
        // as the leader, so its writes and fire claims are not refused, and
        // after the grant config, which authorizes the catch-up run
        onLed: async () => {
          // a new fence: followers wait for this leader's own release
          policyReleasePublisher?.offer(policySnapshotLoader.release());
          await scheduler.atLead();
          lifecycleTimers?.queueLead();
          lifecycleTriggers?.queueLead();
          eventSources.lead();
          // this node's allowlist may be narrower than the last leader's
          await applyMcpOAuthPolicy();
        },
        // a node that lost the lead stops as a shutdown does, leaving queued
        // webhook runs pending for the leader and exiting 75 so its supervisor
        // restarts it as a follower; runs outside the leadership tick
        onLostLead: async () => {
          Deno.exitCode = 75;
          await startShutdown();
        },
      });
      serveLeadership = leadership;
      if (followerFeed !== undefined && headBaseOffered) {
        const foldDir = join(
          v3CopyDirAt(resolvedRepoDir, location),
          HEAD_BASE_FOLD_DIR,
        );
        await Deno.remove(foldDir, { recursive: true }).catch(() => {});
        const datastore = v3DatastoreFor(resolvedRepoDir, location);
        const driver = new HeadBaseDriver({
          namespace: datastore.namespace,
          copy: () => datastore.commitStore,
          bound: () => connectionCtx.commitFeed?.bound(),
          offering: () =>
            leadership.role === "follower" &&
            connectionCtx.followerGate?.isStale() === false,
          folder: () => new InProcessFolder(foldDir, datastore.namespace),
          removeGeneration: removeFoldGeneration,
        });
        const refresh = new AbortController();
        serveHeadBase = {
          driver,
          timer: setInterval(() => {
            // a failure is the driver's to say and back off from; only a stop ends here
            driver.refresh(refresh.signal).catch(() => {});
          }, HEAD_BASE_TICK_MS),
        };
      }
      // a leader that cannot commit steps down as a lost lead does
      const commitHealth = wireLeaderCommitHealth({
        datastorePath: resolve(location.path),
        leads: () => leadership.role === "leader",
        onCommitOutcome: onV3CommitOutcome,
        stopRenewal: () => stopV3WriterRenewal(location.path),
        // the volume the leader's copy, and its sidecar's files, are written on
        probe: () => probeStorage(v3CopyDirAt(resolvedRepoDir, location)),
        stepDown: async () => {
          Deno.exitCode = 75;
          await startShutdown();
        },
      });
      connectionCtx.commitHealth = commitHealth.port;
      stopCommitHealth = () => commitHealth.stop();
      markRefreshed = () => leadership.markRefreshed();
      connectionCtx.followerGate = replayAwareGate(
        followerPolicy.gate(leadership),
        admission,
      );
      enableV3ServeTeamMode(
        location.path,
        () => leadership.leader(),
      );
      // once per store, off this thread: the lease keeps renewing meanwhile
      await ensureV3BaseFilesOwnerIndexAt(resolvedRepoDir, location);
      await leadership.start(v3Follows ? "follower" : "writer");
      if (leadership.role === "follower") {
        if (!shuttingDown) {
          v3Maintenance?.startFollowing(() =>
            openV3DatastoreAt(resolvedRepoDir, location)
          );
        }
        // boot read the latest grants; the leader's release replaces them
        await followerPolicy.effects.adoptLeaderRelease().catch((error) => {
          logger.warn`Enforcing the leader's policy release failed: ${error}`;
        });
      }
    }

    if (controlPlaneStore?.putIfAbsent) {
      const FIRE_RECORD_REAP_INTERVAL_MS = 10 * 60 * 1000;
      const reapFireRecords = async () => {
        try {
          const keys = await controlPlaneStore!.list("fire-records/");
          const cutoff = Date.now() - FIRE_CLAIM_TTL_MS;
          for (const key of keys) {
            const segments = key.split("/");
            if (segments.length < 3) continue;
            const timePart = segments.slice(2).join("/");
            const isoTime = timePart.replace(
              /T(\d{2})-(\d{2})-(\d{2})Z/,
              "T$1:$2:$3Z",
            );
            const ts = new Date(isoTime).getTime();
            if (Number.isNaN(ts) || ts < cutoff) {
              await controlPlaneStore!.delete(key);
            }
          }
        } catch (err: unknown) {
          logger.warn(
            "Fire record reaper failed: {error}",
            { error: err instanceof Error ? err.message : String(err) },
          );
        }
      };
      // Armed detached so the reaper's work never joins swamp.cli's trace.
      const reaperTimer = runDetached(() =>
        setInterval(
          () => reapFireRecords().catch(() => {}),
          FIRE_RECORD_REAP_INTERVAL_MS,
        )
      );
      Deno.unrefTimer(reaperTimer);
    }

    const DELIVERY_CLAIM_REAP_INTERVAL_MS = 10 * 60 * 1000;
    // claims expire when read, so a pass that is skipped or late refuses nothing
    let reapingDeliveryClaims = false;
    const deliveryClaimTimer = runDetached(() =>
      setInterval(() => {
        if (
          reapingDeliveryClaims || !leadsScheduledFires() ||
          !webhookService.rejectsRepeats()
        ) return;
        reapingDeliveryClaims = true;
        reapWebhookDeliveryClaims(controlPlaneStore)
          .catch((error: unknown) => {
            logger.warn`Webhook delivery claim reaper failed: ${error}`;
          })
          .finally(() => {
            reapingDeliveryClaims = false;
          });
      }, DELIVERY_CLAIM_REAP_INTERVAL_MS)
    );
    Deno.unrefTimer(deliveryClaimTimer);

    // a daemon reaches the CLI's teardown flush only at process exit, so this
    // loop flushes meanwhile; no context means telemetry is disabled for this
    // run
    const telemetryContext = getActiveTelemetryContext();
    if (telemetryContext) {
      const distinctId = telemetryContext.userId ?? telemetryContext.repoId;
      if (distinctId) {
        telemetryFlushService = new DaemonTelemetryFlushService(
          telemetryContext.service,
          {
            sender: new HttpTelemetrySender(
              telemetryContext.telemetryEndpoint,
              USER_AGENT,
            ),
            distinctId,
            repoId: telemetryContext.repoId,
            authToken: telemetryContext.authToken ?? undefined,
            keepFlushed: telemetryContext.keepFlushed,
          },
        );
        telemetryFlushService.start();
        // log the identity the daemon reports under: a different HOME resolves
        // a different user and credits an account nobody watches. the token is
        // never logged, only whether one was found
        const authenticated = telemetryContext.authToken !== null;
        logger.info(
          "Telemetry: flushing to {endpoint} as {identity} (authenticated: {authenticated})",
          {
            endpoint: telemetryContext.telemetryEndpoint,
            identity: distinctId,
            authenticated,
          },
        );
        if (!authenticated) {
          logger.info(
            "Telemetry: runs are reported but not attributed to your account — run `swamp auth login` or set SWAMP_API_KEY or SWAMP_API_KEY_FILE to authenticate",
          );
        }
      } else {
        let identityPath: string | undefined;
        try {
          identityPath = join(getSwampConfigDir(), "identity.json");
        } catch {
          // HOME not set — the path itself is the problem
        }
        if (identityPath) {
          logger.warn(
            "Telemetry: no user or repo identity resolved — checked {path}; run `swamp auth whoami` to diagnose",
            { path: identityPath },
          );
        } else {
          logger.warn(
            "Telemetry: no user or repo identity resolved — HOME is not set, so no identity file can be located",
          );
        }
      }
    } else {
      logger.info("Telemetry: disabled for this process");
    }

    {
      const libCtx = libSwampContextForRepo(repoContext);
      const runDeps = await createWorkerModelRunDeps(
        repoDir,
        repoContext,
      );
      const deleteDeps = createModelDeleteDeps(
        repoDir,
        datastoreResolver,
        undefined,
        repoContext.markDirty,
        repoContext.definitionRepo,
      );

      const buildPruneDeps = (): WorkerPruneDeps => ({
        ...createWorkerPruneListing(
          repoContext.dataQueryService,
          repoContext.unifiedDataRepo.namespace,
          libCtx,
        ),
        deleteWorker: (definitionId, definitionName) =>
          modelDelete(libCtx, deleteDeps, {
            modelIdOrName: definitionId,
            byId: true,
            expectedName: definitionName,
            force: true,
          }),
        findDefinitionId: async (definitionName) =>
          (await repoContext.definitionRepo.findByName(
            WORKER_MODEL_TYPE,
            definitionName,
          ))?.id ?? null,
        deleteOrphanRecord: (definitionId) =>
          runInRootUnitOfWork(
            repoContext,
            { flush: undefined },
            () =>
              repoContext.unifiedDataRepo.delete(
                WORKER_MODEL_TYPE,
                definitionId,
                WORKER_STATE_DATA_NAME,
              ),
          ),
        isLive: (name) => workerGateway.worker(name) !== null,
        pruneBindings: (tokenName, machineIds) =>
          modelMethodRun(libCtx, runDeps, {
            modelIdOrName: tokenName,
            methodName: "prune_bindings",
            inputs: { machineIds },
            lastEvaluated: false,
          }),
        resolveStaleBindings: async (token, remainingWorkerNames) => {
          const remaining = new Set(remainingWorkerNames);
          const stale: string[] = [];
          for (const binding of token.bindings) {
            const suffix = await fleetMemberSuffix(binding.machineId);
            const expectedName = `${token.name}-${suffix}`;
            if (
              !remaining.has(expectedName) && !remaining.has(token.name)
            ) {
              stale.push(binding.machineId);
            }
          }
          return stale.length > 0 ? stale : null;
        },
      });

      const gcSyncNamespace = isCustomDatastoreConfig(datastoreConfig)
        ? datastoreConfig.namespace
        : undefined;
      // a backfill only adds rows, so a row whose file a push removed for a
      // peer's delete stays until dropped here
      const dropVanishedCatalogRows = (
        rows: readonly VanishedRecordRow[],
      ): void => {
        const namespace = repoContext.unifiedDataRepo.namespace;
        const key = (type: string, modelId: string, name: string) =>
          JSON.stringify([type, modelId, name]);
        const gone = new Set(
          rows.map((r) => key(r.modelType.normalized, r.modelId, r.name)),
        );
        repoContext.catalogStore.clearRows((row) =>
          row.namespace === namespace &&
          gone.has(key(row.type_normalized, row.model_id, row.data_name))
        );
      };
      workerGcService = new WorkerGcService({
        intervalMs: DEFAULT_WORKER_GC_INTERVAL_MS,
        initialDelayMs: DEFAULT_WORKER_GC_INITIAL_DELAY_MS,
        gracePeriodMs: DEFAULT_WORKER_GC_GRACE_PERIOD_MS,
        // Read per sweep so a .swamp.yaml retention change needs no restart.
        resolveGracePeriodMs: async () =>
          bookkeepingGracePeriodMs(
            (await new RepoMarkerRepository().read(
              RepoPath.create(resolvedRepoDir),
            ))?.garbageCollection,
          ),
        syncService,
        syncNamespace: gcSyncNamespace,
        syncGate,
        reapBookkeeping: (gracePeriodMs, isStopping) =>
          reapEndedBookkeepingRecords(
            {
              query: createBookkeepingRecordQuery(
                repoContext.dataQueryService,
              ),
              listWorkerTokenNames: createWorkerTokenNameQuery(
                repoContext.dataQueryService,
                repoContext.unifiedDataRepo.namespace,
                {
                  repo: repoContext.unifiedDataRepo,
                  onVanished: (modelIds) =>
                    dropVanishedCatalogRows(
                      modelIds.map((modelId) => ({
                        modelType: WORKER_MODEL_TYPE,
                        modelId,
                        name: WORKER_STATE_DATA_NAME,
                      })),
                    ),
                },
              ),
              dropVanishedRows: dropVanishedCatalogRows,
              repo: repoContext.unifiedDataRepo,
              markDirty: repoContext.markDirty,
              syncService,
              syncNamespace: gcSyncNamespace,
              syncGate,
            },
            gracePeriodMs,
            isStopping,
          ),
        runPrune: async (gracePeriodMs: number): Promise<WorkerPruneResult> => {
          const deps = buildPruneDeps();
          let result: WorkerPruneResult = {
            workersDeleted: 0,
            workersFailed: 0,
            bindingsPruned: 0,
            tokensCleaned: 0,
          };
          await consumeStream(
            workerPrune(libCtx, deps, { gracePeriodMs, dryRun: false }),
            withDefaults({
              completed: (e: { result: WorkerPruneResult }) => {
                result = e.result;
              },
              error: (e: { error: { message: string } }) => {
                throw new Error(e.error.message);
              },
            }),
          );
          return result;
        },
      });
      workerGcService.start();
    }

    // applies garbageCollection hourly when automatic is on, and declared version
    // limits even when it is off; the policy is read every tick so toggling it
    // needs no restart
    const declaredLimitScan: DeclaredLimitScan = {};
    retentionGcService = new RetentionGcService({
      intervalMs: DEFAULT_RETENTION_GC_INTERVAL_MS,
      initialDelayMs: DEFAULT_RETENTION_GC_INITIAL_DELAY_MS,
      instanceId,
      mutex: gcMutex,
      watermarks: repoContext.retentionWatermarks,
      readPolicy: async () =>
        RetentionPolicy.fromConfig(
          (await new RepoMarkerRepository().read(
            RepoPath.create(resolvedRepoDir),
          ))?.garbageCollection,
        ),
      hasRunOverrides: async () =>
        (await loadRunRetentionOverrides(repoContext.workflowRepo)).declaresAny,
      runPass: (policy, control) =>
        runRepoRetention(
          {
            repoDir: resolvedRepoDir,
            workflowRepo: repoContext.workflowRepo,
            datastoreResolver: repoDatastoreResolver,
            markDirty: repoContext.markDirty,
            signalWaits: repoContext.signalWaits,
            continuationClaims: repoContext.continuationClaims?.store,
            dataRepos: {
              catalogStore: repoContext.catalogStore,
              unifiedDataRepo: repoContext.unifiedDataRepo,
              workflowRunRepo: repoContext.workflowRunRepo,
            },
            watermarks: repoContext.retentionWatermarks,
            declaredLimitScan,
            tryLockBehavior: (modelType, modelId) =>
              tryAcquireModelLock(
                datastoreConfig,
                { modelType, modelId },
                resolvedRepoDir,
                repoContext.catalogStore,
              ),
            autoDefinitions: serveAutoDefinitionRetentionSources(
              repoContext,
              datastoreConfig,
            ),
            // The gate is taken per batch, never for the whole pass, so
            // handler mutations and worker writes wait one batch at most.
            runBatch: serveRetentionBatch({
              gated: (fn) => withSyncGate(syncGate, fn),
              unit: (fn) =>
                runInRootUnitOfWork(
                  repoContext,
                  { flush: () => pushChangedToRemote(connectionCtx) },
                  fn,
                ),
              v3: () =>
                v3Location === undefined
                  ? undefined
                  : v3DatastoreFor(resolvedRepoDir, v3Location),
            }),
            afterPass: async () => {
              repoContext.catalogStore.checkpoint();
              if (
                policy.appliesCutoffs &&
                v3Maintenance && v3Location !== undefined &&
                !control.isStopping()
              ) {
                // Folds the history that still holds reaped content, as the
                // maintenance timer's run: never beside a tick's own sweep.
                await v3Maintenance.runExclusive(
                  () =>
                    compactRetentionQuietly(
                      v3DatastoreFor(resolvedRepoDir, v3Location),
                      new Date(),
                      undefined,
                      control.signal,
                    ),
                  control.signal,
                );
              }
            },
          },
          {
            policy,
            kinds: control.kinds,
            isStopping: control.isStopping,
            budgetMs: control.budgetMs,
            // Busy: every run slot taken, or a manual gc waiting for the
            // mutex. The next pass continues.
            shouldBackOff: () =>
              control.manualGcWaiting() ||
              activeRunRegistry.size >= activeRunRegistry.maxConcurrent,
          },
        ),
      onPass: (result) => {
        emitSystemAuditEvent(
          connectionCtx,
          "retention.pass",
          JSON.stringify({
            complete: result.complete,
            stoppedBy: result.stoppedBy,
            kinds: result.kinds.map((k) => ({
              kind: k.kind,
              cutoff: k.cutoff,
              deleted: k.deleted,
              bytesReclaimed: k.bytesReclaimed,
            })),
          }),
        );
      },
    });
    startWhenLeading(() => retentionGcService!.start());

    // runs in every auth mode; in OAuth mode it starts after token secret
    // migration so every secret is where the GC looks, and elsewhere it also
    // clears a legacy token's secret from the vault its record names
    if (tokenGcSettings.intervalMs === 0) {
      logger.info("Server token GC disabled (token GC interval is 0)");
      if (merged.tokenGcGracePeriod !== undefined) {
        logger.warn(
          "The token GC grace period (--token-gc-grace-period, SWAMP_TOKEN_GC_GRACE_PERIOD or token-gc-grace-period in serve.yaml) has no effect while the server token GC is disabled",
        );
      }
    }
    const buildServerTokenGc = async (): Promise<ServerTokenGcService> => {
      const tokenGcSync = syncService;
      const tokenGcDeps = createServerTokenGcDeps({
        intervalMs: tokenGcSettings.intervalMs,
        gracePeriodMs: tokenGcSettings.gracePeriodMs,
        dataQueryService: repoContext.dataQueryService,
        ...createServerTokenGcRepos(
          resolvedRepoDir,
          repoContext,
          datastoreResolver,
        ),
        vaultService: await VaultService.fromRepository(resolvedRepoDir, {
          defaultVaultName: repoMarker?.defaultVault,
        }),
        libCtx: libSwampContextForRepo(repoContext),
        pushChanged: tokenGcSync
          ? async () => {
            await tokenGcSync.pushChanged({ namespace: serveNamespace });
          }
          : undefined,
        pullChanged: tokenGcSync
          ? async () => {
            const pulled = await tokenGcSync.pullChanged({
              namespace: serveNamespace,
            });
            if (pulled !== 0) repoContext.catalogStore.invalidate();
          }
          : undefined,
        syncGate,
        withTokenLock: (name, fn) =>
          withServerTokenLock(datastoreConfig, name, fn),
      });
      return new ServerTokenGcService({
        ...tokenGcDeps,
        get intervalMs() {
          return liveIntervals.tokenGcMs;
        },
        get gracePeriodMs() {
          return liveIntervals.tokenGcGraceMs;
        },
      });
    };
    if (tokenGcSettings.intervalMs > 0) {
      const service = await buildServerTokenGc();
      serverTokenGcService = service;
      startWhenLeading(() => service.start());
    }

    // continuation sweep: continues suspended runs that need no further
    // decision; it starts last, once the heartbeat is written and boot
    // reconciliation has settled runs a dead instance left running
    const sweepSynced = isCustomDatastoreConfig(datastoreConfig) &&
      v3Location === undefined;
    // after boot this instance's run records fall behind a synced datastore
    // and nothing in a record says so, so later passes run only where each
    // run can be compared with the remote first
    const sweepBootPassOnly = runRecordsSynced &&
      !repoContext.runRecordCurrency;
    const decideSweepStart = (intervalMs: number) =>
      decideContinuationSweepStart({
        intervalMs,
        syncedDatastore: sweepSynced,
        sharedClaims: hasRemoteControlPlane &&
          repoContext.continuationClaims !== undefined,
        runRecordsCurrentAtBoot,
      });
    const buildContinuationSweep = (
      afterBoot: boolean,
    ): ContinuationSweepService => {
      // Built once, outside the pass: it remembers when it last swept.
      const sweepHeldSignalsWhenDue = heldSignalSweeper();
      const sweepSignalStartsWhenDue = signalStartSweeper(undefined, {
        ownerAlive: sweepOwnerAlive,
        recheckMs: staleTtlMs ?? DEFAULT_STALE_TTL_MS,
      });
      return new ContinuationSweepService({
        get intervalMs() {
          return liveIntervals.continuationSweepMs;
        },
        bootPassOnly: sweepBootPassOnly,
        afterBoot,
        sweep: async ({ boot, isStopping, signal }) => {
          // A follower resumes nothing, since its commits would be refused;
          // checked by lease, not role, because a node taking the lead still
          // reads follower.
          if (
            v3Location !== undefined
              ? !holdsCurrentV3WriterLease(v3Location.path)
              : isFollowing()
          ) {
            return { examined: 0, launched: 0 };
          }
          const result = await sweepContinuations(connectionCtx, {
            // A dead holder's claim is replaced only while the run records
            // are current: after boot they go stale on a synced datastore.
            takeover: !sweepSynced || boot,
            isStopping,
            signal,
          });
          // runs continued here keep a trace of their own, not the sweep's
          if (!isStopping() && pendingInterrupted.size > 0) {
            await runDetached(() =>
              continueInterruptedAtLead("sweep", [
                ...pendingInterrupted.values(),
              ])
            );
          }
          if (!isStopping()) await runDetached(continueParkedAfterBoot);
          if (!isStopping()) await sweepHeldSignalsWhenDue(connectionCtx);
          if (!isStopping()) {
            await sweepSignalStartsWhenDue(
              connectionCtx,
              undefined,
              isStopping,
            );
          }
          return result;
        },
      });
    };
    continuationSweepBootPassOnly = sweepBootPassOnly;
    lateTimedServices.decideSweepStart = decideSweepStart;
    lateTimedServices.buildSweep = buildContinuationSweep;
    lateTimedServices.buildTokenGc = buildServerTokenGc;
    const sweepStart = decideSweepStart(continuationSweepIntervalMs);
    if (sweepStart === "disabled") {
      logger.info(
        "Continuation sweep disabled (continuation sweep interval is 0)",
      );
    } else if (sweepStart === "no_shared_claims") {
      logger.info(
        "Continuation sweep not started: this datastore has no shared control-plane store that can create a record atomically, so instances could not tell which of them resumed a run",
      );
    } else if (sweepStart === "records_not_current") {
      logger.warn(
        "Continuation sweep not started: the boot hydration did not complete, so this instance's run records may be out of date. Runs are still continued when a signal arrives here; restart to enable the sweep",
      );
    } else {
      if (sweepBootPassOnly) {
        logger.info(
          "Continuation sweep runs once, at boot: this datastore cannot be read without replacing this instance's run records, so later passes could resume a run from a copy that is out of date. Runs are still continued when a signal arrives here",
        );
      }
      const service = buildContinuationSweep(false);
      continuationSweepService = service;
      startWhenLeading(() => service.start());
    }

    // a node starting as a follower enters rotation only once its copy holds
    // its leader's head, bounded: restored from the bucket after a takeover, it
    // can trail the members' copies
    const followerFeedAtBoot = serveFollowerFeed;
    if (
      followerFeedAtBoot !== undefined && serveLeadership?.role === "follower"
    ) {
      const effectsReachNow = serveFollowerEffectsReachNow;
      let effectsReached: (() => boolean) | undefined;
      let givesUp: string | undefined;
      await awaitFirstFollowerCatchUp({
        caughtUp: async () => {
          if (effectsReached === undefined) {
            if (await followerFeedAtBoot.caughtUp() !== "caught-up") {
              return false;
            }
            effectsReached = effectsReachNow?.() ?? (() => true);
          }
          return effectsReached();
        },
        ended: () =>
          givesUp !== undefined || shuttingDown ||
          serveLeadership?.role !== "follower",
        stalled: (waitedMs) => {
          const state = followerFeedAtBoot.describeCatchUp();
          logger.warn(
            "This serve node's copy has not caught up with the leader after {seconds}s; /ready stays 503 until it has: {state}",
            { seconds: Math.round(waitedMs / 1000), state },
          );
          if (options.hostedWorkspace === true) {
            givesUp = hostedFollowerGivesUp(
              state,
              connectionCtx.followerGate?.leader()?.address,
            );
          }
        },
      });
      if (
        givesUp !== undefined && !shuttingDown &&
        serveLeadership?.role === "follower"
      ) {
        // set first, so a shutdown that fails still exits with it
        Deno.exitCode = SAFE_RESTART_EXIT_CODE;
        await startShutdown();
        throw new UserError(givesUp, V3_WRITER_BUSY_CODE);
      }
    }
    // before listening, so a serve restarted with a narrower allowlist never
    // answers an existing sign-in with the wider ceiling
    if (!shuttingDown && !isFollowing()) await applyMcpOAuthPolicy();
    if (!shuttingDown) {
      try {
        server ??= listen();
      } catch (error) {
        listenFailure = error;
        await startShutdown();
        throw error;
      }
    }
    admission.open();
    bootTrace.phase("listen");
    bootTrace.end(!shuttingDown);
    if (!shuttingDown) {
      isReady = true;
      logger.info("Startup complete — /ready is now serving 200");
      // joins and checks in in the background; serve never waits on its hub
      federationMember?.service.start();
      hostedRepoReporter?.start();
    }

    runIndexWarmup.start();
    eventLoopLag.start();
    heapPressure.start();

    await server?.finished;
    // a failed shutdown exits the process, so it never returns here
    await shutdownRun.started;

    closeServeCatalog(repoContext.catalogStore, v3Location !== undefined);
  })
  .command("reload", reloadCommand)
  .command("check-config", checkConfigCommand)
  .command("daemon", daemonCommand);

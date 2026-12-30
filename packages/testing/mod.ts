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
 * @swamp-club/swamp-testing — Test utilities for swamp extensions.
 *
 * Provides test factories and conformance suites for all extension types:
 * models, vaults, datastores, reports, webhooks, audit sinks, and event
 * sources.
 *
 * - **Factories** create in-memory fakes for unit testing without infrastructure
 * - **Conformance suites** verify that real implementations satisfy their contracts
 *
 * @module
 */

// --- Models ---

export { createModelTestContext } from "./test_context.ts";

export type {
  CapturedLog,
  ModelTestContextOptions,
  ModelTestContextResult,
  WrittenFile,
  WrittenResource,
} from "./test_context.ts";

export type {
  AsCaller,
  CalledBy,
  CeilingEntry,
  DataHandle,
  DataHandleMetadata,
  DataWriter,
  DefinitionInfo,
  FindResourceQuery,
  FindResourceResult,
  FoundResource,
  GarbageCollectionPolicy,
  InvalidResource,
  IterateResourceOptions,
  Lifetime,
  LogLevel,
  MethodContext,
  MethodExecutionEvent,
  MethodResult,
  OwnerDefinition,
  ReadResourcePathsOptions,
  ReportedIssue,
  ResourceWriteOverrides,
} from "./types.ts";

// --- Model authoring (escape hatch for strict-mode extensions) ---
//
// These types let extension authors resolve TS7006 (implicit any on
// execute parameters) when a test file imports the sibling model source
// under strict mode. See the `swamp-extension-model` skill's
// `references/typing.md` for the full rationale and worked example.

export { defineBehavior, defineModel } from "./model_definition_types.ts";

export type {
  CheckDefinition,
  CheckResult,
  FileOutputSpec,
  MethodDefinition,
  ModelDefinition,
  ResourceOutputSpec,
  VersionUpgrade,
} from "./model_definition_types.ts";

// --- Vaults ---

export { createVaultTestContext } from "./vault_test_context.ts";

export type {
  VaultExistenceTestContextResult,
  VaultOperation,
  VaultTestContextOptions,
  VaultTestContextResult,
} from "./vault_test_context.ts";

export {
  isSecretNotFoundError,
  SECRET_NOT_FOUND_CODE,
  SecretNotFoundError,
  VaultAnnotation,
  type VaultAnnotationData,
  type VaultAnnotationProvider,
  type VaultExistenceProvider,
  type VaultProvider,
  type VaultPutOptions,
} from "./vault_types.ts";

export {
  assertVaultAnnotationConformance,
  assertVaultAnnotationExportConformance,
  assertVaultConformance,
  assertVaultExistenceConformance,
  assertVaultExistenceExportConformance,
  assertVaultExportConformance,
} from "./vault_conformance.ts";

export type {
  VaultAnnotationConformanceOptions,
  VaultAnnotationExport,
  VaultAnnotationExportConformanceOptions,
  VaultConformanceOptions,
  VaultExistenceConformanceOptions,
  VaultExistenceExport,
  VaultExistenceExportConformanceOptions,
  VaultExport,
  VaultExportConformanceOptions,
} from "./vault_conformance.ts";

// --- Webhooks ---

export type {
  WebhookHandler,
  WebhookPayload,
  WebhookResponse,
} from "./webhook_types.ts";

export { assertWebhookExportConformance } from "./webhook_conformance.ts";

export type {
  WebhookExport,
  WebhookExportConformanceOptions,
  WebhookRequestFixture,
} from "./webhook_conformance.ts";

// --- Audit sinks ---

export type {
  AuditSinkContext,
  AuditSinkEvent,
  AuditSinkEventDecision,
  AuditSinkWriter,
} from "./audit_sink_types.ts";

export {
  assertAuditSinkExportConformance,
  createTestAuditEvent,
} from "./audit_sink_conformance.ts";

export type {
  AuditSinkExport,
  AuditSinkExportConformanceOptions,
} from "./audit_sink_conformance.ts";

// --- Event sources ---

export type {
  EventSource,
  EventSourceRunContext,
  SourceEvent,
  StopSourceError,
} from "./event_source_types.ts";

export { assertEventSourceExportConformance } from "./event_source_conformance.ts";

export type {
  EventSourceExport,
  EventSourceExportConformanceOptions,
} from "./event_source_conformance.ts";

export { createFakeEventUpstream } from "./fake_event_upstream.ts";

export type {
  EventUpstream,
  FakeEventUpstream,
  FakeUpstreamMessage,
} from "./fake_event_upstream.ts";

// --- Datastores ---

export { createDatastoreTestContext } from "./datastore_test_context.ts";

export type {
  DatastoreTestContextOptions,
  DatastoreTestContextResult,
  LockOperation,
  SyncOperation,
} from "./datastore_test_context.ts";

export type {
  ControlPlaneCandidate,
  ControlPlaneEntry,
  ControlPlaneReadOptions,
  ControlPlaneSnapshot,
  ControlPlaneSnapshotOptions,
  ControlPlaneStore,
  DatastoreControlPlaneStore,
  DatastoreHealthResult,
  DatastoreProvider,
  DatastoreStorage,
  DatastoreSyncOptions,
  DatastoreSyncService,
  DatastoreVerifier,
  DatastoreWriteErrorShape,
  DistributedLock,
  LocalFileRecord,
  LocalSyncState,
  LockInfo,
  LockOptions,
  MigrationLocator,
  RemoteIndexEntry,
  RemoteIndexOptions,
  RemoteIndexSnapshot,
  RemoteObjectState,
  RemoteUnindexedObject,
  RepairUnpushedFilesOptions,
  ReplicaPathStore,
  StorageCapabilities,
  StoredChunk,
  SyncCapabilities,
  SyncContext,
  UnpushedFilesSummary,
  V3ReplicaTarget,
  WritableDatastoreControlPlaneStore,
} from "./datastore_types.ts";

export {
  assertDatastoreExportConformance,
  assertLockConformance,
  assertLockRetainConformance,
  assertLockTimeoutConformance,
  assertSyncServiceConformance,
  assertSyncServiceRoundTripConformance,
  assertVerifierConformance,
} from "./datastore_conformance.ts";

export type {
  DatastoreExport,
  DatastoreExportConformanceOptions,
  SyncServiceConformanceOptions,
  SyncServiceRoundTripFactory,
  SyncServiceRoundTripFixture,
  SyncServiceRoundTripInstance,
  SyncServiceRoundTripOptions,
  SyncServiceRoundTripResult,
} from "./datastore_conformance.ts";

export {
  assertControlPlaneStoreConformance,
  assertDatastoreControlPlaneStoreConformance,
  assertWritableDatastoreControlPlaneStoreConformance,
  createInMemoryControlPlaneStore,
} from "./control_plane_conformance.ts";

export type {
  ControlPlaneStoreConformanceOptions,
  DatastoreControlPlaneStoreConformanceOptions,
  NamespacedSyncFixture,
  WritableDatastoreControlPlaneStoreConformanceOptions,
  WritableDatastoreControlPlaneStoreConformanceResult,
} from "./control_plane_conformance.ts";

export { assertStorageConformance } from "./storage_conformance.ts";

export type { StorageConformanceOptions } from "./storage_conformance.ts";

export {
  assertReplicaTargetConformance,
  replicaTargetProblem,
} from "./replica_target_conformance.ts";

export type { ReplicaTargetConformanceOptions } from "./replica_target_conformance.ts";

export {
  assertReplicaPathConformance,
  replicaPathFenceProblem,
} from "./replica_path_conformance.ts";

export type { ReplicaPathConformanceOptions } from "./replica_path_conformance.ts";

export {
  createInMemoryRemote,
  EXTENSION_2026_10_01_SEMANTICS,
  EXTENSION_2026_10_20_SEMANTICS,
  EXTENSION_SEMANTICS,
  InMemoryRateLimitError,
  LEGACY_EXTENSION_SEMANTICS,
} from "./in_memory_remote.ts";

export type {
  ConnectOptions,
  FailNextOptions,
  InMemoryControlPlaneRead,
  InMemoryMutationRateLimit,
  InMemoryMutationRecord,
  InMemoryPushManifest,
  InMemoryRemote,
  InMemoryRemoteFailure,
  InMemoryRemoteOpRecord,
  InMemoryRemoteOptions,
  InMemoryRemoteSemantics,
  InMemorySyncService,
} from "./in_memory_remote.ts";

export { createRecordingSyncService } from "./recording_sync_service.ts";

export type {
  RecordedSyncEvent,
  RecordingSyncService,
} from "./recording_sync_service.ts";

// --- Reports ---

export { createReportTestContext } from "./report_test_context.ts";

export type {
  CapturedReportLog,
  MethodReportTestContextOptions,
  ModelReportTestContextOptions,
  ReportTestContextOptions,
  ReportTestContextResult,
  StoredDataArtifact,
  WorkflowReportTestContextOptions,
} from "./report_test_context.ts";

export type {
  MethodReportContext,
  ModelReportContext,
  ReportContext,
  ReportResult,
  ReportScope,
  TestData,
  TestDataRepository,
  TestDefinition,
  TestDefinitionRepository,
  WorkflowReportContext,
} from "./report_types.ts";

// --- Mocking ---

export { withMockedFetch } from "./mock_fetch.ts";

export type {
  CapturedFetchCall,
  FetchHandler,
  MockFetchResult,
} from "./mock_fetch.ts";

export { withMockedCommand } from "./mock_command.ts";

export type {
  CapturedCommandCall,
  CommandHandler,
  CommandOutput,
  MockCommandResult,
} from "./mock_command.ts";

// --- Timing ---

export { waitFor } from "./wait_for.ts";

export type { WaitForOptions } from "./wait_for.ts";

export {
  type AppBridgeConformanceHarness,
  appBridgeConformanceSuite,
  type AppBridgeGrant,
  type AppBridgePort,
} from "./app_bridge_conformance.ts";

export { assertV3HostingConformance } from "./v3_hosting_conformance.ts";
export type {
  V3HostingBranch,
  V3HostingConformanceOptions,
  V3HostingConformanceResult,
} from "./v3_hosting_conformance.ts";

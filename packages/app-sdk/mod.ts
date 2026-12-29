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

export { SwampClient } from "../client/client.ts";
export { SwampClientError } from "../client/stream.ts";
// every request, reply and event type, so an app never reaches into the copy
export type * from "../client/protocol.ts";
export type {
  DataChangesPage,
  RunAttachNotice,
  RunFollowEvent,
  StreamOptions,
  SwampTransport,
} from "../client/client.ts";
export {
  IDLE_RUN,
  type RunAction,
  runClock,
  type RunJobState,
  type RunLogEntry,
  runReducer,
  type RunState,
  type RunStatus,
  type RunStepState,
  type RunStreamEvent,
  stepKey,
} from "./run_state.ts";
export {
  type DataChangesMode,
  type FollowDataChanges,
  followDataChanges,
} from "./data_changes.ts";
export {
  IDLE_METHOD_RUN,
  type MethodRunAction,
  methodRunReducer,
  type MethodRunState,
} from "./method_run_state.ts";
export {
  APP_READY_MESSAGE,
  type AppInfo,
  type AppMessage,
  type AppTheme,
  AUDIO_MAX_BYTES,
  AUDIO_MAX_SECONDS,
  AUDIO_RECORD_FEATURE,
  type AudioRecordEnd,
  type AudioRecordResult,
  type AudioRecordStart,
  type AudioRecordState,
  type AudioRecordStatus,
  BRIDGE_VERSION,
  type BridgeFeature,
  type BridgeFrame,
  type BridgePort,
  CLIPBOARD_MAX_CHARS,
  CLIPBOARD_WRITE_FEATURE,
  type ClipboardWrite,
  type ClipboardWriteOutcome,
  type ClipboardWriteResult,
  DOWNLOAD_FEATURE,
  DOWNLOAD_MAX_BYTES,
  type DownloadOutcome,
  type DownloadRequest,
  type DownloadResult,
  type HostMessage,
  isAppMessage,
  type NavigateMessage,
  NAVIGATION_GUARD_FEATURE,
  type UnsavedMessage,
} from "./bridge.ts";
export {
  type AudioChannel,
  AudioRecorder,
  AudioRecordError,
  type AudioRecording,
  type AudioRecordOptions,
  base64ToBlob,
  blobToBase64,
  recordAudio,
  type RecordedAudio,
} from "./audio.ts";
export {
  CLIPBOARD_CAPABILITY,
  type ClipboardChannel,
  type ClipboardDecision,
  ClipboardWriteError,
  copyText,
  decideClipboardWrite,
} from "./clipboard.ts";
export {
  decideDownload,
  type DownloadChannel,
  type DownloadDecision,
  type DownloadFile,
  DOWNLOADS_CAPABILITY,
  safeDownloadName,
  type SaveFile,
  saveFile,
  SaveFileError,
} from "./download.ts";
export {
  type BridgeListeners,
  type BridgeSession,
  BridgeTransport,
} from "./bridge_transport.ts";
export {
  APP_DEVICE_CAPABILITIES,
  APP_READ_CAPABILITIES,
  type AppCapability,
  type AppDeviceCapability,
  type AppGrant,
  type AppMethodGrant,
  type AppReadCapability,
  CANCEL_REQUEST,
  CAPABILITY_REQUESTS,
  decideAppRequest,
  exposedRequestTypes,
  GATED_APP_READ_CAPABILITIES,
  type GatedAppReadCapability,
  holdsExpression,
  isAppCapability,
  isAppDeviceCapability,
  METHOD_REQUEST,
  methodRunTypes,
  RUN_REQUEST,
} from "./capabilities.ts";
export {
  type AppConnector,
  connectApp,
  type ConnectedApp,
  createAppConnector,
} from "./connect.ts";
export {
  appLink,
  appLinkHref,
  type AppLinkProps,
  type AppLinkSource,
  type ClickLike,
  isPlainLeftClick,
} from "./links.ts";
export {
  createMockHost,
  type MockAudio,
  type MockClipboard,
  type MockDownload,
  type MockDownloads,
  type MockFiles,
  type MockHostOptions,
  type MockStreamEvent,
} from "./mock_host.ts";
export {
  checkRepoPath,
  excludedReason,
  FILE_LIST_MAX_ENTRIES,
  FILE_LIST_MAX_VISITED,
  FILE_LIST_REQUEST,
  FILE_READ_MAX_BYTES,
  FILE_READ_REQUEST,
  FILE_READS_IN_FLIGHT,
  FILES_CAPABILITY,
  FILES_MAX_PATTERNS,
  matchesAnyPattern,
  matchesPattern,
  patternProblem,
  type RepoPathCheck,
} from "./repo_files.ts";
export {
  listRepoFiles,
  readRepoFile,
  type ReadRepoFileOptions,
  type RepoBytesFile,
  type RepoFile,
  type RepoFileUnchanged,
  type RepoTextFile,
  toRepoFile,
} from "./repo_files_client.ts";

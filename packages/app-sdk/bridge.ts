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

/** Bumped when a change would break an app built against an older SDK. */
export const BRIDGE_VERSION = 1;

/** The message an app's window posts to its parent, asking for a port. */
export const APP_READY_MESSAGE = "swamp-app-ready";

/** A serve frame as it crosses the bridge. */
export interface BridgeFrame {
  readonly type: string;
  readonly id: string;
  readonly payload?: unknown;
  readonly event?: unknown;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

export interface AppTheme {
  readonly mode: "light" | "dark";
  /** Dashboard token names, without the leading `--`, to CSS values. */
  readonly tokens: Readonly<Record<string, string>>;
}

export interface AppInfo {
  readonly name: string;
  readonly title: string;
  readonly capabilities: readonly string[];
  readonly run: readonly string[];
  readonly methods: readonly {
    /** Absent: every behavior of `type` (from platform 1.10). */
    readonly behavior?: string;
    readonly type: string;
    readonly methods: readonly string[];
  }[];
  /** The `files:` patterns; absent from hosts older than platform 1.8. */
  readonly files?: readonly string[];
  /** True on the local dashboard, where runs are refused. */
  readonly local: boolean;
}

export type HostMessage =
  | {
    readonly kind: "init";
    readonly bridge: number;
    readonly app: AppInfo;
    readonly theme: AppTheme;
    readonly connected: boolean;
    readonly path: string;
    /** The app's root page on the dashboard, absolute; absent from hosts older than platform 1.11. */
    readonly pageUrl?: string;
    /** What this host offers beyond serve frames; absent on older hosts. */
    readonly features?: readonly BridgeFeature[];
  }
  | { readonly kind: "frame"; readonly frame: BridgeFrame }
  | { readonly kind: "theme"; readonly theme: AppTheme }
  | { readonly kind: "connection"; readonly connected: boolean }
  | { readonly kind: "health"; readonly snapshot: unknown }
  | { readonly kind: "visibility"; readonly visible: boolean }
  | { readonly kind: "path"; readonly path: string }
  | AudioRecordState
  | AudioRecordResult
  | ClipboardWriteResult
  | DownloadResult;

export type AppMessage =
  | { readonly kind: "frame"; readonly frame: BridgeFrame }
  | { readonly kind: "health-subscribe" }
  | { readonly kind: "health-unsubscribe" }
  | NavigateMessage
  | UnsavedMessage
  | AudioRecordStart
  | { readonly kind: "audio-record-stop"; readonly id: string }
  | ClipboardWrite
  | DownloadRequest;

/** A move inside the app; `replace` overwrites the current history entry instead of adding one. */
export interface NavigateMessage {
  readonly kind: "navigate";
  readonly path: string;
  readonly replace?: boolean;
}

/** Whether the app holds changes a move away would lose. */
export interface UnsavedMessage {
  readonly kind: "unsaved";
  readonly unsaved: boolean;
}

/** The host asks before a move would leave an app's unsaved changes. */
export const NAVIGATION_GUARD_FEATURE = "navigation-guard";

/** The host records from the microphone for an app granted `microphone`. */
export const AUDIO_RECORD_FEATURE = "audio-record";

/** The host writes text to the clipboard for an app granted `clipboard:write`. */
export const CLIPBOARD_WRITE_FEATURE = "clipboard-write";

/** The host starts downloads for an app granted `downloads:write`. */
export const DOWNLOAD_FEATURE = "download";

export type BridgeFeature =
  | typeof AUDIO_RECORD_FEATURE
  | typeof CLIPBOARD_WRITE_FEATURE
  | typeof DOWNLOAD_FEATURE
  | typeof NAVIGATION_GUARD_FEATURE;

/** The most text one copy may carry, in UTF-16 code units. */
export const CLIPBOARD_MAX_CHARS = 1024 * 1024;

export interface ClipboardWrite {
  readonly kind: "clipboard-write";
  readonly id: string;
  readonly text: string;
}

/** `no_action` means no click or key press in the app came just before the copy. */
export type ClipboardWriteOutcome =
  | "copied"
  | "denied"
  | "no_action"
  | "too_large"
  | "unsupported"
  | "failed";

export interface ClipboardWriteResult {
  readonly kind: "clipboard-write-result";
  readonly id: string;
  readonly outcome: ClipboardWriteOutcome;
  readonly reason?: string;
}

/** The largest file one download may carry. */
export const DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024;

export interface DownloadRequest {
  readonly kind: "download";
  readonly id: string;
  readonly name: string;
  readonly bytes: ArrayBuffer;
}

/** `started` means the browser was handed the file; it never says whether the person kept it. */
export type DownloadOutcome =
  | "started"
  | "denied"
  | "no_action"
  | "too_large"
  | "refused_name"
  | "unsupported"
  | "failed";

export interface DownloadResult {
  readonly kind: "download-result";
  readonly id: string;
  readonly outcome: DownloadOutcome;
  readonly reason?: string;
}

/** The host's ceilings on one recording; an app may ask for less time, never more. */
export const AUDIO_MAX_SECONDS = 300;
export const AUDIO_MAX_BYTES = 4 * 1024 * 1024;

const MAX_ID_LENGTH = 128;
const MAX_MIME_TYPE_LENGTH = 100;

export interface AudioRecordStart {
  readonly kind: "audio-record-start";
  readonly id: string;
  /** Clamped to `AUDIO_MAX_SECONDS`. */
  readonly maxSeconds?: number;
  /** Used only if the browser can record it. */
  readonly mimeType?: string;
}

export type AudioRecordStatus =
  | "requesting"
  | "recording"
  | "denied"
  | "unsupported"
  | "error";

export interface AudioRecordState {
  readonly kind: "audio-record-state";
  readonly id: string;
  readonly status: AudioRecordStatus;
  /** 0 to 1, while recording. */
  readonly level?: number;
  readonly reason?: string;
}

/** Why a recording ended. */
export type AudioRecordEnd =
  | "stopped"
  | "time_limit"
  | "byte_limit"
  | "hidden"
  | "closed";

export interface AudioRecordResult {
  readonly kind: "audio-record-result";
  readonly id: string;
  /** Transferred, not copied. */
  readonly audio: ArrayBuffer;
  readonly mimeType: string;
  readonly durationMs: number;
  readonly ended: AudioRecordEnd;
}

/** The part of a `MessagePort` the bridge uses, so tests can fake one. */
export interface BridgePort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

/** A path inside the app; anything else could leave its route. */
export function isAppPath(path: string): boolean {
  if (path.length > 2000) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  return /^\/[^\\]*$/.test(decoded) && !decoded.startsWith("//") &&
    !decoded.split("/").some((segment) => segment === "." || segment === "..");
}

export function isAppMessage(value: unknown): value is AppMessage {
  if (value === null || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "health-subscribe" || kind === "health-unsubscribe") return true;
  if (kind === "navigate") {
    const { path, replace } = value as { path?: unknown; replace?: unknown };
    return typeof path === "string" &&
      (replace === undefined || typeof replace === "boolean");
  }
  if (kind === "unsaved") {
    return typeof (value as { unsaved?: unknown }).unsaved === "boolean";
  }
  if (kind === "clipboard-write") {
    // length is the broker's call, so an oversized copy is answered, not dropped
    const { id, text } = value as { id?: unknown; text?: unknown };
    return isMessageId(id) && typeof text === "string";
  }
  if (kind === "download") {
    // size and name are the broker's call, so a refusal is answered, not dropped
    const { id, name, bytes } = value as {
      id?: unknown;
      name?: unknown;
      bytes?: unknown;
    };
    return isMessageId(id) && typeof name === "string" &&
      bytes instanceof ArrayBuffer;
  }
  if (kind === "audio-record-stop") {
    return isMessageId((value as { id?: unknown }).id);
  }
  if (kind === "audio-record-start") {
    const { id, maxSeconds, mimeType } = value as {
      id?: unknown;
      maxSeconds?: unknown;
      mimeType?: unknown;
    };
    return isMessageId(id) &&
      (maxSeconds === undefined ||
        (typeof maxSeconds === "number" && Number.isFinite(maxSeconds) &&
          maxSeconds > 0)) &&
      (mimeType === undefined ||
        (typeof mimeType === "string" &&
          mimeType.length <= MAX_MIME_TYPE_LENGTH));
  }
  if (kind !== "frame") return false;
  const frame = (value as { frame?: unknown }).frame;
  if (frame === null || typeof frame !== "object") return false;
  const { type, id } = frame as { type?: unknown; id?: unknown };
  return typeof type === "string" && isMessageId(id);
}

function isMessageId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH;
}

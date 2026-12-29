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

import type {
  AppInfo,
  AppTheme,
  BridgeFrame,
  BridgePort,
  HostMessage,
} from "./bridge.ts";
import {
  AUDIO_RECORD_FEATURE,
  BRIDGE_VERSION,
  type BridgeFeature,
  CLIPBOARD_WRITE_FEATURE,
  DOWNLOAD_FEATURE,
  isAppMessage,
  isAppPath,
  NAVIGATION_GUARD_FEATURE,
} from "./bridge.ts";
import { decideClipboardWrite } from "./clipboard.ts";
import { decideDownload, type DownloadFile } from "./download.ts";
import {
  CANCEL_REQUEST,
  decideAppRequest,
  healthForGrant,
} from "./capabilities.ts";
import {
  checkRepoPath,
  decideFileRequest,
  excludedReason,
  FILE_LIST_MAX_ENTRIES,
  FILE_LIST_REQUEST,
  FILE_READ_MAX_BYTES,
  FILE_READ_REQUEST,
  matchesAnyPattern,
} from "./repo_files.ts";

/** Repository files by path, as text or bytes, for an app with `files:read`. */
export type MockFiles = Readonly<Record<string, string | Uint8Array>>;

interface MockFileError {
  readonly code: string;
  readonly message: string;
}

async function hexDigest(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice());
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Serve's answer to an allowed file request, played from `files`. */
async function answerFile(
  files: MockFiles,
  type: string,
  payload: Record<string, unknown>,
): Promise<{ payload: unknown } | { error: MockFileError }> {
  if (type === FILE_LIST_REQUEST) {
    const patterns = payload.patterns as string[];
    const matched = Object.keys(files)
      .filter((path) =>
        checkRepoPath(path).ok && excludedReason(path) === null &&
        matchesAnyPattern(path, patterns)
      )
      .sort();
    const listed = matched.slice(0, FILE_LIST_MAX_ENTRIES).map((path) => {
      const content = files[path];
      const size = typeof content === "string"
        ? new TextEncoder().encode(content).length
        : content.length;
      return { path, size, mtime: null };
    });
    return {
      payload: {
        data: { files: listed, truncated: matched.length > listed.length },
      },
    };
  }
  const path = payload.path as string;
  if (!Object.hasOwn(files, path)) {
    return {
      error: { code: "file_not_found", message: `${path} does not exist.` },
    };
  }
  const content = files[path];
  const bytes = typeof content === "string"
    ? new TextEncoder().encode(content)
    : content;
  if (bytes.length > FILE_READ_MAX_BYTES) {
    return {
      error: {
        code: "file_too_large",
        message:
          `${path} is ${bytes.length} bytes; a read is capped at ${FILE_READ_MAX_BYTES} bytes.`,
      },
    };
  }
  const encoding = payload.encoding === "bytes" ? "bytes" : "text";
  const digest = await hexDigest(bytes);
  const facts = { path, size: bytes.length, mtime: null, digest, encoding };
  if (payload.ifDigest === digest) {
    return { payload: { data: { ...facts, unchanged: true } } };
  }
  if (encoding === "bytes") {
    return {
      payload: {
        data: { ...facts, unchanged: false, content: toBase64(bytes) },
      },
    };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { payload: { data: { ...facts, unchanged: false, content: text } } };
  } catch {
    return {
      error: {
        code: "file_not_text",
        message: `${path} is not UTF-8 text; read it with encoding: "bytes".`,
      },
    };
  }
}

/** What the mock host's microphone does when an app with `microphone` records. */
export interface MockAudio {
  /** The bytes a stopped recording returns; three bytes by default. */
  readonly bytes?: Uint8Array;
  readonly mimeType?: string;
  readonly durationMs?: number;
  /** Fails every recording this way instead. */
  readonly outcome?: "denied" | "unsupported" | "error";
}

/** What the mock host's clipboard does when an app copies. */
export interface MockClipboard {
  /** Whether a person's click or key press came just before each copy; true by default. */
  readonly personAction?: boolean;
  /** Fails every allowed copy this way, as a browser that refuses the write. */
  readonly outcome?: "failed";
}

/** What the mock host does when an app saves a file. */
export interface MockDownloads {
  /** Whether a person's click or key press came just before each download; true by default. */
  readonly personAction?: boolean;
  /** Fails every allowed download this way. */
  readonly outcome?: "failed";
}

/** A download the mock host started, under the name the dashboard would use. */
export interface MockDownload extends DownloadFile {
  readonly bytes: ArrayBuffer;
}

export interface MockHostOptions {
  readonly app?: Partial<AppInfo>;
  /** Offers recording, as a dashboard does; leave unset to play an older host. */
  readonly audio?: MockAudio;
  /** Offers copying, as a dashboard does; leave unset to play an older host. */
  readonly clipboard?: MockClipboard;
  /** Offers downloads, as a dashboard does; leave unset to play an older host. */
  readonly downloads?: MockDownloads;
  readonly theme?: AppTheme;
  /** The app's path at start; `/` by default. */
  readonly path?: string;
  /** The app's root page on the dashboard; leave unset to play a host older than platform 1.11. */
  readonly pageUrl?: string;
  /**
   * False plays a dashboard whose socket to swamp has not opened yet: requests
   * wait until `setConnected(true)`. Unlike the dashboard, they never time out.
   */
  readonly connected?: boolean;
  /** Answers file.read and file.list with serve's rules, for an app given `files:read` and `files:`. */
  readonly files?: MockFiles;
  /** Replies by request type: a payload, or a function of the request. */
  readonly responses?: Readonly<
    Record<string, unknown | ((payload: unknown) => unknown)>
  >;
  readonly health?: unknown;
  /** Events per request type, each then `done`; `data.subscribe` events are pages and the stream stays open. */
  readonly streams?: Readonly<
    Record<
      string,
      | readonly MockStreamEvent[]
      | ((
        payload: unknown,
      ) => readonly MockStreamEvent[] | AsyncIterable<MockStreamEvent>)
    >
  >;
}

/** One event a mocked stream plays, as serve would send it. */
export interface MockStreamEvent {
  readonly kind: string;
  readonly [field: string]: unknown;
}

const DEFAULT_THEME: AppTheme = { mode: "light", tokens: {} };

/** Holds messages until a handler is set, as a real `MessagePort` does. */
class MockPort implements BridgePort {
  peer: MockPort | null = null;
  private handler: BridgePort["onmessage"] = null;
  private waiting: unknown[] = [];

  get onmessage(): BridgePort["onmessage"] {
    return this.handler;
  }

  set onmessage(handler: BridgePort["onmessage"]) {
    this.handler = handler;
    for (const message of this.waiting.splice(0)) this.deliver(message);
  }

  postMessage(message: unknown): void {
    this.peer?.deliver(message);
  }

  close(): void {}

  private deliver(message: unknown): void {
    if (this.handler === null) {
      this.waiting.push(message);
      return;
    }
    const handler = this.handler;
    queueMicrotask(() => handler({ data: message }));
  }
}

function pair(): [BridgePort, BridgePort] {
  const a = new MockPort();
  const b = new MockPort();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

export interface MockMove {
  readonly path: string;
  readonly replace: boolean;
}

/** Applies the broker's capability rules; one conformance suite holds both to them. */
export function createMockHost(options: MockHostOptions = {}): {
  readonly port: BridgePort;
  sendTheme(theme: AppTheme): void;
  sendHealth(snapshot: unknown): void;
  /** Opens or drops the socket: opening answers what waited, dropping ends open streams. */
  setConnected(connected: boolean): void;
  /** Each text the mock host copied, oldest first. */
  readonly copied: readonly string[];
  /** Each download the mock host started, oldest first. */
  readonly downloads: readonly MockDownload[];
  /** Each path the app moved to and the broker would accept, oldest first. */
  readonly navigations: readonly string[];
  /** Each accepted move with whether it replaced the history entry, oldest first. */
  readonly moves: readonly MockMove[];
  /** Whether the app last reported unsaved changes. */
  readonly unsaved: boolean;
  /** Moves the app as the host does on Back or Forward. */
  setPath(path: string): void;
} {
  const [appPort, hostPort] = pair();
  const app: AppInfo = {
    name: "@mock/app",
    title: "Mock",
    capabilities: [],
    run: [],
    methods: [],
    files: [],
    local: false,
    ...options.app,
  };
  const post = (message: HostMessage) => hostPort.postMessage(message);
  const reply = (frame: BridgeFrame) => post({ kind: "frame", frame });
  const stopped = new Set<string>();
  const streaming = new Set<string>();
  let connected = options.connected ?? true;
  /** In the order sent, as the dashboard sends them when its socket opens. */
  const held: BridgeFrame[] = [];

  const play = async (
    type: string,
    id: string,
    payload: unknown,
    source: NonNullable<MockHostOptions["streams"]>[string],
  ) => {
    const events = typeof source === "function" ? source(payload) : source;
    if (type === "run.attach") {
      const runId = (payload as { runId?: string } | undefined)?.runId ?? "";
      reply({
        type: "run.attached",
        id,
        payload: {
          runId,
          kind: "workflow-run",
          startedAt: new Date(0).toISOString(),
        },
      });
    }
    if (type === "data.subscribe") {
      for await (const { kind: _kind, ...page } of events) {
        if (stopped.has(id)) return;
        reply({ type, id, payload: { ...page, done: false } });
      }
      return;
    }
    for await (const event of events) {
      if (stopped.has(id)) return;
      reply({ type: "event", id, event });
    }
    if (!stopped.has(id)) reply({ type: "done", id });
  };

  const recording = new Set<string>();
  const finishing = new Set<string>();
  const copied: string[] = [];
  const downloads: MockDownload[] = [];
  const navigations: string[] = [];
  const moves: MockMove[] = [];
  let currentPath = options.path ?? "/";
  let unsaved = false;
  hostPort.onmessage = (event) => {
    const message = event.data;
    if (!isAppMessage(message)) return;
    if (message.kind === "navigate") {
      if (!isAppPath(message.path)) {
        post({ kind: "path", path: currentPath });
        return;
      }
      currentPath = message.path;
      navigations.push(message.path);
      moves.push({ path: message.path, replace: message.replace === true });
      return;
    }
    if (message.kind === "unsaved") {
      unsaved = message.unsaved;
      return;
    }
    if (message.kind === "clipboard-write") {
      const clipboard = options.clipboard;
      if (clipboard === undefined) return;
      const { id } = message;
      const decision = decideClipboardWrite(
        app,
        message.text,
        clipboard.personAction ?? true,
      );
      if (!decision.allowed) {
        post({
          kind: "clipboard-write-result",
          id,
          outcome: decision.outcome,
          reason: decision.reason,
        });
        return;
      }
      if (clipboard.outcome !== undefined) {
        post({
          kind: "clipboard-write-result",
          id,
          outcome: clipboard.outcome,
          reason: `Mock copy ${clipboard.outcome}.`,
        });
        return;
      }
      copied.push(message.text);
      post({ kind: "clipboard-write-result", id, outcome: "copied" });
      return;
    }
    if (message.kind === "download") {
      const offered = options.downloads;
      if (offered === undefined) return;
      const { id } = message;
      const decision = decideDownload(
        app,
        message,
        offered.personAction ?? true,
      );
      if (!decision.allowed) {
        post({
          kind: "download-result",
          id,
          outcome: decision.outcome,
          reason: decision.reason,
        });
        return;
      }
      if (offered.outcome !== undefined) {
        post({
          kind: "download-result",
          id,
          outcome: offered.outcome,
          reason: `Mock download ${offered.outcome}.`,
        });
        return;
      }
      downloads.push({ ...decision.file, bytes: message.bytes });
      post({ kind: "download-result", id, outcome: "started" });
      return;
    }
    if (message.kind === "audio-record-start") {
      const audio = options.audio;
      if (audio === undefined) return;
      const { id } = message;
      if (!app.capabilities.includes("microphone")) {
        post({
          kind: "audio-record-state",
          id,
          status: "denied",
          reason: "This app was not approved to use the microphone.",
        });
        return;
      }
      if (recording.size > 0) {
        post({
          kind: "audio-record-state",
          id,
          status: "error",
          reason: "This app is already recording.",
        });
        return;
      }
      post({ kind: "audio-record-state", id, status: "requesting" });
      if (audio.outcome !== undefined) {
        post({
          kind: "audio-record-state",
          id,
          status: audio.outcome,
          reason: `Mock recording ${audio.outcome}.`,
        });
        return;
      }
      recording.add(id);
      post({ kind: "audio-record-state", id, status: "recording" });
      return;
    }
    if (message.kind === "audio-record-stop") {
      const audio = options.audio;
      const { id } = message;
      if (audio === undefined || !recording.has(id) || finishing.has(id)) {
        return;
      }
      // as the dashboard does, a stopped recording stays active until its bytes are ready
      finishing.add(id);
      queueMicrotask(() => {
        recording.delete(id);
        finishing.delete(id);
        post({
          kind: "audio-record-result",
          id,
          audio: (audio.bytes ?? new Uint8Array([1, 2, 3])).slice().buffer,
          mimeType: audio.mimeType ?? "audio/webm;codecs=opus",
          durationMs: audio.durationMs ?? 1000,
          ended: "stopped",
        });
      });
      return;
    }
    if (message.kind === "health-subscribe") {
      if (app.capabilities.includes("health:read")) {
        post({
          kind: "health",
          snapshot: healthForGrant(app, options.health ?? {}),
        });
      }
      return;
    }
    if (message.kind !== "frame") return;
    const { type, id, payload } = message.frame;
    if (type === CANCEL_REQUEST) {
      stopped.add(id);
      const waiting = held.findIndex((frame) => frame.id === id);
      if (waiting !== -1) held.splice(waiting, 1);
      return;
    }
    const decision = decideAppRequest(app, type, payload);
    if (!decision.allowed) {
      reply({
        type: "error",
        id,
        error: { code: "app_capability_denied", message: decision.reason },
      });
      return;
    }
    if (!connected) {
      held.push(message.frame);
      return;
    }
    answer(message.frame);
  };

  const answer = ({ type, id, payload }: BridgeFrame) => {
    const files = options.files;
    if (
      files !== undefined &&
      (type === FILE_READ_REQUEST || type === FILE_LIST_REQUEST)
    ) {
      // the payload serve gets is the one the broker rewrites to
      const sent = decideFileRequest(app.files ?? [], type, payload);
      // decideAppRequest above already refused anything this would
      if (!sent.allowed) return;
      void answerFile(files, type, sent.payload).then(
        (answer) =>
          "error" in answer
            ? reply({ type: "error", id, error: answer.error })
            : reply({ type, id, payload: answer.payload }),
        (error: unknown) =>
          reply({
            type: "error",
            id,
            error: {
              code: "mock_file_failed",
              message: error instanceof Error ? error.message : String(error),
            },
          }),
      );
      return;
    }
    const stream = options.streams?.[type];
    if (stream !== undefined) {
      streaming.add(id);
      void play(type, id, payload, stream).catch((error: unknown) =>
        reply({
          type: "error",
          id,
          error: {
            code: "mock_stream_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        })
      ).finally(() => streaming.delete(id));
      return;
    }
    const response = options.responses?.[type];
    if (response === undefined) {
      reply({
        type: "error",
        id,
        error: { code: "not_found", message: `No mock reply for ${type}` },
      });
      return;
    }
    const value = typeof response === "function"
      ? (response as (payload: unknown) => unknown)(payload)
      : response;
    reply({ type, id, payload: value });
  };

  const setConnected = (next: boolean) => {
    if (next === connected) return;
    connected = next;
    if (next) {
      for (const frame of held.splice(0)) answer(frame);
    } else {
      for (const id of streaming) {
        if (stopped.has(id)) continue;
        stopped.add(id);
        reply({
          type: "error",
          id,
          error: { code: "disconnected", message: "WebSocket closed" },
        });
      }
    }
    post({ kind: "connection", connected: next });
  };

  post({
    kind: "init",
    bridge: BRIDGE_VERSION,
    app,
    theme: options.theme ?? DEFAULT_THEME,
    connected,
    path: options.path ?? "/",
    ...(options.pageUrl === undefined ? {} : { pageUrl: options.pageUrl }),
    features: [
      ...(options.audio === undefined ? [] : [AUDIO_RECORD_FEATURE] as const),
      ...(options.clipboard === undefined
        ? []
        : [CLIPBOARD_WRITE_FEATURE] as const),
      ...(options.downloads === undefined ? [] : [DOWNLOAD_FEATURE] as const),
      NAVIGATION_GUARD_FEATURE,
    ] satisfies BridgeFeature[],
  });

  return {
    port: appPort,
    sendTheme: (theme) => post({ kind: "theme", theme }),
    sendHealth: (snapshot) =>
      post({ kind: "health", snapshot: healthForGrant(app, snapshot) }),
    setConnected,
    copied,
    downloads,
    navigations,
    moves,
    get unsaved() {
      return unsaved;
    },
    setPath(path: string) {
      currentPath = path;
      post({ kind: "path", path });
    },
  };
}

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
  type AppGrant,
  CANCEL_REQUEST,
  decideAppRequest,
  healthForGrant,
  METHOD_REQUEST,
  methodRunTypes,
  RUN_REQUEST,
} from "../../../app-sdk/capabilities.ts";
import {
  type AppInfo,
  type AppTheme,
  AUDIO_RECORD_FEATURE,
  BRIDGE_VERSION,
  type BridgeFeature,
  type BridgeFrame,
  type BridgePort,
  CLIPBOARD_WRITE_FEATURE,
  type ClipboardWrite,
  DOWNLOAD_FEATURE,
  type DownloadRequest,
  type HostMessage,
  isAppMessage,
  isAppPath,
  NAVIGATION_GUARD_FEATURE,
} from "../../../app-sdk/bridge.ts";
import { decideClipboardWrite } from "../../../app-sdk/clipboard.ts";
import { decideDownload } from "../../../app-sdk/download.ts";
import {
  decideFileRequest,
  FILE_LIST_REQUEST,
  FILE_READ_REQUEST,
} from "../../../app-sdk/repo_files.ts";
import { endsRequest } from "../../../client/stream.ts";
import type { Timers } from "../client/connection.ts";
import { type AudioMedia, HostRecorder } from "./host_recorder.ts";
import type { HostClipboard } from "./host_clipboard.ts";
import type { HostDownload } from "./host_download.ts";

export const APP_RUN_TAG = "swamp.app";

/** Keeps an app from flooding the browser's history. */
export const MIN_NAVIGATION_GAP_MS = 250;

/** The app's side of the dashboard, over the app's own socket to serve. */
export interface BrokerHost {
  /** Sends a frame and hands back every frame addressed to it. */
  sendFrame(frame: BridgeFrame, onFrame: (frame: BridgeFrame) => void): void;
  /** Whether a type's replies go over HTTP rather than the socket. */
  isHttpRead(type: string): boolean;
  request(type: string, payload?: Record<string, unknown>): Promise<unknown>;
  subscribeHealth(onSnapshot: (snapshot: unknown) => void): () => void;
  /** `replace` overwrites the current history entry instead of adding one. */
  navigate(path: string, replace: boolean): void;
  /** Hears whether the app holds unsaved changes; without it the host offers no guard. */
  setUnsaved?(unsaved: boolean): void;
  /** Closes the app's socket; serve ends what was in flight on it. */
  close(): void;
  now?(): number;
}

export interface BrokerOptions {
  readonly app: AppInfo;
  readonly theme: AppTheme;
  readonly connected: boolean;
  readonly path: string;
  /** The app's root page on the dashboard, absolute. */
  readonly pageUrl?: string;
  readonly host: BrokerHost;
  /** The dashboard's microphone; without it the host offers no recording. */
  readonly audio?: { readonly media: AudioMedia; readonly timers: Timers };
  /** The dashboard's clipboard; without it the host offers no copying. */
  readonly clipboard?: HostClipboard;
  /** The dashboard's downloads; without it the host offers none. */
  readonly downloads?: HostDownload;
  /** Delays a move inside the rate limit until the gap ends; without them it is dropped. */
  readonly navigationTimers?: Timers;
}

interface Move {
  readonly path: string;
  readonly replace: boolean;
}

function setsDefinitionTags(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null &&
    (payload as Record<string, unknown>).definitionTags !== undefined;
}

/** Runs in the dashboard's realm, out of the app's reach, so what it refuses stays refused. */
export class AppBroker {
  readonly #port: BridgePort;
  readonly #options: BrokerOptions;
  readonly #grant: AppGrant;
  /** The app's request id to the id it travels under. */
  readonly #inFlight = new Map<string, string>();
  /** Reads on the HTTP route; serve knows no id for these, so they run out. */
  readonly #httpReads = new Set<string>();
  #unsubscribeHealth: (() => void) | null = null;
  readonly #recorder: HostRecorder | null;
  #closed = false;
  #sequence = 0;
  #lastNavigation = 0;
  #path: string;
  #unsaved = false;
  #heldMove: Move | null = null;
  #heldTimer: number | null = null;

  constructor(port: BridgePort, options: BrokerOptions) {
    this.#port = port;
    this.#options = options;
    this.#path = options.path;
    this.#grant = {
      capabilities: options.app.capabilities,
      run: options.app.run,
      methods: options.app.methods,
      files: options.app.files ?? [],
    };
    this.#recorder = options.audio === undefined ? null : new HostRecorder(
      options.audio.media,
      (message, transfer) => this.#post(message, transfer),
      options.audio.timers,
      () => options.host.now?.() ?? Date.now(),
    );
    port.onmessage = (event) => this.#receive(event.data);
    this.#post({
      kind: "init",
      bridge: BRIDGE_VERSION,
      app: options.app,
      theme: options.theme,
      connected: options.connected,
      path: options.path,
      ...(options.pageUrl === undefined ? {} : { pageUrl: options.pageUrl }),
      features: [
        ...(this.#recorder === null ? [] : [AUDIO_RECORD_FEATURE] as const),
        ...(options.clipboard === undefined
          ? []
          : [CLIPBOARD_WRITE_FEATURE] as const),
        ...(options.downloads === undefined ? [] : [DOWNLOAD_FEATURE] as const),
        ...(options.host.setUnsaved === undefined
          ? []
          : [NAVIGATION_GUARD_FEATURE] as const),
      ] satisfies BridgeFeature[],
    });
  }

  setTheme(theme: AppTheme): void {
    this.#post({ kind: "theme", theme });
  }

  setVisible(visible: boolean): void {
    this.#post({ kind: "visibility", visible });
    if (!visible) this.#recorder?.hide();
  }

  setPath(path: string): void {
    // the echo of the app's own move: the app is already there, or ahead with a held move
    if (path === this.#path) return;
    // the person moved; a move the app made before it no longer applies
    this.#dropHeldMove();
    this.#path = path;
    this.#post({ kind: "path", path });
  }

  /** The bridge outlives the socket, so a lost socket fails its requests. */
  setConnected(connected: boolean): void {
    this.#post({ kind: "connection", connected });
    if (connected) return;
    for (const id of [...this.#inFlight.keys()]) {
      this.#settle(id);
      this.#reply({
        type: "error",
        id,
        error: { code: "disconnected", message: "WebSocket closed" },
      });
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#dropHeldMove();
    this.#recorder?.close();
    // a frame that is gone can never hold the guard
    if (this.#unsaved) this.#options.host.setUnsaved?.(false);
    this.#unsaved = false;
    this.#unsubscribeHealth?.();
    this.#unsubscribeHealth = null;
    this.#inFlight.clear();
    this.#httpReads.clear();
    this.#port.onmessage = null;
    this.#port.close();
    this.#options.host.close();
  }

  #post(message: HostMessage, transfer?: Transferable[]): void {
    if (this.#closed) return;
    if (transfer === undefined) this.#port.postMessage(message);
    else this.#port.postMessage(message, transfer);
  }

  #reply(frame: BridgeFrame): void {
    this.#post({ kind: "frame", frame });
  }

  #settle(id: string): void {
    this.#inFlight.delete(id);
    this.#httpReads.delete(id);
  }

  #refuse(id: string, code: string, message: string): void {
    this.#reply({ type: "error", id, error: { code, message } });
  }

  #receive(message: unknown): void {
    if (this.#closed || !isAppMessage(message)) return;
    switch (message.kind) {
      case "frame":
        this.#handleFrame(message.frame);
        return;
      case "health-subscribe":
        if (
          this.#unsubscribeHealth === null &&
          this.#grant.capabilities.includes("health:read")
        ) {
          this.#unsubscribeHealth = this.#options.host.subscribeHealth(
            (snapshot) =>
              this.#post({
                kind: "health",
                snapshot: healthForGrant(this.#grant, snapshot),
              }),
          );
        }
        return;
      case "health-unsubscribe":
        this.#unsubscribeHealth?.();
        this.#unsubscribeHealth = null;
        return;
      case "navigate": {
        if (!isAppPath(message.path)) {
          // the app moved its own view already; put it back where the address bar is
          this.#post({
            kind: "path",
            path: this.#heldMove?.path ?? this.#path,
          });
          return;
        }
        const move = { path: message.path, replace: message.replace === true };
        if (this.#heldMove === null && this.#mayNavigate()) this.#move(move);
        else this.#holdMove(move);
        return;
      }
      case "unsaved":
        if (
          this.#options.host.setUnsaved === undefined ||
          message.unsaved === this.#unsaved
        ) {
          return;
        }
        this.#unsaved = message.unsaved;
        this.#options.host.setUnsaved(message.unsaved);
        return;
      case "audio-record-start":
        if (this.#recorder === null) return;
        if (!this.#grant.capabilities.includes("microphone")) {
          this.#post({
            kind: "audio-record-state",
            id: message.id,
            status: "denied",
            reason: "This app was not approved to use the microphone.",
          });
          return;
        }
        this.#recorder.start(message);
        return;
      case "audio-record-stop":
        this.#recorder?.stop(message.id);
        return;
      case "clipboard-write":
        this.#copy(message);
        return;
      case "download":
        this.#download(message);
        return;
    }
  }

  #copy(message: ClipboardWrite): void {
    const clipboard = this.#options.clipboard;
    if (clipboard === undefined) return;
    const { id } = message;
    // read now: the person's activation lapses while a write is awaited
    const decision = decideClipboardWrite(
      this.#grant,
      message.text,
      clipboard.personActed(),
    );
    if (!decision.allowed) {
      this.#post({
        kind: "clipboard-write-result",
        id,
        outcome: decision.outcome,
        reason: decision.reason,
      });
      return;
    }
    clipboard.write(message.text).then(
      (copied) => copied,
      () => false,
    ).then((copied) =>
      this.#post(
        copied ? { kind: "clipboard-write-result", id, outcome: "copied" } : {
          kind: "clipboard-write-result",
          id,
          outcome: "failed",
          reason: "The browser refused to write to the clipboard.",
        },
      )
    );
  }

  #download(message: DownloadRequest): void {
    const downloads = this.#options.downloads;
    if (downloads === undefined) return;
    const { id } = message;
    const decision = decideDownload(
      this.#grant,
      message,
      downloads.mayStart(),
    );
    if (!decision.allowed) {
      this.#post({
        kind: "download-result",
        id,
        outcome: decision.outcome,
        reason: decision.reason,
      });
      return;
    }
    try {
      downloads.start(decision.file, message.bytes);
    } catch {
      this.#post({
        kind: "download-result",
        id,
        outcome: "failed",
        reason: "The browser refused to start the download.",
      });
      return;
    }
    this.#post({ kind: "download-result", id, outcome: "started" });
  }

  #handleFrame(frame: BridgeFrame): void {
    if (frame.type === CANCEL_REQUEST) {
      // serve cancels a whole run when handed a run id, so only an id this app
      // issued is passed on, under the id it travels by
      const travelling = this.#inFlight.get(frame.id);
      // serve knows no id for an HTTP read, so it runs out
      if (travelling !== undefined && !this.#httpReads.has(frame.id)) {
        this.#options.host.sendFrame(
          { type: CANCEL_REQUEST, id: travelling },
          () => {},
        );
        // a detach sends nothing back, so the app's request ends here
        this.#settle(frame.id);
        this.#refuse(frame.id, "cancelled", "Stopped following this request.");
      }
      return;
    }
    if (this.#inFlight.has(frame.id)) {
      this.#refuse(frame.id, "duplicate_id", "That request id is in use.");
      return;
    }
    const decision = decideAppRequest(this.#grant, frame.type, frame.payload);
    if (!decision.allowed) {
      this.#refuse(frame.id, "app_capability_denied", decision.reason);
      return;
    }
    // refused, not dropped: the behavior would be created without them
    if (frame.type === METHOD_REQUEST && setsDefinitionTags(frame.payload)) {
      this.#refuse(
        frame.id,
        "app_capability_denied",
        "An app cannot set definition tags on a behavior it creates.",
      );
      return;
    }
    // never the app's own id: a cancel serve no longer matches to a request
    // cancels the run with that id, so a travelling id must never be a run's;
    // serve also knows an app's request by this prefix
    const travelling = `app:${++this.#sequence}`;
    this.#inFlight.set(frame.id, travelling);
    const payload = this.#outboundPayload(frame);
    if (this.#options.host.isHttpRead(frame.type)) {
      this.#httpReads.add(frame.id);
      this.#options.host.request(
        frame.type,
        payload as Record<string, unknown> | undefined,
      ).then((value) => {
        if (this.#inFlight.get(frame.id) !== travelling) return;
        this.#settle(frame.id);
        this.#reply({ type: frame.type, id: frame.id, payload: value });
      }).catch((error: unknown) => {
        if (this.#inFlight.get(frame.id) !== travelling) return;
        this.#settle(frame.id);
        this.#refuse(
          frame.id,
          "request_failed",
          error instanceof Error ? error.message : String(error),
        );
      });
      return;
    }
    this.#options.host.sendFrame(
      {
        type: frame.type,
        id: travelling,
        ...(payload !== undefined ? { payload } : {}),
      },
      (reply) => {
        if (this.#inFlight.get(frame.id) !== travelling) return;
        if (endsRequest(reply)) this.#settle(frame.id);
        this.#reply({ ...reply, id: frame.id });
      },
    );
  }

  /** Only what an app may choose about a run; checks and locks stay as set. */
  #outboundPayload(frame: BridgeFrame): unknown {
    if (frame.type === METHOD_REQUEST) return this.#methodPayload(frame);
    // serve reads exactly the checked path, or the patterns, that were allowed
    if (frame.type === FILE_READ_REQUEST || frame.type === FILE_LIST_REQUEST) {
      const decision = decideFileRequest(
        this.#grant.files ?? [],
        frame.type,
        frame.payload,
      );
      return decision.allowed ? decision.payload : {};
    }
    // the dashboard reads one reply; a reply in parts is for swamp's own CLI
    if (frame.type === "data.query" || frame.type === "data.get") {
      return without("inParts", frame.payload);
    }
    // an app acts as its viewer, so a writer's definition would reach one
    // approved only to read
    if (frame.type === "model.get" || frame.type === "workflow.get") {
      return without("withDefinition", frame.payload);
    }
    if (frame.type !== RUN_REQUEST) return frame.payload;
    const { workflowIdOrName, inputs, runtimeTags } = frame.payload as Record<
      string,
      unknown
    >;
    return {
      workflowIdOrName,
      ...(inputs !== undefined ? { inputs } : {}),
      runtimeTags: {
        ...(runtimeTags as Record<string, string> | undefined),
        [APP_RUN_TAG]: this.#options.app.name,
      },
    };
  }

  /** Inputs stay data: evaluated, they would read as the viewer, past the grant. */
  #methodPayload(frame: BridgeFrame): unknown {
    const {
      modelIdOrName,
      methodName,
      inputs,
      typeArg,
      definitionName,
      runtimeTags,
    } = frame.payload as Record<string, unknown>;
    const pinned = methodRunTypes(this.#grant, frame.payload);
    return {
      modelIdOrName,
      methodName,
      literalInputs: true,
      // taken from the grant, never the app, so serve refuses any other type
      ...(pinned !== null
        ? { expectedType: pinned.length === 1 ? pinned[0] : [...pinned] }
        : {}),
      ...(inputs !== undefined ? { inputs } : {}),
      ...(typeArg !== undefined ? { typeArg } : {}),
      ...(definitionName !== undefined ? { definitionName } : {}),
      runtimeTags: {
        ...(runtimeTags as Record<string, string> | undefined),
        [APP_RUN_TAG]: this.#options.app.name,
      },
    };
  }

  #mayNavigate(): boolean {
    const now = this.#now();
    if (now - this.#lastNavigation < MIN_NAVIGATION_GAP_MS) return false;
    this.#lastNavigation = now;
    return true;
  }

  #now(): number {
    return this.#options.host.now?.() ?? Date.now();
  }

  #move(move: Move): void {
    this.#path = move.path;
    this.#options.host.navigate(move.path, move.replace);
  }

  /** The latest move inside the gap wins; it pushes if any move it stands for pushed. */
  #holdMove(move: Move): void {
    const timers = this.#options.navigationTimers;
    if (timers === undefined) return;
    this.#heldMove = {
      path: move.path,
      replace: move.replace && (this.#heldMove?.replace ?? true),
    };
    if (this.#heldTimer !== null) return;
    const wait = MIN_NAVIGATION_GAP_MS - (this.#now() - this.#lastNavigation);
    this.#heldTimer = timers.setTimer(() => {
      this.#heldTimer = null;
      const held = this.#heldMove;
      this.#heldMove = null;
      if (held === null || this.#closed) return;
      this.#lastNavigation = this.#now();
      this.#move(held);
    }, Math.max(0, wait));
  }

  #dropHeldMove(): void {
    if (this.#heldTimer !== null) {
      this.#options.navigationTimers?.clearTimer(this.#heldTimer);
    }
    this.#heldTimer = null;
    this.#heldMove = null;
  }
}

function without(field: string, payload: unknown): unknown {
  if (payload === null || typeof payload !== "object" || !(field in payload)) {
    return payload;
  }
  const { [field]: _dropped, ...rest } = payload as Record<string, unknown>;
  return rest;
}

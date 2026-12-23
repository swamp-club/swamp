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

import type { AuthInfo, SocketHandlers, Timers } from "./connection.ts";
import {
  HOST_LIST_INTERVAL_MS,
  type HostWorkspace,
  parseHostWorkspaceList,
  rootListAccess,
} from "./host_workspace_list.ts";
import { closeAction } from "./reconnect.ts";
import { settleRequest, type WireFrame } from "./stream.ts";
import { randomId } from "../../../client/random_id.ts";

/** workspaces is null for a list that could not be read; rootConsole once the root said it is a console */
export type RootListView =
  | { readonly kind: "loading"; readonly rootConsole?: true }
  | { readonly kind: "sign-in"; readonly rootConsole?: true }
  | {
    readonly kind: "listed";
    readonly workspaces: HostWorkspace[] | null;
    readonly rootConsole?: true;
  };

export const CONSOLE_LIST_INTERVAL_MS = 5_000;
/** after one of the console's own actions, until it settles */
export const CONSOLE_SETTLE_INTERVAL_MS = 1_000;
/** the host's ready deadline, DEFAULT_READY_TIMEOUT_MS in src/serve/host/supervisor.ts */
export const CONSOLE_SETTLE_LIMIT_MS = 120_000;

export interface PageVisibility {
  visible(): boolean;
  /** calls back on every change; returns the unsubscribe */
  subscribe(onChange: () => void): () => void;
}

export interface Reader {
  stop(): void;
}

interface VisibleTicker {
  /** starts the cadence, reading at once if the tab is visible */
  start(): void;
  /** reads at once and restarts the cadence from now */
  runNow(): void;
  readonly running: boolean;
  stop(): void;
}

/** Reads on a fixed cadence while the tab is visible, and at once on coming back into view. */
function visibleTicker(
  timers: Timers,
  visibility: PageVisibility,
  tick: () => void,
  onHidden: () => void = () => {},
  intervalMs: () => number = () => HOST_LIST_INTERVAL_MS,
): VisibleTicker {
  let timer: number | null = null;
  let running = false;
  const clear = () => {
    if (timer !== null) timers.clearTimer(timer);
    timer = null;
  };
  const run = () => {
    clear();
    if (!running || !visibility.visible()) return;
    tick();
    timer = timers.setTimer(run, intervalMs());
  };
  let unsubscribe = () => {};
  return {
    start() {
      if (running) return;
      running = true;
      unsubscribe = visibility.subscribe(() => {
        if (visibility.visible()) run();
        else {
          clear();
          onHidden();
        }
      });
      run();
    },
    runNow: run,
    get running() {
      return running;
    },
    stop() {
      running = false;
      clear();
      unsubscribe();
    },
  };
}

export interface OwnConnectionReaderDeps {
  /** `workspace.list` over the page's own connection */
  readonly read: () => Promise<unknown>;
  readonly timers: Timers;
  readonly visibility: PageVisibility;
  readonly onChange: (view: RootListView) => void;
}

/** The root page's reader: it is signed in to the root already, so it asks over its own connection. */
export function startOwnConnectionReader(
  deps: OwnConnectionReaderDeps,
): Reader {
  return startListReader(
    deps,
    () => HOST_LIST_INTERVAL_MS,
    HOST_LIST_INTERVAL_MS,
    (payload) => {
      deps.onChange({
        kind: "listed",
        workspaces: payload === null ? null : parseHostWorkspaceList(payload),
      });
    },
  );
}

export interface ConsoleListReaderDeps {
  /** `workspace.list` over the console's own connection */
  readonly read: () => Promise<unknown>;
  readonly timers: Timers;
  readonly visibility: PageVisibility;
  /** each reply as sent, or null for a read that failed */
  readonly onReply: (payload: unknown) => void;
}

export interface ConsoleReader extends Reader {
  /**
   * Reads now and every second until a reply is settled or the limit, counted
   * from now even while hidden, passes. Each name has one watch, its newest.
   */
  hurry(name: string, settled: (payload: unknown) => boolean): void;
}

export function startConsoleListReader(
  deps: ConsoleListReaderDeps,
): ConsoleReader {
  const watches = new Map<
    string,
    { settled: (payload: unknown) => boolean; limit: number }
  >();
  const calm = (name: string) => {
    const watch = watches.get(name);
    if (watch !== undefined) deps.timers.clearTimer(watch.limit);
    watches.delete(name);
  };
  const reader = startListReader(
    deps,
    () =>
      watches.size === 0
        ? CONSOLE_LIST_INTERVAL_MS
        : CONSOLE_SETTLE_INTERVAL_MS,
    CONSOLE_LIST_INTERVAL_MS,
    (payload) => {
      if (payload !== null) {
        for (const [name, { settled }] of [...watches]) {
          if (settled(payload)) calm(name);
        }
      }
      deps.onReply(payload);
    },
  );
  return {
    hurry(name, settled) {
      calm(name);
      const limit = deps.timers.setTimer(
        () => calm(name),
        CONSOLE_SETTLE_LIMIT_MS,
      );
      watches.set(name, { settled, limit });
      reader.readNow();
    },
    stop() {
      for (const name of [...watches.keys()]) calm(name);
      reader.stop();
    },
  };
}

/** a read still out after patienceMs counts as failed, whatever the cadence */
function startListReader(
  deps: {
    readonly read: () => Promise<unknown>;
    readonly timers: Timers;
    readonly visibility: PageVisibility;
  },
  intervalMs: () => number,
  patienceMs: number,
  onReply: (payload: unknown) => void,
): Reader & { readNow(): void } {
  let stopped = false;
  let sent = 0;
  let shown = 0;
  let wait = 0;
  let early = false;
  let outFor = 0;
  const settle = (seq: number, payload: unknown) => {
    if (stopped || seq < shown) return;
    shown = seq;
    onReply(payload);
  };
  const ticker = visibleTicker(
    deps.timers,
    deps.visibility,
    () => {
      // a read may never be answered: one still out past its patience counts as failed
      const elapsed = early ? 0 : wait;
      early = false;
      if (sent > shown) {
        outFor += elapsed;
        if (outFor < patienceMs) return;
        settle(sent, null);
      }
      outFor = 0;
      const seq = ++sent;
      deps.read().then(
        (payload) => settle(seq, payload ?? null),
        () => settle(seq, null),
      );
    },
    undefined,
    () => (wait = intervalMs()),
  );
  ticker.start();
  return {
    readNow() {
      early = true;
      ticker.runNow();
    },
    stop() {
      stopped = true;
      ticker.stop();
    },
  };
}

/** The part of a WebSocket the root reader drives. */
export interface RootSocket {
  send(data: string): void;
  close(): void;
}

export type RootSessionEvent = "logout" | "reauthenticated";

export interface RootReaderDeps {
  /** the root's `/auth/info`; null when it did not answer usefully */
  readonly authInfo: () => Promise<AuthInfo | null>;
  /** the root's session check, GET `/auth/dashboard/session` */
  readonly sessionRestored: () => Promise<boolean>;
  /** a socket to the root's own address, carrying the root's cookie */
  readonly openSocket: (handlers: SocketHandlers) => RootSocket;
  readonly timers: Timers;
  readonly visibility: PageVisibility;
  /** the root tabs' sign-in and sign-out broadcasts; returns the unsubscribe */
  readonly sessionEvents: (
    onEvent: (event: RootSessionEvent) => void,
  ) => () => void;
  readonly onChange: (view: RootListView) => void;
  readonly newId?: () => string;
}

/**
 * A hosted workspace page's reader. The page's own connection goes to the
 * workspace, so it holds a second socket to the root, only while the tab is
 * visible and only once the root says the browser holds its session: the root
 * is never sent a request it would refuse.
 */
export function startRootWorkspaceReader(deps: RootReaderDeps): Reader {
  const newId = deps.newId ?? (() => randomId());
  let stopped = false;
  let access: "checking" | "sign-in" | "read" = "checking";
  let checking = false;
  // bumped by every root sign-in or sign-out broadcast; a check that spans one is redone
  let sessionEpoch = 0;
  let socket: RootSocket | null = null;
  let opened = false;
  let pendingId: string | null = null;
  // kept through a later /auth/info that does not answer
  let rootConsole = false;

  const emit = (view: RootListView) => {
    if (!stopped) {
      deps.onChange(rootConsole ? { ...view, rootConsole: true } : view);
    }
  };

  const closeSocket = () => {
    const closing = socket;
    socket = null;
    opened = false;
    pendingId = null;
    closing?.close();
  };

  const signIn = () => {
    access = "sign-in";
    closeSocket();
    emit({ kind: "sign-in" });
  };

  const sendRead = () => {
    if (socket === null || !opened) return;
    pendingId = newId();
    socket.send(JSON.stringify({ type: "workspace.list", id: pendingId }));
  };

  const openRootSocket = () => {
    const handlers: SocketHandlers = {
      onOpen: () => {
        if (socket !== created) return;
        opened = true;
        sendRead();
      },
      onMessage: (data) => {
        if (socket !== created || pendingId === null) return;
        let frame: WireFrame;
        try {
          frame = JSON.parse(data);
        } catch {
          return;
        }
        if (typeof frame !== "object" || frame === null) return;
        if (frame.id !== pendingId) return;
        const outcome = settleRequest(frame);
        if (outcome.kind === "ignore") return;
        pendingId = null;
        emit({
          kind: "listed",
          workspaces: outcome.kind === "resolve"
            ? parseHostWorkspaceList(outcome.value)
            : null,
        });
      },
      onClose: (code) => {
        if (socket !== created) return;
        const wasOpen = opened;
        socket = null;
        opened = false;
        pendingId = null;
        const action = closeAction({
          code,
          opened: wasOpen,
          tokenPresented: true,
        });
        if (action === "reauth") signIn();
        // a refused upgrade hides its status: ask the root once before reopening
        else if (action === "probe") startCheck(false);
      },
    };
    const created = deps.openSocket(handlers);
    socket = created;
  };

  const tick = () => {
    if (access !== "read") return;
    if (socket === null) openRootSocket();
    else sendRead();
  };

  const ticker = visibleTicker(deps.timers, deps.visibility, tick, closeSocket);

  let recheckTimer: number | null = null;
  const recheckLater = () => {
    if (recheckTimer !== null || stopped) return;
    recheckTimer = deps.timers.setTimer(() => {
      recheckTimer = null;
      if (deps.visibility.visible()) startCheck(false);
      else recheckLater();
    }, HOST_LIST_INTERVAL_MS);
  };

  // readNow is false after a refused upgrade, so a root that keeps refusing is asked once per tick
  async function check(readNow: boolean): Promise<void> {
    if (checking || stopped) return;
    checking = true;
    const epoch = sessionEpoch;
    try {
      const info = await deps.authInfo();
      if (stopped || epoch !== sessionEpoch) return;
      if (info === null) {
        emit({ kind: "listed", workspaces: null });
        recheckLater();
        return;
      }
      rootConsole = info.hostRoot === true && info.console === true;
      const signedIn = info.mode === "none"
        ? false
        : await deps.sessionRestored();
      if (stopped || epoch !== sessionEpoch) return;
      if (rootListAccess(info.mode, signedIn) === "sign-in") {
        signIn();
        return;
      }
      access = "read";
      if (!ticker.running) ticker.start();
      else if (readNow) ticker.runNow();
    } catch {
      if (stopped) return;
      emit({ kind: "listed", workspaces: null });
      recheckLater();
    } finally {
      checking = false;
      if (!stopped && epoch !== sessionEpoch) startCheck(true);
    }
  }

  function startCheck(readNow: boolean): void {
    check(readNow).catch(() => {});
  }

  const unsubscribe = deps.sessionEvents((event) => {
    sessionEpoch++;
    if (event === "logout") signIn();
    else if (access === "sign-in") startCheck(true);
  });

  startCheck(true);

  return {
    stop() {
      stopped = true;
      ticker.stop();
      unsubscribe();
      if (recheckTimer !== null) deps.timers.clearTimer(recheckTimer);
      closeSocket();
    },
  };
}

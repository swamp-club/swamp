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
  markHostedWorkspace,
  PAGE_WORKSPACE,
  serverPath,
  sessionChannelFor,
  withLocalToken,
} from "./workspace_path.ts";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type AuthInfo,
  type Connection,
  createConnection,
  loadAuthInfo,
  type WorkspaceAbsence,
} from "./connection.ts";
import {
  browserTimers as timers,
  fetchAuthAnswer,
  openServeSocket,
  probeToken,
} from "./serve_socket.ts";
import { createDashboardSessionClient } from "./dashboard_session.ts";
import {
  HTTP_REQUEST_TYPES,
  HttpReads,
  requestOverHttp,
  SERVE_REQUEST_PATH,
} from "./http_request.ts";
import {
  createFollowTable,
  detachFrame,
  type FollowHandlers,
  RequestError,
  settleDetached,
  settleRequest,
  type WireFrame,
} from "./stream.ts";
import { randomId } from "../../../client/random_id.ts";

interface SwampContextValue {
  connected: boolean;
  /** Every opened socket gets a new lifetime, even across batched reconnects. */
  connectionGeneration: number;
  token: string | null;
  sessionReady: boolean;
  authMode: AuthInfo["mode"] | null;
  verificationBaseUri: string | null;
  /** True when served by the local dashboard rather than `swamp serve`. */
  local: boolean;
  /** this page's serve is a host's root, which answers `workspace.list` */
  hostRoot: boolean;
  /** this page's serve is a gated host's root, whose root page is the host console */
  hostConsole: boolean;
  /** Why a workspace page has no workspace to sign in to, or null. */
  workspaceAbsence: WorkspaceAbsence | null;
  login: (token: string) => Promise<void>;
  completeLogin: () => Promise<void>;
  logout: () => void;
  request: <T = Record<string, unknown>>(
    type: string,
    payload?: Record<string, unknown>,
  ) => Promise<T>;
  /**
   * Starts a request whose run serve drives itself (e.g. `workflow.resume`),
   * resolves once it has started, and stops following it without cancelling
   * the run.
   */
  requestDetached: (
    type: string,
    payload?: Record<string, unknown>,
  ) => Promise<void>;
  /**
   * Starts a request serve answers more than once (e.g. `workspace.log` with
   * `follow`) and returns the stop that cancels it. A follow started while
   * the socket is closed ends at once.
   */
  follow: (
    type: string,
    payload: Record<string, unknown>,
    handlers: FollowHandlers,
  ) => () => void;
}

const SwampContext = createContext<SwampContextValue | null>(null);
const SESSION_CHANNEL = sessionChannelFor(PAGE_WORKSPACE);
const dashboardSession = createDashboardSessionClient(globalThis.fetch);

interface DashboardSessionEvent {
  readonly type: "logout" | "reauthenticated";
  readonly sourceId: string;
}

function isDashboardSessionEvent(
  value: unknown,
): value is DashboardSessionEvent {
  return typeof value === "object" && value !== null &&
    "type" in value && "sourceId" in value &&
    (value.type === "logout" || value.type === "reauthenticated") &&
    typeof value.sourceId === "string";
}

export function SwampProvider({ children }: { children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const [token, setToken] = useState<string | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [authMode, setAuthMode] = useState<AuthInfo["mode"] | null>(null);
  const [verificationBaseUri, setVerificationBaseUri] = useState<string | null>(
    null,
  );
  const [local, setLocal] = useState(false);
  const [hostRoot, setHostRoot] = useState(false);
  const [hostConsole, setHostConsole] = useState(false);
  const [workspaceAbsence, setWorkspaceAbsence] = useState<
    WorkspaceAbsence | null
  >(null);
  const socketRef = useRef<WebSocket | null>(null);
  // the connection is built once, so it reads local mode through a ref
  const localRef = useRef(false);
  const sessionGenerationRef = useRef(0);
  const sessionSourceIdRef = useRef(randomId());
  const httpReadsRef = useRef(new HttpReads());
  const pendingRef = useRef<
    Map<
      string,
      {
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
        detached?: boolean;
      }
    >
  >(new Map());
  const [follows] = useState(() =>
    createFollowTable((frame) => {
      const ws = socketRef.current;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
    })
  );

  const applyAuthInfo = useCallback((info: AuthInfo) => {
    if (info.local !== true) markHostedWorkspace();
    setWorkspaceAbsence(null);
    setAuthMode(info.mode);
    setVerificationBaseUri(info.verificationBaseUri ?? null);
    setLocal(info.local === true);
    localRef.current = info.local === true;
    setHostRoot(info.hostRoot === true);
    setHostConsole(info.hostRoot === true && info.console === true);
  }, []);

  const restoreSession = useCallback(async (signal?: AbortSignal) => {
    const generation = ++sessionGenerationRef.current;
    try {
      const restored = await dashboardSession.restore(signal);
      if (generation !== sessionGenerationRef.current) return false;
      setToken(restored ? "" : null);
      return restored;
    } catch (error) {
      if (generation === sessionGenerationRef.current) setToken(null);
      throw error;
    }
  }, []);

  // Serve may be down when the page loads; keep asking rather than guess a
  // mode, which would connect without a token and never show login.
  useEffect(
    () =>
      loadAuthInfo(
        { ...timers, fetchAuthAnswer },
        applyAuthInfo,
        setWorkspaceAbsence,
      ),
    [applyAuthInfo],
  );

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    restoreSession(controller.signal)
      .catch(() => {})
      .finally(() => {
        if (active) setSessionReady(true);
      });
    return () => {
      active = false;
      sessionGenerationRef.current++;
      controller.abort();
    };
  }, [authMode, restoreSession]);

  const clearToken = useCallback(() => {
    sessionGenerationRef.current++;
    setToken(null);
  }, []);

  const sessionAuthenticated = useCallback(async () => {
    if (!(await restoreSession())) throw new Error("Authentication failed");
  }, [restoreSession]);

  const notifyReauthenticated = useCallback(() => {
    if (!("BroadcastChannel" in globalThis)) return;
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    channel.postMessage(
      {
        type: "reauthenticated",
        sourceId: sessionSourceIdRef.current,
      } satisfies DashboardSessionEvent,
    );
    channel.close();
  }, []);

  const completeLogin = useCallback(async () => {
    await sessionAuthenticated();
    notifyReauthenticated();
  }, [notifyReauthenticated, sessionAuthenticated]);

  // Built once, on first render: the callbacks it captures (clearToken,
  // applyAuthInfo, the refs) must stay stable, so keep their deps empty.
  const connectionRef = useRef<Connection | null>(null);
  if (connectionRef.current === null) {
    const handleFrame = (ws: WebSocket, text: string) => {
      let msg: WireFrame;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }

      if (follows.dispatch(msg)) return;
      const pending = pendingRef.current.get(msg.id);
      if (!pending) return;

      const outcome = pending.detached
        ? settleDetached(msg)
        : settleRequest(msg);
      if (outcome.kind === "ignore") return;

      pendingRef.current.delete(msg.id);
      if (outcome.kind === "reject") {
        pending.reject(
          new RequestError(outcome.message, outcome.code, outcome.details),
        );
        return;
      }
      if (outcome.detach && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(detachFrame(msg.id)));
      }
      pending.resolve(outcome.value);
    };

    connectionRef.current = createConnection<WebSocket>({
      ...timers,
      createSocket: openServeSocket,
      probe: probeToken,
      fetchAuthAnswer: async (signal) => {
        const answer = await fetchAuthAnswer(signal);
        return answer?.kind === "refused" && !localRef.current ? null : answer;
      },
      onOpen: (ws) => {
        socketRef.current = ws;
        setConnectionGeneration((generation) => generation + 1);
        setConnected(true);
      },
      onMessage: handleFrame,
      onDisconnect: () => {
        socketRef.current = null;
        setConnected(false);
        httpReadsRef.current.abortAll();
        follows.closeAll();
        for (const [id, p] of pendingRef.current) {
          p.reject(new Error("WebSocket closed"));
          pendingRef.current.delete(id);
        }
      },
      onReauth: clearToken,
      onAuthModeChanged: applyAuthInfo,
      onRefused: () =>
        setWorkspaceAbsence({ kind: "refused", tokenOffered: true }),
    });
  }

  useEffect(() => {
    if (!("BroadcastChannel" in globalThis)) return;
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (
        !isDashboardSessionEvent(event.data) ||
        event.data.sourceId === sessionSourceIdRef.current
      ) {
        return;
      }
      if (event.data.type === "logout") {
        connectionRef.current?.stop();
        clearToken();
        return;
      }
      if (event.data.type === "reauthenticated") {
        connectionRef.current?.stop();
        clearToken();
        sessionAuthenticated().catch(() => {});
      }
    };
    return () => channel.close();
  }, [clearToken, sessionAuthenticated]);

  useEffect(() => {
    const connection = connectionRef.current;
    if (!connection) return;
    if (authMode === "none") {
      connection.start({ token: null, authMode });
    } else if (sessionReady && authMode !== null && token !== null) {
      connection.start({ token, authMode });
    }
    return () => connection.stop();
  }, [token, authMode, sessionReady]);

  const login = useCallback(async (newToken: string) => {
    if (!(await dashboardSession.exchange(newToken))) {
      throw new Error("Authentication failed");
    }
    setToken("");
    notifyReauthenticated();
  }, [notifyReauthenticated]);

  const logout = useCallback(() => {
    dashboardSession.clear()
      .then(() => {
        connectionRef.current?.stop();
        clearToken();
        if ("BroadcastChannel" in globalThis) {
          const channel = new BroadcastChannel(SESSION_CHANNEL);
          channel.postMessage(
            {
              type: "logout",
              sourceId: sessionSourceIdRef.current,
            } satisfies DashboardSessionEvent,
          );
          channel.close();
        }
      })
      .catch((error: unknown) => {
        console.error("swamp: could not log out of the dashboard", error);
      });
  }, [clearToken]);

  const send = useCallback(
    (
      type: string,
      payload: Record<string, unknown> | undefined,
      detached: boolean,
    ): Promise<unknown> => {
      return new Promise((resolve, reject) => {
        if (
          !socketRef.current || socketRef.current.readyState !== WebSocket.OPEN
        ) {
          reject(new Error("Not connected"));
          return;
        }
        const id = randomId();
        pendingRef.current.set(id, { resolve, reject, detached });
        const msg: Record<string, unknown> = { type, id };
        if (payload !== undefined) {
          msg.payload = payload;
        }
        socketRef.current.send(JSON.stringify(msg));
      });
    },
    [],
  );

  const request = useCallback(
    async <T = Record<string, unknown>>(
      type: string,
      payload?: Record<string, unknown>,
    ): Promise<T> => {
      if (HTTP_REQUEST_TYPES.has(type)) {
        const outcome = await httpReadsRef.current.run(
          socketRef.current?.readyState === WebSocket.OPEN,
          (signal) =>
            requestOverHttp(
              globalThis.fetch,
              serverPath(SERVE_REQUEST_PATH),
              withLocalToken(),
              {
                type,
                id: randomId(),
                ...(payload !== undefined && { payload }),
              },
              signal,
            ),
        );
        if (outcome.kind === "payload") return outcome.value as T;
        if (outcome.kind === "signed_out") {
          // as a logout in another tab does: the socket may not notice yet
          if (authMode !== "none") {
            connectionRef.current?.stop();
            clearToken();
          }
          throw new Error(outcome.message);
        }
      }
      return await send(type, payload, false) as T;
    },
    [authMode, clearToken, send],
  );

  const requestDetached = useCallback(
    async (type: string, payload?: Record<string, unknown>): Promise<void> => {
      await send(type, payload, true);
    },
    [send],
  );

  const follow = useCallback(
    (
      type: string,
      payload: Record<string, unknown>,
      handlers: FollowHandlers,
    ): () => void => {
      const ws = socketRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        handlers.onEnd(new Error("Not connected"));
        return () => {};
      }
      const id = randomId();
      follows.start(id, handlers);
      ws.send(JSON.stringify({ type, id, payload }));
      return () => follows.stop(id);
    },
    [follows],
  );

  return (
    <SwampContext.Provider
      value={{
        connected,
        connectionGeneration,
        token,
        sessionReady,
        authMode,
        verificationBaseUri,
        local,
        hostRoot,
        hostConsole,
        workspaceAbsence,
        login,
        completeLogin,
        logout,
        request,
        requestDetached,
        follow,
      }}
    >
      {children}
    </SwampContext.Provider>
  );
}

export function useSwamp(): SwampContextValue {
  const ctx = useContext(SwampContext);
  if (!ctx) throw new Error("useSwamp must be used within SwampProvider");
  return ctx;
}

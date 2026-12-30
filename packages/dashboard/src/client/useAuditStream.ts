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

import { localSocketProtocols, serverPath } from "./workspace_path.ts";
import { useCallback, useEffect, useState } from "react";
import { openAuditFeed } from "./audit_feed.ts";
import { socketProtocols } from "./connection.ts";
import { useSwamp } from "./SwampProvider.tsx";
import { requestErrorInfo } from "./stream.ts";
import {
  type AuditProblem,
  type AuditStatus,
  auditStatus,
  classifyAuditError,
  mergeAuditHistory,
} from "./audit_state.ts";

export interface AuditEvent {
  id: string;
  timestamp: string;
  instanceId: string;
  category: string;
  stage: string;
  outcome: string;
  action: string;
  resourceKind: string;
  resourceName: string;
  principalKind: string;
  principalId: string;
  initiatedBy: string;
  principalUsername?: string;
  principalEmail?: string;
  client?: string;
  agent?: string;
  agentRunId?: string;
  sourceIp: string;
  requestId: string;
  methodName?: string;
  detail?: string;
  decision?: Record<string, unknown>;
}

const DEFAULT_MAX_EVENTS = 1000;

export interface AuditStream {
  events: AuditEvent[];
  streaming: boolean;
  liveEnabled: boolean;
  error: string | null;
  /** Where the feed stands; see `AuditStatus`. */
  status: AuditStatus;
  /** True once the first `audit.query` answered (or failed). */
  historyLoaded: boolean;
  clearEvents: () => void;
  setLiveEnabled: (enabled: boolean) => void;
  /** Subscribes again after the live feed failed. */
  reconnect: () => void;
  maxEvents: number;
  setMaxEvents: (n: number) => void;
}

export function useAuditStream(): AuditStream {
  const { connected, request, token, authMode } = useSwamp();
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [maxEvents, setMaxEvents] = useState(DEFAULT_MAX_EVENTS);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<AuditProblem | null>(null);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const clearEvents = useCallback(() => setEvents([]), []);
  const reconnect = useCallback(() => {
    setProblem(null);
    setError(null);
    setAttempt((n) => n + 1);
  }, []);
  const setLive = useCallback((enabled: boolean) => {
    // Resuming retries a feed that failed; disabled and denied stay put.
    if (enabled) setProblem((p) => (p === "error" ? null : p));
    setLiveEnabled(enabled);
  }, []);

  useEffect(() => {
    if (!connected) return;
    let cancelled = false;

    (async () => {
      try {
        const result = await request<{
          events: AuditEvent[];
          total?: number;
        }>("audit.query", { limit: maxEvents, newest: true });
        if (!cancelled) {
          setEvents((shown) =>
            mergeAuditHistory(result.events ?? [], shown, maxEvents)
          );
        }
      } catch (err) {
        // The live subscription reports a missing audit log; a refusal
        // here is the only sign the history is off limits.
        const kind = classifyAuditError(requestErrorInfo(err)?.code);
        if (!cancelled && kind === "denied") {
          setProblem("denied");
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setHistoryLoaded(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [connected, request, maxEvents]);

  useEffect(() => {
    if (!connected || !liveEnabled) {
      setStreaming(false);
      return;
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${location.host}${serverPath("/")}`;
    const feed = openAuditFeed(
      new WebSocket(
        wsUrl,
        localSocketProtocols() ?? socketProtocols(token, authMode),
      ),
      {
        onStreaming: () => {
          setStreaming(true);
          setError(null);
          setProblem(null);
        },
        onEvent: (event) =>
          setEvents((prev) => {
            const next = [...prev, event];
            return next.length > maxEvents ? next.slice(-maxEvents) : next;
          }),
        onRefused: (code, message) => {
          setProblem(classifyAuditError(code));
          setError(message ?? "Subscription failed");
          setStreaming(false);
        },
        onFailed: () => {
          setProblem((p) => p ?? "error");
          setError("WebSocket connection failed");
          setStreaming(false);
        },
        onEnded: (reported) => {
          setStreaming(false);
          if (reported) return;
          setProblem((p) => p ?? "error");
          setError((e) => e ?? "The live feed disconnected");
        },
      },
    );
    return () => feed.close();
  }, [connected, token, authMode, liveEnabled, maxEvents, attempt]);

  return {
    events,
    streaming,
    liveEnabled,
    error,
    status: auditStatus({ liveEnabled, streaming, problem }),
    historyLoaded,
    clearEvents,
    setLiveEnabled: setLive,
    reconnect,
    maxEvents,
    setMaxEvents,
  };
}

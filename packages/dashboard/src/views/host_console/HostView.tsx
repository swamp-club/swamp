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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { type ReactNode, useCallback, useEffect, useState } from "react";
import type { AuthMode } from "../../client/connection.ts";
import {
  type ConsoleView,
  consoleViewPath,
} from "../../client/console_route.ts";
import {
  readRecentRequests,
  type RecentRequest,
  type RecentRequestResult,
  type RecentRequests,
} from "../../client/host_recent_requests.ts";
import {
  hostRecordOfPayload,
  type HostRecordView,
  type HostStartedBy,
  type HostState,
} from "../../client/host_record.ts";
import {
  instanceStartedAt,
  type ServerVersion,
} from "../../client/server_version.ts";
import type { HostRead } from "../../client/host_strip_read.ts";
import {
  useDocumentVisible,
  visibleIntervalMs,
} from "../../client/run_activity.ts";
import { useHealthStream } from "../../client/useHealthStream.ts";
import {
  formatAbsoluteTime,
  formatDuration,
  formatShortDateTime,
} from "../../lib/format.ts";
import { isPlainLeftClick } from "../../routes.ts";
import type { CopyFn } from "../AuditStates.tsx";
import { activityReadOfError } from "./ActivityView.tsx";
import { CopyButton } from "./CopyButton.tsx";

export type { HostRead };

/** the root's own health; denied when serve refuses this caller the stream. A snapshot carries the time it arrived, to date the uptime by */
export type RootHealth =
  | { readonly kind: "unknown" }
  | { readonly kind: "denied" }
  | {
    readonly kind: "read";
    readonly ready: boolean;
    readonly uptimeMs: number;
    readonly receivedAt: number;
  };

/** the root's recent lifecycle requests; null when the caller is not allowed Activity, which hides them */
export type RecentRead =
  | null
  | { readonly kind: "loading" }
  | { readonly kind: "denied" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "read"; readonly recent: RecentRequests };

type Request = (
  type: string,
  payload?: Record<string, unknown>,
) => Promise<unknown>;

interface HostCommand {
  readonly command: string;
  readonly what: string;
}

const STARTED_BY_LABELS: Readonly<Record<HostStartedBy, string>> = {
  detached: "In the background (detached)",
  daemon: "The OS service (daemon)",
  foreground: "A terminal (foreground)",
};

export const STATE_LABELS: Readonly<Record<HostState, string>> = {
  starting: "Starting",
  listening: "Listening",
  stopping: "Stopping",
  stopped: "Stopped",
};

/** fixed text: nothing from a reply reaches a command the operator copies */
export function hostCommands(
  startedBy: HostStartedBy | null,
): readonly HostCommand[] {
  return [
    {
      command: "swamp serve host status",
      what: "Show the host and its workspaces",
    },
    {
      command: "swamp serve host stop",
      what: "Stop the host and every workspace",
    },
    ...(startedBy === "daemon"
      ? [
        {
          command: "swamp serve host daemon status",
          what: "Show the OS service that runs the host",
        },
        {
          command: "swamp serve host daemon disable",
          what: "Remove the OS service, so the host no longer starts at login",
        },
      ]
      : []),
  ];
}

const CLOCK_INTERVAL_MS = 1000;

/** the uptime the reply gave, counted on since it arrived; a clock stepped back adds nothing */
export function hostUptimeAt(
  uptimeMs: number,
  receivedAt: number,
  now: number,
): number {
  return uptimeMs + Math.max(0, now - receivedAt);
}

export const RECORD_FAILED = "The host record could not be read just now.";
export const RECORD_ABSENT = "The host has written no record yet.";
export const RECORD_UNREADABLE =
  "The host record is unreadable. Run swamp serve host status on the host's machine to see why.";

export function recordLabel(
  record: HostRecordView & { kind: "found" },
): string {
  if (record.live) return "Live";
  return record.state === "stopped"
    ? "Stopped"
    : "Stale: the host that wrote it is gone";
}

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt>{term}</dt>
      <dd>{children}</dd>
    </>
  );
}

function HostRecordFacts({ read, now }: { read: HostRead; now: number }) {
  if (read.kind === "loading") return <div className="loading">Loading</div>;
  if (read.kind === "failed" || read.record === null) {
    return <p className="host-console-gone">{RECORD_FAILED}</p>;
  }
  const { record } = read;
  if (record.kind === "absent") {
    return <p className="host-console-gone">{RECORD_ABSENT}</p>;
  }
  if (record.kind === "unreadable") {
    return <p className="host-console-gone">{RECORD_UNREADABLE}</p>;
  }
  // every string from the reply is text here: an address is never a link
  return (
    <dl className="host-console-facts">
      <Row term="Address">
        <span className="mono">{record.address}</span>
      </Row>
      <Row term="Version">
        <span className="mono">{record.version}</span>
      </Row>
      <Row term="Started by">{STARTED_BY_LABELS[record.startedBy]}</Row>
      <Row term="State">{STATE_LABELS[record.state]}</Row>
      <Row term="Record">{recordLabel(record)}</Row>
      {record.uptimeMs !== null && (
        <Row term="Started">
          {formatShortDateTime(
            instanceStartedAt(record.uptimeMs, read.receivedAt),
          )}, up {formatDuration(
            hostUptimeAt(record.uptimeMs, read.receivedAt, now),
          )}
        </Row>
      )}
      {record.capabilities !== null && (
        <Row term="Capabilities">
          {record.capabilities.length === 0
            ? "None"
            : <span className="mono">{record.capabilities.join(", ")}</span>}
        </Row>
      )}
    </dl>
  );
}

function RootFacts(
  { health, serverVersion, authMode }: {
    health: RootHealth;
    serverVersion: ServerVersion | null;
    authMode: AuthMode | null;
  },
) {
  return (
    <dl className="host-console-facts">
      <Row term="Workspace">host-root, at /</Row>
      <Row term="Auth mode">
        {authMode === null ? "Not read yet" : (
          <span
            className={authMode === "none" ? "mono host-console-warn" : "mono"}
          >
            {authMode}
          </span>
        )}
      </Row>
      <Row term="Health">
        {health.kind === "read"
          ? (health.ready ? "Ready" : "Degraded")
          : health.kind === "denied"
          ? "Not available to you"
          : "Not read yet"}
      </Row>
      {health.kind === "read" && (
        <Row term="Started">
          {formatShortDateTime(
            instanceStartedAt(health.uptimeMs, health.receivedAt),
          )}
        </Row>
      )}
      {serverVersion !== null && (
        <Row term="Version">
          <span className="mono" title={serverVersion.version}>
            {serverVersion.shortVersion}
          </span>
        </Row>
      )}
      {serverVersion !== null && serverVersion.gitSha !== "" && (
        <Row term="Git SHA">
          <span className="mono">{serverVersion.gitSha}</span>
        </Row>
      )}
    </dl>
  );
}

function ResultCell({ result }: { result: RecentRequestResult }) {
  switch (result.kind) {
    case "allowed":
      return <>Allowed</>;
    case "refused":
      return (
        <span className="host-console-state">
          <span className="host-console-deny">Refused</span>
          {result.reason !== null && (
            <span className="host-console-reason">{result.reason}</span>
          )}
        </span>
      );
    case "failed":
      return (
        <span className="host-console-state">
          <span className="host-console-deny">Failed</span>
          <span className="host-console-reason">
            The audit log keeps no reason
          </span>
        </span>
      );
    case "not_completed":
      return <span className="host-console-deny">Not completed</span>;
  }
}

function RequestRow({ row }: { row: RecentRequest }) {
  // every string from the audit log is text here: a workspace is never a link
  return (
    <tr>
      <td title={formatAbsoluteTime(row.timestamp)}>
        {formatShortDateTime(row.timestamp)}
      </td>
      <td className="mono">{row.request}</td>
      <td className="mono">{row.workspace}</td>
      <td>
        <ResultCell result={row.result} />
      </td>
    </tr>
  );
}

function RecentRequestsBody({ recent }: { recent: Exclude<RecentRead, null> }) {
  if (recent.kind === "loading") {
    return <div className="loading">Loading</div>;
  }
  if (recent.kind === "denied") {
    return (
      <p className="host-console-gone">
        Your grants do not allow reading the root's audit log.
      </p>
    );
  }
  if (recent.kind === "failed") {
    return (
      <p className="host-console-gone">
        The recent requests could not be read just now: {recent.message}
      </p>
    );
  }
  if (recent.recent.requests.length === 0) {
    return (
      <p className="host-console-gone">
        No workspace requests in the last 24 hours.
      </p>
    );
  }
  return (
    <div className="table-wrap">
      <table className="data-table host-console-table">
        <thead>
          <tr>
            <th>When</th>
            <th>Request</th>
            <th>Workspace</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {recent.recent.requests.map((row) => (
            <RequestRow key={row.id} row={row} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RecentRequestsPanel(
  { recent, onNavigate }: {
    recent: Exclude<RecentRead, null>;
    onNavigate: (view: ConsoleView) => void;
  },
) {
  return (
    <section
      className="panel host-console-host"
      aria-label="Recent lifecycle requests"
    >
      <div className="panel-header">
        <div className="panel-title">Recent lifecycle requests</div>
        <a
          href={consoleViewPath("activity")}
          className="btn-sm"
          onClick={(e) => {
            if (!isPlainLeftClick(e)) return;
            e.preventDefault();
            onNavigate("activity");
          }}
        >
          All activity
        </a>
      </div>
      <p className="host-console-note">
        A terminal's swamp serve starts its workspace without a request to the
        root, so that start is not listed.
      </p>
      <RecentRequestsBody recent={recent} />
    </section>
  );
}

export function HostView(
  {
    read,
    health,
    serverVersion,
    authMode,
    copy,
    onRefresh,
    recent = null,
    onNavigate = () => {},
    now = Date.now(),
  }: {
    read: HostRead;
    health: RootHealth;
    serverVersion: ServerVersion | null;
    authMode: AuthMode | null;
    copy: CopyFn;
    onRefresh: () => void;
    recent?: RecentRead;
    onNavigate?: (view: ConsoleView) => void;
    now?: number;
  },
) {
  const startedBy = read.kind === "read" && read.record?.kind === "found"
    ? read.record.startedBy
    : null;
  return (
    <>
      <div className="page-header">
        <h1>Host</h1>
        <button
          type="button"
          className="btn-sm"
          onClick={onRefresh}
          disabled={read.kind === "loading"}
        >
          Refresh
        </button>
      </div>
      <section className="panel host-console-host" aria-label="Host record">
        <div className="panel-header">
          <div className="panel-title">Host</div>
        </div>
        <HostRecordFacts read={read} now={now} />
      </section>
      <section className="panel host-console-host" aria-label="Root">
        <div className="panel-header">
          <div className="panel-title">This page's serve</div>
        </div>
        <RootFacts
          health={health}
          serverVersion={serverVersion}
          authMode={authMode}
        />
      </section>
      {recent !== null && (
        <RecentRequestsPanel recent={recent} onNavigate={onNavigate} />
      )}
      <section className="panel host-console-host" aria-label="Commands">
        <div className="panel-header">
          <div className="panel-title">Manage the host</div>
        </div>
        <p className="host-console-note">
          Run these on the host's machine, as the user that runs the host: they
          act on that user's host. Stopping the host takes this page down with
          it, so it is a command, not a button.
        </p>
        <ul className="host-console-commands">
          {hostCommands(startedBy).map(({ command, what }) => (
            <li key={command}>
              <code className="mono">{command}</code>
              <span className="host-console-reason">{what}</span>
              <CopyButton text={command} label="Copy" copy={copy} />
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** null until Activity is known, so a caller not allowed it never sends a refused audit.query */
function useRecentRequests(
  request: Request,
  activity: boolean | null,
  generation: number,
): RecentRead {
  const [recent, setRecent] = useState<RecentRead>(null);
  useEffect(() => {
    if (activity !== true) {
      setRecent(null);
      return;
    }
    let current = true;
    setRecent({ kind: "loading" });
    readRecentRequests(request, Date.now()).then(
      (read) => {
        if (current) setRecent({ kind: "read", recent: read });
      },
      (error) => {
        if (!current) return;
        const failed = activityReadOfError(error);
        setRecent(
          failed.kind === "failed"
            ? { kind: "failed", message: failed.message }
            : { kind: "denied" },
        );
      },
    );
    return () => {
      current = false;
    };
  }, [request, activity, generation]);
  return recent;
}

/** reads host.get, and the recent requests when Activity is allowed, when it opens and on Refresh; it does not poll */
export function HostPage(
  { request, serverVersion, authMode, copy, activity, onNavigate }: {
    request: Request;
    serverVersion: ServerVersion | null;
    authMode: AuthMode | null;
    copy: CopyFn;
    activity: boolean | null;
    onNavigate: (view: ConsoleView) => void;
  },
) {
  const [read, setRead] = useState<HostRead>({ kind: "loading" });
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let current = true;
    setRead({ kind: "loading" });
    request("host.get").then(
      (payload) => {
        if (!current) return;
        setRead({
          kind: "read",
          record: hostRecordOfPayload(payload),
          receivedAt: Date.now(),
        });
      },
      () => {
        if (current) setRead({ kind: "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [request, generation]);
  const onRefresh = useCallback(() => setGeneration((n) => n + 1), []);
  const visible = useDocumentVisible();
  const now = useNow(visibleIntervalMs(CLOCK_INTERVAL_MS, visible));
  const stream = useHealthStream(visible);
  // the clock ticks between snapshots, so the root's start is dated by the snapshot's arrival
  const [arrival, setArrival] = useState(() => ({
    snapshot: stream.health,
    at: Date.now(),
  }));
  if (arrival.snapshot !== stream.health) {
    setArrival({ snapshot: stream.health, at: Date.now() });
  }
  const healthReceivedAt = arrival.snapshot === stream.health
    ? arrival.at
    : Date.now();
  const recent = useRecentRequests(request, activity, generation);
  const health: RootHealth = stream.denied
    ? { kind: "denied" }
    : stream.health === null
    ? { kind: "unknown" }
    : {
      kind: "read",
      ready: stream.health.ready,
      uptimeMs: stream.health.uptimeMs,
      receivedAt: healthReceivedAt,
    };
  return (
    <HostView
      read={read}
      health={health}
      serverVersion={serverVersion}
      authMode={authMode}
      copy={copy}
      onRefresh={onRefresh}
      now={now}
      recent={recent}
      onNavigate={onNavigate}
    />
  );
}

/** the current time, ticking every intervalMs while non-null */
function useNow(intervalMs: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (intervalMs === null) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

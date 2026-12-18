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
  hostRecordOfPayload,
  type HostRecordView,
  type HostStartedBy,
  type HostState,
} from "../../client/host_record.ts";
import {
  instanceStartedAt,
  type ServerVersion,
} from "../../client/server_version.ts";
import {
  useDocumentVisible,
  visibleIntervalMs,
} from "../../client/run_activity.ts";
import { useHealthStream } from "../../client/useHealthStream.ts";
import { formatDuration, formatShortDateTime } from "../../lib/format.ts";
import type { CopyFn } from "../AuditStates.tsx";
import { CopyButton } from "./CopyButton.tsx";

/** what the page has of host.get: a reply carries the time it arrived, to date the uptime by */
export type HostRead =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | {
    readonly kind: "read";
    readonly record: HostRecordView | null;
    readonly receivedAt: number;
  };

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

interface HostCommand {
  readonly command: string;
  readonly what: string;
}

const STARTED_BY_LABELS: Readonly<Record<HostStartedBy, string>> = {
  detached: "In the background (detached)",
  daemon: "The OS service (daemon)",
  foreground: "A terminal (foreground)",
};

const STATE_LABELS: Readonly<Record<HostState, string>> = {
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

function recordLabel(record: HostRecordView & { kind: "found" }): string {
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
    return (
      <p className="host-console-gone">
        The host record could not be read just now.
      </p>
    );
  }
  const { record } = read;
  if (record.kind === "absent") {
    return (
      <p className="host-console-gone">
        The host has written no record yet.
      </p>
    );
  }
  if (record.kind === "unreadable") {
    return (
      <p className="host-console-gone">
        The host record is unreadable. Run swamp serve host status on the host's
        machine to see why.
      </p>
    );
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

export function HostView(
  { read, health, serverVersion, authMode, copy, onRefresh, now = Date.now() }:
    {
      read: HostRead;
      health: RootHealth;
      serverVersion: ServerVersion | null;
      authMode: AuthMode | null;
      copy: CopyFn;
      onRefresh: () => void;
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

/** reads host.get when it opens and on Refresh; it does not poll */
export function HostPage(
  { request, serverVersion, authMode, copy }: {
    request: (type: string) => Promise<unknown>;
    serverVersion: ServerVersion | null;
    authMode: AuthMode | null;
    copy: CopyFn;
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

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
import type { HostStartedBy } from "../../client/host_record.ts";
import type { HostRead } from "../../client/host_strip_read.ts";
import { formatDuration } from "../../lib/format.ts";
import {
  hostUptimeAt,
  RECORD_ABSENT,
  RECORD_FAILED,
  RECORD_UNREADABLE,
  recordLabel,
  STATE_LABELS,
} from "./HostView.tsx";

export type StripTone = "ok" | "busy" | "idle" | "bad";

export type HostStripFacts =
  | {
    readonly kind: "facts";
    readonly tone: StripTone;
    readonly state: string;
    readonly address: string;
    readonly detail: string;
  }
  | { readonly kind: "note"; readonly tone: StripTone; readonly text: string };

const STARTED_BY: Readonly<Record<HostStartedBy, string>> = {
  detached: "started detached",
  daemon: "started by the OS service",
  foreground: "started in a terminal",
};

/** what the strip says of a host.get read, with the uptime carried forward to now */
export function hostStripFacts(read: HostRead, now: number): HostStripFacts {
  if (read.kind === "loading") {
    return { kind: "note", tone: "idle", text: "reading" };
  }
  if (read.kind === "failed" || read.record === null) {
    return { kind: "note", tone: "bad", text: RECORD_FAILED };
  }
  const { record } = read;
  if (record.kind === "absent") {
    return { kind: "note", tone: "idle", text: RECORD_ABSENT };
  }
  if (record.kind === "unreadable") {
    return { kind: "note", tone: "bad", text: RECORD_UNREADABLE };
  }
  if (!record.live) {
    return { kind: "note", tone: "idle", text: recordLabel(record) };
  }
  const parts = [`v${record.version}`, STARTED_BY[record.startedBy]];
  if (record.uptimeMs !== null) {
    parts.push(
      `up ${
        formatDuration(hostUptimeAt(record.uptimeMs, read.receivedAt, now))
      }`,
    );
  }
  return {
    kind: "facts",
    tone: record.state === "listening"
      ? "ok"
      : record.state === "stopped"
      ? "idle"
      : "busy",
    state: `Host ${STATE_LABELS[record.state].toLowerCase()}`,
    address: record.address,
    detail: parts.join(" · "),
  };
}

export function HostStrip(
  { read, authMode, now = Date.now() }: {
    read: HostRead;
    authMode: string | null;
    now?: number;
  },
) {
  const facts = hostStripFacts(read, now);
  // every string from the reply is text here: an address is never a link
  return (
    <section
      className={`host-console-strip tone-${facts.tone}`}
      aria-label="Host"
    >
      <span className="host-console-strip-dot" aria-hidden="true" />
      {facts.kind === "note"
        ? (
          <span className="host-console-strip-state">
            Host: {facts.text}
          </span>
        )
        : (
          <>
            <span className="host-console-strip-state">{facts.state}</span>
            <code
              className="mono host-console-strip-address"
              title={facts.address}
            >
              {facts.address}
            </code>
            <span className="host-console-strip-detail">{facts.detail}</span>
          </>
        )}
      {authMode !== null && (
        <span className="host-console-strip-auth">
          Root auth: <strong>{authMode}</strong>
        </span>
      )}
    </section>
  );
}

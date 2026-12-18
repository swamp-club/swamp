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
import { useEffect, useRef } from "react";
import {
  logEndText,
  logFollowing,
  type LogLine,
  logRefusalText,
  logRetryable,
  type LogTail,
  logText,
} from "../../client/host_console_log.ts";
import { formatAbsoluteTime, pluralize } from "../../lib/format.ts";

/** a class from a fixed set, so no server string reaches the markup's classes */
function levelClass(level: string): string {
  const lower = level.toLowerCase();
  if (lower === "error" || lower === "fatal") return " is-error";
  if (lower === "warning" || lower === "warn") return " is-warning";
  return "";
}

function clockOf(time: string): string {
  const d = new Date(time);
  if (Number.isNaN(d.getTime())) return time;
  return d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

// how close to the bottom still counts as reading the newest line
const PINNED_SLACK_PX = 8;

function LogLines({ lines }: { lines: readonly LogLine[] }) {
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (el !== null && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div
      ref={box}
      className="host-console-log-lines"
      role="log"
      aria-live="off"
      tabIndex={0}
      onScroll={() => {
        const el = box.current;
        if (el === null) return;
        pinned.current =
          el.scrollHeight - el.scrollTop - el.clientHeight <= PINNED_SLACK_PX;
      }}
    >
      {lines.map((line) => (
        <div
          key={line.seq}
          className={`host-console-log-line${levelClass(line.level)}`}
        >
          <time dateTime={line.time} title={formatAbsoluteTime(line.time)}>
            {clockOf(line.time)}
          </time>
          <span className="host-console-log-level">{line.level}</span>
          <span className="host-console-log-source">{line.source}</span>
          <span className="host-console-log-message">
            {logText(line.message)}
          </span>
        </div>
      ))}
    </div>
  );
}

function Notes({ tail }: { tail: Extract<LogTail, { kind: "lines" }> }) {
  const notes: string[] = [];
  if (tail.dropped > 0) {
    notes.push(
      `${pluralize(tail.dropped, "earlier line")} no longer kept on this page.`,
    );
  }
  if (tail.skipped > 0) {
    notes.push(
      `${pluralize(tail.skipped, "line")} not written by the host, not shown.`,
    );
  }
  if (tail.truncated) {
    notes.push("A limit on the host cut some lines or left some out.");
  }
  if (notes.length === 0) return null;
  return (
    <ul className="host-console-log-notes">
      {notes.map((note) => <li key={note}>{note}</li>)}
    </ul>
  );
}

function problemOf(tail: LogTail, name: string): string | null {
  if (tail.kind === "refused") return logRefusalText(tail.refusal, name);
  if (tail.kind === "lines" && tail.ended !== null) {
    return logEndText(tail.ended, name);
  }
  return null;
}

// auth mode none allows every request, so no grant applies there
function WhoMayRead(
  { name, authMode }: { name: string; authMode: string | null },
) {
  return (
    <p className="host-console-note">
      {authMode === "none"
        ? "In auth mode none, anyone who can reach the host may read it."
        : (
          <>
            Reading it needs read on{" "}
            <span className="mono">workspace-log:{name}</span>; the root's
            admins pass unless a deny refuses them.
          </>
        )} Each read is audited.
    </p>
  );
}

export function WorkspaceLog(
  { name, tail, onRetry, authMode }: {
    name: string;
    tail: LogTail;
    onRetry: () => void;
    /** the root's auth mode; null until known */
    authMode: string | null;
  },
) {
  const problem = problemOf(tail, name);
  const status = tail.kind === "loading"
    ? "Loading"
    : logFollowing(tail)
    ? "Following"
    : "Stopped";
  return (
    <section className="host-console-log" aria-label={`Log of ${name}`}>
      <div className="host-console-log-header">
        <h3 className="host-console-log-title">Log</h3>
        <span className="host-console-log-status">{status}</span>
      </div>
      <WhoMayRead name={name} authMode={authMode} />
      <p className="sw-sr-only" role="status" aria-live="polite">
        {problem ?? ""}
      </p>
      {tail.kind === "loading"
        ? <div className="loading">Loading log…</div>
        : tail.kind === "lines" && (
          <>
            {tail.lines.length === 0
              ? (
                <p className="host-console-note">
                  No log lines yet. A workspace that has not run has no log.
                </p>
              )
              : <LogLines lines={tail.lines} />}
            <Notes tail={tail} />
          </>
        )}
      {problem !== null && (
        <div className="host-console-log-problem">
          {/* the live region above carries the same text, so a screen reader hears it once */}
          <p className="host-console-note" aria-hidden="true">{problem}</p>
          {logRetryable(tail) && (
            <button type="button" className="btn-sm" onClick={onRetry}>
              Follow again
            </button>
          )}
        </div>
      )}
    </section>
  );
}

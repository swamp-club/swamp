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
import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  logAnchorIndex,
  logCopyText,
  logEndText,
  type LogFilter,
  logFiltering,
  logFollowing,
  type LogLine,
  logRefusalText,
  logRetryable,
  type LogTail,
  logTone,
  NO_LOG_FILTER,
  shownLogLines,
} from "../../client/host_console_log.ts";
import {
  formatAbsoluteTime,
  formatCount,
  pluralize,
} from "../../lib/format.ts";
import type { CopyFn } from "../AuditStates.tsx";
import { CopyButton } from "./CopyButton.tsx";

function clockOf(time: string): string {
  const d = new Date(time);
  if (Number.isNaN(d.getTime())) return time;
  return d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

const LogRow = memo(function LogRow({ line }: { line: LogLine }) {
  const tone = logTone(line.level);
  return (
    <div
      className={`host-console-log-line${tone === null ? "" : ` is-${tone}`}`}
    >
      <time dateTime={line.time} title={formatAbsoluteTime(line.time)}>
        {clockOf(line.time)}
      </time>{" "}
      <span className="host-console-log-level">{line.level}</span>{" "}
      <span className="host-console-log-source">{line.source}</span>{" "}
      <span className="host-console-log-message">{line.message}</span>
    </div>
  );
});

// how close to the bottom still counts as reading the newest line
const PINNED_SLACK_PX = 8;

interface Anchor {
  readonly seq: number;
  /** from the top of the box to the top of the line */
  readonly offset: number;
}

interface LogScroll {
  readonly box: RefObject<HTMLDivElement | null>;
  readonly onScroll: () => void;
  /** notes the line being read, to be called before the filter changes */
  readonly beforeFilter: () => void;
}

/** follows the newest line while the box is at its end; a filter taken away leaves the line being read in place */
function useLogScroll(
  lines: readonly LogLine[],
  filter: LogFilter,
): LogScroll {
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const anchor = useRef<Anchor | null>(null);
  const shown = useRef(lines);
  useLayoutEffect(() => {
    shown.current = lines;
    const el = box.current;
    // the anchor is kept while nothing matches, for when lines show again
    if (el === null) return;
    const kept = anchor.current;
    anchor.current = null;
    if (kept !== null && !(logFiltering(filter) && pinned.current)) {
      const row = el.children[logAnchorIndex(lines, kept.seq)];
      if (row instanceof HTMLElement) {
        el.scrollTop = row.offsetTop - kept.offset;
      }
      pinned.current = atEnd(el);
    } else if (pinned.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines, filter]);
  const onScroll = useCallback(() => {
    if (box.current !== null) pinned.current = atEnd(box.current);
  }, []);
  const beforeFilter = useCallback(() => {
    const el = box.current;
    if (el === null) return;
    const at = [...el.children].findIndex((row) =>
      row instanceof HTMLElement &&
      row.offsetTop + row.offsetHeight > el.scrollTop
    );
    const row = el.children[at];
    const line = shown.current[at];
    anchor.current = row instanceof HTMLElement && line !== undefined
      ? { seq: line.seq, offset: row.offsetTop - el.scrollTop }
      : null;
  }, []);
  return { box, onScroll, beforeFilter };
}

function atEnd(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= PINNED_SLACK_PX;
}

function LogLines(
  { lines, scroll }: { lines: readonly LogLine[]; scroll: LogScroll },
) {
  return (
    <div
      ref={scroll.box}
      className="host-console-log-lines"
      role="log"
      aria-live="off"
      tabIndex={0}
      onScroll={scroll.onScroll}
    >
      {lines.map((line) => <LogRow key={line.seq} line={line} />)}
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
    <details className="host-console-log-access">
      <summary>Who can read this</summary>
      <p>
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
    </details>
  );
}

function LogTools(
  { filter, onFilter, shown, total, copy }: {
    filter: LogFilter;
    onFilter: (filter: LogFilter) => void;
    shown: readonly LogLine[];
    total: number;
    copy: CopyFn;
  },
) {
  return (
    <>
      <input
        type="search"
        className="host-console-filter"
        placeholder="Find in log"
        aria-label="Find in log"
        value={filter.find}
        onChange={(e) => onFilter({ ...filter, find: e.target.value })}
        onKeyDown={(e) => {
          // Escape clears the find first; with none it closes the inspector.
          if (e.key !== "Escape" || filter.find === "") return;
          e.preventDefault();
          e.stopPropagation();
          onFilter({ ...filter, find: "" });
        }}
      />
      <label
        className="host-console-log-problems"
        title="Errors, warnings and everything written to stderr"
      >
        <input
          type="checkbox"
          checked={filter.problems}
          onChange={(e) => onFilter({ ...filter, problems: e.target.checked })}
        />
        Problems only
      </label>
      {logFiltering(filter) && (
        <span className="host-console-log-status">
          {formatCount(shown.length)} of {pluralize(total, "line")}
        </span>
      )}
      {shown.length > 0 && (
        <CopyButton
          text={() => logCopyText(shown)}
          label={logFiltering(filter) ? "Copy shown lines" : "Copy log"}
          copy={copy}
        />
      )}
    </>
  );
}

const LOG_ID = "host-console-log";

/** one log is on the page at a time, the open inspector's */
export function showWorkspaceLog(): void {
  const log = document.getElementById(LOG_ID);
  log?.focus({ preventScroll: true });
  log?.scrollIntoView({ block: "nearest" });
}

const NO_LINES: readonly LogLine[] = [];

function Empty({ children }: { children: ReactNode }) {
  return <p className="host-console-log-empty">{children}</p>;
}

/** memoised: the list is read every few seconds, and each read renders the console again */
export const WorkspaceLog = memo(function WorkspaceLog(
  { name, tail, onRetry, authMode, copy, initialFilter = NO_LOG_FILTER }: {
    name: string;
    tail: LogTail;
    onRetry: () => void;
    /** the root's auth mode; null until known */
    authMode: string | null;
    copy: CopyFn;
    initialFilter?: LogFilter;
  },
) {
  const [filter, setFilter] = useState(initialFilter);
  const lines = tail.kind === "lines" ? tail.lines : NO_LINES;
  const shown = useMemo(() => shownLogLines(lines, filter), [lines, filter]);
  const scroll = useLogScroll(shown, filter);
  const onFilter = useCallback((next: LogFilter) => {
    scroll.beforeFilter();
    setFilter(next);
  }, [scroll.beforeFilter]);
  const problem = problemOf(tail, name);
  const status = tail.kind === "loading"
    ? "Loading"
    : logFollowing(tail)
    ? "Following"
    : "Stopped";
  return (
    <section
      id={LOG_ID}
      tabIndex={-1}
      className="host-console-log"
      aria-label={`Log of ${name}`}
    >
      <div className="host-console-log-header">
        <h3 className="host-console-log-title">Log</h3>
        <span className="host-console-log-status">{status}</span>
        {lines.length > 0 && (
          <LogTools
            filter={filter}
            onFilter={onFilter}
            shown={shown}
            total={lines.length}
            copy={copy}
          />
        )}
        <WhoMayRead name={name} authMode={authMode} />
      </div>
      <p className="sw-sr-only" role="status" aria-live="polite">
        {problem ?? ""}
      </p>
      {tail.kind === "loading"
        ? <div className="loading">Loading log…</div>
        : tail.kind === "lines" && (
          <>
            {lines.length === 0
              ? (
                <Empty>
                  No log lines yet. A workspace that has not run has no log.
                </Empty>
              )
              : shown.length === 0
              ? (
                <Empty>
                  {filter.find.trim() === ""
                    ? "No problems in these lines."
                    : "No lines match."}
                </Empty>
              )
              : <LogLines lines={shown} scroll={scroll} />}
            <Notes tail={tail} />
          </>
        )}
      {problem !== null && (
        <div className="host-console-log-problem">
          {/* the live region above carries the same text, so a screen reader hears it once */}
          <p aria-hidden="true">{problem}</p>
          {logRetryable(tail) && (
            <button type="button" className="btn-sm" onClick={onRetry}>
              Follow again
            </button>
          )}
        </div>
      )}
    </section>
  );
});

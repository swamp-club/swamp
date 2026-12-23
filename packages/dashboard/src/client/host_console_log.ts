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

import { type FollowHandlers, requestErrorInfo } from "./stream.ts";

/** the lines the first reply asks for, the most serve's MAX_LOG_LINES allows */
export const LOG_TAIL_LINES = 1000;
/** the page keeps the newest lines within both limits, since a message runs to 16 KiB */
export const LOG_KEEP_LINES = 2000;
export const LOG_KEEP_CHARS = 1024 * 1024;

export interface LogLine {
  /** a running number, the line's key while older lines are dropped */
  readonly seq: number;
  readonly time: string;
  readonly source: string;
  readonly level: string;
  readonly message: string;
}

export interface LogBatch {
  readonly name: string;
  readonly lines: readonly Omit<LogLine, "seq">[];
  readonly skipped: number;
  readonly truncated: boolean;
  readonly following: boolean;
}

export type LogRefusal = "denied" | "unavailable" | "error";

export type LogEnd =
  | "access"
  | "deleted"
  | "owner_changed"
  | "session_ended"
  | "lagged"
  | "closed"
  | "error";

export type LogTail =
  | { readonly kind: "loading" }
  | { readonly kind: "refused"; readonly refusal: LogRefusal }
  | {
    readonly kind: "lines";
    readonly lines: readonly LogLine[];
    readonly chars: number;
    readonly nextSeq: number;
    /** older lines the page no longer keeps */
    readonly dropped: number;
    /** lines that were not the host's JSON */
    readonly skipped: number;
    /** a limit on the server cut a message or left out lines */
    readonly truncated: boolean;
    readonly ended: LogEnd | null;
  };

export type LogEvent =
  | { readonly type: "reply"; readonly payload: unknown }
  | { readonly type: "failed"; readonly error: unknown };

export const LOG_LOADING: LogTail = { kind: "loading" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lineOf(value: unknown): Omit<LogLine, "seq"> | null {
  if (!isRecord(value)) return null;
  const { time, source, level, message } = value;
  if (
    typeof time !== "string" || typeof source !== "string" ||
    typeof level !== "string" || typeof message !== "string"
  ) return null;
  // cleaned here so what the page shows, finds and copies is the same text
  return {
    time: logText(time),
    source: logText(source),
    level: logText(level),
    message: logText(message),
  };
}

/** null for anything that is not a workspace.log reply; malformed lines are dropped */
export function parseWorkspaceLogReply(payload: unknown): LogBatch | null {
  const data = isRecord(payload) ? payload.data : undefined;
  if (!isRecord(data)) return null;
  const { name, lines, skipped, truncated, following } = data;
  if (
    typeof name !== "string" || !Array.isArray(lines) ||
    typeof skipped !== "number" || !Number.isFinite(skipped) ||
    typeof truncated !== "boolean" || typeof following !== "boolean"
  ) return null;
  const parsed: Omit<LogLine, "seq">[] = [];
  for (const entry of lines) {
    const line = lineOf(entry);
    if (line !== null) parsed.push(line);
  }
  return {
    name,
    lines: parsed,
    skipped: Math.max(0, Math.trunc(skipped)),
    truncated,
    following,
  };
}

const DENIED_CODES = new Set([
  "unauthorized",
  "forbidden",
  "access_not_configured",
]);
const LOG_UNAVAILABLE_CODE = "log_unavailable";
const LOG_FOLLOW_ENDED_CODE = "log_follow_ended";
const FOLLOW_END_REASONS: ReadonlySet<string> = new Set<LogEnd>([
  "access",
  "deleted",
  "owner_changed",
  "session_ended",
  "lagged",
]);

/** the root refused the caller, so asking again gets the same answer and one more denial in its audit log */
export function isDenied(error: unknown): boolean {
  const code = requestErrorInfo(error)?.code;
  return code !== undefined && DENIED_CODES.has(code);
}

function refusalOf(error: unknown): LogRefusal {
  if (isDenied(error)) return "denied";
  const code = requestErrorInfo(error)?.code;
  if (code === LOG_UNAVAILABLE_CODE) return "unavailable";
  return "error";
}

function endOf(error: unknown): LogEnd {
  const info = requestErrorInfo(error);
  if (info === null) return "closed";
  if (
    info.code === LOG_FOLLOW_ENDED_CODE && info.reason !== undefined &&
    FOLLOW_END_REASONS.has(info.reason)
  ) return info.reason as LogEnd;
  return "error";
}

function append(
  tail: Extract<LogTail, { kind: "lines" }>,
  batch: LogBatch,
): Extract<LogTail, { kind: "lines" }> {
  let seq = tail.nextSeq;
  let chars = tail.chars;
  const lines = [...tail.lines];
  for (const line of batch.lines) {
    lines.push({ seq: seq++, ...line });
    chars += line.message.length;
  }
  let cut = 0;
  while (
    lines.length - cut > LOG_KEEP_LINES ||
    (chars > LOG_KEEP_CHARS && lines.length - cut > 1)
  ) {
    chars -= lines[cut].message.length;
    cut++;
  }
  return {
    ...tail,
    lines: cut === 0 ? lines : lines.slice(cut),
    chars,
    nextSeq: seq,
    dropped: tail.dropped + cut,
    skipped: tail.skipped + batch.skipped,
    truncated: tail.truncated || batch.truncated,
  };
}

const EMPTY_LINES: Extract<LogTail, { kind: "lines" }> = {
  kind: "lines",
  lines: [],
  chars: 0,
  nextSeq: 0,
  dropped: 0,
  skipped: 0,
  truncated: false,
  ended: null,
};

/** an error before the first reply refuses the read; one after it ends the follow */
export function nextLogTail(tail: LogTail, event: LogEvent): LogTail {
  if (event.type === "reply") {
    if (tail.kind === "refused") return tail;
    if (tail.kind === "lines" && tail.ended !== null) return tail;
    const batch = parseWorkspaceLogReply(event.payload);
    if (batch === null) {
      return tail.kind === "loading"
        ? { kind: "refused", refusal: "error" }
        : tail;
    }
    return append(tail.kind === "lines" ? tail : EMPTY_LINES, batch);
  }
  if (tail.kind === "loading") {
    return { kind: "refused", refusal: refusalOf(event.error) };
  }
  if (tail.kind === "refused" || tail.ended !== null) return tail;
  return { ...tail, ended: endOf(event.error) };
}

/** the follow is still sending lines */
export function logFollowing(tail: LogTail): boolean {
  return tail.kind === "lines" && tail.ended === null;
}

export function logRefusalText(refusal: LogRefusal, name: string): string {
  switch (refusal) {
    case "denied":
      return `You may not read the log of workspace ${name}. It needs read on workspace-log:${name}.`;
    case "unavailable":
      return "The host cannot confirm which folder this log belongs to just now.";
    case "error":
      return "The log could not be read.";
  }
}

export function logEndText(end: LogEnd, name: string): string {
  switch (end) {
    case "access":
      return `You may no longer read the log of workspace ${name}.`;
    case "deleted":
      return `Workspace ${name} was deleted.`;
    case "owner_changed":
      return `Workspace ${name} now serves another folder.`;
    case "session_ended":
      return "Your sign-in expired. Sign in again, then follow again.";
    case "lagged":
      return "The log ran ahead of this page. Follow again to catch up.";
    case "closed":
      return "The connection to the host dropped.";
    case "error":
      return "The host stopped sending this log.";
  }
}

/** a retry can help: not for a denial, which needs a grant, nor a log gone with its workspace */
export function logRetryable(tail: LogTail): boolean {
  if (tail.kind === "refused") return tail.refusal !== "denied";
  if (tail.kind === "lines" && tail.ended !== null) {
    return tail.ended !== "deleted" && tail.ended !== "owner_changed";
  }
  return false;
}

// a serve's raw stderr can carry terminal escapes that would garble the panel
const ANSI_ESCAPE =
  // deno-lint-ignore no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x9d[^\x07\x9c]*(?:\x07|\x9c)?|\x1b[@-_]/g;
// deno-lint-ignore no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** the message as text to show: escapes and control characters removed, tabs and newlines kept */
export function logText(message: string): string {
  return message.replace(ANSI_ESCAPE, "").replace(CONTROL, "");
}

export type LogTone = "error" | "warning" | null;

export function logTone(level: string): LogTone {
  switch (level.toLowerCase()) {
    case "error":
    case "fatal":
      return "error";
    case "warning":
    case "warn":
      return "warning";
    default:
      return null;
  }
}

/** the host records a serve's stderr at level info, so its source counts too */
export function isProblemLine(line: LogLine): boolean {
  return line.source === "stderr" || logTone(line.level) !== null;
}

export interface LogFilter {
  readonly find: string;
  readonly problems: boolean;
}

export const NO_LOG_FILTER: LogFilter = { find: "", problems: false };

export function logFiltering(filter: LogFilter): boolean {
  return filter.problems || filter.find.trim() !== "";
}

/** the lines the filter keeps, as the same objects; find ignores case */
export function shownLogLines(
  lines: readonly LogLine[],
  filter: LogFilter,
): readonly LogLine[] {
  if (!logFiltering(filter)) return lines;
  const find = filter.find.trim().toLowerCase();
  return lines.filter((line) =>
    (!filter.problems || isProblemLine(line)) &&
    (find === "" || line.message.toLowerCase().includes(find))
  );
}

export function logCopyText(lines: readonly LogLine[]): string {
  return lines.map((line) =>
    `${line.time} ${line.level} ${line.source} ${line.message}\n`
  ).join("");
}

/** the line to keep in place when the filter changes: the one with this seq, else the next, else the last */
export function logAnchorIndex(lines: readonly LogLine[], seq: number): number {
  const at = lines.findIndex((line) => line.seq >= seq);
  return at === -1 ? lines.length - 1 : at;
}

export type FollowFn = (
  type: string,
  payload: Record<string, unknown>,
  handlers: FollowHandlers,
) => () => void;

export interface HeldLogTail {
  readonly key: string;
  readonly tail: LogTail;
}

/** a tail held for an earlier selection or retry is never shown under the current key */
export function logTailFor(
  held: HeldLogTail | null,
  key: string | null,
): LogTail {
  return held !== null && held.key === key ? held.tail : LOG_LOADING;
}

/** null while no follow should run; a new key starts a new follow */
export function logFollowKey(
  selected: string | null,
  listed: boolean,
  attempt: number,
): string | null {
  return selected === null || !listed ? null : `${attempt}:${selected}`;
}

/** follows one workspace's log, reporting each tail; after the stop it reports nothing */
export function followWorkspaceLog(
  follow: FollowFn,
  name: string,
  onTail: (tail: LogTail) => void,
): () => void {
  let tail = LOG_LOADING;
  let live = true;
  onTail(tail);
  const update = (event: LogEvent) => {
    if (!live) return;
    tail = nextLogTail(tail, event);
    onTail(tail);
  };
  const stop = follow(
    "workspace.log",
    { name, lines: LOG_TAIL_LINES, follow: true },
    {
      onReply: (payload) => update({ type: "reply", payload }),
      onEnd: (error) => update({ type: "failed", error }),
    },
  );
  return () => {
    live = false;
    stop();
  };
}

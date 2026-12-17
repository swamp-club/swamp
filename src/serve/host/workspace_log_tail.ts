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
  parseWorkspaceLogLine,
  type WorkspaceLogLine,
  type WorkspaceLogPosition,
} from "./workspace_log_follower.ts";

export interface WorkspaceLogTail {
  /** oldest first */
  readonly lines: WorkspaceLogLine[];
  /** lines among those read that were not the host's JSON */
  readonly skipped: number;
  /** fewer lines than asked were read for the scan limit, or a message or older lines were cut for the reply's */
  readonly truncated: boolean;
  /** just past the last complete line of the current file, where a follow starts */
  readonly end: WorkspaceLogPosition;
}

export interface WorkspaceLogTailLimits {
  readonly lines: number;
  /** bytes read from the two files together */
  readonly scanBytes: number;
  /** message characters in the reply */
  readonly replyChars: number;
  readonly messageChars: number;
}

const NEWLINE = 0x0a;

/**
 * the last lines of path, then of its previous file path.1 when path holds
 * fewer; null when either is there but not a regular file, or the log rolled
 * twice during the read
 */
export async function readWorkspaceLogTail(
  path: string,
  limits: WorkspaceLogTailLimits,
): Promise<WorkspaceLogTail | null> {
  // a roll during the read could read one file twice, so it is read again once
  const first = await readOnce(path, limits, true);
  const read = first === "rolled" ? await readOnce(path, limits, false) : first;
  return read === "refused" || read === "rolled" ? null : read;
}

async function readOnce(
  path: string,
  limits: WorkspaceLogTailLimits,
  watchRoll: boolean,
): Promise<WorkspaceLogTail | "refused" | "rolled"> {
  const current = await readEnd(path, limits.scanBytes);
  if (current === "refused" || current === "rolled") return current;
  const end: WorkspaceLogPosition = current === null
    ? { identity: null, offset: 0 }
    : { identity: current.identity, offset: current.completeEnd };
  let texts = current?.lines ?? [];
  let cutByScan = current?.cutByScan ?? false;
  const scanned = current?.scanned ?? 0;
  if (
    texts.length < limits.lines && !cutByScan && scanned >= limits.scanBytes
  ) {
    // the budget went on the current file, so the previous one is left unread
    cutByScan = await lstatOrNull(`${path}.1`) !== null;
  } else if (texts.length < limits.lines && !cutByScan) {
    const previous = await readEnd(`${path}.1`, limits.scanBytes - scanned);
    if (previous === "refused" || previous === "rolled") return previous;
    if (previous !== null) {
      texts = [...previous.lines, ...texts];
      cutByScan = previous.cutByScan;
    }
    const after = await lstatOrNull(path);
    if (watchRoll && current !== null && rolledSince(current, after)) {
      return "rolled";
    }
  }
  const kept = texts.slice(-limits.lines);
  let truncated = cutByScan && texts.length < limits.lines;
  const lines: WorkspaceLogLine[] = [];
  let skipped = 0;
  let chars = 0;
  for (let i = kept.length - 1; i >= 0; i--) {
    let line = parseWorkspaceLogLine(kept[i]);
    if (line === null) {
      skipped++;
      continue;
    }
    if (line.message.length > limits.messageChars) {
      line = { ...line, message: line.message.slice(0, limits.messageChars) };
      truncated = true;
    }
    if (chars + line.message.length > limits.replyChars) {
      truncated = true;
      break;
    }
    chars += line.message.length;
    lines.push(line);
  }
  lines.reverse();
  return { lines, skipped, truncated, end };
}

interface EndRead {
  readonly identity: number | null;
  readonly size: number;
  /** complete lines, oldest first */
  readonly lines: string[];
  /** offset just past the last newline */
  readonly completeEnd: number;
  readonly scanned: number;
  /** the file holds bytes before the window that were not read */
  readonly cutByScan: boolean;
}

async function readEnd(
  path: string,
  budget: number,
): Promise<EndRead | null | "refused" | "rolled"> {
  const info = await lstatOrNull(path);
  if (info === null) return null;
  if (!info.isFile) return "refused";
  using file = await Deno.open(path, { read: true });
  const opened = await file.stat();
  // replaced between the lstat and the open
  if (info.ino !== null && opened.ino !== info.ino) return "rolled";
  const size = opened.size;
  const start = Math.max(0, size - budget);
  // one byte more, to tell whether the window starts on a line's first byte
  const readFrom = Math.max(0, start - 1);
  const bytes = await readRange(file, readFrom, size - readFrom);
  const lastNewline = bytes.lastIndexOf(NEWLINE);
  const completeEnd = lastNewline === -1
    ? readFrom
    : readFrom + lastNewline + 1;
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let from = 0;
  // a window that starts mid-line drops that partial first line
  if (start > 0) {
    const first = bytes.indexOf(NEWLINE);
    from = first === -1 ? bytes.length : first + 1;
  }
  const stop = lastNewline === -1 ? from : lastNewline;
  while (from < stop) {
    let next = bytes.indexOf(NEWLINE, from);
    if (next === -1 || next > stop) next = stop;
    const text = decoder.decode(bytes.subarray(from, next));
    if (text.trim() !== "") lines.push(text);
    from = next + 1;
  }
  return {
    identity: opened.ino,
    size,
    lines,
    completeEnd,
    scanned: bytes.length,
    cutByScan: start > 0,
  };
}

function rolledSince(
  before: EndRead,
  after: Deno.FileInfo | null,
): boolean {
  if (after === null) return true;
  if (before.identity !== null && after.ino !== null) {
    return after.ino !== before.identity;
  }
  return after.size < before.size;
}

async function lstatOrNull(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

async function readRange(
  file: Deno.FsFile,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  await file.seek(offset, Deno.SeekMode.Start);
  const buffer = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const read = await file.read(buffer.subarray(filled));
    if (read === null) break;
    filled += read;
  }
  return buffer.subarray(0, filled);
}

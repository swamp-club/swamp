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

import { z } from "zod";
import { Utf8StreamDecoder } from "../../domain/utf8_stream_decoder.ts";

/** one line of a workspace's log, as the host writes it */
export interface WorkspaceLogLine {
  readonly time: string;
  readonly source: string;
  readonly level: string;
  readonly message: string;
}

export type WorkspaceLogEntry =
  | { readonly kind: "line"; readonly line: WorkspaceLogLine }
  /** lines that were not the host's JSON, counted, never shown */
  | { readonly kind: "skipped"; readonly count: number };

export interface WorkspaceLogFollower {
  /** the complete lines written since the last poll */
  poll(): Promise<WorkspaceLogEntry[]>;
}

/** where a read of the log stopped: identity is the file's inode, null where the OS has none */
export interface WorkspaceLogPosition {
  readonly identity: number | null;
  readonly offset: number;
}

export type WorkspaceLogFollowStart =
  | { readonly fromEnd: boolean }
  | { readonly from: WorkspaceLogPosition };

const LineSchema = z.object({
  time: z.string(),
  source: z.string(),
  level: z.string(),
  message: z.string(),
});

// bounds what one poll holds, so a workspace writing fast cannot grow the owner's memory
const MAX_READ_BYTES = 1024 * 1024;
// a line the host never ends is dropped past this, as the host cuts its own
const MAX_PENDING_CHARS = 1024 * 1024;

/**
 * follows a log the host rolls by renaming it away: a file that shrinks or
 * is replaced is read again from its start
 */
export async function followWorkspaceLog(
  path: string,
  options: WorkspaceLogFollowStart,
): Promise<WorkspaceLogFollower> {
  let identity: number | null = null;
  let offset = 0;
  let pending = "";
  let decoder = new Utf8StreamDecoder();
  if ("from" in options) {
    identity = options.from.identity;
    offset = options.from.offset;
  } else if (options.fromEnd) {
    const info = await statOrNull(path);
    if (info !== null) {
      identity = info.ino;
      offset = info.size;
    }
  }
  const restart = (ino: number | null) => {
    identity = ino;
    offset = 0;
    pending = "";
    decoder = new Utf8StreamDecoder();
  };
  return {
    async poll() {
      const info = await statOrNull(path);
      if (info === null) {
        restart(null);
        return [];
      }
      if (
        info.size < offset ||
        (identity !== null && info.ino !== null && info.ino !== identity)
      ) {
        restart(info.ino);
      }
      identity = info.ino;
      if (info.size === offset) return [];
      const chunk = await readRange(
        path,
        offset,
        Math.min(info.size - offset, MAX_READ_BYTES),
      );
      offset += chunk.length;
      pending += decoder.decode(chunk);
      const parts = pending.split("\n");
      pending = parts.pop() ?? "";
      let skipped = 0;
      if (pending.length > MAX_PENDING_CHARS) {
        pending = "";
        skipped++;
      }
      const entries: WorkspaceLogEntry[] = [];
      for (const part of parts) {
        if (part.trim() === "") continue;
        const line = parseWorkspaceLogLine(part);
        if (line === null) skipped++;
        else entries.push({ kind: "line", line });
      }
      if (skipped > 0) entries.push({ kind: "skipped", count: skipped });
      return entries;
    },
  };
}

/** null for a line that is not the host's JSON */
export function parseWorkspaceLogLine(text: string): WorkspaceLogLine | null {
  try {
    const parsed = LineSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// lstat: the host writes a regular file, so anything else is not its log
async function statOrNull(
  path: string,
): Promise<{ size: number; ino: number | null } | null> {
  try {
    const info = await Deno.lstat(path);
    return info.isFile ? { size: info.size, ino: info.ino } : null;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

async function readRange(
  path: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  using file = await Deno.open(path, { read: true });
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

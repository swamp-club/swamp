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

import { workspaceLogFile } from "./host_layout.ts";
import {
  followWorkspaceLog,
  type WorkspaceLogEntry,
  type WorkspaceLogLine,
  type WorkspaceLogPosition,
} from "./workspace_log_follower.ts";
import {
  readWorkspaceLogTail,
  type WorkspaceLogTail,
} from "./workspace_log_tail.ts";
import { readWorkspaceLogOwner } from "./workspace_logs.ts";

/** bounds one reply: a line may run to 1 MiB, so lines alone bound nothing */
export const WORKSPACE_LOG_LIMITS = {
  scanBytes: 2 * 1024 * 1024,
  replyChars: 512 * 1024,
  messageChars: 16 * 1024,
} as const;

export interface WorkspaceLogBatch {
  readonly lines: WorkspaceLogLine[];
  readonly skipped: number;
  readonly truncated: boolean;
}

/** what libswamp's HostedWorkspaceLogs port asks; host modules reach no libswamp */
export interface WorkspaceLogReader {
  owner(name: string): Promise<string | null>;
  tail(name: string, lines: number): Promise<WorkspaceLogTail | null>;
  follow(
    name: string,
    from: WorkspaceLogPosition,
  ): Promise<{ poll(): Promise<WorkspaceLogBatch> }>;
}

/** a host root's reads of the logs its host writes under stateDir */
export function createWorkspaceLogReader(
  stateDir: string,
): WorkspaceLogReader {
  return {
    owner: (name) => readWorkspaceLogOwner(stateDir, name),
    tail: (name, lines) =>
      readWorkspaceLogTail(workspaceLogFile(stateDir, name), {
        lines,
        ...WORKSPACE_LOG_LIMITS,
      }),
    follow: async (name, from) => {
      const follower = await followWorkspaceLog(
        workspaceLogFile(stateDir, name),
        { from },
      );
      return { poll: async () => batchOf(await follower.poll()) };
    },
  };
}

function batchOf(entries: WorkspaceLogEntry[]): WorkspaceLogBatch {
  const lines = [];
  let skipped = 0;
  let truncated = false;
  const max = WORKSPACE_LOG_LIMITS.messageChars;
  for (const entry of entries) {
    if (entry.kind === "skipped") {
      skipped += entry.count;
    } else if (entry.line.message.length > max) {
      lines.push({ ...entry.line, message: entry.line.message.slice(0, max) });
      truncated = true;
    } else {
      lines.push(entry.line);
    }
  }
  return { lines, skipped, truncated };
}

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

import { UserError } from "../../domain/errors.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import {
  type HostedWorkspaceDeps,
  hostedWorkspaceErrorEvent,
  type HostedWorkspaceLogBatch,
  type HostedWorkspaceLogLine,
  type HostedWorkspaceLogOwner,
  type HostedWorkspaceLogs,
  hostedWorkspaceNames,
  hostedWorkspaceNotFound,
} from "./deps.ts";

export const LOG_UNAVAILABLE_CODE = "log_unavailable";
export const DEFAULT_LOG_LINES = 200;
export const MAX_LOG_LINES = 1000;
// a live serve keeps its folder after the registry moves its name, so the owner alone cannot tell
export const LOG_ROSTER_RECHECK_MS = 5000;

export interface HostedWorkspaceLogData {
  readonly name: string;
  readonly lines: HostedWorkspaceLogLine[];
  readonly skipped: number;
  readonly truncated: boolean;
}

/** why a follow stops: the workspace is going or gone, or its name now serves another folder */
export type HostedWorkspaceLogEnd = "deleted" | "owner_changed";

export interface HostedWorkspaceLogFollow {
  /** null while the log is still this workspace's */
  check(): Promise<HostedWorkspaceLogEnd | null>;
  poll(): Promise<HostedWorkspaceLogBatch>;
}

export interface HostedWorkspaceLogRead {
  readonly data: HostedWorkspaceLogData;
  /** continues from the end of data; lines rolled away before the next poll are lost */
  follow(): Promise<HostedWorkspaceLogFollow>;
}

export type HostedWorkspaceLogEvent =
  | { kind: "completed"; data: HostedWorkspaceLogRead }
  | { kind: "error"; error: SwampError };

function logUnavailable(name: string, why: string): UserError {
  return new UserError(
    `The log of workspace ${name} cannot be read: ${why}.`,
    LOG_UNAVAILABLE_CODE,
  );
}

/**
 * the last lines of a workspace's log, read only while the log's owner names
 * the folder the workspace is registered with
 */
export async function* hostedWorkspaceLog(
  ctx: LibSwampContext,
  deps: HostedWorkspaceDeps,
  input: { name: string; lines?: number },
): AsyncIterable<HostedWorkspaceLogEvent> {
  yield* withGeneratorSpan(
    "swamp.hosted_workspace.log",
    {},
    (async function* () {
      try {
        yield {
          kind: "completed" as const,
          data: await readLog(deps, input),
        };
      } catch (error) {
        yield hostedWorkspaceErrorEvent(ctx, error);
      }
    })(),
  );
}

async function readLog(
  deps: HostedWorkspaceDeps,
  input: { name: string; lines?: number },
): Promise<HostedWorkspaceLogRead> {
  const name = parseWorkspaceName(input.name);
  const count = input.lines ?? DEFAULT_LOG_LINES;
  if (!Number.isInteger(count) || count < 1 || count > MAX_LOG_LINES) {
    throw new UserError(
      `lines must be a whole number from 1 to ${MAX_LOG_LINES}.`,
    );
  }
  const logs = deps.logs;
  if (logs === undefined) {
    throw logUnavailable(name, "only a host console's root reads logs");
  }
  const names = await hostedWorkspaceNames(deps);
  if (!names.all.includes(name)) throw hostedWorkspaceNotFound(name);
  if (await isDeleted(deps, name)) throw hostedWorkspaceNotFound(name);
  const listing = names.workspaces.get(name);
  // only the registry confirms which folder a name serves now
  if (listing === undefined || listing.fromWantedFile) {
    throw logUnavailable(name, "the host cannot confirm its folder just now");
  }
  const folder = listing.folder;
  const before = await logs.owner(name);
  if (before.kind === "not_a_file") {
    throw logUnavailable(name, "its owner file is not one the host wrote");
  }
  if (before.kind === "found" && before.folder !== folder) {
    throw logUnavailable(name, "it was written for another folder");
  }
  // a workspace that has never run has no log yet
  const tail = before.kind === "absent"
    ? {
      lines: [],
      skipped: 0,
      truncated: false,
      end: { identity: null, offset: 0 },
    }
    : await logs.tail(name, count);
  if (tail === null) {
    throw logUnavailable(name, "the file is not one the host wrote");
  }
  // the name may have passed to another folder while the tail was read
  if (
    before.kind === "found" && !ownedBy(await logs.owner(name), folder)
  ) {
    throw logUnavailable(name, "it was written for another folder");
  }
  return {
    data: {
      name,
      lines: tail.lines,
      skipped: tail.skipped,
      truncated: tail.truncated,
    },
    follow: () =>
      followLog(deps, logs, name, folder, before.kind === "found", tail.end),
  };
}

async function followLog(
  deps: HostedWorkspaceDeps,
  logs: HostedWorkspaceLogs,
  name: string,
  folder: string,
  ownedAtRead: boolean,
  from: Parameters<HostedWorkspaceLogs["follow"]>[1],
): Promise<HostedWorkspaceLogFollow> {
  const follower = await logs.follow(name, from);
  let owned = ownedAtRead;
  let rosterReadAt = deps.now().getTime();
  return {
    check: async () => {
      if (await isDeleted(deps, name)) return "deleted";
      const now = deps.now().getTime();
      if (now - rosterReadAt >= LOG_ROSTER_RECHECK_MS) {
        rosterReadAt = now;
        const names = await hostedWorkspaceNames(deps);
        // an unreadable registry says nothing of where the name now points
        if (names.registryRead) {
          const listing = names.workspaces.get(name);
          if (listing === undefined) return "deleted";
          if (listing.folder !== folder) return "owner_changed";
        }
      }
      const owner = await logs.owner(name);
      if (owner.kind === "absent") {
        // the host removes the owner with the log when the workspace goes
        return owned ? "deleted" : null;
      }
      if (!ownedBy(owner, folder)) return "owner_changed";
      owned = true;
      return null;
    },
    // a log with no owner of this folder is not this workspace's, so it is not read
    poll: async () =>
      ownedBy(await logs.owner(name), folder)
        ? await follower.poll()
        : { lines: [], skipped: 0, truncated: false },
  };
}

function ownedBy(owner: HostedWorkspaceLogOwner, folder: string): boolean {
  return owner.kind === "found" && owner.folder === folder;
}

async function isDeleted(
  deps: HostedWorkspaceDeps,
  name: string,
): Promise<boolean> {
  const read = await deps.repository.findByName(name);
  return read.kind === "found" && read.workspace.wanted === "deleted";
}

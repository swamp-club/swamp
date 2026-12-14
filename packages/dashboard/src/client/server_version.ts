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

import { formatShortDateTime } from "../lib/format.ts";

/** What the dashboard shows of a serve's `server.version` reply. */
export interface ServerVersion {
  /** Verbatim, as `swamp version --server` prints it. */
  readonly version: string;
  /** Verbatim, empty on a build that stamped none. */
  readonly gitSha: string;
  /** The version without a `-sha.<x>` tail that repeats the SHA. */
  readonly shortVersion: string;
  /** The repo's registered workspace name, for a serve whose pages carry none. */
  readonly workspaceName?: string;
}

// a server-supplied string longer than this is not a version
const MAX_FIELD_LENGTH = 128;

const MINUTE_MS = 60_000;

function field(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length > MAX_FIELD_LENGTH) return undefined;
  return value;
}

export function serverVersionFrom(reply: unknown): ServerVersion | null {
  if (typeof reply !== "object" || reply === null) return null;
  const record = reply as Record<string, unknown>;
  const version = field(record.version);
  if (version === undefined || version.trim() === "") return null;
  const gitSha = field(record.gitSha)?.trim() ?? "";
  const workspaceName = field(record.workspaceName)?.trim();
  const tail = version.match(/-sha\.([0-9a-f]*)$/);
  const shortVersion = tail !== null && (tail[1] === "" || tail[1] === gitSha)
    ? version.slice(0, tail.index)
    : version;
  return {
    version,
    gitSha,
    shortVersion,
    ...(workspaceName ? { workspaceName } : {}),
  };
}

/**
 * When this instance started, from a health snapshot's uptime: the minute it
 * started in, so a snapshot read a few seconds late still names the same one.
 */
export function instanceStartedAt(uptimeMs: number, now: number): number {
  return Math.floor((now - uptimeMs) / MINUTE_MS) * MINUTE_MS;
}

/** The verbatim build, as `swamp version --server` prints it, and the start. */
export function serverVersionTitle(
  serverVersion: ServerVersion,
  uptimeMs: number | null,
  now: number = Date.now(),
): string {
  const build = serverVersion.gitSha === ""
    ? `swamp ${serverVersion.version}`
    : `swamp ${serverVersion.version} (${serverVersion.gitSha})`;
  if (uptimeMs === null) return build;
  return `${build}, started ${
    formatShortDateTime(instanceStartedAt(uptimeMs, now))
  }`;
}

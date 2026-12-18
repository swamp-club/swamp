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

import type {
  HostStartedBy,
  HostState,
} from "../../domain/serve/host_record.ts";
import type { HostStatusRecord } from "./host_status.ts";

/** no pid and no read error, which can name a host path */
export type HostGetData =
  | {
    kind: "found";
    address: string;
    version: string;
    startedBy: HostStartedBy;
    state: HostState;
    /** false for a stopped host, or one that died without saying so */
    live: boolean;
    /** null unless live and its start can be read as a time */
    uptimeMs: number | null;
    capabilities: readonly string[];
  }
  | { kind: "absent" }
  | { kind: "unreadable" };

// the record is a file any process of the host's user can write, and any admitted caller reads the reply
const CAPABILITY_TOKEN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_CAPABILITIES = 16;

function capabilitiesShown(capabilities: readonly string[]): string[] {
  return capabilities.filter((name) => CAPABILITY_TOKEN.test(name)).slice(
    0,
    MAX_CAPABILITIES,
  );
}

export function hostGetData(
  read: HostStatusRecord,
  now: number,
  startedAtOf: (token: string) => number | undefined,
): HostGetData {
  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "unreadable") return { kind: "unreadable" };
  const { record } = read;
  const live = read.liveness === "live";
  const startedAt = live && record.processStart !== undefined
    ? startedAtOf(record.processStart)
    : undefined;
  return {
    kind: "found",
    address: record.address,
    version: record.version,
    startedBy: record.startedBy,
    state: record.state,
    live,
    // a clock stepped back since the start reads as just started
    uptimeMs: startedAt === undefined ? null : Math.max(0, now - startedAt),
    capabilities: capabilitiesShown(record.capabilities),
  };
}

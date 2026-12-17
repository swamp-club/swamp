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
  HostedWorkspaceStart,
  HostedWorkspaceWanted,
} from "./hosted_workspace.ts";

/** the reason a host writes when it stopped an attached workspace no terminal holds */
export const NO_OWNER_REASON = "no owner";

export type HostedWorkspaceHeldBy =
  | "background"
  | "not_running"
  | "stopped_by_terminal"
  | "terminal_closed"
  | "terminal";

/** the first row of the host console's held-by table that matches */
export function heldByOf(read: {
  readonly start: HostedWorkspaceStart | null;
  readonly wanted: HostedWorkspaceWanted;
  /** undefined before the host has written a status */
  readonly statusReason: string | null | undefined;
}): HostedWorkspaceHeldBy {
  if (read.wanted === "deleted") return "not_running";
  if (read.start === null) {
    return read.wanted === "active" ? "background" : "not_running";
  }
  if (read.statusReason === undefined) return "not_running";
  if (read.wanted === "suspended") return "stopped_by_terminal";
  if (read.statusReason === NO_OWNER_REASON) return "terminal_closed";
  return "terminal";
}

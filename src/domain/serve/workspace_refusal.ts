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

/** why the host will not run a workspace, for a reader who may not see the host's own words */
export const HOSTED_WORKSPACE_REFUSALS = [
  "auth_none",
  "not_created_here",
  "folder_mismatch",
  "not_a_repo",
  "holds_oauth_secret",
  "env_file_refused",
  "owner_env_missing",
  "owner_env_refused",
] as const;

export type HostedWorkspaceRefusal = typeof HOSTED_WORKSPACE_REFUSALS[number];

/** the reason can hold host paths; the cause never does */
export interface WorkspaceRefusal {
  /** null when there is no more to say than the reason */
  readonly cause: HostedWorkspaceRefusal | null;
  readonly reason: string;
}

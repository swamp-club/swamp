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

/**
 * The Deployment panel's pill: the mode in words, coloured by how durable it
 * is. The run-status words that pick the colour are never shown.
 */
export function deploymentPill(
  mode: string,
): { status: string; label: string } {
  switch (mode) {
    case "durable":
      return { status: "succeeded", label: "durable" };
    case "durable (limited)":
      return { status: "suspended", label: "limited" };
    case "local":
      return { status: "idle", label: "local" };
    default:
      return { status: "pending", label: mode };
  }
}

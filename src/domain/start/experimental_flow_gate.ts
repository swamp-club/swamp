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
 * Turns on the new onboarding experience while it is being tried: the welcome
 * screen for bare `swamp`, the guided `swamp start` flow with its in-page agent
 * terminal, and the CLI's next-step hints and empty states.
 */
export const EXPERIMENTAL_FLOW_GATE_VARIABLE = "SWAMP_EXPERIMENTAL_FLOW";

export function isExperimentalFlowEnabled(
  env: (name: string) => string | undefined,
): boolean {
  return env(EXPERIMENTAL_FLOW_GATE_VARIABLE) === "1";
}

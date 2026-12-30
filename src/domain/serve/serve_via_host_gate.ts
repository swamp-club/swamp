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

export const SERVE_VIA_HOST_GATE_VARIABLE = "SWAMP_EXPERIMENTAL_SERVE_VIA_HOST";

export const SERVE_VIA_HOST_VARIABLE_DEPRECATED =
  `${SERVE_VIA_HOST_GATE_VARIABLE} is deprecated and will soon be ignored: run swamp serve --via-host instead.`;

/** what asked for the attached start: --via-host, or the deprecated variable */
export type ServeViaHostOptIn = "flag" | "variable";

/** null is a direct serve */
export function serveViaHostOptIn(
  flag: boolean,
  env: (name: string) => string | undefined,
): ServeViaHostOptIn | null {
  if (flag) return "flag";
  return env(SERVE_VIA_HOST_GATE_VARIABLE) === "1" ? "variable" : null;
}

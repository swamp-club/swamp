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

import type { Profile } from "./profile.ts";

/** --profile outranks the individual SWAMP_* variables; SWAMP_PROFILE ranks below them */
export type ProfileSelection = "flag" | "environment";

export interface ProfilePaths {
  readonly tokenFile?: string;
  readonly caCert?: string;
  readonly extraHeadersFile?: string;
}

export interface ActiveProfile {
  readonly profile: Profile;
  readonly selectedBy: ProfileSelection;
  /** the profile's paths made absolute */
  readonly paths: ProfilePaths;
}

/** the first set value in the order the way the profile was chosen gives it */
export function rankProfileValue<T>(
  active: ActiveProfile | undefined,
  profileValue: T | undefined,
  variableValue: T | undefined,
): T | undefined {
  return active?.selectedBy === "flag"
    ? profileValue ?? variableValue
    : variableValue ?? profileValue;
}

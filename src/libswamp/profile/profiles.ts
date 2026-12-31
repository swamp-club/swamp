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

import type { ProfileSettings } from "../../domain/profile/profile.ts";
import type {
  ProfileChanges,
  ProfileEntry,
  ProfileRepository,
} from "../../domain/profile/profile_repository.ts";
import { UserError } from "../../domain/errors.ts";

export interface ProfileView {
  readonly name: string;
  readonly active: boolean;
  readonly settings: ProfileSettings;
  readonly unknownKeys: readonly string[];
  /** set when swamp refuses to use the profile */
  readonly problem?: string;
}

/** where a setting's value came from */
export type SettingSource =
  | "flag"
  | "--profile"
  | "variable"
  | "SWAMP_PROFILE"
  | ".swamp.yaml"
  | "--no-telemetry"
  | "telemetry.collection"
  | "sign-in"
  | "default";

export interface EffectiveSetting {
  readonly key: string;
  /** undefined for a secret, whose source alone is told, and for an unset one */
  readonly value?: string;
  readonly source: SettingSource;
  /** the variable's or flag's name, when one gave the value */
  readonly variable?: string;
}

function viewOf(entry: ProfileEntry, active: string | undefined): ProfileView {
  if (entry.kind === "invalid") {
    return {
      name: entry.name,
      active: entry.name === active,
      settings: {},
      unknownKeys: [],
      problem: entry.problem,
    };
  }
  const { name, settings, unknownKeys } = entry.profile;
  return { name, active: name === active, settings, unknownKeys };
}

export async function listProfiles(
  repository: ProfileRepository,
  active: string | undefined,
): Promise<ProfileView[]> {
  return (await repository.list()).map((entry) => viewOf(entry, active));
}

export async function showProfile(
  repository: ProfileRepository,
  name: string,
  active: string | undefined,
): Promise<ProfileView> {
  const found = (await listProfiles(repository, active))
    .find((view) => view.name === name);
  if (found === undefined) throw unknownProfile(name);
  return found;
}

export async function setProfile(
  repository: ProfileRepository,
  name: string,
  changes: ProfileChanges,
  active: string | undefined,
): Promise<ProfileView> {
  if (Object.values(changes).every((value) => value === undefined)) {
    throw new UserError(
      "Nothing to set: give at least one setting, such as --server <url>",
      "nothing_to_set",
    );
  }
  const removesOnly = Object.values(changes)
    .every((value) => value === undefined || value === null);
  if (removesOnly && await repository.find(name) === undefined) {
    throw unknownProfile(name);
  }
  const profile = await repository.update(name, changes);
  return viewOf({ kind: "valid", profile }, active);
}

export async function removeProfile(
  repository: ProfileRepository,
  name: string,
): Promise<void> {
  if (!await repository.remove(name)) throw unknownProfile(name);
}

function unknownProfile(name: string): UserError {
  return new UserError(
    `No profile is named ${JSON.stringify(name)}. See: swamp profile list`,
    "unknown_profile",
  );
}

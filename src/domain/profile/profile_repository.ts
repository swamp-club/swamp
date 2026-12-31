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

import type { Profile, ProfileSettings } from "./profile.ts";

export type ProfileEntry =
  | { readonly kind: "valid"; readonly profile: Profile }
  | {
    readonly kind: "invalid";
    readonly name: string;
    readonly problem: string;
  };

export interface ProfileRepository {
  /** one invalid profile is listed as such and does not hide the others */
  list(): Promise<ProfileEntry[]>;
  /** undefined when no profile has the name; throws when it is invalid */
  find(name: string): Promise<Profile | undefined>;
  /** merges into an existing profile; a key given as null is removed */
  update(name: string, changes: ProfileChanges): Promise<Profile>;
  /** false when no profile had the name */
  remove(name: string): Promise<boolean>;
}

export type ProfileChanges = {
  readonly [Key in keyof ProfileSettings]?: ProfileSettings[Key] | null;
};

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
 * a field's release until its own is pinned: push stamps the running binary's
 * release, never older than the source tree that added the field
 */
export const THIS_RELEASE = "this-release";

/**
 * each field added after slice 0, as level.key, and the swamp release that
 * added it; push makes minSwampVersion cover the fields an extension uses
 */
export const LIFECYCLE_FIELD_RELEASES: Readonly<Record<string, string>> = {
  "transition.limit": THIS_RELEASE,
};

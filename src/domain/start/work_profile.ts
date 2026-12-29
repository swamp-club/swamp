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

/** the user's own description of their work, kept once for every workspace */
export const WORK_PROFILE_FILE = "about-my-work.md";

export const WORK_PROFILE_MAX = 4000;

/** trimmed and capped; empty means no profile */
export function normalizeWorkProfile(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim().slice(0, WORK_PROFILE_MAX);
}

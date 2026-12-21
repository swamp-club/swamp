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

const PLAIN = /^[A-Za-z0-9_@%+=:,./~-]+$/;

/**
 * One word for a POSIX shell: left as is when it has nothing a shell reads,
 * else single-quoted, so a folder named with spaces, `$(...)` or `;` is
 * pasted as a path and never run.
 */
export function shellWord(value: string): string {
  if (value !== "" && PLAIN.test(value) && !value.startsWith("~")) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

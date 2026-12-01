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
 * lower, upper, lower: one pass leaves ß, ẞ and ss apart, which a file system
 * joins; lowercase sigma depends on what follows it, so a stream name would
 * change the fold
 */
function foldCase(text: string): string {
  return text.replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .normalize("NFD").toLowerCase().toUpperCase().toLowerCase()
    .replaceAll("ς", "σ").normalize("NFD");
}

/** Windows reads a colon as a stream name and drops trailing dots and spaces. */
function windowsName(segment: string): string {
  const name = segment.split(":", 1)[0];
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end--;
  return name.slice(0, end);
}

/** One name for every spelling, short names aside, macOS or Windows may open as the same file. */
export function foldArchiveSegment(segment: string): string {
  return windowsName(foldCase(segment));
}

/** Two spellings of one name can print alike, so only printable ASCII is shown as it is. */
export function visibleArchivePath(path: string): string {
  return path.replace(
    /[^\x20-\x7e]/gu,
    (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`,
  );
}

/** Windows may open FILENA~1.EXT as a longer name the archive never spells. */
const SHORT_NAME = /^[^.]{1,6}~\d{1,6}(\.[^.]{0,3})?$/u;

export function mayBeShortName(segment: string): boolean {
  return SHORT_NAME.test(windowsName(segment.normalize("NFC")));
}

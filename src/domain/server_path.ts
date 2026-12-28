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

// "apps", "api" and "w" are serve's own routes, so they stay out. "data" is one too,
// but its messages name it after an HTTP method
const ROOTS = [
  "opt",
  "home",
  "var",
  "tmp",
  "etc",
  "usr",
  "root",
  "private",
  "proc",
  "sys",
  "mnt",
  "srv",
  "run",
  "media",
  "nix",
  "(?<!\\b(?:GET|HEAD|POST|PUT|PATCH|DELETE) /)data",
  "app",
  "workspace",
  "workspaces",
  "Users",
  "Volumes",
  "Library",
  "Applications",
  "System",
].join("|");

const ABSOLUTE = new RegExp(`(?:^|[\\s"'\`(])/(?:${ROOTS})/`);
const WINDOWS = /[A-Z]:\\/i;
const SWAMP_INTERNAL = /\/\.swamp\//;

const EACH_ABSOLUTE = new RegExp(
  `(^|[\\s"'\`(])/(?:${ROOTS})/[^\\s"'\`)]*`,
  "g",
);
const EACH_WINDOWS = /[A-Z]:\\[^\s"'`)]*/gi;
const EACH_SWAMP_INTERNAL = /[^\s"'`(]*\/\.swamp\/[^\s"'`)]*/g;

export function namesServerPath(text: string): boolean {
  return ABSOLUTE.test(text) || WINDOWS.test(text) || SWAMP_INTERNAL.test(text);
}

export function replaceServerPaths(text: string, replacement: string): string {
  return text
    .replace(EACH_ABSOLUTE, (_, before: string) => before + replacement)
    .replace(EACH_WINDOWS, () => replacement)
    .replace(EACH_SWAMP_INTERNAL, () => replacement);
}

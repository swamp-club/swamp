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

/** What the behavior page's side panel shows: a method or a global argument. */
export interface InspectTarget {
  kind: "method" | "argument";
  name: string;
}

const PREFIX = { method: "method:", argument: "arg:" } as const;

/** `?inspect=method:<name>` or `?inspect=arg:<name>`; anything else is nothing. */
export function parseInspect(raw: string | null): InspectTarget | null {
  if (!raw) return null;
  for (const kind of ["method", "argument"] as const) {
    const prefix = PREFIX[kind];
    if (raw.startsWith(prefix) && raw.length > prefix.length) {
      return { kind, name: raw.slice(prefix.length) };
    }
  }
  return null;
}

export function inspectParam(target: InspectTarget | null): string | null {
  return target === null ? null : `${PREFIX[target.kind]}${target.name}`;
}

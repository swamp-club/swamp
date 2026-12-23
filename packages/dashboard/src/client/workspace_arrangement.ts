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

import type {
  ConsoleWorkspace,
  WorkspaceArrangement,
} from "./host_console_workspaces.ts";

/**
 * `next` with every row `previous` had left where it was, even one whose state
 * no longer fits its group or the filter. Rows new to `next` end their group.
 */
export function holdArrangement(
  previous: WorkspaceArrangement,
  next: WorkspaceArrangement,
  /** every workspace the root listed, whatever the filter */
  listed: readonly ConsoleWorkspace[],
): WorkspaceArrangement {
  const byName = new Map(listed.map((w) => [w.name, w]));
  const held = new Set(
    [...previous.attention, ...previous.rest].map((w) => w.name),
  );
  const hold = (
    was: readonly ConsoleWorkspace[],
    now: readonly ConsoleWorkspace[],
  ) => [
    ...was.flatMap((w) => byName.get(w.name) ?? []),
    ...now.filter((w) => !held.has(w.name)),
  ];
  return {
    attention: hold(previous.attention, next.attention),
    rest: hold(previous.rest, next.rest),
  };
}

/** The other rows, nearest first: those after `name` in order, then those before it. */
export function rowsNear(
  arrangement: WorkspaceArrangement,
  name: string,
): string[] {
  const names = [...arrangement.attention, ...arrangement.rest].map((w) =>
    w.name
  );
  const at = names.indexOf(name);
  if (at === -1) return [];
  return [...names.slice(at + 1), ...names.slice(0, at).reverse()];
}

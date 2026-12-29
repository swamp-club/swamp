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

import {
  isNamedWithinType,
  normalizeModelTypeName,
} from "../models/control_plane_types.ts";

/** a definition as the file at `key` declares it, in either tier */
export interface DefinitionFile {
  readonly key: string;
  readonly id: string;
  readonly type: string;
  readonly name: string;
}

export type DefinitionFileChange =
  | {
    readonly put: DefinitionFile;
    /** the writer names the content it replaces, so it has seen that file */
    readonly replacesKnown?: boolean;
  }
  | { readonly removed: string };

/** the partition's definition files once the changes are applied, in order */
export function definitionFilesAfter(
  live: readonly DefinitionFile[],
  changes: readonly DefinitionFileChange[],
): readonly DefinitionFile[] {
  const files = new Map(live.map((file) => [file.key, file]));
  for (const change of changes) {
    if ("put" in change) files.set(change.put.key, change.put);
    else files.delete(change.removed);
  }
  return [...files.values()];
}

/**
 * what may hold a name against the changes: the partition's files after them,
 * and each file they would write over without having seen it
 */
export function definitionsLeft(
  live: readonly DefinitionFile[],
  changes: readonly DefinitionFileChange[],
): readonly DefinitionFile[] {
  const unseen = new Set(
    changes.flatMap((change) =>
      "put" in change && change.replacesKnown !== true ? [change.put.key] : []
    ),
  );
  return [
    ...definitionFilesAfter(live, changes),
    ...live.filter((file) => unseen.has(file.key)),
  ];
}

/**
 * the names a commit gives to definitions its partition does not already hold
 * under them at the head: only these are judged, so nothing already stored is
 * ever refused an edit
 */
export function definitionClaims(
  live: readonly DefinitionFile[],
  changes: readonly DefinitionFileChange[],
): readonly DefinitionFile[] {
  const put = new Set(
    changes.flatMap((change) => "put" in change ? [change.put.key] : []),
  );
  return definitionFilesAfter(live, changes).filter((file) =>
    put.has(file.key) &&
    !live.some((held) => held.name === file.name && sameDefinition(held, file))
  );
}

/**
 * whether `held` keeps the claim from its name. A copied file keeps its id, so
 * one of another type is another definition
 */
export function holdsNameAgainst(
  claim: Omit<DefinitionFile, "key">,
  held: Omit<DefinitionFile, "key">,
): boolean {
  return held.name === claim.name && !sameDefinition(held, claim) &&
    (!isNamedWithinType(claim.type) || sameType(held.type, claim.type));
}

export interface TieredDefinition extends DefinitionFile {
  readonly tier: "authored" | "auto";
}

export interface NameProblems {
  /** names more than one definition holds, which no new commit can make */
  readonly shared: readonly {
    readonly name: string;
    readonly holders: readonly TieredDefinition[];
  }[];
  /** authored definitions still under a second name, as a cut-off rename leaves */
  readonly twoNames: readonly {
    readonly id: string;
    readonly type: string;
    readonly names: readonly string[];
  }[];
}

export function nameProblemsIn(
  definitions: readonly TieredDefinition[],
): NameProblems {
  const byName = Map.groupBy(definitions, ({ name }) => name);
  const shared = [...byName].flatMap(([name, held]) => {
    // neither could have been created beside the other
    const holders = held.filter((one, index) =>
      held.some((other) =>
        holdsNameAgainst(one, other) && holdsNameAgainst(other, one)
      ) && held.findIndex((other) => sameDefinition(one, other)) === index
    );
    return holders.length === 0 ? [] : [{ name, holders }];
  });
  const authored = Map.groupBy(
    definitions.filter(({ tier, id }) => tier === "authored" && id !== ""),
    ({ id, type }) => `${id}\0${normalizeModelTypeName(type) ?? type}`,
  );
  const twoNames = [...authored.values()].flatMap((files) => {
    const names = [...new Set(files.map(({ name }) => name))].sort();
    const [{ id, type }] = files;
    return names.length < 2 ? [] : [{ id, type, names }];
  });
  return {
    shared: shared.sort((a, b) => a.name < b.name ? -1 : 1),
    twoNames: twoNames.sort((a, b) => a.id < b.id ? -1 : 1),
  };
}

function sameDefinition(
  a: Omit<DefinitionFile, "key">,
  b: Omit<DefinitionFile, "key">,
): boolean {
  return a.id === b.id && sameType(a.type, b.type);
}

function sameType(a: string, b: string): boolean {
  return (normalizeModelTypeName(a) ?? a) === (normalizeModelTypeName(b) ?? b);
}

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

import type { VersionFacts } from "./keep_last_versions.ts";

export type NameExpiry =
  | { readonly kind: "none" }
  | { readonly kind: "whole" }
  | {
    readonly kind: "specs";
    /** ascending; every version of each expired spec above the newest marker */
    readonly versions: readonly number[];
    /** untagged versions expire as a group of their own but add no name here */
    readonly specNames: readonly string[];
  };

const UNTAGGED = Symbol("untagged");

/**
 * each spec of a name is judged by its own newest version above the newest
 * marker, the version a read by spec returns; the name goes whole only when
 * every spec is expired, so a name written by one spec expires by its latest.
 * describe returns null for a version it cannot read, which then stays.
 */
export async function nameExpiry(
  versions: readonly number[],
  describe: (
    version: number,
  ) => Promise<Pick<VersionFacts, "specName" | "marker"> | null>,
  isExpired: (version: number) => Promise<boolean>,
): Promise<NameExpiry> {
  const groups = new Map<
    string | typeof UNTAGGED,
    { expired: boolean; versions: number[] }
  >();
  let latestGroupExpired: boolean | undefined;
  for (const version of [...versions].sort((a, b) => b - a)) {
    const facts = await describe(version);
    if (facts === null) continue;
    if (facts.marker) break;
    const key = facts.specName ?? UNTAGGED;
    let group = groups.get(key);
    if (group === undefined) {
      group = { expired: await isExpired(version), versions: [] };
      groups.set(key, group);
      latestGroupExpired ??= group.expired;
    }
    group.versions.push(version);
  }
  if (latestGroupExpired !== true) return { kind: "none" };
  const expired = [...groups].filter(([, group]) => group.expired);
  if (expired.length === groups.size) return { kind: "whole" };
  return {
    kind: "specs",
    versions: expired.flatMap(([, group]) => group.versions).sort((a, b) =>
      a - b
    ),
    specNames: expired.flatMap(([key]) => typeof key === "string" ? [key] : [])
      .sort(),
  };
}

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
 * N counts observations, not restatements; walking down from the highest,
 * versions are kept until N observations are kept and the rest removed, so the
 * highest is kept whenever N is at least 1. Below the cut, each spec's newest
 * version is kept as well, since a read by spec still returns it.
 */

import { RESTATES_TAG } from "./data.ts";

export function isRestatement(
  tags: Readonly<Record<string, string>> | undefined,
): boolean {
  return tags !== undefined && RESTATES_TAG in tags;
}

export interface VersionFacts {
  readonly restates: boolean;
  /** undefined for a version written without a spec; such a version is never protected */
  readonly specName?: string;
  /** a deletion or rename marker: no version below it is protected */
  readonly marker: boolean;
}

/** the version a write is adding, above every version passed with it */
export interface WrittenVersion {
  readonly specName?: string;
  readonly marker?: boolean;
}

export function versionFactsOf(
  tags: Readonly<Record<string, string>> | undefined,
  deleted: boolean,
): VersionFacts {
  const specName = tags?.["specName"];
  return {
    restates: isRestatement(tags),
    specName: typeof specName === "string" && specName !== ""
      ? specName
      : undefined,
    marker: deleted,
  };
}

/**
 * the versions a read by spec returns: per spec the highest version with no
 * marker above it; the read model's olderSpecLatestVersions skips untagged
 * versions, so they are not protected here either
 */
export async function specLatestVersions(
  versions: readonly number[],
  describe: (version: number) => VersionFacts | Promise<VersionFacts>,
  written?: WrittenVersion,
): Promise<Set<number>> {
  const latest = new Set<number>();
  if (written?.marker) return latest;
  const specsAbove = new Set<string>();
  if (written?.specName) specsAbove.add(written.specName);
  for (const version of [...versions].sort((a, b) => b - a)) {
    const facts = await describe(version);
    if (facts.marker) break;
    if (facts.specName === undefined || specsAbove.has(facts.specName)) {
      continue;
    }
    specsAbove.add(facts.specName);
    latest.add(version);
  }
  return latest;
}

export function specLatestVersionsSync(
  versions: readonly number[],
  describe: (version: number) => VersionFacts,
  written?: WrittenVersion,
): Set<number> {
  const latest = new Set<number>();
  if (written?.marker) return latest;
  const specsAbove = new Set<string>();
  if (written?.specName) specsAbove.add(written.specName);
  for (const version of [...versions].sort((a, b) => b - a)) {
    const facts = describe(version);
    if (facts.marker) break;
    if (facts.specName === undefined || specsAbove.has(facts.specName)) {
      continue;
    }
    specsAbove.add(facts.specName);
    latest.add(version);
  }
  return latest;
}

/**
 * describe is asked about each version at most once, and about versions below
 * the cut only when the cut removes something; a keep of 0 removes every
 * version but the spec-latest ones
 */
export async function versionsBeyondKeep(
  versions: readonly number[],
  keep: number,
  describe: (version: number) => VersionFacts | Promise<VersionFacts>,
  written?: WrittenVersion,
): Promise<number[]> {
  const known = new Map<number, VersionFacts>();
  const facts = async (version: number) => {
    let found = known.get(version);
    if (found === undefined) {
      found = await describe(version);
      known.set(version, found);
    }
    return found;
  };
  const descending = [...versions].sort((a, b) => b - a);
  let kept = 0;
  let cut = 0;
  while (cut < descending.length && kept < keep) {
    if (!(await facts(descending[cut])).restates) kept++;
    cut++;
  }
  const beyond = descending.slice(cut).reverse();
  if (beyond.length === 0) return beyond;
  const protectedVersions = await specLatestVersions(versions, facts, written);
  return beyond.filter((version) => !protectedVersions.has(version));
}

export function versionsBeyondKeepSync(
  versions: readonly number[],
  keep: number,
  describe: (version: number) => VersionFacts,
  written?: WrittenVersion,
): number[] {
  const descending = [...versions].sort((a, b) => b - a);
  let kept = 0;
  let cut = 0;
  while (cut < descending.length && kept < keep) {
    if (!describe(descending[cut]).restates) kept++;
    cut++;
  }
  const beyond = descending.slice(cut).reverse();
  if (beyond.length === 0) return beyond;
  const protectedVersions = specLatestVersionsSync(
    versions,
    describe,
    written,
  );
  return beyond.filter((version) => !protectedVersions.has(version));
}

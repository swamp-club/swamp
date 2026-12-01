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
  ARCHIVE_ROOT,
  type ArchiveEntryRefusal,
} from "./archive_root_sources.ts";
import { RESERVED_ROOT_NAMES } from "./source_archive_plan.ts";
import {
  foldArchiveSegment,
  mayBeShortName,
  visibleArchivePath,
} from "./archive_segment_fold.ts";

export const MAX_ARCHIVE_NAMES = 100_000;

interface ArchiveName {
  readonly path: string;
  readonly bySpelling: Map<string, ArchiveName>;
  readonly byFold: Map<string, ArchiveName>;
}

function archiveName(path: string): ArchiveName {
  return { path, bySpelling: new Map(), byFold: new Map() };
}

function childPath(parent: ArchiveName, spelling: string): string {
  return parent.path === "" ? spelling : `${parent.path}/${spelling}`;
}

function addName(parent: ArchiveName, spelling: string): ArchiveName {
  const name = archiveName(childPath(parent, spelling));
  parent.bySpelling.set(spelling, name);
  parent.byFold.set(foldArchiveSegment(spelling), name);
  return name;
}

/** Every name one archive spells, seeded with `extension/` and the reserved root names. */
export class ArchivePathAliases {
  readonly #root = archiveName("");
  readonly #maxNames: number;
  #names = 0;

  constructor(maxNames = MAX_ARCHIVE_NAMES) {
    this.#maxNames = maxNames;
    const extension = addName(this.#root, ARCHIVE_ROOT);
    for (const name of RESERVED_ROOT_NAMES) addName(extension, name);
  }

  refusal(path: string): ArchiveEntryRefusal | undefined {
    // a separator on Windows and part of a name elsewhere, so it is two paths
    if (path.includes("\\")) {
      return {
        path: visibleArchivePath(path),
        reason: "contains a backslash; archive paths use forward slashes",
      };
    }
    let at = this.#root;
    for (const segment of path.split("/")) {
      if (segment === "" || segment === ".") continue;
      const known = at.bySpelling.get(segment);
      if (known !== undefined) {
        at = known;
        continue;
      }
      const refusal = this.#nameRefusal(at, segment);
      if (refusal !== undefined) return refusal;
      at = addName(at, segment);
    }
    return undefined;
  }

  #nameRefusal(
    parent: ArchiveName,
    segment: string,
  ): ArchiveEntryRefusal | undefined {
    const path = visibleArchivePath(childPath(parent, segment));
    const fold = foldArchiveSegment(segment);
    if (fold === "") {
      return {
        path,
        reason:
          "has no name left once trailing dots, spaces and stream names are dropped",
      };
    }
    if (mayBeShortName(segment)) {
      return {
        path,
        reason:
          "has the form of a Windows short name, a ~ followed by digits, which may open another file",
      };
    }
    const taken = parent.byFold.get(fold);
    if (taken !== undefined) {
      const otherPath = visibleArchivePath(taken.path);
      return {
        path,
        reason: `is the same path as ${otherPath} on some file systems`,
        otherPath,
        remedy: "Rename one of them.",
      };
    }
    if (++this.#names > this.#maxNames) {
      return {
        path,
        reason: `is past the limit of ${this.#maxNames} names in an archive`,
        remedy: "Ship fewer files.",
      };
    }
    return undefined;
  }
}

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

import { basename, isAbsolute, join, relative, SEPARATOR } from "@std/path";
import type { DefinitionRepository } from "../domain/definitions/repositories.ts";
import type { UnreadableConfigFile } from "../domain/unreadable_config_file.ts";

const MAX_NAMED = 5;

const REASONS: Record<UnreadableConfigFile["reason"], string> = {
  empty: "empty",
  broken: "cannot be parsed or read",
  not_materialised: "missing or damaged in the datastore",
  missing: "missing on disk",
  no_jobs: "has no jobs section",
};

function isOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${SEPARATOR}`) || isAbsolute(rel);
}

// never absolute, as serve withholds a message holding an absolute path, and
// never the parser's message, which quotes the file
function nameOf(file: UnreadableConfigFile, repoDir: string): string {
  const inRepo = relative(repoDir, file.path);
  return isOutside(inRepo)
    ? join(basename(file.root), relative(file.root, file.path))
    : inRepo;
}

export interface UnreadableFilesText {
  readonly text: string;
  /** as text spells them, for markErrorPaths */
  readonly paths: readonly string[];
}

export function describeUnreadableFiles(
  files: readonly UnreadableConfigFile[],
  repoDir: string,
): UnreadableFilesText {
  const named = files.slice(0, MAX_NAMED);
  const paths = named.map((file) => nameOf(file, repoDir));
  const listed = named.map((file, i) => `${paths[i]} (${REASONS[file.reason]})`)
    .join(", ");
  const more = files.length - named.length;
  return { text: more > 0 ? `${listed} and ${more} more` : listed, paths };
}

/** Undefined when every definition file could be read. */
export type UnreadableDefinitionsLookup = () => Promise<
  UnreadableFilesText | undefined
>;

export function unreadableDefinitionsLookup(
  definitionRepo: DefinitionRepository,
  repoDir: string,
): UnreadableDefinitionsLookup {
  return async () => {
    const files = await definitionRepo.findUnreadableDefinitions?.() ?? [];
    return files.length === 0
      ? undefined
      : describeUnreadableFiles(files, repoDir);
  };
}

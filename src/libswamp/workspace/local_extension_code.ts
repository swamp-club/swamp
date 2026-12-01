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

import { basename, dirname, join, relative, resolve } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import { isWorkflowDocument } from "../../domain/workflows/workflow_document.ts";
import { extensionWorkflowFiles } from "../../infrastructure/persistence/extension_workflow_repository.ts";
import { resolveEffectiveWorkflowsDir } from "../../infrastructure/persistence/paths.ts";
import { readDirSorted } from "../../infrastructure/persistence/sorted_dir_entries.ts";
import { readSwampSources } from "../../infrastructure/persistence/swamp_sources_repository.ts";
import { isPrimaryWorkflowFileName } from "../../infrastructure/persistence/yaml_workflow_repository.ts";

/** absolute, as this process loads extensions from them */
export interface ExtensionCodeDirs {
  /** models, behaviors, vaults, datastores, reports and webhooks */
  readonly sourceDirs: readonly string[];
  readonly workflowsDir: string;
}

export interface LocalExtensionCode {
  /** relative to the repo */
  readonly files: readonly string[];
  /** as `.swamp-sources.yaml` spells them */
  readonly mounts: readonly string[];
}

export async function findLocalExtensionCode(
  repoDir: string,
  dirs: ExtensionCodeDirs,
): Promise<LocalExtensionCode> {
  const found = new Set<string>();
  for (const dir of dirs.sourceDirs) {
    if (!await exists(dir)) continue;
    for await (const path of sourceFiles(dir)) found.add(path);
  }
  if (await exists(dirs.workflowsDir)) {
    const ownDir = resolve(resolveEffectiveWorkflowsDir(repoDir));
    for await (const path of extensionWorkflowFiles(dirs.workflowsDir)) {
      if (await isOwnWorkflowFile(path, ownDir)) continue;
      if (await mayBeWorkflow(path)) found.add(path);
    }
  }
  const sources = await readSwampSources(repoDir);
  return {
    files: [...found].map((path) => relative(repoDir, path)).sort(),
    mounts: (sources?.sources ?? []).map((source) => source.path),
  };
}

// a folder that vanishes during the walk is raised, not read as empty
async function exists(dir: string): Promise<boolean> {
  try {
    await Deno.stat(dir);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

// wider than a loader's own scan, since a helper or a test file can load too
async function* sourceFiles(dir: string): AsyncIterable<string> {
  for (const entry of await readDirSorted(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) yield* sourceFiles(path);
    else if (entry.name.endsWith(".ts")) yield path;
  }
}

// the extension workflows dir can be configured to be the repo's workflows dir
async function isOwnWorkflowFile(
  path: string,
  ownDir: string,
): Promise<boolean> {
  return resolve(dirname(path)) === ownDir &&
    isPrimaryWorkflowFileName(basename(path)) &&
    (await Deno.lstat(path)).isFile;
}

async function mayBeWorkflow(path: string): Promise<boolean> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    // a link to nothing loads nothing
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
  try {
    return isWorkflowDocument(parseYaml(text));
  } catch {
    // what does not parse cannot be shown to be something else
    return true;
  }
}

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

import { walk } from "@std/fs";
import { join, relative, SEPARATOR } from "@std/path";
import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import { assertSafePath } from "../infrastructure/persistence/safe_path.ts";
import { mapBounded } from "../infrastructure/persistence/scan_permits.ts";
import {
  comparePathsBySegment,
  readDirSorted,
} from "../infrastructure/persistence/sorted_dir_entries.ts";
import { isPrimaryWorkflowFileName } from "../infrastructure/persistence/yaml_workflow_repository.ts";
import type { LocalCopyReport } from "../libswamp/workspace/promote.ts";
import {
  datastoreUnreachable,
  withinDeadline,
} from "./remote_datastore_reach.ts";
import { escapesRoot } from "./repo_context.ts";

const FETCHES_AT_ONCE = 8;

export interface LocalCopy {
  readonly service: Pick<DatastoreSyncService, "fetchContent"> | undefined;
  readonly repoDir: string;
  readonly cachePath: string | undefined;
  readonly namespace: string | undefined;
  readonly configDir: string;
  readonly lockfilePath: string;
  readonly timeoutMs: number;
}

/** never a pull, which replaces an edit that was not published, nor the provider's verifier */
export async function compareLocalCopy(
  copy: LocalCopy,
): Promise<LocalCopyReport> {
  const { service, cachePath, namespace, configDir } = copy;
  if (cachePath !== undefined && escapesRoot(relative(cachePath, configDir))) {
    return { status: "not_applicable", differing: [], missing: [] };
  }
  if (cachePath === undefined || service?.fetchContent === undefined) {
    return { status: "unchecked", differing: [], missing: [] };
  }
  const fetchContent = service.fetchContent.bind(service);
  const files = await collectedFiles(copy);
  const differing: string[] = [];
  const missing: string[] = [];
  await withinDeadline(
    copy.timeoutMs,
    (signal) =>
      mapBounded(files, FETCHES_AT_ONCE, async (path) => {
        const local = await readIfThere(path);
        if (local === undefined) return;
        let remote: Uint8Array | null;
        try {
          remote = await fetchContent(slashed(relative(cachePath, path)), {
            ...(namespace ? { namespace } : {}),
            signal,
          });
        } catch (error) {
          throw datastoreUnreachable(error);
        }
        const shown = slashed(relative(configDir, path));
        if (remote === null) missing.push(shown);
        else if (!sameBytes(local, remote)) differing.push(shown);
      }, signal),
  );
  return {
    status: "compared",
    differing: differing.sort(comparePathsBySegment),
    missing: missing.sort(comparePathsBySegment),
  };
}

/** the files the collection reads, and no others */
async function collectedFiles(
  { configDir, lockfilePath, repoDir }: LocalCopy,
): Promise<string[]> {
  return [
    lockfilePath,
    ...await definitionFiles(join(configDir, "models"), repoDir),
    ...await vaultFiles(join(configDir, "vaults")),
    ...await workflowFiles(join(configDir, "workflows")),
  ];
}

async function definitionFiles(
  dir: string,
  repoDir: string,
  files: string[] = [],
): Promise<string[]> {
  for (const entry of await entriesOf(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) {
      await definitionFiles(path, repoDir, files);
    } else if (entry.name.endsWith(".yaml")) {
      if (entry.isSymlink && !await isSafe(path, repoDir)) continue;
      files.push(path);
    }
  }
  return files;
}

async function workflowFiles(dir: string): Promise<string[]> {
  return (await entriesOf(dir))
    .filter(({ isFile, name }) => isFile && isPrimaryWorkflowFileName(name))
    .map(({ name }) => join(dir, name));
}

async function vaultFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  try {
    for await (
      const { path } of walk(dir, { exts: [".yaml"], includeDirs: false })
    ) files.push(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return files;
}

async function entriesOf(dir: string): Promise<Deno.DirEntry[]> {
  try {
    return await readDirSorted(dir);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
}

async function isSafe(path: string, boundary: string): Promise<boolean> {
  try {
    await assertSafePath(path, boundary);
    return true;
  } catch {
    return false;
  }
}

async function readIfThere(path: string): Promise<Uint8Array | undefined> {
  try {
    return await Deno.readFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

function slashed(path: string): string {
  return SEPARATOR === "/" ? path : path.split(SEPARATOR).join("/");
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

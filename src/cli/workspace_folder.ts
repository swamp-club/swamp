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

import { UserError } from "../domain/errors.ts";
import { RepoPath } from "../domain/repo/repo_path.ts";
import { RepoMarkerRepository } from "../infrastructure/persistence/repo_marker_repository.ts";
import { readSwampSources } from "../infrastructure/persistence/swamp_sources_repository.ts";
import { VERSION } from "../infrastructure/runtime/build_info.ts";
import { createWorkspaceDeps } from "../libswamp/workspace/deps.ts";
import { promotedWorkspaceFolder } from "../libswamp/workspace/promote.ts";
import { explicitRepoDir } from "./context.ts";

/**
 * spelled as every repo dir is, so startup and the command compare alike; throws
 * a UserError for each file startup reads that cannot be read
 */
export async function workspaceFolder(name: string): Promise<string> {
  const folder = explicitRepoDir(
    await readable(
      "its workspace list",
      "registry_unreadable",
      () =>
        promotedWorkspaceFolder(
          createWorkspaceDeps({ version: VERSION }),
          name,
        ),
    ),
  );
  await readable(
    `.swamp.yaml of workspace "${name}"`,
    "marker_unreadable",
    () => new RepoMarkerRepository().read(RepoPath.create(folder)),
  );
  await readable(
    `.swamp-sources.yaml of workspace "${name}"`,
    "sources_unreadable",
    () => readSwampSources(folder),
  );
  return folder;
}

async function readable<T>(
  what: string,
  code: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof UserError) throw error;
    // a parse error can quote the file
    throw new UserError(
      `Swamp can't read ${what}. Check that the file can be opened and is valid.`,
      code,
    );
  }
}

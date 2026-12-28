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

import type { ModelType } from "../../domain/models/model_type.ts";
import type { FileSystemUnifiedDataRepository } from "./unified_data_repository.ts";

/** the old name's lookup follows its forward, so rename takes a renamed name */
export async function renameSecondTime(
  repo: FileSystemUnifiedDataRepository,
  type: ModelType,
  modelId: string,
  oldName: string,
  newName: string,
): Promise<void> {
  const own = await repo.ownLatestVersion(type, modelId, oldName);
  const lookup = repo.findByName;
  repo.findByName = (inType, inModel, name, version) =>
    lookup.call(
      repo,
      inType,
      inModel,
      name,
      name === oldName && version === own ? undefined : version,
    );
  try {
    await repo.rename(type, modelId, oldName, newName);
  } finally {
    repo.findByName = lookup;
  }
}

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
  isIntegrationModelType,
  isPolicyReleaseModelType,
  POLICY_RELEASE_SERVE_ONLY,
} from "../models/control_plane_types.ts";
import { DataMetadataSchema } from "./data_metadata.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import {
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
} from "../models/model_lookup.ts";
import { wordedError, wordedText } from "../behavior_wording.ts";
import {
  lifecycleNameRefusal,
  typeReservesLifecycleName,
} from "../models/lifecycle.ts";
import type { ModelRefOptions } from "./data_delete_service.ts";

export interface RenameResult {
  oldName: string;
  newName: string;
  modelType: string;
  modelId: string;
  modelName: string;
  copiedVersion: number;
  newVersion: number;
}

export class DataRenameService {
  constructor(
    private readonly dataRepo: UnifiedDataRepository,
    private readonly definitionRepo: DefinitionRepository,
  ) {}

  async rename(
    modelRef: string,
    oldName: string,
    newName: string,
    options: ModelRefOptions = {},
  ): Promise<RenameResult> {
    const nameValidation = DataMetadataSchema.shape.name.safeParse(newName);
    if (!nameValidation.success) {
      throw new Error(
        `Invalid new name "${newName}": ${
          nameValidation.error.issues[0].message
        }`,
      );
    }

    const result = options.byId
      ? await findDefinitionByIdGlobal(
        this.definitionRepo,
        modelRef,
        options.expectedName,
      )
      : await findDefinitionByIdOrName(this.definitionRepo, modelRef);
    if (!result) {
      throw wordedError(
        wordedText((w) => `${w.Noun} not found: ${modelRef}`),
      );
    }
    const { definition, type: modelType } = result;
    // a rename then a delete would otherwise free an id that must stay reserved
    if (isIntegrationModelType(modelType.normalized)) {
      throw new Error(
        "An integration's record can't be renamed, because its id must stay reserved. To stop it being used, revoke it with swamp access integration revoke",
      );
    }
    if (isPolicyReleaseModelType(modelType.normalized)) {
      throw new Error(POLICY_RELEASE_SERVE_ONLY);
    }
    for (const name of [oldName, newName]) {
      if (await typeReservesLifecycleName(modelType, name)) {
        throw lifecycleNameRefusal(name, modelType);
      }
    }

    const renameResult = await this.dataRepo.rename(
      modelType,
      definition.id,
      oldName,
      newName,
    );

    return {
      oldName: renameResult.oldName,
      newName: renameResult.newName,
      modelType: modelType.normalized,
      modelId: definition.id,
      modelName: definition.name,
      copiedVersion: renameResult.copiedVersion,
      newVersion: renameResult.newVersion,
    };
  }
}

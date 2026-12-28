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

import type { Data } from "./data.ts";
import type { UnifiedDataRepository } from "./repositories.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import {
  isIntegrationModelType,
  isPolicyReleaseModelType,
  POLICY_RELEASE_SERVE_ONLY,
} from "../models/control_plane_types.ts";
import type { ModelType } from "../models/model_type.ts";
import {
  isLifecycleReservedName,
  lifecycleNameRefusal,
  typeReservesLifecycleName,
} from "../models/lifecycle.ts";
import {
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
  findTypedDefinitionById,
  findTypedDefinitionByIdOrName,
} from "../models/model_lookup.ts";
import { wordedError, wordedText } from "../behavior_wording.ts";
import { ContentRefPins, PinnedResultError } from "./content_ref_pins.ts";

export interface DeleteResult {
  modelType: string;
  modelId: string;
  modelName: string;
  dataName: string;
  version?: number;
  versionsDeleted: number;
}

export interface DeletePreview {
  modelType: string;
  modelId: string;
  modelName: string;
  dataName: string;
  versionsCount: number;
}

export interface BatchDeleteResult {
  modelType: string;
  modelId: string;
  modelName: string;
  deleted: Array<{ dataName: string; versionsDeleted: number }>;
  failed: Array<{ dataName: string; error: string }>;
  totalDeleted: number;
  totalVersionsDeleted: number;
}

export interface BatchDeletePreview {
  modelType: string;
  modelId: string;
  modelName: string;
  matchingItems: Array<{ dataName: string; versionsCount: number }>;
  totalItems: number;
  totalVersions: number;
}

export type BatchDeleteFilter =
  | { kind: "prefix"; value: string }
  | { kind: "all" };

function matchesFilter(
  data: Data,
  filter: BatchDeleteFilter,
): boolean {
  switch (filter.kind) {
    case "all":
      return true;
    case "prefix":
      return data.name.startsWith(filter.value);
  }
}

export interface DeleteOptions {
  /** deletes a result a surviving log still shows; that log then reads as gone */
  force?: boolean;
}

export interface ModelRefOptions extends DeleteOptions {
  byId?: boolean;
  /**
   * ids are not guaranteed unique, so with byId only a model with this name and
   * the id matches
   */
  expectedName?: string;
  /** confines the lookup to this type, judged on the type the file declares */
  modelType?: ModelType;
}

export function lookupModel(
  definitionRepo: DefinitionRepository,
  modelRef: string,
  options: ModelRefOptions,
) {
  if (options.modelType) {
    return options.byId
      ? findTypedDefinitionById(
        definitionRepo,
        options.modelType,
        modelRef,
        options.expectedName,
      )
      : findTypedDefinitionByIdOrName(
        definitionRepo,
        options.modelType,
        modelRef,
      );
  }
  return options.byId
    ? findDefinitionByIdGlobal(definitionRepo, modelRef, options.expectedName)
    : findDefinitionByIdOrName(definitionRepo, modelRef);
}

// checked on the model each operation resolved, before reading its data, so no
// failed read or separate preview can let the delete through and undo a revoke
function refuseIntegrationRecord(modelType: ModelType): void {
  if (isIntegrationModelType(modelType.normalized)) {
    throw new Error(
      "An integration's record can't be deleted, because its id must stay reserved: tokens issued to it would come back to life. To stop it being used, revoke it with swamp access integration revoke",
    );
  }
  if (isPolicyReleaseModelType(modelType.normalized)) {
    throw new Error(POLICY_RELEASE_SERVE_ONLY);
  }
}

/**
 * the third pre-check closes the silent no-op left by the repository delete
 * catching NotFound on a missing version directory
 */
export class DataDeleteService {
  constructor(
    private readonly dataRepo: UnifiedDataRepository,
    private readonly definitionRepo: DefinitionRepository,
  ) {}

  async delete(
    modelRef: string,
    dataName: string,
    version?: number,
    options: ModelRefOptions = {},
  ): Promise<DeleteResult> {
    const lookup = await lookupModel(
      this.definitionRepo,
      modelRef,
      options,
    );
    if (!lookup) {
      throw wordedError(
        wordedText((w) => `${w.Noun} not found: ${modelRef}`),
      );
    }
    const { definition, type: modelType } = lookup;
    refuseIntegrationRecord(modelType);
    if (await typeReservesLifecycleName(modelType, dataName)) {
      throw lifecycleNameRefusal(dataName, modelType);
    }

    const versions = await this.deletableVersions(
      modelType,
      definition,
      dataName,
      version,
    );

    if (!options.force) {
      await this.refusePinned(
        new ContentRefPins(this.dataRepo),
        modelType,
        definition.id,
        dataName,
        version !== undefined ? [version] : versions,
      );
    }

    await this.dataRepo.delete(modelType, definition.id, dataName, version);

    return {
      modelType: modelType.normalized,
      modelId: definition.id,
      modelName: definition.name,
      dataName,
      version,
      versionsDeleted: version !== undefined ? 1 : versions.length,
    };
  }

  async previewDelete(
    modelRef: string,
    dataName: string,
    options: ModelRefOptions & { version?: number } = {},
  ): Promise<DeletePreview> {
    const lookup = await lookupModel(
      this.definitionRepo,
      modelRef,
      options,
    );
    if (!lookup) {
      throw wordedError(
        wordedText((w) => `${w.Noun} not found: ${modelRef}`),
      );
    }
    const { definition, type: modelType } = lookup;
    refuseIntegrationRecord(modelType);
    if (await typeReservesLifecycleName(modelType, dataName)) {
      throw lifecycleNameRefusal(dataName, modelType);
    }

    const versions = await this.deletableVersions(
      modelType,
      definition,
      dataName,
      options.version,
    );

    return {
      modelType: modelType.normalized,
      modelId: definition.id,
      modelName: definition.name,
      dataName,
      versionsCount: versions.length,
    };
  }

  /** the name's versions on disk; refuses a version neither there nor stray */
  private async deletableVersions(
    modelType: ModelType,
    definition: { id: string; name: string },
    dataName: string,
    version: number | undefined,
  ): Promise<number[]> {
    const versions = await this.dataRepo.listVersions(
      modelType,
      definition.id,
      dataName,
    );
    if (version !== undefined && !versions.includes(version)) {
      const stray = await this.dataRepo.isStrayVersion?.(
        modelType,
        definition.id,
        dataName,
        version,
      );
      if (stray === true) return versions;
    }
    if (versions.length === 0) {
      throw wordedError(
        wordedText((w) =>
          `No data named "${dataName}" exists for ${w.noun} ${definition.name}`
        ),
      );
    }
    if (version !== undefined && !versions.includes(version)) {
      const sorted = [...versions].sort((a, b) => a - b);
      throw new Error(
        `Version ${version} does not exist for "${dataName}" (available versions: ${
          sorted.join(", ")
        })`,
      );
    }
    return versions;
  }

  private async refusePinned(
    pins: ContentRefPins,
    type: ModelType,
    modelId: string,
    dataName: string,
    versions: readonly number[],
  ): Promise<void> {
    const pinned = await pins.pinnedVersions(type, modelId, dataName, versions);
    const oldest = [...pinned].sort(([a], [b]) => a - b)[0];
    if (oldest !== undefined) {
      throw new PinnedResultError(dataName, oldest[0], oldest[1]);
    }
  }

  async batchDelete(
    modelRef: string,
    filter: BatchDeleteFilter,
    options: ModelRefOptions = {},
  ): Promise<BatchDeleteResult> {
    const lookup = await lookupModel(this.definitionRepo, modelRef, options);
    if (!lookup) {
      throw wordedError(
        wordedText((w) => `${w.Noun} not found: ${modelRef}`),
      );
    }
    const { definition, type: modelType } = lookup;
    refuseIntegrationRecord(modelType);

    const allData = await this.dataRepo.findAllForModel(
      modelType,
      definition.id,
    );
    // a lifecycle's own records are left out of a batch
    const keepsLifecycle =
      allData.some((d) => isLifecycleReservedName(d.name)) &&
      await typeReservesLifecycleName(modelType, "_lifecycle");
    const matching = allData.filter((d) =>
      matchesFilter(d, filter) &&
      !(keepsLifecycle && isLifecycleReservedName(d.name))
    );

    if (matching.length === 0) {
      const desc = filter.kind === "prefix"
        ? `prefix "${filter.value}"`
        : "any data";
      throw wordedError(
        wordedText((w) =>
          `No data matching ${desc} found for ${w.noun} ${definition.name}`
        ),
      );
    }

    const deleted: Array<{ dataName: string; versionsDeleted: number }> = [];
    const failed: Array<{ dataName: string; error: string }> = [];
    let totalVersionsDeleted = 0;

    const pins = new ContentRefPins(this.dataRepo);
    // logs first, so a result whose log goes in the same batch goes too
    const ordered = options.force ? matching : await pins.logsFirst(
      modelType,
      definition.id,
      matching,
      (d) => d.name,
    );
    for (const data of ordered) {
      try {
        const versions = await this.dataRepo.listVersions(
          modelType,
          definition.id,
          data.name,
        );
        if (!options.force) {
          await this.refusePinned(
            pins,
            modelType,
            definition.id,
            data.name,
            versions,
          );
        }
        await this.dataRepo.delete(modelType, definition.id, data.name);
        if (!options.force) {
          for (const version of versions) {
            await pins.release(modelType, definition.id, data.name, version);
          }
        }
        deleted.push({
          dataName: data.name,
          versionsDeleted: versions.length,
        });
        totalVersionsDeleted += versions.length;
      } catch (error) {
        failed.push({
          dataName: data.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      modelType: modelType.normalized,
      modelId: definition.id,
      modelName: definition.name,
      deleted,
      failed,
      totalDeleted: deleted.length,
      totalVersionsDeleted,
    };
  }

  async batchPreviewDelete(
    modelRef: string,
    filter: BatchDeleteFilter,
    options: ModelRefOptions = {},
  ): Promise<BatchDeletePreview> {
    const lookup = await lookupModel(this.definitionRepo, modelRef, options);
    if (!lookup) {
      throw wordedError(
        wordedText((w) => `${w.Noun} not found: ${modelRef}`),
      );
    }
    const { definition, type: modelType } = lookup;
    refuseIntegrationRecord(modelType);

    const allData = await this.dataRepo.findAllForModel(
      modelType,
      definition.id,
    );
    const keepsLifecycle =
      allData.some((d) => isLifecycleReservedName(d.name)) &&
      await typeReservesLifecycleName(modelType, "_lifecycle");
    const matching = allData.filter((d) =>
      matchesFilter(d, filter) &&
      !(keepsLifecycle && isLifecycleReservedName(d.name))
    );

    if (matching.length === 0) {
      const desc = filter.kind === "prefix"
        ? `prefix "${filter.value}"`
        : "any data";
      throw wordedError(
        wordedText((w) =>
          `No data matching ${desc} found for ${w.noun} ${definition.name}`
        ),
      );
    }

    let totalVersions = 0;
    const matchingItems: Array<{ dataName: string; versionsCount: number }> =
      [];

    for (const data of matching) {
      const versions = await this.dataRepo.listVersions(
        modelType,
        definition.id,
        data.name,
      );
      matchingItems.push({
        dataName: data.name,
        versionsCount: versions.length,
      });
      totalVersions += versions.length;
    }

    return {
      modelType: modelType.normalized,
      modelId: definition.id,
      modelName: definition.name,
      matchingItems,
      totalItems: matching.length,
      totalVersions,
    };
  }
}

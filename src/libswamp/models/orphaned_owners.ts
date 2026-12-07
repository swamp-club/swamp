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

import type { DefinitionRepository } from "../../domain/definitions/repositories.ts";
import type { RecordedDataOwner } from "../../domain/data/data_query_service.ts";
import { findDefinitionByIdGlobal } from "../../domain/models/model_lookup.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { recordedOwnerFinder } from "../data/recorded_owner.ts";

/** owners the catalog records for a behavior name or id */
export type RecordedOwnersLookup = (
  idOrName: string,
) => Promise<readonly RecordedDataOwner[]>;

/**
 * the recorded owners of a name or id whose id no definition holds: a run
 * whose name lost its binding, which a new definition must not take silently
 */
export async function findOrphanedOwners(
  definitionRepo: DefinitionRepository,
  findRecordedOwners: RecordedOwnersLookup,
  idOrName: string,
  modelType?: string,
): Promise<RecordedDataOwner[]> {
  const owners = (await findRecordedOwners(idOrName)).filter((owner) =>
    (owner.modelId === idOrName || owner.modelName === idOrName) &&
    (modelType === undefined || owner.modelType === modelType)
  );
  const orphaned: RecordedDataOwner[] = [];
  for (const owner of owners) {
    // a behavior renamed since keeps its id and is no orphan
    const live = await findDefinitionByIdGlobal(definitionRepo, owner.modelId);
    if (!live) orphaned.push(owner);
  }
  return orphaned;
}

/** absent without a catalog: only the catalog records data's former names */
export function orphanedOwnersFinder(
  definitionRepo: DefinitionRepository,
  catalogStore: CatalogStore | undefined,
  dataRepo: UnifiedDataRepository,
):
  | ((name: string, type?: ModelType) => Promise<RecordedDataOwner[]>)
  | undefined {
  const recorded = recordedOwnerFinder(catalogStore, dataRepo);
  if (!recorded) return undefined;
  return (idOrName, type) =>
    findOrphanedOwners(
      definitionRepo,
      (key) => recorded(key),
      idOrName,
      type?.normalized,
    );
}

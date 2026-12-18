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

import type { Definition } from "../../domain/definitions/definition.ts";
import type { DefinitionRepository } from "../../domain/definitions/repositories.ts";
import {
  type DefinitionLookupResult,
  findTypedDefinitionById,
} from "../../domain/models/model_lookup.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { DataQueryService } from "../../domain/data/data_query_service.ts";
import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import type { RunArtifactOwnerLookup } from "../../domain/data/workflow_data_service.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import {
  ambiguousBehavior,
  behaviorNotFound,
  type SwampError,
} from "../errors.ts";
import { selectLookup } from "../lookup_by_id.ts";

export interface RecordedDataOwner {
  readonly modelType: string;
  readonly modelId: string;
  readonly modelName: string;
}

export interface DataOwnerLookupDeps {
  lookupDefinition: (
    idOrName: string,
  ) => Promise<{ definition: Definition; type: ModelType } | null>;
  lookupDefinitionById?: (
    id: string,
    expectedName?: string,
  ) => Promise<{ definition: Definition; type: ModelType } | null>;
  findRecordedOwners?: (
    idOrName: string,
    dataName?: string,
  ) => Promise<readonly RecordedDataOwner[]>;
  /** confined to one type; reports the type the definition file declares */
  lookupDefinitionOfType?: (
    type: ModelType,
    idOrName: string,
    options: { byId: boolean; expectedName?: string },
  ) => Promise<DefinitionLookupResult | null>;
  /** live definitions of other types with this name that hold recorded data */
  findSameNamedOwners?: (
    name: string,
    resolved: { modelType: ModelType; modelId: string },
  ) => Promise<readonly RecordedDataOwner[]>;
}

export interface DataOwnerLookupInput {
  modelIdOrName: string;
  byId?: boolean;
  expectedName?: string;
  /** an owner the caller already found and authorized; read it and nothing else */
  recordedOwner?: RecordedDataOwner;
  dataName?: string;
  /** confines every lookup, the recorded-owner fallback included, to this type */
  modelType?: ModelType;
}

export type DataOwnerResolution =
  | {
    kind: "found";
    modelType: ModelType;
    modelId: string;
    modelName: string;
    /** same-named owners of other types, when found by name without a type */
    others?: readonly RecordedDataOwner[];
  }
  | { kind: "error"; error: SwampError };

/** absent without a catalog: the fallback reads only what the catalog records */
export function recordedOwnerFinder(
  catalogStore: CatalogStore | undefined,
  dataRepo: UnifiedDataRepository,
): DataOwnerLookupDeps["findRecordedOwners"] {
  if (!catalogStore) return undefined;
  const service = new DataQueryService(catalogStore, dataRepo);
  return (idOrName, dataName) => service.findRecordedOwners(idOrName, dataName);
}

/**
 * reads the catalog rather than walking every definition, so a same-named
 * definition with no recorded data is not reported; orphaned data and
 * same-type copies never are
 */
export function sameNamedOwnerFinder(
  catalogStore: CatalogStore | undefined,
  dataRepo: UnifiedDataRepository,
  definitionRepo: DefinitionRepository,
): DataOwnerLookupDeps["findSameNamedOwners"] {
  if (!catalogStore) return undefined;
  const service = new DataQueryService(catalogStore, dataRepo);
  return async (name, resolved) => {
    const others: RecordedDataOwner[] = [];
    for (const owner of await service.findRecordedOwners(name)) {
      let type: ModelType;
      try {
        type = ModelType.create(owner.modelType);
      } catch {
        continue;
      }
      if (type.equals(resolved.modelType)) continue;
      const live = await findTypedDefinitionById(
        definitionRepo,
        type,
        owner.modelId,
        name,
      );
      if (
        live &&
        !others.some((o) =>
          o.modelType === live.type.normalized && o.modelId === owner.modelId
        )
      ) {
        others.push({
          modelType: live.type.normalized,
          modelId: owner.modelId,
          modelName: name,
        });
      }
    }
    return others;
  };
}

/** absent without a catalog: run artifacts then resolve by walking the repo */
export function runArtifactOwnerLookup(
  catalogStore: CatalogStore | undefined,
  dataRepo: UnifiedDataRepository,
): RunArtifactOwnerLookup | undefined {
  if (!catalogStore) return undefined;
  const service = new DataQueryService(catalogStore, dataRepo);
  return async (modelName, dataName) =>
    (await service.findRunArtifactOwners(modelName, dataName)).map((
      owner,
    ) => ({
      modelType: ModelType.create(owner.modelType),
      modelId: owner.modelId,
    }));
}

/**
 * the definition decides when it exists; otherwise the owner the catalog
 * records, refused when the name matches several, so a read never guesses
 */
export async function resolveDataOwner(
  operation: string,
  deps: DataOwnerLookupDeps,
  input: DataOwnerLookupInput,
): Promise<DataOwnerResolution> {
  const { modelType } = input;
  const notFound = () => ({
    kind: "error" as const,
    error: behaviorNotFound(input.modelIdOrName, modelType?.raw),
  });
  if (input.recordedOwner) {
    const recordedType = ModelType.create(input.recordedOwner.modelType);
    if (modelType && !recordedType.equals(modelType)) return notFound();
    return {
      kind: "found",
      modelType: recordedType,
      modelId: input.recordedOwner.modelId,
      modelName: input.recordedOwner.modelName,
    };
  }
  const lookup = modelType
    ? typedLookup(operation, deps, modelType, input)
    : selectLookup(
      operation,
      input.byId,
      deps.lookupDefinition,
      deps.lookupDefinitionById,
      input.expectedName,
    );
  const result = await lookup(input.modelIdOrName);
  if (result) {
    // a lookup that matched the id rather than the name has no namesakes
    const name = input.byId
      ? input.expectedName
      : result.definition.name === input.modelIdOrName
      ? input.modelIdOrName
      : undefined;
    const others = !modelType && name !== undefined && deps.findSameNamedOwners
      ? await deps.findSameNamedOwners(name, {
        modelType: result.type,
        modelId: result.definition.id,
      })
      : [];
    return {
      kind: "found",
      modelType: result.type,
      modelId: result.definition.id,
      modelName: result.definition.name,
      ...(others.length > 0 && { others }),
    };
  }
  // a by-id read acts only on what the caller authorized, never on a fallback
  if (input.byId || !deps.findRecordedOwners) return notFound();
  const owners = (await deps.findRecordedOwners(
    input.modelIdOrName,
    input.dataName,
  )).filter((owner) =>
    !modelType || ModelType.create(owner.modelType).equals(modelType)
  );
  if (owners.length === 0) return notFound();
  if (owners.length > 1) {
    return {
      kind: "error",
      error: ambiguousBehavior(input.modelIdOrName, owners),
    };
  }
  return {
    kind: "found",
    modelType: ModelType.create(owners[0].modelType),
    modelId: owners[0].modelId,
    modelName: owners[0].modelName,
  };
}

// throws when unwired, as selectLookup does, so a typed read never falls back
// to a lookup across every type
function typedLookup(
  operation: string,
  deps: DataOwnerLookupDeps,
  modelType: ModelType,
  input: DataOwnerLookupInput,
): (idOrName: string) => Promise<DefinitionLookupResult | null> {
  const lookupOfType = deps.lookupDefinitionOfType;
  if (!lookupOfType) {
    throw new Error(
      `${operation}: a typed lookup was requested but none is wired`,
    );
  }
  return (idOrName) =>
    lookupOfType(modelType, idOrName, {
      byId: input.byId ?? false,
      expectedName: input.expectedName,
    });
}

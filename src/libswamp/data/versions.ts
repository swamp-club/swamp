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
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
} from "../../domain/models/model_lookup.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import {
  createCatalogStore,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import {
  type DataOwnerLookupDeps,
  parseRequestedType,
  type RecordedDataOwner,
  recordedOwnerFinder,
  resolveDataOwner,
  sameNamedOwnerFinder,
  typedDefinitionLookup,
} from "./recorded_owner.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import type { LibSwampContext } from "../context.ts";
import { notFound, type SwampError } from "../errors.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import { maxOf } from "../../domain/array_extrema.ts";
export interface DataVersionInfo {
  version: number;
  createdAt: string;
  size?: number;
  checksum?: string;
  isLatest: boolean;
}

export interface DataVersionsData {
  dataName: string;
  modelId: string;
  modelName: string;
  modelType: string;
  versions: DataVersionInfo[];
  total: number;
}

export type DataVersionsEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: DataVersionsData }
  | { kind: "error"; error: SwampError };

export interface DataVersionsInput {
  modelIdOrName: string;
  byId?: boolean;
  expectedName?: string;
  /** an orphaned owner the caller found and authorized; only it is read */
  recordedOwner?: RecordedDataOwner;
  dataName: string;
  /** confines the behavior lookup to this type */
  modelType?: string;
  /**
   * with byId, the name the request used when it named the behavior; only such
   * a request is checked for a name several types share, an id never is
   */
  requestedName?: string;
  /** owners the caller may not read never make a name ambiguous */
  canReadOwner?: (owner: RecordedDataOwner) => Promise<boolean>;
}

interface DataEntry {
  version: number;
  createdAt: Date;
  size?: number;
  checksum?: string;
}

export interface DataVersionsDeps extends DataOwnerLookupDeps {
  listVersions: (
    type: ModelType,
    definitionId: string,
    dataName: string,
  ) => Promise<number[]>;
  findByName: (
    type: ModelType,
    definitionId: string,
    dataName: string,
    version: number,
  ) => Promise<DataEntry | null>;
}

export function createDataVersionsDeps(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  injectedDataRepo?: FileSystemUnifiedDataRepository,
  injectedDefinitionRepo?: YamlDefinitionRepository,
  injectedCatalogStore?: CatalogStore,
  options?: {
    /** names same-named owners only in a refusal the caller's canReadOwner filters */
    sameNameCatalog?: CatalogStore;
  },
): DataVersionsDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const definitionRepo = injectedDefinitionRepo ??
    new YamlDefinitionRepository(repoDir);
  const ownCatalog = injectedDataRepo
    ? undefined
    : createCatalogStore(repoDir, datastoreResolver);
  const dataRepo = injectedDataRepo ?? new FileSystemUnifiedDataRepository(
    repoDir,
    dsPath(SWAMP_SUBDIRS.data),
    ownCatalog!,
    undefined,
    undefined,
    namespaceFromResolver(datastoreResolver),
  );
  return {
    lookupDefinition: (idOrName) =>
      findDefinitionByIdOrName(definitionRepo, idOrName),
    lookupDefinitionById: (id, expectedName) =>
      findDefinitionByIdGlobal(definitionRepo, id, expectedName),
    lookupDefinitionOfType: typedDefinitionLookup(definitionRepo),
    findRecordedOwners: recordedOwnerFinder(
      injectedCatalogStore ?? ownCatalog,
      dataRepo,
    ),
    findSameNamedOwners: sameNamedOwnerFinder(
      options?.sameNameCatalog ?? injectedCatalogStore ?? ownCatalog,
      dataRepo,
      definitionRepo,
    ),
    listVersions: (type, definitionId, name) =>
      dataRepo.listVersions(type, definitionId, name),
    findByName: (type, definitionId, name, version) =>
      dataRepo.findByName(type, definitionId, name, version),
  };
}

export async function* dataVersions(
  _ctx: LibSwampContext,
  deps: DataVersionsDeps,
  input: DataVersionsInput,
): AsyncIterable<DataVersionsEvent> {
  yield* withGeneratorSpan(
    "swamp.data.versions",
    { "data.name": input.dataName },
    (async function* () {
      yield { kind: "resolving" };

      const requested = parseRequestedType(input.modelType);
      if (!requested.ok) {
        yield { kind: "error", error: requested.error };
        return;
      }
      const owner = await resolveDataOwner("data versions", deps, {
        modelIdOrName: input.modelIdOrName,
        byId: input.byId,
        expectedName: input.expectedName,
        recordedOwner: input.recordedOwner,
        dataName: input.dataName,
        modelType: requested.modelType,
        canReadOwner: input.canReadOwner,
        requestedName: input.requestedName,
      });
      if (owner.kind === "error") {
        yield { kind: "error", error: owner.error };
        return;
      }
      const { modelType } = owner;

      const versionNumbers = await deps.listVersions(
        modelType,
        owner.modelId,
        input.dataName,
      );

      if (versionNumbers.length === 0) {
        yield {
          kind: "error",
          error: notFound(
            "Data",
            `"${input.dataName}" for behavior "${input.modelIdOrName}"`,
          ),
        };
        return;
      }

      const versions: DataVersionInfo[] = [];
      const latestVersion = maxOf(versionNumbers);

      for (const version of versionNumbers) {
        const data = await deps.findByName(
          modelType,
          owner.modelId,
          input.dataName,
          version,
        );
        if (data) {
          versions.push({
            version: data.version,
            createdAt: data.createdAt.toISOString(),
            size: data.size,
            checksum: data.checksum,
            isLatest: version === latestVersion,
          });
        }
      }

      versions.sort((a, b) => b.version - a.version);

      yield {
        kind: "completed",
        data: {
          dataName: input.dataName,
          modelId: owner.modelId,
          modelName: owner.modelName,
          modelType: modelType.normalized,
          versions,
          total: versions.length,
        },
      };
    })(),
  );
}

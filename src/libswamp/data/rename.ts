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
  DataRenameService,
  type RenameResult,
} from "../../domain/data/data_rename_service.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { resolveDurableWrites } from "../../domain/datastore/datastore_config.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import {
  createCatalogStore,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import type {
  DataOwnerLookupDeps,
  RecordedDataOwner,
} from "./recorded_owner.ts";
import {
  type DataOwnerTarget,
  dataOwnerTargetDeps,
  resolveDataOwnerTarget,
} from "./delete.ts";
import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import type { SwampError } from "../errors.ts";
import { dataServiceError, validationFailed } from "../errors.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
export interface DataRenameData {
  oldName: string;
  newName: string;
  modelId: string;
  modelName: string;
  modelType: string;
  copiedVersion: number;
  newVersion: number;
  warning: string;
}

export type DataRenameEvent =
  | { kind: "renaming" }
  | { kind: "completed"; data: DataRenameData }
  | { kind: "error"; error: SwampError };

export interface DataRenameInput {
  modelIdOrName: string;
  oldName: string;
  newName: string;
  /**
   * Treat `modelIdOrName` as a definition id the caller already resolved,
   * and look it up by id only, so the operation acts on the model the caller
   * authorized.
   */
  byId?: boolean;
  expectedName?: string;
  /** confines the behavior lookup to this type */
  modelType?: string;
  /** owners the caller may not read never make a name ambiguous */
  canReadOwner?: (owner: RecordedDataOwner) => Promise<boolean>;
  /**
   * with byId, the name the request used when it named the behavior; only such
   * a request is checked for a name several types share, an id never is
   */
  requestedName?: string;
}

export interface DataRenameDeps {
  /** no recorded-owner fallback: renaming needs a definition */
  owners: DataOwnerLookupDeps;
  rename: (
    target: DataOwnerTarget,
    oldName: string,
    newName: string,
  ) => Promise<RenameResult>;
}

export function createDataRenameDeps(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  injectedDataRepo?: FileSystemUnifiedDataRepository,
  injectedDefinitionRepo?: YamlDefinitionRepository,
  options?: {
    /** names same-named owners only in a refusal the caller's canReadOwner filters */
    sameNameCatalog?: CatalogStore;
  },
): DataRenameDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  // Reuse an injected shared data repo (e.g. serve's process-scoped
  // RepositoryContext) so we don't open a new file-based catalog store — and
  // leak its 3 FDs — on every request.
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
    undefined,
    undefined,
    undefined,
    undefined,
    resolveDurableWrites(datastoreResolver?.config()),
  );
  const definitionRepo = injectedDefinitionRepo ??
    new YamlDefinitionRepository(repoDir);
  const service = new DataRenameService(dataRepo, definitionRepo);
  return {
    owners: dataOwnerTargetDeps(
      definitionRepo,
      dataRepo,
      options?.sameNameCatalog ?? ownCatalog,
    ),
    rename: ({ ref, ...owner }, oldName, newName) =>
      service.rename(ref, oldName, newName, owner),
  };
}

export async function* dataRename(
  ctx: LibSwampContext,
  deps: DataRenameDeps,
  input: DataRenameInput,
): AsyncIterable<DataRenameEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.data.rename",
      { "data.old_name": input.oldName, "data.new_name": input.newName },
      (async function* () {
        yield { kind: "renaming" };

        ctx.logger
          .debug`Renaming data: model=${input.modelIdOrName}, ${input.oldName} -> ${input.newName}`;

        if (input.oldName === input.newName) {
          yield {
            kind: "error",
            error: validationFailed(
              "Old name and new name must be different.",
            ),
          };
          return;
        }

        const resolved = await resolveDataOwnerTarget(
          "data rename",
          deps.owners,
          input,
        );
        if (!resolved.ok) {
          yield { kind: "error", error: resolved.error };
          return;
        }
        let result: RenameResult;
        try {
          result = await deps.rename(
            resolved.target,
            input.oldName,
            input.newName,
          );
        } catch (error) {
          yield {
            kind: "error",
            error: dataServiceError(error),
          };
          return;
        }

        const data: DataRenameData = {
          oldName: result.oldName,
          newName: result.newName,
          modelId: result.modelId,
          modelName: result.modelName,
          modelType: result.modelType,
          copiedVersion: result.copiedVersion,
          newVersion: result.newVersion,
          warning:
            `Any workflows or behaviors that produce data under "${result.oldName}" ` +
            `will overwrite the forward reference. Update them to use "${result.newName}" instead.`,
        };

        yield { kind: "completed", data };
      })(),
    ));
}

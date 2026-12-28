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
  type BatchDeleteFilter,
  type BatchDeletePreview,
  type BatchDeleteResult,
  DataDeleteService,
  type DeletePreview,
  type DeleteResult,
} from "../../domain/data/data_delete_service.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { resolveDurableWrites } from "../../domain/datastore/datastore_config.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import {
  createCatalogStore,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import {
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
} from "../../domain/models/model_lookup.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import {
  type DataOwnerLookupDeps,
  parseRequestedType,
  type RecordedDataOwner,
  resolveDataOwner,
  sameNamedOwnerFinder,
  typedDefinitionLookup,
} from "./recorded_owner.ts";
import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import type { SwampError } from "../errors.ts";
import { dataServiceError, validationFailed } from "../errors.ts";
import { carryModelWording } from "../../domain/behavior_wording.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

export interface DataDeleteData {
  modelId: string;
  modelName: string;
  modelType: string;
  dataName: string;
  version?: number;
  versionsDeleted: number;
}

export interface DataDeletePreview {
  modelId: string;
  modelName: string;
  modelType: string;
  dataName: string;
  versionsCount: number;
}

export type DataDeleteEvent =
  | { kind: "deleting" }
  | { kind: "completed"; data: DataDeleteData }
  | { kind: "error"; error: SwampError };

export interface DataDeleteInput {
  modelIdOrName: string;
  dataName: string;
  version?: number;
  /**
   * Treat `modelIdOrName` as a definition id the caller already resolved,
   * and look it up by id only, so the operation acts on the model the caller
   * authorized.
   */
  byId?: boolean;
  /**
   * With `byId`, the model name the caller authorized: ids are not
   * guaranteed unique, so only a model with this name and the id matches.
   */
  expectedName?: string;
  /** delete a result a surviving log still shows; that log then reads as gone */
  force?: boolean;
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

/** the owner a delete or rename acts on, as resolved once before it acts */
export interface DataOwnerTarget {
  ref: string;
  byId: boolean;
  expectedName?: string;
  modelType?: ModelType;
}

export interface DataDeleteDeps {
  /** no recorded-owner fallback: deleting and renaming need a definition */
  owners: DataOwnerLookupDeps;
  delete: (
    target: DataOwnerTarget,
    dataName: string,
    version?: number,
    force?: boolean,
  ) => Promise<DeleteResult>;
  preview: (
    target: DataOwnerTarget,
    dataName: string,
    version?: number,
  ) => Promise<DeletePreview>;
  batchDelete: (
    target: DataOwnerTarget,
    filter: BatchDeleteFilter,
    force?: boolean,
  ) => Promise<BatchDeleteResult>;
  batchPreview: (
    target: DataOwnerTarget,
    filter: BatchDeleteFilter,
  ) => Promise<BatchDeletePreview>;
}

export interface DataOwnerTargetInput {
  modelIdOrName: string;
  byId?: boolean;
  expectedName?: string;
  modelType?: string;
  canReadOwner?: (owner: RecordedDataOwner) => Promise<boolean>;
  requestedName?: string;
}

/**
 * resolves the owner once, refusing a name several types share, and names it
 * by id, name and type so the service acts on exactly that owner
 */
export async function resolveDataOwnerTarget(
  operation: string,
  owners: DataOwnerLookupDeps,
  input: DataOwnerTargetInput,
): Promise<
  { ok: true; target: DataOwnerTarget } | {
    ok: false;
    error: SwampError;
  }
> {
  const requested = parseRequestedType(input.modelType);
  if (!requested.ok) return requested;
  let owner: Awaited<ReturnType<typeof resolveDataOwner>>;
  try {
    owner = await resolveDataOwner(operation, owners, {
      modelIdOrName: input.modelIdOrName,
      byId: input.byId,
      expectedName: input.expectedName,
      modelType: requested.modelType,
      canReadOwner: input.canReadOwner,
      requestedName: input.requestedName,
    });
  } catch (error) {
    // a failed lookup is reported as the service's own failures are
    return {
      ok: false,
      error: carryModelWording(error, dataServiceError(error)),
    };
  }
  if (owner.kind === "error") return { ok: false, error: owner.error };
  return {
    ok: true,
    target: {
      ref: owner.modelId,
      byId: true,
      expectedName: owner.modelName,
      modelType: owner.modelType,
    },
  };
}

/** the owner lookups delete and rename resolve through, never an orphan */
export function dataOwnerTargetDeps(
  definitionRepo: YamlDefinitionRepository,
  dataRepo: FileSystemUnifiedDataRepository,
  sameNameCatalog: CatalogStore | undefined,
): DataOwnerLookupDeps {
  return {
    lookupDefinition: (idOrName) =>
      findDefinitionByIdOrName(definitionRepo, idOrName),
    lookupDefinitionById: (id, expectedName) =>
      findDefinitionByIdGlobal(definitionRepo, id, expectedName),
    lookupDefinitionOfType: typedDefinitionLookup(definitionRepo),
    findSameNamedOwners: sameNamedOwnerFinder(
      sameNameCatalog,
      dataRepo,
      definitionRepo,
    ),
  };
}

export function createDataDeleteDeps(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  injectedDataRepo?: FileSystemUnifiedDataRepository,
  injectedDefinitionRepo?: YamlDefinitionRepository,
  options?: {
    /** names same-named owners only in a refusal the caller's canReadOwner filters */
    sameNameCatalog?: CatalogStore;
  },
): DataDeleteDeps {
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
  const autoDefDir = dsPath(SWAMP_SUBDIRS.autoDefinitions);
  const definitionRepo = injectedDefinitionRepo ??
    new YamlDefinitionRepository(
      repoDir,
      undefined,
      undefined,
      autoDefDir ?? undefined,
    );
  const service = new DataDeleteService(dataRepo, definitionRepo);
  return {
    owners: dataOwnerTargetDeps(
      definitionRepo,
      dataRepo,
      options?.sameNameCatalog ?? ownCatalog,
    ),
    delete: ({ ref, ...owner }, dataName, version, force) =>
      service.delete(ref, dataName, version, { ...owner, force }),
    preview: ({ ref, ...owner }, dataName, version) =>
      service.previewDelete(ref, dataName, { ...owner, version }),
    batchDelete: ({ ref, ...owner }, filter, force) =>
      service.batchDelete(ref, filter, { ...owner, force }),
    batchPreview: ({ ref, ...owner }, filter) =>
      service.batchPreviewDelete(ref, filter, owner),
  };
}

export async function dataDeletePreview(
  ctx: LibSwampContext,
  deps: DataDeleteDeps,
  input: DataOwnerTargetInput & { dataName: string; version?: number },
): Promise<DataDeletePreview> {
  ctx.logger
    .debug`Previewing data delete: model=${input.modelIdOrName}, dataName=${input.dataName}`;
  const resolved = await resolveDataOwnerTarget(
    "data delete",
    deps.owners,
    input,
  );
  if (!resolved.ok) {
    throw new Error(resolved.error.message, { cause: resolved.error });
  }
  const preview = await deps.preview(
    resolved.target,
    input.dataName,
    input.version,
  );
  return {
    modelId: preview.modelId,
    modelName: preview.modelName,
    modelType: preview.modelType,
    dataName: preview.dataName,
    versionsCount: preview.versionsCount,
  };
}

export async function* dataDelete(
  ctx: LibSwampContext,
  deps: DataDeleteDeps,
  input: DataDeleteInput,
): AsyncIterable<DataDeleteEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.data.delete",
      {
        "data.name": input.dataName,
        "data.version": input.version ?? -1,
      },
      (async function* () {
        yield { kind: "deleting" };

        ctx.logger
          .debug`Deleting data: model=${input.modelIdOrName}, dataName=${input.dataName}, version=${input.version}`;

        const resolved = await resolveDataOwnerTarget(
          "data delete",
          deps.owners,
          input,
        );
        if (!resolved.ok) {
          yield { kind: "error", error: resolved.error };
          return;
        }
        let result: DeleteResult;
        try {
          result = await deps.delete(
            resolved.target,
            input.dataName,
            input.version,
            input.force,
          );
        } catch (error) {
          yield {
            kind: "error",
            error: carryModelWording(error, dataServiceError(error)),
          };
          return;
        }

        yield {
          kind: "completed",
          data: {
            modelId: result.modelId,
            modelName: result.modelName,
            modelType: result.modelType,
            dataName: result.dataName,
            version: result.version,
            versionsDeleted: result.versionsDeleted,
          },
        };
      })(),
    ));
}

export interface DataBatchDeleteData {
  modelId: string;
  modelName: string;
  modelType: string;
  totalDeleted: number;
  totalVersionsDeleted: number;
  failed: Array<{ dataName: string; error: string }>;
  dryRun: boolean;
}

export interface DataBatchDeletePreview {
  modelId: string;
  modelName: string;
  modelType: string;
  matchingItems: Array<{ dataName: string; versionsCount: number }>;
  totalItems: number;
  totalVersions: number;
}

export type DataBatchDeleteEvent =
  | { kind: "deleting" }
  | { kind: "completed"; data: DataBatchDeleteData }
  | { kind: "error"; error: SwampError };

export interface DataBatchDeleteInput extends DataOwnerTargetInput {
  filter: BatchDeleteFilter;
  dryRun: boolean;
  force?: boolean;
}

export { type BatchDeleteFilter } from "../../domain/data/data_delete_service.ts";

export async function dataBatchDeletePreview(
  ctx: LibSwampContext,
  deps: DataDeleteDeps,
  input: DataOwnerTargetInput & { filter: BatchDeleteFilter },
): Promise<DataBatchDeletePreview> {
  ctx.logger
    .debug`Previewing batch delete: model=${input.modelIdOrName}, filter=${input.filter.kind}`;
  const resolved = await resolveDataOwnerTarget(
    "data delete",
    deps.owners,
    input,
  );
  if (!resolved.ok) {
    throw new Error(resolved.error.message, { cause: resolved.error });
  }
  const preview = await deps.batchPreview(resolved.target, input.filter);
  return {
    modelId: preview.modelId,
    modelName: preview.modelName,
    modelType: preview.modelType,
    matchingItems: preview.matchingItems,
    totalItems: preview.totalItems,
    totalVersions: preview.totalVersions,
  };
}

export async function* dataBatchDelete(
  ctx: LibSwampContext,
  deps: DataDeleteDeps,
  input: DataBatchDeleteInput,
): AsyncIterable<DataBatchDeleteEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.data.batch_delete",
      {
        "batch.filter_kind": input.filter.kind,
        "batch.dry_run": input.dryRun,
      },
      (async function* () {
        yield { kind: "deleting" } as const;

        ctx.logger
          .debug`Batch deleting data: model=${input.modelIdOrName}, filter=${input.filter.kind}, dryRun=${input.dryRun}`;

        const resolved = await resolveDataOwnerTarget(
          "data delete",
          deps.owners,
          input,
        );
        if (!resolved.ok) {
          yield { kind: "error" as const, error: resolved.error };
          return;
        }

        if (input.dryRun) {
          let preview: BatchDeletePreview;
          try {
            preview = await deps.batchPreview(resolved.target, input.filter);
          } catch (error) {
            yield {
              kind: "error" as const,
              error: carryModelWording(
                error,
                validationFailed(
                  error instanceof Error ? error.message : String(error),
                ),
              ),
            };
            return;
          }

          yield {
            kind: "completed" as const,
            data: {
              modelId: preview.modelId,
              modelName: preview.modelName,
              modelType: preview.modelType,
              totalDeleted: preview.totalItems,
              totalVersionsDeleted: preview.totalVersions,
              failed: [],
              dryRun: true,
            },
          };
          return;
        }

        let result: BatchDeleteResult;
        try {
          result = await deps.batchDelete(
            resolved.target,
            input.filter,
            input.force,
          );
        } catch (error) {
          yield {
            kind: "error" as const,
            error: carryModelWording(
              error,
              validationFailed(
                error instanceof Error ? error.message : String(error),
              ),
            ),
          };
          return;
        }

        yield {
          kind: "completed" as const,
          data: {
            modelId: result.modelId,
            modelName: result.modelName,
            modelType: result.modelType,
            totalDeleted: result.totalDeleted,
            totalVersionsDeleted: result.totalVersionsDeleted,
            failed: result.failed,
            dryRun: false,
          },
        };
      })(),
    ));
}

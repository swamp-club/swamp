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
  DefaultDataLifecycleService,
  type IsModelLive,
  type OrphanedDataInfo,
  type OrphanLeftOut,
  type OrphanReclamationResult,
  type RecordersOf,
  splitByRecorder,
} from "../../domain/data/data_lifecycle_service.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { resolveDurableWrites } from "../../domain/datastore/datastore_config.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import {
  type DefinitionByIdSnapshot,
  YamlDefinitionRepository,
} from "../../infrastructure/persistence/yaml_definition_repository.ts";
import {
  createDefinitionId,
  type Definition,
} from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { isControlPlaneModelType } from "../../domain/models/control_plane_types.ts";
import { createWorkflowId } from "../../domain/workflows/workflow_id.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import {
  createCatalogStore,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import type { SwampError } from "../errors.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import type { UnreadableConfigFile } from "../../domain/unreadable_config_file.ts";
import { describeUnreadableFiles } from "../unreadable_definitions.ts";
import {
  type ExtensionWorkflowSources,
  findExtensionWorkflowOwners,
} from "./workflow_report_owners.ts";
import type { ExtensionWorkflowOwners } from "../../infrastructure/persistence/extension_workflow_repository.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";

export interface DataPrunePreviewItem {
  type: string;
  modelId: string;
  modelName?: string;
  dataNames: string[];
  versionCount: number;
  bytesReclaimed: number;
  recordedBy?: string[];
}

export interface DataPrunePreview {
  items: DataPrunePreviewItem[];
  leftOut: OrphanLeftOut[];
}

export interface DataPruneData {
  modelsReclaimed: number;
  dataEntriesReclaimed: number;
  versionsDeleted: number;
  bytesReclaimed: number;
  dryRun: boolean;
  reclaimedModels: Array<{
    type: string;
    modelId: string;
    modelName?: string;
    dataNames: string[];
    versionCount: number;
    bytesReclaimed: number;
    recordedBy?: string[];
  }>;
  /** absent from a serve that does not tell whose data it is */
  leftOut?: OrphanLeftOut[];
  walPagesTotal: number;
  walPagesCheckpointed: number;
}

export type DataPruneEvent =
  | { kind: "collecting" }
  | { kind: "completed"; data: DataPruneData }
  | { kind: "error"; error: SwampError };

export interface DataPruneInput {
  dryRun: boolean;
  /** also data others recorded, or may have, and what is kept of refused work */
  includeOthers?: boolean;
}

export interface DataPruneDeps {
  findOrphanedData: () => Promise<OrphanedDataInfo[]>;
  deleteOrphanedData: (opts: {
    dryRun: boolean;
    includeOthers?: boolean;
  }) => Promise<OrphanReclamationResult>;
  recordersOf?: RecordersOf;
  compactCatalog?: () => {
    walPagesTotal: number;
    walPagesCheckpointed: number;
  };
}

export function createDataPruneDeps(
  repoDir: string,
  workflowSources: ExtensionWorkflowSources,
  datastoreResolver?: DatastorePathResolver,
  injectedDataRepo?: FileSystemUnifiedDataRepository,
  injectedDefinitionRepo?: YamlDefinitionRepository,
  recordersOf?: RecordersOf,
): DataPruneDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const catalogStore = createCatalogStore(repoDir, datastoreResolver);
  const unifiedDataRepo = injectedDataRepo ??
    new FileSystemUnifiedDataRepository(
      repoDir,
      dsPath(SWAMP_SUBDIRS.data),
      catalogStore,
      undefined,
      undefined,
      namespaceFromResolver(datastoreResolver),
      undefined,
      undefined,
      undefined,
      undefined,
      resolveDurableWrites(datastoreResolver?.config()),
    );
  const workflowRunRepo = new YamlWorkflowRunRepository(
    repoDir,
    undefined,
    dsPath(SWAMP_SUBDIRS.workflowRuns),
  );
  const service = new DefaultDataLifecycleService(
    unifiedDataRepo,
    workflowRunRepo,
  );

  // isModelLive must resolve models and auto-definitions alike; a lookup of
  // models only would flag auto-definition models orphaned.
  const autoDefDir = dsPath(SWAMP_SUBDIRS.autoDefinitions);
  const definitionRepo = injectedDefinitionRepo ??
    new YamlDefinitionRepository(
      repoDir,
      undefined,
      undefined,
      autoDefDir ?? undefined,
    );

  // Workflow report data is stored under ModelType "workflow" with the
  // workflow UUID as modelId. Workflow definitions live in workflows/ and in
  // extensions, not models/ or auto-definitions/, so we need a separate lookup.
  const workflowRepo = new YamlWorkflowRepository(repoDir);

  const refuseIfUnreadable = (
    files: readonly UnreadableConfigFile[],
    kind: "definition" | "workflow",
  ): void => {
    if (files.length === 0) return;
    const unreadable = describeUnreadableFiles(files, repoDir);
    const missing = files.some((file) => file.reason === "missing")
      ? " For a missing extension, run 'swamp extension install' or fix its " +
        "entry in .swamp-sources.yaml."
      : "";
    const error = new UserError(
      `Nothing was deleted: data only counts as orphaned once every ` +
        `${kind} file can be read, and some cannot: ` +
        `${unreadable.text}. Fix or restore each ` +
        `file, or remove it if its data may be deleted, then run the ` +
        `command again.${missing}`,
      "definitions_unreadable",
    );
    throw markErrorPaths(error, unreadable.paths);
  };

  const declaredTypeMatches = (
    definition: Definition,
    type: ModelType,
  ): boolean => {
    // A retyped model leaves its definition file in the old type directory
    // with a different type: field. The data under the old type path is
    // orphaned even though findById locates the file by UUID.
    if (definition.type === undefined) return true;
    const defType = ModelType.create(definition.type);
    return defType.toDirectoryPath() === type.toDirectoryPath();
  };

  // serve's injected repository is read through the same snapshot: its id
  // index skips a definition whose declared type is invalid, reading it absent
  const definitionLiveness = (): IsModelLive => {
    // taken at the first lookup, after the data is listed, so it holds every
    // definition that listed data could belong to
    let snapshot: Promise<DefinitionByIdSnapshot> | undefined;
    return async (type, modelId) => {
      snapshot ??= definitionRepo.snapshotById();
      const view = await snapshot;
      const id = createDefinitionId(modelId);
      const definition = await view.find(type, id).catch((error) => {
        // the parser's own error names no file and quotes the one it read
        refuseIfUnreadable(view.unreadable, "definition");
        throw error;
      });
      const live = definition === null
        ? view.declaresType(id, type)
        : declaredTypeMatches(definition, type);
      if (!live) refuseIfUnreadable(view.unreadable, "definition");
      return live;
    };
  };

  const isModelLive = (): IsModelLive => {
    const definitionIsLive = definitionLiveness();
    let extensionOwners: Promise<ExtensionWorkflowOwners> | undefined;
    let unreadableWorkflows: Promise<UnreadableConfigFile[]> | undefined;
    return async (type, modelId) => {
      // Control-plane definitions are minted by `swamp serve` and exist only in
      // the serve's repo, so a client-side scan can never resolve them: they
      // are always live.
      if (isControlPlaneModelType(type.toDirectoryPath())) return true;

      if (type.toDirectoryPath() === "workflow") {
        let failedLookup: { error: unknown } | undefined;
        try {
          if (await workflowRepo.findById(createWorkflowId(modelId))) {
            return true;
          }
        } catch (error) {
          failedLookup = { error };
        }
        extensionOwners ??= findExtensionWorkflowOwners(
          repoDir,
          workflowSources,
        );
        const owners = await extensionOwners;
        if (owners.ids.has(modelId)) return true;
        const damaged = owners.withoutJobs.get(modelId);
        unreadableWorkflows ??= workflowRepo.findUnreadableWorkflows();
        refuseIfUnreadable(
          [
            ...damaged === undefined ? [] : [damaged],
            ...await unreadableWorkflows,
            ...owners.unreadable,
          ],
          "workflow",
        );
        // a lookup that failed proves nothing, so it must never read as orphaned
        if (failedLookup) throw failedLookup.error;
        return false;
      }

      return await definitionIsLive(type, modelId);
    };
  };

  return {
    findOrphanedData: () => service.findOrphanedData(isModelLive()),
    deleteOrphanedData: (opts) =>
      service.deleteOrphanedData({
        isModelLive: isModelLive(),
        dryRun: opts.dryRun,
        recordersOf,
        includeOthers: opts.includeOthers,
      }),
    recordersOf,
    compactCatalog: () => catalogStore.checkpoint(),
  };
}

export async function dataPrunePreview(
  ctx: LibSwampContext,
  deps: DataPruneDeps,
  includeOthers = false,
): Promise<DataPrunePreview> {
  ctx.logger.debug`Finding orphaned data`;
  const { taken, leftOut } = await splitByRecorder(
    await deps.findOrphanedData(),
    deps.recordersOf,
    includeOthers,
  );
  return {
    leftOut,
    items: taken.map((item) => ({
      type: item.type.toDirectoryPath(),
      modelId: item.modelId,
      modelName: item.modelName,
      dataNames: item.dataNames,
      versionCount: item.versionCount,
      bytesReclaimed: item.bytesReclaimed,
      ...(item.recordedBy === undefined ? {} : { recordedBy: item.recordedBy }),
    })),
  };
}

export async function* dataPrune(
  ctx: LibSwampContext,
  deps: DataPruneDeps,
  input: DataPruneInput,
): AsyncIterable<DataPruneEvent> {
  yield* withUnitOfWork(ctx, () =>
    withGeneratorSpan(
      "swamp.data.prune",
      { "prune.dry_run": input.dryRun },
      (async function* () {
        yield { kind: "collecting" } as const;

        const result = await deps.deleteOrphanedData({
          dryRun: input.dryRun,
          includeOthers: input.includeOthers ?? false,
        });

        const compact = !input.dryRun ? deps.compactCatalog?.() : undefined;

        yield {
          kind: "completed" as const,
          data: {
            modelsReclaimed: result.modelsReclaimed,
            dataEntriesReclaimed: result.dataEntriesReclaimed,
            versionsDeleted: result.versionsDeleted,
            bytesReclaimed: result.bytesReclaimed,
            dryRun: result.dryRun,
            reclaimedModels: result.reclaimedModels,
            leftOut: result.leftOut,
            walPagesTotal: compact?.walPagesTotal ?? 0,
            walPagesCheckpointed: compact?.walPagesCheckpointed ?? 0,
          },
        };
      })(),
    ));
}

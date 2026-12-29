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

import { WorkflowDataService } from "../../domain/data/workflow_data_service.ts";
import {
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
} from "../../domain/models/model_lookup.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import { findWorkflowById } from "../../domain/workflows/workflow_lookup.ts";
import { createWorkflowId } from "../../domain/workflows/workflow_id.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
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
  runArtifactOwnerLookup,
  sameNamedOwnerFinder,
  typedDefinitionLookup,
} from "./recorded_owner.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import type { LibSwampContext } from "../context.ts";
import { notFound, type SwampError, validationFailed } from "../errors.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import { v3RunArtifactCheck } from "./run_artifact_check.ts";
import { refuseRunOfBehavior } from "./run_selector.ts";
export interface DataListItem {
  id: string;
  name: string;
  version: number;
  contentType: string;
  type: string;
  streaming: boolean;
  size?: number;
  createdAt: string;
}

export interface DataGroupedByType {
  type: string;
  items: DataListItem[];
}

export interface DataListData {
  modelId: string;
  modelName: string;
  modelType: string;
  namespace: string;
  groups: DataGroupedByType[];
  total: number;
}

export interface WorkflowDataListItem extends DataListItem {
  modelId: string;
  modelName: string;
  modelType: string;
  jobName?: string;
  stepName?: string;
}

export interface WorkflowDataListData {
  workflowId: string;
  workflowName: string;
  runId: string;
  runStatus: string;
  groups: Array<{ type: string; items: WorkflowDataListItem[] }>;
  total: number;
}

export type DataListEvent =
  | { kind: "resolving" }
  | {
    kind: "completed";
    data: DataListData | WorkflowDataListData;
  }
  | { kind: "error"; error: SwampError };

export interface DataListInput {
  modelIdOrName?: string;
  /**
   * Treat `modelIdOrName` as a definition id the caller already resolved,
   * and look it up by id only, so the operation acts on the model the caller
   * authorized.
   */
  byId?: boolean;
  expectedName?: string;
  /** an orphaned owner the caller found and authorized; only it is read */
  recordedOwner?: RecordedDataOwner;
  /** confines the behavior lookup to this type */
  modelType?: string;
  /**
   * with byId, the name the request used when it named the behavior; only such
   * a request is checked for a name several types share, an id never is
   */
  requestedName?: string;
  /** owners the caller may not read never make a name ambiguous */
  canReadOwner?: (owner: RecordedDataOwner) => Promise<boolean>;
  workflowName?: string;
  /**
   * Treat `workflowName` as a workflow id the caller already resolved and
   * look it up by id only — with `expectedWorkflowName`, only a workflow with
   * both — so the list reads the workflow the caller authorized.
   */
  workflowById?: boolean;
  expectedWorkflowName?: string;
  runId?: string;
  typeFilter?: string;
}

interface RawDataEntry {
  id: string;
  name: string;
  version: number;
  contentType: string;
  type: string;
  streaming: boolean;
  size?: number;
  createdAt: Date;
}

interface WorkflowDataEntry {
  data: RawDataEntry;
  modelId: string;
  modelName: string;
  modelType: ModelType;
  jobName?: string;
  stepName?: string;
}

export interface WorkflowInfo {
  id: string;
  name: string;
}

export interface WorkflowRunInfo {
  id: string;
  status: string;
}

export interface DataListDeps extends DataOwnerLookupDeps {
  findAllForModel: (
    type: ModelType,
    definitionId: string,
  ) => Promise<RawDataEntry[]>;
  findWorkflow: (
    nameOrId: string,
  ) => Promise<WorkflowInfo | null>;
  findWorkflowById?: (
    id: string,
    expectedName?: string,
  ) => Promise<WorkflowInfo | null>;
  findWorkflowRun: (
    workflowId: string,
    runId: string,
  ) => Promise<WorkflowRunInfo | null>;
  findLatestRun: (
    workflowId: string,
  ) => Promise<WorkflowRunInfo | null>;
  findAllForWorkflowRun: (
    workflowId: string,
    runId: string,
  ) => Promise<WorkflowDataEntry[]>;
  namespace?: string;
}

export function createDataListDeps(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  injectedDataRepo?: FileSystemUnifiedDataRepository,
  namespace?: string,
  injectedWorkflowRepo?: WorkflowRepository,
  injectedDefinitionRepo?: YamlDefinitionRepository,
  injectedCatalogStore?: CatalogStore,
  /**
   * a catalog used only to find run artifacts' owners; serve passes its own
   * here and not as injectedCatalogStore, which would also resolve recorded
   * owners outside serve's authorization
   */
  options?: {
    runArtifactCatalog?: CatalogStore;
    /** names same-named owners only in a refusal the caller's canReadOwner filters */
    sameNameCatalog?: CatalogStore;
  },
): DataListDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const autoDefDir = dsPath(SWAMP_SUBDIRS.autoDefinitions);
  // use the injected data repository's lookup so run records and
  // auto-definitions fail loudly on a record the v3 read model could not
  // materialise
  const unreadableContent = injectedDataRepo?.unreadableContent;
  const definitionRepo = injectedDefinitionRepo ??
    new YamlDefinitionRepository(
      repoDir,
      undefined,
      undefined,
      autoDefDir ?? undefined,
      undefined,
      unreadableContent,
    );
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
  const workflowRepo: WorkflowRepository = injectedWorkflowRepo ??
    new YamlWorkflowRepository(repoDir);
  const runRepo = new YamlWorkflowRunRepository(
    repoDir,
    undefined,
    dsPath(SWAMP_SUBDIRS.workflowRuns),
    undefined,
    undefined,
    unreadableContent,
  );
  const workflowDataService = new WorkflowDataService(
    definitionRepo,
    dataRepo,
    v3RunArtifactCheck(datastoreResolver, dataRepo),
    runArtifactOwnerLookup(
      options?.runArtifactCatalog ?? injectedCatalogStore ?? ownCatalog,
      dataRepo,
    ),
  );
  return {
    namespace,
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
    findAllForModel: (type, definitionId) =>
      dataRepo.findAllForModel(type, definitionId),
    findWorkflow: async (nameOrId) => {
      const wf = await workflowRepo.findByName(nameOrId) ??
        await workflowRepo.findById(createWorkflowId(nameOrId));
      return wf ? { id: wf.id, name: wf.name } : null;
    },
    findWorkflowById: async (id, expectedName) => {
      const wf = await findWorkflowById(workflowRepo, id, expectedName);
      return wf ? { id: wf.id, name: wf.name } : null;
    },
    findWorkflowRun: async (workflowId, runId) => {
      const run = await runRepo.findById(
        createWorkflowId(workflowId),
        runId as ReturnType<typeof runRepo.nextId>,
      );
      return run ? { id: run.id, status: run.status } : null;
    },
    findLatestRun: async (workflowId) => {
      const run = await runRepo.findLatestByWorkflowId(
        createWorkflowId(workflowId),
      );
      return run ? { id: run.id, status: run.status } : null;
    },
    findAllForWorkflowRun: async (workflowId, runId) => {
      const fullRun = await runRepo.findById(
        createWorkflowId(workflowId),
        runId as ReturnType<typeof runRepo.nextId>,
      );
      if (!fullRun) return [];
      return workflowDataService.findAllForWorkflowRun(fullRun);
    },
  };
}

const STANDARD_TYPES = ["log", "file", "resource", "data"];

function groupByType<T extends { type: string }>(
  items: T[],
): Array<{ type: string; items: T[] }> {
  const grouped = new Map<string, T[]>();

  for (const item of items) {
    if (!grouped.has(item.type)) {
      grouped.set(item.type, []);
    }
    grouped.get(item.type)!.push(item);
  }

  const groups: Array<{ type: string; items: T[] }> = [];

  for (const type of STANDARD_TYPES) {
    const typeItems = grouped.get(type);
    if (typeItems) {
      groups.push({
        type,
        items: typeItems.sort((a, b) =>
          (a as unknown as { name: string }).name.localeCompare(
            (b as unknown as { name: string }).name,
          )
        ),
      });
      grouped.delete(type);
    }
  }

  const customTypes = Array.from(grouped.keys()).sort();
  for (const type of customTypes) {
    const typeItems = grouped.get(type)!;
    groups.push({
      type,
      items: typeItems.sort((a, b) =>
        (a as unknown as { name: string }).name.localeCompare(
          (b as unknown as { name: string }).name,
        )
      ),
    });
  }

  return groups;
}

async function* workflowScopedList(
  deps: DataListDeps,
  input: DataListInput,
): AsyncIterable<DataListEvent> {
  const workflowName = input.workflowName!;

  let workflow: WorkflowInfo | null;
  if (input.workflowById) {
    if (!deps.findWorkflowById) {
      throw new Error("A workflowById data list requires findWorkflowById");
    }
    workflow = await deps.findWorkflowById(
      workflowName,
      input.expectedWorkflowName,
    );
  } else {
    workflow = await deps.findWorkflow(workflowName);
  }
  if (!workflow) {
    yield { kind: "error", error: notFound("Workflow", workflowName) };
    return;
  }

  let run: WorkflowRunInfo | null;
  if (input.runId) {
    run = await deps.findWorkflowRun(workflow.id, input.runId);
    if (!run) {
      yield {
        kind: "error",
        error: notFound(
          "Run",
          `"${input.runId}" for workflow: ${workflow.name}`,
        ),
      };
      return;
    }
  } else {
    run = await deps.findLatestRun(workflow.id);
    if (!run) {
      yield {
        kind: "error",
        error: notFound("Run", `for workflow: ${workflow.name}`),
      };
      return;
    }
  }

  const workflowData = await deps.findAllForWorkflowRun(workflow.id, run.id);

  const filteredData = input.typeFilter
    ? workflowData.filter((d) => d.data.type === input.typeFilter)
    : workflowData;

  const items: WorkflowDataListItem[] = filteredData.map((item) => {
    const listItem: WorkflowDataListItem = {
      id: item.data.id,
      name: item.data.name,
      version: item.data.version,
      contentType: item.data.contentType,
      type: item.data.type,
      streaming: item.data.streaming,
      size: item.data.size,
      createdAt: item.data.createdAt.toISOString(),
      modelId: item.modelId,
      modelName: item.modelName,
      modelType: item.modelType.normalized,
    };
    if (item.jobName !== undefined) listItem.jobName = item.jobName;
    if (item.stepName !== undefined) listItem.stepName = item.stepName;
    return listItem;
  });

  const groups = groupByType(items);

  yield {
    kind: "completed",
    data: {
      workflowId: workflow.id,
      workflowName: workflow.name,
      runId: run.id,
      runStatus: run.status,
      groups,
      total: filteredData.length,
    },
  };
}

async function* modelScopedList(
  deps: DataListDeps,
  input: DataListInput,
): AsyncIterable<DataListEvent> {
  const modelIdOrName = input.modelIdOrName!;
  const requested = parseRequestedType(input.modelType);
  if (!requested.ok) {
    yield { kind: "error", error: requested.error };
    return;
  }

  const owner = await resolveDataOwner("data list", deps, {
    modelIdOrName,
    byId: input.byId,
    expectedName: input.expectedName,
    recordedOwner: input.recordedOwner,
    modelType: requested.modelType,
    canReadOwner: input.canReadOwner,
    requestedName: input.requestedName,
  });
  if (owner.kind === "error") {
    yield { kind: "error", error: owner.error };
    return;
  }
  const { modelType } = owner;

  const allData = await deps.findAllForModel(modelType, owner.modelId);

  const filteredData = input.typeFilter
    ? allData.filter((d) => d.type === input.typeFilter)
    : allData;

  const items: DataListItem[] = filteredData.map((data) => ({
    id: data.id,
    name: data.name,
    version: data.version,
    contentType: data.contentType,
    type: data.type,
    streaming: data.streaming,
    size: data.size,
    createdAt: data.createdAt.toISOString(),
  }));

  const groups = groupByType(items);

  yield {
    kind: "completed",
    data: {
      modelId: owner.modelId,
      modelName: owner.modelName,
      modelType: modelType.normalized,
      namespace: deps.namespace ?? "",
      groups,
      total: filteredData.length,
    },
  };
}

export async function* dataList(
  _ctx: LibSwampContext,
  deps: DataListDeps,
  input: DataListInput,
): AsyncIterable<DataListEvent> {
  yield* withGeneratorSpan(
    "swamp.data.list",
    {},
    (async function* () {
      yield { kind: "resolving" };

      if (input.modelIdOrName && input.workflowName) {
        yield {
          kind: "error",
          error: validationFailed(
            "Cannot specify both a behavior and --workflow. Use one or the other.",
          ),
        };
        return;
      }

      if (!input.modelIdOrName && !input.workflowName) {
        yield {
          kind: "error",
          error: validationFailed(
            "Either a behavior name or --workflow is required.",
          ),
        };
        return;
      }

      if (input.workflowName && input.modelType !== undefined) {
        yield {
          kind: "error",
          error: validationFailed(
            "A behavior type narrows a list by behavior, not by --workflow.",
          ),
        };
        return;
      }

      const runRefused = refuseRunOfBehavior(input);
      if (runRefused) {
        yield { kind: "error", error: runRefused };
        return;
      }

      if (input.workflowName) {
        yield* workflowScopedList(deps, input);
      } else {
        yield* modelScopedList(deps, input);
      }
    })(),
  );
}

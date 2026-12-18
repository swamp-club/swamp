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

import { ModelType } from "../../domain/models/model_type.ts";
import {
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
  findTypedDefinitionById,
  findTypedDefinitionByIdOrName,
} from "../../domain/models/model_lookup.ts";
import { WorkflowDataService } from "../../domain/data/workflow_data_service.ts";
import {
  dataQueryCommand,
  type DataQueryTarget,
} from "../../domain/data/data_query_command.ts";
import { isTextContentType } from "../../domain/data/content_type.ts";
import {
  type LoadedItemRef,
  type ResourceLoadGuard,
  resourceLoadGuardOf,
} from "../../domain/data/resource_load_guard.ts";
import { getLogger } from "@logtape/logtape";
import {
  ContentRefError,
  logicalSizeOf,
  readRef,
} from "../../domain/data/log_content_ref.ts";
import {
  type ContentEncoding,
  type EncodedContent,
  encodeLoadableContent,
} from "../../domain/data/content_encoding.ts";
import { createWorkflowId } from "../../domain/workflows/workflow_id.ts";
import { findWorkflowById } from "../../domain/workflows/workflow_lookup.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { YamlWorkflowRepository } from "../../infrastructure/persistence/yaml_workflow_repository.ts";
import { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import {
  SWAMP_SUBDIRS,
  toRelativePath,
} from "../../infrastructure/persistence/paths.ts";
import {
  createCatalogStore,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import {
  type DataOwnerLookupDeps,
  type RecordedDataOwner,
  recordedOwnerFinder,
  resolveDataOwner,
  runArtifactOwnerLookup,
  sameNamedOwnerFinder,
} from "./recorded_owner.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { notFound, validationFailed } from "../errors.ts";
import {
  isWindowsDeviceName,
  windowsForbiddenCharacter,
} from "../../domain/data/data.ts";
import { withReapedHint } from "../retention/reaped.ts";
import type { RetentionWatermarkRepository } from "../../domain/retention/retention_watermark.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import { v3RunArtifactCheck } from "./run_artifact_check.ts";
const logger = getLogger(["swamp", "data", "get"]);

export interface DataGetData {
  id: string;
  name: string;
  modelId: string;
  modelName: string;
  modelType: string;
  version: number;
  contentType: string;
  lifetime: string;
  garbageCollection: string | number;
  streaming: boolean;
  tags: Record<string, string>;
  ownerDefinition: {
    definitionHash?: string;
    ownerType: string;
    ownerRef: string;
    workflowId?: string;
    workflowRunId?: string;
    workflowName?: string;
    jobName?: string;
    stepName?: string;
    source?: string;
  };
  createdAt: string;
  size?: number;
  /** a referenced log's resolved size; size stays the stored pointer's */
  logicalSize?: number;
  checksum?: string;
  contentPath: string;
  content?: string;
  contentEncoding?: ContentEncoding;
  replacementQuery?: string;
  /**
   * for a workflow-scoped read without --run, the data query command that
   * follows the workflow's latest run, where replacementQuery pins the run it
   * found
   */
  latestRunQuery?: string;
  warnings?: string[];
  /**
   * for a workflow-scoped read, the other producers in the run whose data
   * matched the name, each with the query that reads it; only producers the
   * caller may read are listed
   */
  alternatives?: DataGetAlternative[];
}

export interface DataGetAlternative {
  modelName: string;
  modelType: string;
  modelId: string;
  jobName?: string;
  stepName?: string;
  version: number;
  replacementQuery?: string;
}

export interface DataGetInput {
  modelIdOrName?: string;
  /**
   * Treat `modelIdOrName` as a definition id the caller already resolved,
   * and look it up by id only, so the operation acts on the model the caller
   * authorized.
   */
  byId?: boolean;
  /**
   * With `byId`, the name the caller authorized: ids are not guaranteed
   * unique, so only a resource with this name and the id is accepted.
   */
  expectedName?: string;
  /** an orphaned owner the caller found and authorized; only it is read */
  recordedOwner?: RecordedDataOwner;
  /**
   * confines the behavior lookup to this type, for a name that behaviors of
   * several types share
   */
  modelType?: string;
  dataName?: string;
  workflowName?: string;
  runId?: string;
  version?: number;
  includeContent: boolean;
  repoDir: string;
  /**
   * the item the caller authorized for a workflow-scoped read: the read finds
   * the workflow by this id and name only, reads exactly this run and version,
   * and reports not-found if the item belongs to another owner
   */
  expectedOwner?: WorkflowDataPin;
  /**
   * Whether the caller may read data owned by this model. A workflow-scoped
   * read names other producers of the same data name in its warnings only
   * when they pass, so a caller never learns of data it cannot read. Every
   * producer passes when omitted.
   */
  canReadOwner?: (owner: DataOwnerInfo) => Promise<boolean>;
}

export interface DataOwnerInfo {
  modelType: string;
  modelId: string;
  modelName: string;
}

export interface WorkflowDataPin {
  workflowId: string;
  workflowName: string;
  runId: string;
  modelType: string;
  modelId: string;
  version: number;
}

export interface DataItem {
  id: string;
  name: string;
  version: number;
  contentType: string;
  lifetime: string;
  garbageCollection: string | number;
  streaming: boolean;
  tags: Record<string, string>;
  ownerDefinition: {
    definitionHash?: string;
    ownerType: string;
    ownerRef: string;
    workflowId?: string;
    workflowRunId?: string;
    workflowName?: string;
    jobName?: string;
    stepName?: string;
    source?: string;
  };
  createdAt: Date;
  size?: number;
  checksum?: string;
}

export interface WorkflowDataItemInfo {
  data: DataItem;
  modelType: ModelType;
  modelId: string;
  modelName: string;
  jobName?: string;
  stepName?: string;
  contentPath: string;
}

export interface WorkflowDataMatchInfo {
  item: WorkflowDataItemInfo;
  otherProducers: WorkflowDataItemInfo[];
}

export interface WorkflowInfo {
  id: string;
  name: string;
}

export interface WorkflowRunInfo {
  id: string;
  workflowId?: string;
  status?: string;
}

export type DataGetEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: DataGetData }
  | { kind: "error"; error: SwampError };

export interface DataGetDeps extends DataOwnerLookupDeps {
  findWorkflow: (idOrName: string) => Promise<WorkflowInfo | null>;
  /**
   * Looks a workflow up by exact id only — with `expectedName`, only a
   * workflow with both. Required for a workflow-scoped read by id.
   */
  findWorkflowById?: (
    id: string,
    expectedName?: string,
  ) => Promise<WorkflowInfo | null>;
  findWorkflowRun: (
    workflowId: string,
    runId?: string,
  ) => Promise<WorkflowRunInfo | null>;
  findDataByName: (
    modelType: ModelType,
    modelId: string,
    name: string,
    version?: number,
  ) => Promise<DataItem | null>;
  findDataInWorkflowRun: (
    run: WorkflowRunInfo,
    dataName: string,
    version?: number,
  ) => Promise<WorkflowDataMatchInfo | null>;
  getContent: (
    modelType: ModelType,
    modelId: string,
    name: string,
    version: number,
  ) => Promise<Uint8Array | null>;
  /** absent means the default guard */
  loadGuard?: ResourceLoadGuard;
  getContentPath: (
    modelType: ModelType,
    modelId: string,
    name: string,
    version: number,
  ) => string;
  /**
   * the file a user reads, a resolved copy for a referenced log; absent means
   * the stored content path
   */
  readablePath?: (
    modelType: ModelType,
    modelId: string,
    name: string,
    version: number,
  ) => Promise<string>;
  toRelativePath: (repoDir: string, absolutePath: string) => string;
  /** the host whose file-name rules decide which data a checkout can hold */
  os?: typeof Deno.build.os;
  /**
   * where retention records how far it has reaped; with it, a not-found data
   * item or run says what retention has reaped
   */
  retentionWatermarks?: RetentionWatermarkRepository;
}

export function createDataGetDeps(
  repoDir: string,
  datastoreResolver?: DatastorePathResolver,
  injectedDataRepo?: FileSystemUnifiedDataRepository,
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
    /** names same-named owners only in a warning the caller's canReadOwner filters */
    sameNameCatalog?: CatalogStore;
  },
): DataGetDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const autoDefDir = dsPath(SWAMP_SUBDIRS.autoDefinitions);
  // use the injected data repository's lookup so run records and
  // auto-definitions fail loudly, as its content does, on a record the v3 read
  // model could not materialise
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
    lookupDefinition: (idOrName) =>
      findDefinitionByIdOrName(definitionRepo, idOrName),
    lookupDefinitionById: (id, expectedName) =>
      findDefinitionByIdGlobal(definitionRepo, id, expectedName),
    lookupDefinitionOfType: (type, idOrName, { byId, expectedName }) =>
      byId
        ? findTypedDefinitionById(definitionRepo, type, idOrName, expectedName)
        : findTypedDefinitionByIdOrName(definitionRepo, type, idOrName),
    findRecordedOwners: recordedOwnerFinder(
      injectedCatalogStore ?? ownCatalog,
      dataRepo,
    ),
    findSameNamedOwners: sameNamedOwnerFinder(
      options?.sameNameCatalog ?? injectedCatalogStore ?? ownCatalog,
      dataRepo,
      definitionRepo,
    ),
    findWorkflow: async (idOrName) =>
      await workflowRepo.findByName(idOrName) ??
        await workflowRepo.findById(createWorkflowId(idOrName)),
    findWorkflowById: (id, expectedName) =>
      findWorkflowById(workflowRepo, id, expectedName),
    findWorkflowRun: async (workflowId, runId) => {
      const wfId = createWorkflowId(workflowId);
      if (runId) {
        return await runRepo.findById(
          wfId,
          runId as ReturnType<typeof runRepo.nextId>,
        );
      }
      return await runRepo.findLatestByWorkflowId(wfId);
    },
    findDataByName: (modelType, modelId, name, version) =>
      dataRepo.findByName(modelType, modelId, name, version),
    findDataInWorkflowRun: async (run, dataNameArg, version) => {
      if (run.workflowId) {
        const fullRun = await runRepo.findById(
          createWorkflowId(run.workflowId),
          run.id as ReturnType<typeof runRepo.nextId>,
        );
        return fullRun
          ? await workflowDataService.matchByNameInWorkflowRun(
            fullRun,
            dataNameArg,
            version,
          )
          : null;
      }
      const allWorkflows = await workflowRepo.findAll();
      for (const wf of allWorkflows) {
        const fullRun = await runRepo.findById(
          wf.id,
          run.id as ReturnType<typeof runRepo.nextId>,
        );
        if (fullRun) {
          return await workflowDataService.matchByNameInWorkflowRun(
            fullRun,
            dataNameArg,
            version,
          );
        }
      }
      return null;
    },
    getContent: (modelType, modelId, name, version) =>
      dataRepo.getContent(modelType, modelId, name, version),
    loadGuard: dataRepo.loadGuard,
    getContentPath: (modelType, modelId, name, version) =>
      dataRepo.getContentPath(modelType, modelId, name, version),
    readablePath: (modelType, modelId, name, version) =>
      dataRepo.readablePath(modelType, modelId, name, version),
    toRelativePath,
  };
}

// a resolved copy lives outside the repository, so it is shown absolute
/**
 * resolved after the content read, so the size guard decides first; a log
 * whose output is gone shows its stored path rather than failing the read
 */
async function readableDisplayedPath(
  repoDir: string,
  deps: Pick<DataGetDeps, "toRelativePath">,
  storedPath: string,
  read: () => Promise<string> | undefined,
): Promise<string> {
  let readable: string | undefined;
  try {
    readable = await read();
  } catch (error) {
    if (!(error instanceof ContentRefError)) throw error;
    logger
      .warn`The path of ${storedPath} names its stored log: ${error.message}`;
  }
  if (readable === undefined || readable === storedPath) {
    return deps.toRelativePath(repoDir, storedPath);
  }
  return readable;
}

// the recorded size is decided before the read; the byte length covers an
// item whose size was never recorded
async function readEncodedContent(
  deps: Pick<DataGetDeps, "loadGuard">,
  item: LoadedItemRef,
  recordedSize: number | undefined,
  read: () => Promise<Uint8Array | null>,
): Promise<EncodedContent | null> {
  const guard = resourceLoadGuardOf(deps);
  const refusal = guard.refusalFor(item, recordedSize ?? 0);
  if (refusal) throw refusal;
  const bytes = await read();
  return bytes ? encodeLoadableContent(guard, item, bytes) : null;
}

export async function* dataGet(
  _ctx: LibSwampContext,
  deps: DataGetDeps,
  input: DataGetInput,
): AsyncIterable<DataGetEvent> {
  yield* withGeneratorSpan(
    "swamp.data.get",
    { "data.name": input.dataName },
    (async function* () {
      yield { kind: "resolving" };

      const { workflowName, modelIdOrName, dataName, version, repoDir } = input;

      if (workflowName && modelIdOrName && dataName) {
        yield {
          kind: "error",
          error: validationFailed(
            "Too many arguments. Usage: swamp data get --workflow <name> <data_name>",
          ),
        };
        return;
      }
      if (!modelIdOrName && !workflowName) {
        yield {
          kind: "error",
          error: validationFailed(
            "Either a behavior name or --workflow is required.",
          ),
        };
        return;
      }
      let modelType: ModelType | undefined;
      if (input.modelType !== undefined) {
        if (workflowName) {
          yield {
            kind: "error",
            error: validationFailed(
              "A behavior type narrows a read by behavior, not by --workflow.",
            ),
          };
          return;
        }
        try {
          modelType = ModelType.create(input.modelType);
        } catch {
          yield {
            kind: "error",
            error: validationFailed(
              `Not a behavior type: ${input.modelType}`,
            ),
          };
          return;
        }
      }

      const events = workflowName
        ? workflowScopedGet(deps, input, workflowName, repoDir, version)
        : modelScopedGet(
          deps,
          modelIdOrName!,
          dataName,
          version,
          repoDir,
          input.includeContent,
          input.byId ?? false,
          input.expectedName,
          input.recordedOwner,
          modelType,
          input.canReadOwner,
        );
      for await (const event of events) {
        yield event.kind === "error"
          ? {
            kind: "error",
            error: await withReapedDataHint(deps, event.error),
          }
          : event;
      }
    })(),
  );
}

async function withReapedDataHint(
  deps: DataGetDeps,
  error: SwampError,
): Promise<SwampError> {
  if (error.code !== "not_found" || !deps.retentionWatermarks) return error;
  const entityType = (error.details as { entityType?: unknown } | undefined)
    ?.entityType;
  if (entityType === "Data") {
    return await withReapedHint(error, "data", deps.retentionWatermarks);
  }
  if (entityType === "Workflow run") {
    return await withReapedHint(
      error,
      "workflowRuns",
      deps.retentionWatermarks,
    );
  }
  return error;
}

export interface WorkflowDataLocation {
  workflow: WorkflowInfo;
  run: WorkflowRunInfo;
  item: WorkflowDataItemInfo;
  otherProducers: WorkflowDataItemInfo[];
}

export interface WorkflowDataQuery {
  workflowId: string;
  workflowName?: string;
  runId?: string;
  dataName: string;
  version?: number;
}

export async function resolveWorkflowData(
  deps: DataGetDeps,
  query: WorkflowDataQuery,
): Promise<
  | { kind: "found"; location: WorkflowDataLocation }
  | { kind: "error"; error: SwampError }
> {
  if (!deps.findWorkflowById) {
    throw new Error("resolveWorkflowData requires findWorkflowById");
  }
  const workflow = await deps.findWorkflowById(
    query.workflowId,
    query.workflowName,
  );
  if (!workflow) {
    return {
      kind: "error",
      error: notFound("Workflow", query.workflowName ?? query.workflowId),
    };
  }
  return await locateInWorkflow(deps, workflow, query);
}

async function locateInWorkflow(
  deps: DataGetDeps,
  workflow: WorkflowInfo,
  query: { runId?: string; dataName: string; version?: number },
): Promise<
  | { kind: "found"; location: WorkflowDataLocation }
  | { kind: "error"; error: SwampError }
> {
  const found = await deps.findWorkflowRun(workflow.id, query.runId);
  if (!found) {
    const msg = query.runId
      ? `Run "${query.runId}" not found for workflow: ${workflow.name}`
      : `No runs found for workflow: ${workflow.name}`;
    return { kind: "error", error: notFound("Workflow run", msg) };
  }
  const run: WorkflowRunInfo = { ...found, workflowId: workflow.id };

  const { dataName, version } = query;
  const match = await deps.findDataInWorkflowRun(run, dataName, version);
  if (!match) {
    const versionInfo = version ? ` (version ${version})` : "";
    const activeStatuses = new Set(["running", "pending", "suspended"]);
    if (run.status && activeStatuses.has(run.status)) {
      return {
        kind: "error",
        error: {
          code: "data_pending",
          message:
            `Data "${dataName}" not found in workflow "${workflow.name}"${versionInfo}. ` +
            `The latest run (${run.id}) is ${run.status}. ` +
            `If the producing step has completed, try the full instance name (e.g. '${dataName}-main'). ` +
            `Check progress with 'swamp workflow history ${workflow.name}'.`,
        },
      };
    }
    return {
      kind: "error",
      error: notFound(
        "Data",
        `"${dataName}" in workflow "${workflow.name}"${versionInfo}`,
      ),
    };
  }
  return {
    kind: "found",
    location: {
      workflow,
      run,
      item: match.item,
      otherProducers: match.otherProducers,
    },
  };
}

async function* workflowScopedGet(
  deps: DataGetDeps,
  input: DataGetInput,
  workflowName: string,
  repoDir: string,
  version?: number,
): AsyncIterable<DataGetEvent> {
  const { modelIdOrName, dataName } = input;

  if (!dataName && !modelIdOrName) {
    yield {
      kind: "error",
      error: validationFailed(
        "A data name is required when using --workflow. Usage: swamp data get --workflow <name> <data_name>",
      ),
    };
    return;
  }

  const actualDataName = modelIdOrName ?? dataName;
  if (!actualDataName) {
    yield {
      kind: "error",
      error: validationFailed(
        "A data name is required when using --workflow.",
      ),
    };
    return;
  }

  const pin = input.expectedOwner;
  let located;
  if (pin) {
    located = await resolveWorkflowData(deps, {
      workflowId: pin.workflowId,
      workflowName: pin.workflowName,
      runId: pin.runId,
      dataName: actualDataName,
      version: pin.version,
    });
    if (
      located.kind === "found" &&
      !matchesPin(located.location, pin)
    ) {
      located = {
        kind: "error" as const,
        error: notFound(
          "Data",
          `"${actualDataName}" in workflow run ${pin.runId}`,
        ),
      };
    } else if (located.kind === "found") {
      // The pin fixes the version that was authorized, which would hide
      // producers at other versions; find them under the caller's own
      // version constraint, as an unpinned read does.
      located.location.otherProducers = await producersBesides(
        deps,
        located.location,
        actualDataName,
        input.version,
      );
    }
  } else {
    const workflow = await deps.findWorkflow(workflowName);
    located = workflow
      ? await locateInWorkflow(deps, workflow, {
        runId: input.runId,
        dataName: actualDataName,
        version,
      })
      : { kind: "error" as const, error: notFound("Workflow", workflowName) };
  }
  if (located.kind === "error") {
    yield { kind: "error", error: located.error };
    return;
  }
  const { item } = located.location;

  const output: DataGetData = {
    id: item.data.id,
    name: item.data.name,
    modelId: item.modelId,
    modelName: item.modelName,
    modelType: item.modelType.normalized,
    version: item.data.version,
    contentType: item.data.contentType,
    lifetime: item.data.lifetime,
    garbageCollection: item.data.garbageCollection,
    streaming: item.data.streaming,
    tags: item.data.tags,
    ownerDefinition: item.data.ownerDefinition,
    createdAt: item.data.createdAt.toISOString(),
    size: item.data.size,
    ...referencedLogSize(item.data),
    checksum: item.data.checksum,
    contentPath: deps.toRelativePath(repoDir, item.contentPath),
  };

  if (input.includeContent) {
    const encoded = await readEncodedContent(
      deps,
      {
        modelType: item.modelType.normalized,
        modelName: item.modelName,
        dataName: item.data.name,
        version: item.data.version,
      },
      logicalSizeOf(item.data),
      () =>
        deps.getContent(
          item.modelType,
          item.modelId,
          item.data.name,
          item.data.version,
        ),
    );
    if (encoded) {
      output.content = encoded.content;
      output.contentEncoding = encoded.contentEncoding;
    }
  }
  output.contentPath = await readableDisplayedPath(
    repoDir,
    deps,
    item.contentPath,
    () =>
      deps.readablePath?.(
        item.modelType,
        item.modelId,
        item.data.name,
        item.data.version,
      ),
  );

  const replacement = replacementFor(
    item.data,
    workflowQueryTarget(item),
    input.includeContent,
    output.contentEncoding,
  );
  output.replacementQuery = replacement;
  output.latestRunQuery = latestRunCommand(
    input,
    located.location,
    output.contentEncoding,
  );
  output.warnings = [
    deprecationWarning(replacement, false, output.latestRunQuery),
  ];
  const shared = await sharedNameNotice(
    located.location,
    input.canReadOwner,
    input.includeContent,
  );
  if (shared) {
    output.alternatives = shared.alternatives;
    output.warnings.push(shared.warning);
  }

  yield { kind: "completed", data: output };
}

async function* modelScopedGet(
  deps: DataGetDeps,
  modelIdOrName: string,
  dataName: string | undefined,
  version: number | undefined,
  repoDir: string,
  includeContent: boolean,
  byId: boolean,
  expectedName?: string,
  recordedOwner?: RecordedDataOwner,
  requestedType?: ModelType,
  canReadOwner?: (owner: DataOwnerInfo) => Promise<boolean>,
): AsyncIterable<DataGetEvent> {
  if (!dataName) {
    yield {
      kind: "error",
      error: validationFailed(
        "A data name is required. Usage: swamp data get <behavior> <data_name>",
      ),
    };
    return;
  }

  const owner = await resolveDataOwner("data get", deps, {
    modelIdOrName,
    byId,
    expectedName,
    recordedOwner,
    dataName,
    modelType: requestedType,
  });
  if (owner.kind === "error") {
    yield { kind: "error", error: owner.error };
    return;
  }

  const { modelType } = owner;
  const skipped = unstorableDataNameNote(dataName, deps.os ?? Deno.build.os);
  let data: Awaited<ReturnType<DataGetDeps["findDataByName"]>>;
  try {
    data = await deps.findDataByName(
      modelType,
      owner.modelId,
      dataName,
      version,
    );
  } catch (error) {
    // Windows may refuse even to look such a name up
    if (skipped === undefined) throw error;
    data = null;
  }

  const namesakes = await readableOwners(owner.others ?? [], canReadOwner);
  if (!data) {
    const versionInfo = version ? ` (version ${version})` : "";
    const error = notFound(
      "Data",
      `"${dataName}" for behavior "${modelIdOrName}"${versionInfo}`,
    );
    const notes = [
      ...(skipped === undefined ? [] : [skipped]),
      ...(namesakes.length > 0 ? [sameNameWarning(owner, namesakes)] : []),
    ];
    yield {
      kind: "error",
      error: notes.length === 0
        ? error
        : { ...error, message: [error.message, ...notes].join(". ") },
    };
    return;
  }

  const resolvedName = data.name;
  const absoluteContentPath = deps.getContentPath(
    modelType,
    owner.modelId,
    resolvedName,
    data.version,
  );

  const output: DataGetData = {
    id: data.id,
    name: data.name,
    modelId: owner.modelId,
    modelName: owner.modelName,
    modelType: modelType.normalized,
    version: data.version,
    contentType: data.contentType,
    lifetime: data.lifetime,
    garbageCollection: data.garbageCollection,
    streaming: data.streaming,
    tags: data.tags,
    ownerDefinition: data.ownerDefinition,
    createdAt: data.createdAt.toISOString(),
    size: data.size,
    ...referencedLogSize(data),
    checksum: data.checksum,
    contentPath: deps.toRelativePath(repoDir, absoluteContentPath),
  };

  if (includeContent) {
    const encoded = await readEncodedContent(
      deps,
      {
        modelType: modelType.normalized,
        modelName: owner.modelName,
        dataName: resolvedName,
        version: data.version,
      },
      logicalSizeOf(data),
      () =>
        deps.getContent(modelType, owner.modelId, resolvedName, data.version),
    );
    if (encoded) {
      output.content = encoded.content;
      output.contentEncoding = encoded.contentEncoding;
    }
  }
  output.contentPath = await readableDisplayedPath(
    repoDir,
    deps,
    absoluteContentPath,
    () =>
      deps.readablePath?.(
        modelType,
        owner.modelId,
        resolvedName,
        data.version,
      ),
  );

  const replacement = replacementFor(
    data,
    {
      modelType: modelType.normalized,
      modelId: owner.modelId,
      dataName: data.name,
      version: data.version,
    },
    includeContent,
    output.contentEncoding,
  );
  output.replacementQuery = replacement;
  output.warnings = [deprecationWarning(replacement, version === undefined)];
  if (namesakes.length > 0) {
    output.warnings.push(sameNameWarning(owner, namesakes));
  }

  yield { kind: "completed", data: output };
}

function referencedLogSize(
  data: Pick<DataItem, "tags">,
): { logicalSize?: number } {
  try {
    const ref = readRef(data.tags);
    return ref === undefined ? {} : { logicalSize: ref.logicalSize };
  } catch (error) {
    if (error instanceof ContentRefError) return {};
    throw error;
  }
}

function replacementFor(
  data: DataItem,
  target: DataQueryTarget,
  includeContent: boolean,
  contentEncoding?: ContentEncoding,
): string {
  return dataQueryCommand(target, {
    includeContent,
    withEncoding: !isTextContentType(data.contentType) ||
      contentEncoding === "base64",
  });
}

async function readableOwners(
  owners: readonly RecordedDataOwner[],
  canReadOwner: ((owner: DataOwnerInfo) => Promise<boolean>) | undefined,
): Promise<RecordedDataOwner[]> {
  if (!canReadOwner) return [...owners];
  const readable: RecordedDataOwner[] = [];
  for (const owner of owners) {
    // an owner whose check fails is left out, as for workflow alternatives
    if (await canReadOwner(owner).catch(() => false)) readable.push(owner);
  }
  return readable;
}

function sameNameWarning(
  read: { modelType: ModelType; modelName: string },
  others: readonly RecordedDataOwner[],
): string {
  const types = others.map((o) => o.modelType).join(", ");
  return `Behaviors of other types are also named ${read.modelName} (${types}); ` +
    `this used the ${read.modelType.normalized} one. Pass --behavior-type ` +
    "(modelType on serve's data.get) to choose.";
}

function deprecationWarning(
  query: string,
  readLatest: boolean,
  latestRun?: string,
): string {
  const notice = "swamp data get is deprecated and will be removed in a " +
    `future release. Read this item with: ${query}`;
  if (latestRun !== undefined) {
    return `${notice} (to follow the workflow's latest run instead, run: ` +
      `${latestRun})`;
  }
  return readLatest
    ? `${notice} (to follow the latest version instead, drop the version ` +
      "clause; if several workflow steps wrote this item, also narrow by " +
      "stepName)"
    : notice;
}

function workflowQueryTarget(item: WorkflowDataItemInfo): DataQueryTarget {
  const owner = item.data.ownerDefinition;
  const target: DataQueryTarget = {
    dataName: item.data.name,
    version: item.data.version,
  };
  if (owner.workflowRunId) {
    target.workflowRunId = owner.workflowRunId;
    if (owner.jobName) target.jobName = owner.jobName;
    if (owner.stepName) target.stepName = owner.stepName;
  } else {
    target.modelType = item.modelType.normalized;
    target.modelId = item.modelId;
  }
  return target;
}

/**
 * The query that follows the workflow's latest run, as a read without
 * `--run` does, for an item its run recorded. Decided from what the caller
 * asked for, never the authorized pin, which always names a run and
 * version. A requested version is kept; without one the query reads the
 * run's item whatever its version.
 */
function latestRunCommand(
  input: DataGetInput,
  location: WorkflowDataLocation,
  contentEncoding?: ContentEncoding,
): string | undefined {
  if (input.runId !== undefined) return undefined;
  const { workflowRunId: pinnedRun, ...target } = workflowQueryTarget(
    location.item,
  );
  if (pinnedRun === undefined) return undefined;
  return replacementFor(
    location.item.data,
    {
      ...target,
      latestRunWorkflow: location.workflow.name,
      version: input.version,
    },
    input.includeContent,
    contentEncoding,
  );
}

function producerKey(item: WorkflowDataItemInfo): string {
  return JSON.stringify([
    item.modelType.normalized,
    item.modelId,
    item.jobName ?? null,
    item.stepName ?? null,
  ]);
}

async function producersBesides(
  deps: DataGetDeps,
  location: WorkflowDataLocation,
  dataName: string,
  version: number | undefined,
): Promise<WorkflowDataItemInfo[]> {
  const match = await deps.findDataInWorkflowRun(
    location.run,
    dataName,
    version,
  );
  if (!match) return [];
  const selected = producerKey(location.item);
  return [match.item, ...match.otherProducers].filter((candidate) =>
    producerKey(candidate) !== selected
  );
}

function producerLabel(item: WorkflowDataItemInfo): string {
  if (item.jobName === undefined && item.stepName === undefined) {
    return item.modelName;
  }
  return `job ${item.jobName ?? "-"}, step ${
    item.stepName ?? "-"
  } (${item.modelName})`;
}

/**
 * Whether the caller may read `item`'s owner. A failed check leaves the
 * producer out: the warning is advisory and must not fail the read.
 */
async function isReadable(
  item: WorkflowDataItemInfo,
  canReadOwner: DataGetInput["canReadOwner"],
): Promise<boolean> {
  if (!canReadOwner) return true;
  try {
    return await canReadOwner({
      modelType: item.modelType.normalized,
      modelId: item.modelId,
      modelName: item.modelName,
    });
  } catch {
    return false;
  }
}

/**
 * notes that other producers in the run wrote data with the same name, with the
 * query that reads each; only producers the caller may read are named or
 * counted
 */
async function sharedNameNotice(
  location: WorkflowDataLocation,
  canReadOwner: DataGetInput["canReadOwner"],
  includeContent: boolean,
): Promise<
  { warning: string; alternatives: DataGetAlternative[] } | undefined
> {
  const readable: WorkflowDataItemInfo[] = [];
  for (const other of location.otherProducers) {
    if (await isReadable(other, canReadOwner)) readable.push(other);
  }
  if (readable.length === 0) return undefined;
  const alternatives = readable.map((other): DataGetAlternative => ({
    modelName: other.modelName,
    modelType: other.modelType.normalized,
    modelId: other.modelId,
    jobName: other.jobName,
    stepName: other.stepName,
    version: other.data.version,
    replacementQuery: replacementFor(
      other.data,
      workflowQueryTarget(other),
      includeContent,
    ),
  }));
  const others = readable.map((other, i) =>
    `${producerLabel(other)}, read with: ${alternatives[i].replacementQuery}`
  );
  const { item, run } = location;
  return {
    warning: `${readable.length + 1} items in run ${run.id} are named ` +
      `"${item.data.name}"; data get returned the one from ` +
      `${producerLabel(item)}. The others: ${others.join(" | ")}`,
    alternatives,
  };
}

function matchesPin(
  location: WorkflowDataLocation,
  pin: WorkflowDataPin,
): boolean {
  return location.workflow.id === pin.workflowId &&
    location.run.id === pin.runId &&
    location.item.modelType.normalized === pin.modelType &&
    location.item.modelId === pin.modelId &&
    location.item.data.version === pin.version;
}

/**
 * a Windows checkout skips data whose name it cannot store as a file, so its
 * absence there is not the data being missing
 */
export function unstorableDataNameNote(
  dataName: string,
  os: typeof Deno.build.os,
): string | undefined {
  if (os !== "windows") return undefined;
  if (
    windowsForbiddenCharacter(dataName) === undefined &&
    !isWindowsDeviceName(dataName)
  ) {
    return undefined;
  }
  return "This Windows host cannot store that name as a file, so its data is not kept here; read it on a Linux or macOS host, or through a serve running on one";
}

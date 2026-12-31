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

import { RunWarnings } from "./run_warnings.ts";
import { UserError } from "../../domain/errors.ts";
import {
  ALTERED_BY_RUN,
  type DefinitionSecrets,
  definitionSecrets,
  refuseSaveInRun,
} from "../../domain/models/definition_approval.ts";
import type { FiringAnchor } from "../../domain/models/firing_anchor.ts";
import { isContentRef } from "../../domain/data/log_content_ref.ts";
import type { DeferredExpression } from "../../domain/expressions/deferred_expression.ts";
import {
  datastoreOutageOf,
  type SwampError,
  validationFailed,
  wordedSwampError,
} from "../errors.ts";
import { inputValidationFailed } from "../workflows/run.ts";
import { selectLookup } from "../lookup_by_id.ts";
import type { LibSwampContext } from "../context.ts";
import { markOutcomeReported, withUnitOfWork } from "../unit_of_work.ts";
import type { MethodExecutionEvent } from "../../domain/models/method_events.ts";
import type { EventBus } from "../../domain/events/event_bus.ts";
import { createModelUpdated } from "../../domain/events/types.ts";
import {
  DefaultModelValidationService,
  envVarWarningText,
} from "../../domain/models/validation_service.ts";
import {
  carryModelWording,
  markModelWording,
  wordedText,
  wordedUserError,
} from "../../domain/behavior_wording.ts";
import { unheldCreationTagsText } from "../../domain/models/creation_tags.ts";
import {
  executeReports,
  type ReportExecutionResult,
} from "../../domain/reports/report_execution_service.ts";
import { reportRegistry } from "../../domain/reports/report_registry.ts";
import { BUILTIN_METHOD_REPORTS } from "../../domain/reports/builtin/mod.ts";
import {
  buildMethodReportContext,
  type ModelReportContext,
} from "../../domain/reports/report_context.ts";
import { buildOutputSpecs } from "../../domain/models/output_spec_builder.ts";
import type { ReportResultView } from "./model_method_run_view.ts";
import type { Definition } from "../../domain/definitions/definition.ts";
import type { InputsSchema } from "../../domain/definitions/definition.ts";
import type { InitiatorCheck } from "../../domain/models/initiator_check.ts";
import type { LinkedInitiator } from "../../domain/models/linked_initiator.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { ResourceAttributeBudget } from "../../domain/models/resource_attribute_budget.ts";
import type { DataHandle, ModelDefinition } from "../../domain/models/model.ts";
import {
  type MethodExecutionService,
  recoveredDataHandles,
  writtenVersionsOf,
} from "../../domain/models/method_execution_service.ts";
import { remoteOutputsOf } from "../../domain/remote/remote_dispatch.ts";
import type { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import type { NestedRunLock } from "../../domain/models/model_invocation_service.ts";
import type { WrittenVersion } from "../../domain/datastore/datastore_sync_service.ts";
import type { OutputRepository } from "../../domain/models/repositories.ts";
import type { VaultService } from "../../domain/vaults/vault_service.ts";
import type { ExpressionEvaluationService } from "../../domain/expressions/expression_evaluation_service.ts";
import { collectAuthoredExpressions } from "../../domain/expressions/expression_evaluation_service.ts";
import {
  secretRefusalCode,
  UnresolvedExpressionError,
} from "../../domain/expressions/errors.ts";
import { lifecycleRefusalCode } from "../../domain/models/lifecycle_refusal_code.ts";
import {
  assertMethodArgumentsEvaluated,
  type FailedExpressions,
} from "../../domain/expressions/unresolved_expression_guard.ts";
import {
  RunSensitiveValues,
  type SecretRedactor,
  type WrittenReference,
} from "../../domain/secrets/mod.ts";
import { VaultSecretBag } from "../../domain/vaults/vault_secret_bag.ts";
import {
  alignProvenance,
  keySegment,
  methodArgumentPath,
  ProvenanceMap,
  routedGlobalProvenance,
  sentinelStandInOf,
} from "../../domain/expressions/provenance_map.ts";
import {
  canonicalKeyPath,
  dataArgumentKeys,
  definitionInputsReadAsData,
  type KeyPath,
  keysToPath,
  omitKeyPaths,
} from "../../domain/models/data_field_extractor.ts";
import { attachBindingProvenance } from "../../domain/expressions/splice_origin.ts";
import {
  EVALUATED_CACHE_HOLDS_SENSITIVE_ARGUMENTS_CODE,
  evaluatedCacheHoldsSensitiveArgumentsMessage,
  findPlaintextSensitiveArguments,
  isNewerSensitiveFormat,
  type MaskedPath,
  maskSensitiveArgumentsForDisplay,
  mayHoldPlaintextSensitiveValues,
  persistEvaluatedDefinition,
  rehydrateEvaluatedDefinition,
} from "../../domain/expressions/persisted_evaluation.ts";
import type { DataQueryService } from "../../domain/data/data_query_service.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import {
  createEphemeralStore,
  wrapWithEphemeral,
} from "../../infrastructure/persistence/ephemeral_store.ts";
import {
  buildMethodContext,
  type CommonMethodContextDeps,
} from "../../domain/models/method_context.ts";
import { createExtensionCelEnvironment } from "../../infrastructure/cel/cel_evaluator.ts";
import type {
  DataArtifactView,
  ModelMethodRunView,
} from "./model_method_run_view.ts";
import {
  type ErrorRedactor,
  executionErrorFrom,
  ModelOutput,
  redactedError,
} from "../../domain/models/model_output.ts";
import { cancelCause } from "../../domain/models/cancel_cause.ts";
import {
  coerceInputTypes,
  InputValidationService,
} from "../../domain/inputs/mod.ts";
import {
  containsExpression,
  extractInputReferences,
  readSetMap,
} from "../../domain/expressions/expression_parser.ts";
import {
  extractSensitiveFieldValues,
  literalSensitiveGlobalArgsMessage,
} from "../../domain/models/sensitive_field_extractor.ts";
import { detectEnvVarUsageInDefinition } from "../../domain/models/env_var_detector.ts";
import { getObjectShape } from "../../domain/models/zod_type_coercion.ts";
import type { z } from "zod";
import { withEventBridge } from "../../infrastructure/stream/event_bridge.ts";
import type { MethodResult } from "../../domain/models/model.ts";
import { getRunLogger } from "../../infrastructure/logging/logger.ts";
import {
  getTracer,
  withGeneratorSpan,
  withGeneratorTraceContext,
} from "../../infrastructure/tracing/mod.ts";
import {
  broughtBackText,
  type DirectExecutionDeps,
  refusedBeforeText,
  resolveOrCreateDefinition,
  runOnlyArgumentsText,
} from "./direct_execution.ts";
import { autoGc, type AutoGcLifecycleDeps } from "../data/gc.ts";
import { DefaultDataLifecycleService } from "../../domain/data/data_lifecycle_service.ts";
import { ActiveRun } from "../../domain/models/active_run.ts";
import type { RunTrackerRepository } from "../../domain/models/run_tracker_repository.ts";
import { hostname } from "node:os";
import {
  registerRunProgress,
  removeRunProgress,
  type RunProgress,
  withRunPhase,
  withRunProgress,
} from "../../domain/remote/run_progress.ts";
import {
  type DiagnosticPhaseHandle,
  observeDiagnosticPhase,
  startDiagnosticPhase,
} from "../../domain/diagnostics/diagnostic_phase.ts";

export interface EnvVarUsage {
  path: string;
  envVar: string;
}

export type ModelMethodRunEvent =
  | { kind: "validating_inputs" }
  | { kind: "resolving_model"; modelIdOrName: string }
  | {
    kind: "auto_created";
    modelType: string;
    definitionName: string;
    definitionPath: string;
  }
  | {
    /** its create was refused before, and its data had landed */
    kind: "definition_brought_back";
    definitionName: string;
    modelId: string;
    recordedAt?: string;
    message: string;
  }
  | {
    /** created offline under a name whose earlier create was refused */
    kind: "definition_refused_before";
    definitionName: string;
    modelId: string;
    message: string;
  }
  | {
    kind: "global_args_updated";
    definitionName: string;
  }
  | {
    /** given for this run in place of what models/ holds; names, never values */
    kind: "global_args_run_only";
    definitionName: string;
    definitionPath: string;
    argumentNames: string[];
    message: string;
  }
  | {
    /** the definition existed, so the requested definition tags were not set */
    kind: "definition_tags_not_applied";
    definitionName: string;
    tagKeys: string[];
    message: string;
  }
  | {
    kind: "model_resolved";
    modelName: string;
    modelType: string;
    modelId: string;
    methodName: string;
  }
  | {
    kind: "env_var_warning";
    modelName: string;
    envVars: EnvVarUsage[];
    message: string;
  }
  | { kind: "evaluating_expressions"; lastEvaluated: boolean }
  | { kind: "executing"; modelName: string; methodName: string }
  | {
    kind: "method_output";
    modelName: string;
    methodName: string;
    stream: "stdout" | "stderr";
    line: string;
  }
  | {
    kind: "method_event";
    modelName: string;
    methodName: string;
    event: MethodExecutionEvent;
  }
  | { kind: "data_artifact_saved"; name: string; path: string }
  | {
    kind: "report_started";
    reportName: string;
    scope: string;
  }
  | {
    kind: "report_completed";
    reportName: string;
    scope: string;
    markdown: string;
    json: Record<string, unknown>;
  }
  | {
    kind: "report_failed";
    reportName: string;
    scope: string;
    error: string;
  }
  | { kind: "completed"; run: ModelMethodRunView }
  | { kind: "cancelled"; run: ModelMethodRunView; reason?: string }
  | { kind: "auto_gc_started" }
  | {
    kind: "auto_gc_completed";
    versionsDeleted: number;
    bytesReclaimed: number;
    dataEntriesExpired: number;
  }
  | { kind: "error"; error: SwampError };

export interface RunLog {
  logFilePath: string;
  redactor: SecretRedactor;
  cleanup: () => void;
  runId?: string;
}

/**
 * ephemeral data is never published; report handles are included, since a
 * report writes its data under the run's model
 */
function writtenVersionsOfHandles(
  handles: readonly DataHandle[],
  modelType: ModelType,
  modelId: string,
): WrittenVersion[] {
  return handles
    .filter((handle) => handle.metadata.lifetime !== "ephemeral")
    .map((handle) => ({
      modelType: modelType.normalized,
      modelId,
      dataName: handle.name,
      version: handle.version,
      dataId: handle.dataId,
    }));
}

function reportDataHandles(
  results: readonly ReportExecutionResult[],
): DataHandle[] {
  return results.flatMap((result) => result.dataHandles ?? []);
}

export interface ResolvedBehavior {
  readonly modelType: string;
  readonly modelId: string;
  readonly name: string;
}

/** runs fn as the lock's holder, so what it nests never waits on that lock */
export type LockedRunScope = <T>(fn: () => Promise<T>) => Promise<T>;

export interface ModelMethodRunDeps {
  repoDir: string;
  /**
   * told, in this process, the data versions the method wrote, on success and
   * failure, so the caller's model lock can publish them and check the remote
   * holds them; never part of the event stream
   */
  onWrittenVersions?: (
    versions: readonly WrittenVersion[],
    outcome: "completed" | "failed",
  ) => void;
  lookupDefinition: (
    idOrName: string,
  ) => Promise<{ definition: Definition; type: ModelType } | null>;
  lookupDefinitionById?: (
    id: string,
    expectedName?: string,
  ) => Promise<{ definition: Definition; type: ModelType } | null>;
  getModelDef: (
    type: ModelType,
  ) => ModelDefinition | undefined | Promise<ModelDefinition | undefined>;
  createEvaluationService: () => ExpressionEvaluationService;
  loadEvaluatedDefinition: (
    type: ModelType,
    name: string,
    id: string,
  ) => Promise<
    {
      definition: Definition;
      authoredExpressions: ReadonlySet<string>;
      deferredExpressions?: readonly DeferredExpression[];
      writtenReferences?: readonly WrittenReference[];
      maskedPaths?: readonly MaskedPath[];
      persistedProvenance?: ProvenanceMap | "unreadable";
      provenance?: ProvenanceMap | "unreadable";
      sensitiveFormat?: number;
    } | null
  >;
  saveEvaluatedDefinition: (
    type: ModelType,
    definition: Definition,
    provenance: ProvenanceMap,
    authoredExpressions: ReadonlySet<string>,
    writtenReferences?: readonly WrittenReference[],
    maskedPaths?: readonly MaskedPath[],
    persistedProvenance?: ProvenanceMap,
  ) => Promise<void>;
  createExecutionService: () => MethodExecutionService;
  /** the lock a context.runModel nested run takes on its target */
  nestedRunLock?: NestedRunLock;
  /**
   * locks the behavior a direct run resolved, for a caller that found none to
   * lock first; the caller keeps the lock until the run's writes commit.
   * Undefined when the run needs no lock or the caller already holds it
   */
  lockResolved?: (
    behavior: ResolvedBehavior,
  ) => Promise<LockedRunScope | undefined>;
  /** lowers the run's attribute budget; production runs leave it at the default */
  resourceAttributeCapBytes?: number;
  createVaultService: () => Promise<VaultService>;
  dataRepo: UnifiedDataRepository;
  catalogStore?: CatalogStore;
  definitionRepo: YamlDefinitionRepository;
  outputRepo: OutputRepository;
  dataQueryService: DataQueryService;
  createRunLog: (
    modelType: ModelType,
    methodName: string,
    definitionId: string,
  ) => Promise<RunLog>;
  createAndSaveDefinition?: DirectExecutionDeps["saveDefinition"];
  getDefinitionPath?: DirectExecutionDeps["getDefinitionPath"];
  /** a direct run needs one; the request's own check is used in its place */
  authorizeRunOnlyArgs?: DirectExecutionDeps["authorizeRunOnlyArgs"];
  autoDefinitionsDir?: string;
  /** a create of a name whose data has no definition is refused */
  findOrphanedOwners?: DirectExecutionDeps["findOrphanedOwners"];
  refusedCreates?: DirectExecutionDeps["refusedCreates"];
  orphansReconnectable?: boolean;
  datastoreUnchecked?: DirectExecutionDeps["datastoreUnchecked"];
  unreadableDefinitions?: DirectExecutionDeps["unreadableDefinitions"];
  runTracker?: RunTrackerRepository;
  eventBus?: EventBus;
  workflowRepo?:
    import("../../domain/workflows/repositories.ts").WorkflowRepository;
  workflowRunRepo?:
    import("../../domain/workflows/repositories.ts").WorkflowRunRepository;
}

export interface ModelMethodRunInput {
  modelIdOrName: string;
  /**
   * treat modelIdOrName as an already-resolved definition id and look it up by
   * id only, so the run executes the authorized model. Standard path only;
   * direct type execution resolves definitionName itself
   */
  byId?: boolean;
  /**
   * With `byId`, the name the caller authorized: ids are not guaranteed
   * unique, so only a resource with this name and the id is accepted.
   */
  expectedName?: string;
  methodName: string;
  inputs: Record<string, unknown>;
  /**
   * treat inputs as data: expression text in them is never evaluated, and a
   * global argument holding any is refused rather than persisted. Cannot be
   * combined with lastEvaluated
   */
  literalInputs?: boolean;
  /**
   * places in inputs that are data, as under literalInputs: a file read with
   * --input-data, or each place the serve handler left out of authorization
   */
  dataInputPaths?: readonly KeyPath[];
  lastEvaluated: boolean;
  /** serve's run id, so the run's output can be read back by the id it answered */
  outputId?: string;
  typeArg?: string;
  definitionName?: string;
  /** set on the definition only when a direct type execution creates it */
  definitionTags?: Record<string, string>;
  /**
   * With `definitionName`, the id of the definition the caller authorized,
   * or null when it authorized a name no definition had.
   */
  expectedDefinitionId?: string | null;
  /**
   * the id of the definition whose lock the caller holds: the run is refused
   * when the name now resolves to another (renamed, or removed and created
   * again, while it waited), never run under the wrong lock
   */
  lockedDefinitionId?: string;
  /**
   * called when expectedDefinitionId is null (no definition had the name) and a
   * concurrent run has since created one; the run proceeds on it only if this
   * allows it, so the caller authorizes what actually runs
   */
  authorizeResolvedDefinition?: (
    found: { definition: Definition; type: ModelType },
  ) => boolean;
  /**
   * called before a direct type execution saves its definition, whether
   * creating it or changing its global arguments; a refusal fails the run
   * unauthorized with nothing written
   */
  authorizeDefinitionSave?: (
    type: ModelType,
    definition: Definition,
    created: boolean,
  ) => boolean | Promise<boolean>;
  definitionSaved?: (type: ModelType, definition: Definition) => Promise<void>;
  /**
   * called before a direct type execution uses global arguments that differ
   * from a models/ definition's own, for this run only; a refusal fails the run
   * unauthorized. Without it, a caller that decides saves refuses them all
   */
  authorizeRunOnlyArgs?: (
    type: ModelType,
    definition: Definition,
    names: readonly string[],
  ) => boolean | Promise<boolean>;
  runtimeTags?: Record<string, string>;
  skipCheckNames?: string[];
  skipCheckLabels?: string[];
  skipAllChecks?: boolean;
  skipReportNames?: string[];
  skipReportLabels?: string[];
  skipAllReports?: boolean;
  reportNames?: string[];
  reportLabels?: string[];
  swampSha?: string;
  autoGc?: boolean;
  traceparent?: string;
  tracestate?: string;
  initiatedBy?: string;
  /** serve-internal: serve checked who started this run; never set from a client */
  initiatorChecked?: InitiatorCheck;
  /** serve-internal: serve found the link the starting app acts under; never set from a client */
  initiatorLinked?: LinkedInitiator;
  instanceId?: string;
  /** refuse the run as stale unless the behavior's record still matches */
  anchor?: FiringAnchor;
  /** for swamp's own readers of a record it wrote; its events are never shown */
  unmasked?: true;
  /** handed the finished run unmasked, for swamp's own use; never show it */
  onStoredRun?: (run: ModelMethodRunView) => void;
}

/**
 * every event of a run passes here, so stored data and reports a run shows
 * have the vault values it read masked, whoever consumes them
 */
function shownEvent(
  event: ModelMethodRunEvent,
  redactor: SecretRedactor,
  warnings: RunWarnings,
): ModelMethodRunEvent {
  warnings.note(event);
  switch (event.kind) {
    case "report_completed":
      return {
        ...event,
        markdown: redactor.redact(event.markdown),
        json: redactor.maskShown(event.json),
      };
    case "report_failed":
      return { ...event, error: redactor.redact(event.error) };
    case "completed":
    case "cancelled": {
      const { dataArtifacts, reports } = event.run;
      return {
        ...event,
        run: warnings.on({
          ...event.run,
          dataArtifacts: dataArtifacts.map((artifact) => ({
            ...artifact,
            attributes: redactor.maskShown(artifact.attributes),
          })),
          ...(reports !== undefined
            ? {
              reports: Object.fromEntries(
                Object.entries(reports).map(([name, report]) => [name, {
                  ...report,
                  ...(report.markdown !== undefined
                    ? { markdown: redactor.redact(report.markdown) }
                    : {}),
                  ...(report.json !== undefined
                    ? { json: redactor.maskShown(report.json) }
                    : {}),
                  ...(report.error !== undefined
                    ? { error: redactor.redact(report.error) }
                    : {}),
                }]),
              ),
            }
            : {}),
        }),
      };
    }
    default:
      return event;
  }
}

export async function* modelMethodRun(
  ctx: LibSwampContext,
  deps: ModelMethodRunDeps,
  input: ModelMethodRunInput,
): AsyncGenerator<ModelMethodRunEvent> {
  const warnings = new RunWarnings();
  // set before the run can read a vault, so no earlier event holds a value
  let shownBy: SecretRedactor | undefined;
  let methodProgress: RunProgress | undefined;
  // Everything before setup, as the `prepare` diagnostic phase. Ended when
  // setup starts; ended here when the run stops before it.
  let prepare: DiagnosticPhaseHandle | undefined;
  let finished = false;
  try {
    const events = withUnitOfWork(ctx, () =>
      withGeneratorTraceContext(
        input.traceparent,
        input.tracestate,
        withGeneratorSpan(
          "swamp.model.method.run",
          {
            "model.id_or_name": input.modelIdOrName,
            "method.name": input.methodName,
          },
          (async function* (): AsyncGenerator<ModelMethodRunEvent> {
            const preparing = startDiagnosticPhase("prepare");
            prepare = preparing;
            // An error reported before setup ends preparation as failed now:
            // a consumer that stops on the event closes this generator, which
            // must not then read as a cancellation.
            const prepareFailed = <E>(event: E): E => {
              preparing.end("error");
              return event;
            };
            const inPrepare = <A extends unknown[], R>(
              fn: (...args: A) => Promise<R>,
            ) =>
            (...args: A) => preparing.run(() => fn(...args));
            const resolveModelDef = (type: ModelType) =>
              preparing.run(() =>
                observeDiagnosticPhase(
                  "type_resolution",
                  {},
                  () => Promise.resolve(deps.getModelDef(type)),
                )
              );
            const ephemeral = createEphemeralStore(deps.dataRepo.namespace);
            if (deps.catalogStore) {
              const wrapped = wrapWithEphemeral(
                deps.dataRepo,
                deps.catalogStore,
                ephemeral,
              );
              deps = { ...deps, ...wrapped };
            }

            yield { kind: "validating_inputs" };
            if (input.literalInputs && input.lastEvaluated) {
              // The cached evaluation may hold expressions an earlier run's
              // operator-written inputs vouched for; replaying it under
              // literal inputs would trust them.
              yield prepareFailed({
                kind: "error",
                error: validationFailed(
                  "--literal-inputs cannot be combined with --last-evaluated: the cached evaluation may hold expressions an earlier run's inputs vouched for.",
                ),
              });
              return;
            }
            // Keys the caller supplied; under literalInputs they are data.
            const callerInputKeys = new Set(Object.keys(input.inputs));
            const dataInputPaths: KeyPath[] = [];
            for (const keys of input.dataInputPaths ?? []) {
              const canonical = canonicalKeyPath(input.inputs, keys);
              if (canonical === undefined) {
                yield prepareFailed({
                  kind: "error",
                  error: validationFailed(
                    `Data input ${
                      keys.join(".")
                    } has no matching value in the inputs.`,
                  ),
                });
                return;
              }
              dataInputPaths.push(canonical);
            }
            const callerDataMap = dataInputPaths.reduce(
              (map, keys) => map.graft(keysToPath(keys), ProvenanceMap.data()),
              ProvenanceMap.authored(),
            );

            yield {
              kind: "resolving_model",
              modelIdOrName: input.modelIdOrName,
            };

            let definition: Definition;
            // where data sits in the definition before evaluation: the global
            // arguments a direct execution routed from literal inputs; authored
            // everywhere else
            let routedGlobalsProvenance = ProvenanceMap.authored();
            let persistedDefinition: Definition | undefined;
            let runOnlyArguments: string[] | undefined;
            let modelType: ModelType;
            let modelDef: ModelDefinition;
            let underLock: LockedRunScope = (fn) => fn();

            if (
              input.definitionTags && !(input.typeArg && input.definitionName)
            ) {
              yield prepareFailed({
                kind: "error",
                error: validationFailed(
                  "definitionTags are set only when a run creates its definition, so they need a type and a definition name",
                ),
              });
              return;
            }

            if (input.typeArg && input.definitionName) {
              const typeArg = input.typeArg;
              let resolvedType = ModelType.create(typeArg);

              let resolvedModelDef = await resolveModelDef(resolvedType);

              // Fallback: the @ prefix is the CLI syntax marker for direct execution
              // but repo-local extensions register types without @. Try stripping it.
              if (!resolvedModelDef && typeArg.startsWith("@")) {
                const strippedType = ModelType.create(typeArg.slice(1));
                const strippedDef = await resolveModelDef(strippedType);
                if (strippedDef) {
                  resolvedType = strippedType;
                  resolvedModelDef = strippedDef;
                }
              }

              // Use the model definition's canonical type so data is stored
              // under the registered type path, not the caller's @-prefixed
              // syntax marker (e.g. swamp/grant, not @swamp/grant).
              if (resolvedModelDef) {
                resolvedType = resolvedModelDef.type;
              }

              if (!resolvedModelDef) {
                yield prepareFailed({
                  kind: "error",
                  error: unknownModelType(resolvedType.normalized),
                });
                return;
              }

              const checkRunOnlyArgs = deps.authorizeRunOnlyArgs;
              if (
                !deps.createAndSaveDefinition || !deps.getDefinitionPath ||
                !checkRunOnlyArgs
              ) {
                yield prepareFailed({
                  kind: "error",
                  error: {
                    code: "missing_deps",
                    message:
                      "Direct type execution is not supported in this context",
                  },
                });
                return;
              }

              const lookupDefinition = input.expectedDefinitionId === undefined
                ? deps.lookupDefinition
                : async (name: string) => {
                  const found = await deps.lookupDefinition(name);
                  // Adopt only a definition created since a check that
                  // found none (a concurrent run), if the caller may run
                  // it; one renamed or deleted since is refused.
                  const adoptable = input.expectedDefinitionId === null &&
                    found !== null &&
                    input.authorizeResolvedDefinition?.(found) === true;
                  if (
                    (found?.definition.id ?? null) !==
                      input.expectedDefinitionId &&
                    !adoptable
                  ) {
                    throw wordedUserError(
                      wordedText((w) =>
                        `${w.Noun} ${name} changed while the request was being ` +
                        `authorized; run it again`
                      ),
                    );
                  }
                  return found;
                };
              // a save of a definition no lookup returned is a create
              const lookedUp = new Set<string>();
              const authorizeSave = input.authorizeDefinitionSave;
              const save = deps.createAndSaveDefinition;
              const definitionName = input.definitionName;
              let result: Awaited<ReturnType<typeof resolveOrCreateDefinition>>;
              try {
                result = await inPrepare(resolveOrCreateDefinition)(
                  {
                    lookupDefinition: async (name) => {
                      const found = await lookupDefinition(name);
                      if (found) lookedUp.add(found.definition.id);
                      return found;
                    },
                    getModelDef: deps.getModelDef,
                    saveDefinition: authorizeSave === undefined
                      ? (type, definition, creates) => {
                        refuseSaveInRun(resolvedModelDef, definition.name);
                        return save(type, definition, creates);
                      }
                      : async (type, definition, creates) => {
                        const created = !lookedUp.has(definition.id);
                        if (!await authorizeSave(type, definition, created)) {
                          throw new DefinitionSaveRefused(
                            definitionName,
                            created ? "create" : "change",
                            resolvedModelDef.definedBy === "admin",
                          );
                        }
                        await save(type, definition, creates);
                        await input.definitionSaved?.(type, definition);
                      },
                    getDefinitionPath: deps.getDefinitionPath,
                    authorizeRunOnlyArgs: authorizeSave === undefined &&
                        input.authorizeRunOnlyArgs === undefined
                      ? checkRunOnlyArgs
                      : async (modelDef, definition, names) => {
                        if (
                          !await input.authorizeRunOnlyArgs?.(
                            modelDef.type,
                            definition,
                            names,
                          )
                        ) {
                          throw new DefinitionSaveRefused(
                            definitionName,
                            "override",
                            modelDef.definedBy === "admin",
                          );
                        }
                      },
                    isAutoDefinition: (definition, type) =>
                      deps.definitionRepo.isAutoDefinition(definition, type),
                    findOrphanedOwners: deps.findOrphanedOwners,
                    refusedCreates: deps.refusedCreates,
                    runRefusal: (id) => deps.definitionRepo.runRefusal?.(id),
                    orphansReconnectable: deps.orphansReconnectable,
                    datastoreUnchecked: deps.datastoreUnchecked,
                    unreadableDefinitions: deps.unreadableDefinitions,
                  },
                  typeArg,
                  input.definitionName,
                  input.methodName,
                  input.inputs,
                  resolvedType,
                  resolvedModelDef,
                  undefined,
                  deps.autoDefinitionsDir,
                  // Inputs are typed by the operator running the command, unless
                  // the caller marked them as data.
                  input.literalInputs ? new Set() : "unrestricted",
                  undefined,
                  input.literalInputs
                    ? {
                      inputs: ProvenanceMap.data(),
                      globalArgs: ProvenanceMap.data(),
                    }
                    : callerDataMap.isAuthored
                    ? undefined
                    : { inputs: callerDataMap, globalArgs: callerDataMap },
                  input.definitionTags && { tags: input.definitionTags },
                  input.lastEvaluated,
                );
              } catch (error) {
                if (!(error instanceof DefinitionSaveRefused)) throw error;
                yield prepareFailed({ kind: "error", error: error.refusal });
                return;
              }

              if (!result.ok) {
                yield prepareFailed({ kind: "error", error: result.error });
                return;
              }
              // a definition removed between the caller's lookup and its lock
              // comes back created under a new id the lock does not cover
              if (
                input.lockedDefinitionId !== undefined &&
                result.definition.id !== input.lockedDefinitionId
              ) {
                yield prepareFailed({
                  kind: "error",
                  error: definitionChangedUnderLock(input.definitionName),
                });
                return;
              }

              if (result.created && result.definitionPath !== undefined) {
                yield {
                  kind: "auto_created",
                  modelType: resolvedType.normalized,
                  definitionName: result.definition.name,
                  definitionPath: result.definitionPath,
                };
              }

              if (result.refusedBefore) {
                const { name, id } = result.definition;
                yield {
                  kind: "definition_refused_before",
                  definitionName: name,
                  modelId: id,
                  message: refusedBeforeText(name, id),
                };
              }

              if (result.broughtBack) {
                const { id, recordedAt } = result.broughtBack;
                yield {
                  kind: "definition_brought_back",
                  definitionName: result.definition.name,
                  modelId: id,
                  ...(recordedAt === undefined ? {} : { recordedAt }),
                  message: broughtBackText(
                    result.definition.name,
                    result.broughtBack,
                  ),
                };
              }

              if (result.unheldTags && result.unheldTags.length > 0) {
                const worded = unheldCreationTagsText(
                  result.definition.name,
                  result.unheldTags,
                );
                yield markModelWording({
                  kind: "definition_tags_not_applied" as const,
                  definitionName: result.definition.name,
                  tagKeys: result.unheldTags,
                  message: worded.text,
                }, worded.modelText);
              }

              if (result.globalArgsUpdated) {
                yield {
                  kind: "global_args_updated",
                  definitionName: result.definition.name,
                };
              }

              if (result.runOnlyArguments) {
                runOnlyArguments = result.runOnlyArguments;
                yield {
                  kind: "global_args_run_only",
                  definitionName: result.definition.name,
                  definitionPath: result.definitionPath ?? "",
                  argumentNames: runOnlyArguments,
                  message: runOnlyArgumentsText(
                    result.definition.name,
                    runOnlyArguments,
                  ),
                };
              }

              persistedDefinition = result.persistedDefinition;
              definition = result.definition;
              modelType = result.modelType;
              modelDef = result.modelDef;
              if (input.literalInputs || !callerDataMap.isAuthored) {
                routedGlobalsProvenance = routedGlobalProvenance(
                  result.routedInputs.globalArguments,
                  input.inputs,
                  input.literalInputs ? ProvenanceMap.data() : callerDataMap,
                );
              }

              const scope = await deps.lockResolved?.({
                modelType: modelType.normalized,
                modelId: definition.id,
                name: definition.name,
              });
              if (scope) {
                underLock = scope;
                // retention or a delete may have removed it before the lock
                const held = await inPrepare(deps.lookupDefinition)(
                  definition.name,
                );
                if (held?.definition.id !== definition.id) {
                  yield prepareFailed({
                    kind: "error",
                    error: definitionChangedUnderLock(definition.name),
                  });
                  return;
                }
              }

              // Use routed method arguments as the inputs for downstream processing.
              // Global args are already stored in the auto-created definition.
              input = {
                ...input,
                inputs: { ...result.routedInputs.methodArguments },
              };
            } else {
              const lookupDefinition = selectLookup(
                "model method run",
                input.byId,
                deps.lookupDefinition,
                deps.lookupDefinitionById,
                input.expectedName,
              );
              const lookupResult = await inPrepare(lookupDefinition)(
                input.modelIdOrName,
              );
              if (!lookupResult) {
                yield prepareFailed({
                  kind: "error",
                  error: modelNotFound(input.modelIdOrName),
                });
                return;
              }
              definition = lookupResult.definition;
              modelType = lookupResult.type;
              const refusal = deps.definitionRepo.runRefusal?.(definition.id);
              if (refusal !== undefined) throw refusal;
              if (
                input.lockedDefinitionId !== undefined &&
                definition.id !== input.lockedDefinitionId
              ) {
                yield prepareFailed({
                  kind: "error",
                  error: definitionChangedUnderLock(input.modelIdOrName),
                });
                return;
              }

              const resolvedModelDef = await resolveModelDef(modelType);
              if (!resolvedModelDef) {
                yield prepareFailed({
                  kind: "error",
                  error: unknownModelType(modelType.normalized),
                });
                return;
              }
              modelDef = resolvedModelDef;

              // A hand-edited definition skips the save-time refusal, so a
              // literal sensitive global is refused before it is used or shown.
              // Read after the upgrade chain too, as validate reads it: an
              // upgrade can move a literal into a sensitive field.
              const leakedArgs = new DefaultModelValidationService()
                .findLiteralSensitiveGlobals(definition, modelDef);
              if (leakedArgs.length > 0) {
                yield prepareFailed({
                  kind: "error",
                  error: validationFailed(
                    literalSensitiveGlobalArgsMessage(leakedArgs),
                  ),
                });
                return;
              }
            }

            const method = modelDef.methods[input.methodName];
            if (!method) {
              const availableMethods = Object.keys(modelDef.methods).join(", ");
              yield prepareFailed({
                kind: "error",
                error: unknownMethod(
                  input.methodName,
                  modelType.normalized,
                  availableMethods,
                ),
              });
              return;
            }

            // before any expression of it is evaluated, and on the content that
            // will be, never on what is stored by then
            let secretsOf: DefinitionSecrets;
            try {
              secretsOf = await inPrepare(definitionSecrets)(
                modelDef,
                definition,
                input.lastEvaluated
                  ? {
                    altered: {
                      reason: "a cached evaluation of it is not checked",
                      remedy: "Run it again without --last-evaluated.",
                    },
                  }
                  : runOnlyArguments
                  ? { altered: ALTERED_BY_RUN }
                  : {},
              );
            } catch (error) {
              if (!(error instanceof UserError)) throw error;
              yield prepareFailed({
                kind: "error",
                error: {
                  code: error.code ?? "definition_not_approved",
                  message: error.message,
                },
              });
              return;
            }

            const inputs = { ...input.inputs };
            if (definition.inputs) {
              const coercedInputs = coerceInputTypes(inputs, definition.inputs);
              Object.assign(inputs, coercedInputs);

              const validationService = new InputValidationService();
              const inputsWithDefaults = validationService.applyDefaults(
                inputs,
                definition.inputs,
              );

              const referencedInputs = extractInputReferences(
                definition.getMethodArguments(input.methodName),
              );
              const originalRequired = definition.inputs.required ?? [];
              const effectiveRequired = originalRequired.filter((name) =>
                referencedInputs.has(name)
              );
              const effectiveSchema: InputsSchema = {
                ...definition.inputs,
                required: effectiveRequired,
              };

              const validationResult = validationService.validate(
                validationService.defaultsForCheck(
                  inputs,
                  definition.inputs,
                  containsExpression,
                ),
                effectiveSchema,
              );
              if (!validationResult.valid) {
                yield prepareFailed({
                  kind: "error",
                  error: inputValidationFailed(validationResult.errors),
                });
                return;
              }
              Object.assign(inputs, inputsWithDefaults);
            }

            let runLogger = getRunLogger(definition.name, input.methodName);
            runLogger.debug("Found model {name} ({type})", {
              name: definition.name,
              type: modelType.normalized,
            });

            yield {
              kind: "model_resolved",
              modelName: definition.name,
              modelType: modelType.normalized,
              modelId: definition.id,
              methodName: input.methodName,
            };

            const envVarUsages = detectEnvVarUsageInDefinition(definition);
            if (envVarUsages.length > 0) {
              const worded = envVarWarningText();
              yield markModelWording({
                kind: "env_var_warning" as const,
                modelName: definition.name,
                envVars: envVarUsages,
                message: worded.text,
              }, worded.modelText);
            }

            preparing.end();
            const setupSpan = getTracer().startSpan("swamp.model.method.setup");
            const runLog = await deps.createRunLog(
              modelType,
              input.methodName,
              definition.id,
            );
            const { logFilePath, redactor } = runLog;
            shownBy = redactor;
            // every sensitive value this run resolves for an expression is
            // recorded here and forwarded to the run's redactor; the registry
            // it carries is the run's typed-secrets switch
            const sensitiveValues = new RunSensitiveValues(redactor);
            if (runLog.runId) {
              runLogger = getRunLogger(
                definition.name,
                input.methodName,
                runLog.runId,
              );
            }

            try {
              const exprSpan = getTracer().startSpan(
                "swamp.model.method.evaluate_expressions",
              );
              yield {
                kind: "evaluating_expressions",
                lastEvaluated: input.lastEvaluated,
              };

              // hashed over the stored form, before the --input overrides
              // write into it, so the hash tells a definition edit from a
              // different input and no resolved value reaches it
              const definitionHash = await (persistedDefinition ?? definition)
                .computeHash();

              const evaluationService = deps.createEvaluationService();
              let evaluatedDefinition = definition;
              // The copy that executes: same splices as evaluatedDefinition,
              // with sensitive data values replaced by sentinels;
              // evaluatedDefinition keeps real values.
              let executedDefinition = definition;
              let executedProvenance = ProvenanceMap.authored();
              let rawProvenance = ProvenanceMap.authored();
              // Method arguments the operator set whole with --input: the value
              // is the operator's own text, not spliced data, so a method reads
              // it as authored.
              const operatorArgumentKeys: string[] = [];
              const stepSecretBag = new VaultSecretBag(
                sensitiveValues.sentinels,
              );

              // The inputs the definition declares; any other --input key is an
              // override of a method argument, merged below.
              const definitionInputKeys = definition.inputs
                ? Object.keys(
                  (definition.inputs as {
                    properties?: Record<string, unknown>;
                  })
                    .properties || {},
                )
                : [];
              const dataPaths = input.literalInputs ? [] : markedDataPaths(
                method.arguments,
                definition.getMethodArguments(input.methodName),
                inputs,
                callerInputKeys,
                definitionInputKeys,
                dataInputPaths,
              );

              // collected from the source definition, never the evaluated one,
              // which has data spliced in; under literalInputs the inputs vouch
              // for nothing and all their keys are data
              const sourceExpressions = collectAuthoredExpressions(
                definition.toData(),
              );
              const authoredExpressions = input.literalInputs
                ? new Set(sourceExpressions)
                : collectAuthoredExpressions(
                  omitKeyPaths(inputs, dataPaths),
                  new Set(sourceExpressions),
                );
              // Operator-typed values are run data, so in a sensitive argument
              // they are masked in cache and reports; only typed expressions
              // stay authored and resolve.
              let inputsProvenance = ProvenanceMap.authored();
              for (const [key, value] of Object.entries(inputs)) {
                if (!callerInputKeys.has(key)) {
                  continue;
                }
                inputsProvenance = inputsProvenance.graft(
                  keySegment(key),
                  input.literalInputs
                    ? ProvenanceMap.data()
                    : readSetMap(value, collectAuthoredExpressions(value)),
                );
              }
              for (const keys of dataPaths) {
                inputsProvenance = inputsProvenance.graft(
                  keysToPath(keys),
                  ProvenanceMap.data(),
                );
              }

              let deferredExpressions: readonly DeferredExpression[] = [];
              let failedExpressions: FailedExpressions = new Map();
              let pendingSave: Definition | undefined;
              let pendingReferences: readonly WrittenReference[] = [];
              let pendingMasked: readonly MaskedPath[] = [];
              let pendingProvenance = ProvenanceMap.authored();
              let pendingPersistedProvenance = ProvenanceMap.authored();
              if (input.lastEvaluated) {
                const lastEval = await deps.loadEvaluatedDefinition(
                  modelType,
                  definition.name,
                  definition.id,
                );
                if (!lastEval) {
                  exprSpan.end();
                  setupSpan.end();
                  yield {
                    kind: "error",
                    error: noEvaluatedDefinition(definition.name),
                  };
                  return;
                }
                if (mayHoldPlaintextSensitiveValues(lastEval)) {
                  exprSpan.end();
                  setupSpan.end();
                  yield {
                    kind: "error",
                    error: evaluatedCacheMayHoldSecrets(definition.name),
                  };
                  return;
                }
                // a newer swamp may have written a sensitive value in a form
                // this one does not recognise
                if (isNewerSensitiveFormat(lastEval)) {
                  exprSpan.end();
                  setupSpan.end();
                  yield {
                    kind: "error",
                    error: evaluatedCacheFormatNewer(definition.name),
                  };
                  return;
                }
                if (
                  lastEval.provenance === "unreadable" ||
                  lastEval.persistedProvenance === "unreadable"
                ) {
                  exprSpan.end();
                  setupSpan.end();
                  yield {
                    kind: "error",
                    error: evaluatedCacheProvenanceUnreadable(definition.name),
                  };
                  return;
                }
                // A cache holding a sensitive argument not from a vault, as
                // mask or plaintext, never replays; checked before rehydration.
                const plaintextArgs = findPlaintextSensitiveArguments(
                  modelDef,
                  lastEval.definition.toData(),
                  lastEval.writtenReferences ?? [],
                  {
                    method: {
                      name: input.methodName,
                      replaced: Object.keys(inputs).filter((key) =>
                        !definitionInputKeys.includes(key)
                      ),
                    },
                    recordedMasks: lastEval.maskedPaths ?? [],
                    provenance: lastEval.provenance,
                    persistedProvenance: lastEval.persistedProvenance,
                  },
                );
                if (plaintextArgs.length > 0) {
                  exprSpan.end();
                  setupSpan.end();
                  yield {
                    kind: "error",
                    error: evaluatedCacheHoldsSensitiveArguments(
                      definition.name,
                      plaintextArgs,
                    ),
                  };
                  return;
                }
                // a cache written before provenance cannot say which text came
                // from data, and a method that places data text would run all
                // of it as authored
                if (
                  !(lastEval.provenance instanceof ProvenanceMap) &&
                  method.placeDataSplices !== undefined
                ) {
                  exprSpan.end();
                  setupSpan.end();
                  yield {
                    kind: "error",
                    error: evaluatedCacheWithoutProvenance(
                      definition.name,
                      input.methodName,
                    ),
                  };
                  return;
                }
                // Restore cached references without reading the vault. Delivery
                // loads their current values under the current grants.
                const restored = await rehydrateEvaluatedDefinition({
                  sensitiveFormat: lastEval.sensitiveFormat,
                  definition: lastEval.definition,
                  deferredExpressions: lastEval.deferredExpressions ?? [],
                  writtenReferences: lastEval.writtenReferences ?? [],
                  ...(lastEval.persistedProvenance instanceof ProvenanceMap
                    ? { persistedProvenance: lastEval.persistedProvenance }
                    : {}),
                  ...(lastEval.provenance instanceof ProvenanceMap
                    ? { provenance: lastEval.provenance }
                    : {}),
                }, stepSecretBag);
                evaluatedDefinition = restored.definition;
                executedDefinition = restored.executedDefinition;
                deferredExpressions = restored.deferredExpressions;
                if (restored.provenance) {
                  // One copy, one map: the typed replay aligned the cache's
                  // persisted-coordinate map onto the sentinel copy.
                  rawProvenance = restored.provenance;
                  executedProvenance = restored.provenance;
                } else {
                  // a cache without provenance replays without it
                  rawProvenance = lastEval.provenance ??
                    ProvenanceMap.authored();
                  executedProvenance = alignProvenance(
                    rawProvenance,
                    evaluatedDefinition.toData(),
                    executedDefinition.toData(),
                    sentinelStandInOf(stepSecretBag.registry),
                    sentinelStandInOf(stepSecretBag.registry),
                  );
                }
                for (const expression of lastEval.authoredExpressions) {
                  authoredExpressions.add(expression);
                }
                // a partial evaluation leaves failed CEL as authored text;
                // recheck only what this method still needs, using the cache's
                // globals and provenance. Resolved values stay frozen; data
                // text and other methods never enter this pass
                if (
                  evaluationService.hasDefinitionExpressions(
                    evaluatedDefinition,
                  )
                ) {
                  const replay = await evaluationService.evaluateDefinition(
                    evaluatedDefinition,
                    modelType,
                    sensitiveValues,
                    inputs,
                    undefined,
                    stepSecretBag,
                    {
                      inputs: inputsProvenance,
                      definition: {
                        raw: rawProvenance,
                        sanitized: executedProvenance,
                      },
                      authoredExpressions,
                      methodName: input.methodName,
                    },
                  );
                  evaluatedDefinition = replay.definition;
                  executedDefinition = replay.sanitizedDefinition ??
                    replay.definition;
                  rawProvenance = replay.provenance ?? rawProvenance;
                  executedProvenance = replay.sanitizedProvenance ??
                    rawProvenance;
                  failedExpressions = replay.failedExpressions ??
                    failedExpressions;
                }
              } else {
                if (evaluationService.hasDefinitionExpressions(definition)) {
                  const evalResult = await evaluationService.evaluateDefinition(
                    definition,
                    modelType,
                    sensitiveValues,
                    inputs,
                    undefined,
                    stepSecretBag,
                    {
                      inputs: inputsProvenance,
                      definition: {
                        raw: ProvenanceMap.authored().graft(
                          "globalArguments",
                          routedGlobalsProvenance,
                        ),
                        sanitized: ProvenanceMap.authored().graft(
                          "globalArguments",
                          routedGlobalsProvenance,
                        ),
                      },
                    },
                  );
                  evaluatedDefinition = evalResult.definition;
                  executedDefinition = evalResult.sanitizedDefinition ??
                    evalResult.definition;
                  rawProvenance = evalResult.provenance ??
                    ProvenanceMap.authored();
                  executedProvenance = evalResult.sanitizedProvenance ??
                    evalResult.provenance ?? ProvenanceMap.authored();
                  failedExpressions = evalResult.failedExpressions ??
                    failedExpressions;
                }
                // Saved only after the argument check passes, so a failing run
                // never replaces the last good evaluation; snapshotted before
                // --input overrides.
                const persisted = persistEvaluatedDefinition(
                  executedDefinition,
                  [],
                  definition,
                  sensitiveValues,
                  modelDef,
                  executedProvenance,
                );
                pendingSave = persisted.definition;
                pendingReferences = persisted.writtenReferences;
                pendingMasked = persisted.maskedPaths;
                pendingPersistedProvenance = persisted.persistedProvenance;
                // In raw-copy coordinates, which rehydrate restores exactly.
                pendingProvenance = rawProvenance;
              }

              let shownProvenance = rawProvenance;

              // Override inputs are --input keys outside the model input
              // schema; they map to method argument keys, so unknown ones are
              // rejected before Zod strips.
              const overrideInputs = Object.fromEntries(
                Object.entries(inputs).filter(([key]) =>
                  !definitionInputKeys.includes(key)
                ),
              );
              if (Object.keys(overrideInputs).length > 0) {
                const shape = getObjectShape(method.arguments);
                if (shape) {
                  const unknownKeys = Object.keys(overrideInputs).filter(
                    (k) => !Object.hasOwn(shape, k),
                  );
                  if (unknownKeys.length > 0) {
                    const validInputs = Object.keys(shape).join(", ");
                    exprSpan.end();
                    setupSpan.end();
                    yield {
                      kind: "error",
                      error: validationFailed(
                        `Unknown method input(s): ${unknownKeys.join(", ")}. ` +
                          `Valid inputs are: ${validInputs || "none"}`,
                      ),
                    };
                    return;
                  }
                }
                for (const [key, value] of Object.entries(overrideInputs)) {
                  operatorArgumentKeys.push(key);
                  evaluatedDefinition.setMethodArgument(
                    input.methodName,
                    key,
                    value,
                  );
                  if (executedDefinition !== evaluatedDefinition) {
                    executedDefinition.setMethodArgument(
                      input.methodName,
                      key,
                      value,
                    );
                  }
                  // The override replaces whatever was evaluated there, data
                  // included. Operator-typed inputs are authored, literal ones
                  // data.
                  executedProvenance = executedProvenance.graft(
                    methodArgumentPath(input.methodName, key),
                    inputsProvenance.subtree(keySegment(key)),
                  );
                  shownProvenance = shownProvenance.graft(
                    methodArgumentPath(input.methodName, key),
                    inputsProvenance.subtree(keySegment(key)),
                  );
                }
              }

              // A failed expression this method is about to receive would
              // otherwise be handed over as its raw ${{ ... }} text. Checked after
              // the overrides above, so an --input that replaces it wins.
              try {
                assertMethodArgumentsEvaluated(
                  input.methodName,
                  evaluatedDefinition.getMethodArguments(input.methodName),
                  failedExpressions,
                );
              } catch (error) {
                if (
                  !(error instanceof UnresolvedExpressionError) &&
                  secretRefusalCode(error) === undefined
                ) throw error;
                exprSpan.end();
                setupSpan.end();
                yield {
                  kind: "error",
                  error: error instanceof UnresolvedExpressionError
                    ? carryModelWording(
                      error,
                      validationFailed(error.message, {
                        path: error.path,
                        expression: error.expression,
                      }),
                    )
                    : methodExecutionFailed(error, redactor),
                };
                return;
              }
              // written once the method's arguments pass their schema, so a
              // refused run never replaces the last good evaluation; the cache
              // carries the source's expressions and those an input contributed
              const saveEvaluation = pendingSave === undefined
                ? undefined
                : ((saved: Definition) => () =>
                  deps.saveEvaluatedDefinition(
                    modelType,
                    saved,
                    pendingProvenance,
                    persistedAuthoredExpressions(
                      sourceExpressions,
                      authoredExpressions,
                      saved,
                    ),
                    pendingReferences,
                    pendingMasked,
                    pendingPersistedProvenance,
                  ))(pendingSave);

              exprSpan.end();

              // Reports and the completed event are shown and persisted, so
              // sensitive values are masked: data-holding or literal ones, then
              // vault reads.
              const shownArguments = maskSensitiveArgumentsForDisplay(
                modelDef,
                evaluatedDefinition.toData(),
                input.methodName,
                shownProvenance,
              );
              const reportGlobalArgs = sensitiveValues.masked(
                shownArguments.globalArguments ?? {},
              ) as Record<string, unknown>;
              const reportMethodArgs = sensitiveValues.masked(
                shownArguments.methods?.[input.methodName]?.arguments ?? {},
              ) as Record<string, unknown>;

              // vault secrets become sentinel tokens, with the secretBag
              // mapping them to raw values; the expression context lets dynamic
              // vault.get() arguments be CEL-evaluated
              const runtimeSpan = getTracer().startSpan(
                "swamp.model.method.resolve_runtime",
              );
              // Built from the evaluated definition so the full context (a walk
              // of every definition) is loaded only when a deferred expression
              // still reads model.* or file.*.
              const runtimeContext = await evaluationService
                .buildRuntimeContext(
                  executedDefinition,
                  sensitiveValues,
                  inputs,
                  deferredExpressions,
                );
              attachBindingProvenance(runtimeContext, {
                inputs: inputsProvenance,
                self: ProvenanceMap.authored().graft(
                  "globalArguments",
                  rawProvenance.subtree("globalArguments").union(
                    routedGlobalsProvenance,
                  ),
                ),
              });
              // A whole argument typed with --input is the operator's own
              // command text, so it runs as written; runtime splices into it
              // stay data, as do marked arguments and data inputs.
              const wholeData = dataPaths.some((keys) => keys.length === 0);
              const placementProvenance = input.literalInputs
                ? executedProvenance
                : wholeData
                ? operatorArgumentKeys.reduce(
                  (map, key) =>
                    map.graft(
                      methodArgumentPath(input.methodName, key),
                      ProvenanceMap.data(),
                    ),
                  executedProvenance,
                )
                : dataPaths.filter(([key]) =>
                  typeof key === "string" && operatorArgumentKeys.includes(key)
                ).reduce(
                  (map, [key, ...rest]) =>
                    map.graft(
                      keysToPath(
                        rest,
                        methodArgumentPath(input.methodName, String(key)),
                      ),
                      ProvenanceMap.data(),
                    ),
                  operatorArgumentKeys.reduce(
                    (map, key) =>
                      map.graft(
                        methodArgumentPath(input.methodName, key),
                        ProvenanceMap.authored(),
                      ),
                    executedProvenance,
                  ),
                );
              // Scoped to the invoked method: another method's vault and env
              // expressions are left as authored, neither checked, loaded nor
              // failed on, as its failed definition-pass expressions are never
              // asserted.
              const runtimeResult = await evaluationService
                .resolveRuntimeExpressionsInDefinition(
                  executedDefinition,
                  redactor,
                  runtimeContext,
                  authoredExpressions,
                  {
                    secretScope: secretsOf,
                    secretBag: stepSecretBag,
                    rawGlobalArguments: evaluatedDefinition.globalArguments,
                    provenance: placementProvenance,
                    methodName: input.methodName,
                  },
                );
              evaluatedDefinition = runtimeResult.definition;
              // Definition tags reach data artifacts and the catalog as they
              // are, so a sensitive value in one becomes its placeholder.
              for (
                const [key, value] of Object.entries(evaluatedDefinition.tags)
              ) {
                const placeholder = sensitiveValues.withPlaceholders(value);
                if (placeholder !== value) {
                  evaluatedDefinition.setTag(key, placeholder);
                }
              }
              const secretBag = runtimeResult.secretBag;

              // Register sensitive argument values with the redactor so they are
              // scrubbed from per-run log files. Must use post-vault-resolution values.
              const globalArgSchema = modelDef.globalArguments;
              if (globalArgSchema) {
                for (
                  const secret of extractSensitiveFieldValues(
                    globalArgSchema,
                    evaluatedDefinition.globalArguments,
                  )
                ) {
                  redactor.addSecret(secret);
                }
              }
              const methodArgSchema = modelDef.methods[input.methodName]
                ?.arguments;
              if (methodArgSchema) {
                for (
                  const secret of extractSensitiveFieldValues(
                    methodArgSchema,
                    evaluatedDefinition.getMethodArguments(input.methodName),
                  )
                ) {
                  redactor.addSecret(secret);
                }
              }

              runtimeSpan.end();

              runLogger.debug("Executing method {method}", {
                method: input.methodName,
              });

              yield {
                kind: "executing",
                modelName: definition.name,
                methodName: input.methodName,
              };

              const preExecSpan = getTracer().startSpan(
                "swamp.model.method.pre_execute",
              );
              const output = ModelOutput.create({
                ...(input.outputId !== undefined && { id: input.outputId }),
                definitionId: definition.id,
                methodName: input.methodName,
                provenance: {
                  definitionHash,
                  modelVersion: modelDef.version,
                  triggeredBy: "manual",
                  initiatedBy: input.initiatedBy,
                  bundleFingerprint: modelDef.sourceFingerprint,
                  ...(runOnlyArguments ? { runOnlyArguments } : {}),
                },
              });
              output.markRunning(Deno.pid);
              output.setLogFile(logFilePath);
              methodProgress = registerRunProgress({
                runId: output.id,
                model: definition.name,
                method: input.methodName,
                scope: "method",
                traceId: /^0+$/.test(preExecSpan.spanContext().traceId)
                  ? undefined
                  : preExecSpan.spanContext().traceId,
              });
              methodProgress.enter("executing");
              const runMethod = <T>(work: () => Promise<T>) =>
                underLock(() => withRunProgress(methodProgress!, work));
              const runReports: typeof executeReports = (...args) =>
                underLock(() => executeReports(...args));

              // output YAML is only written in terminal state (write-once)
              let heartbeatInterval: ReturnType<typeof setInterval> | undefined;
              if (deps.runTracker) {
                const activeRun = ActiveRun.createModelMethodRun({
                  triggeredBy: "manual",
                  id: output.id,
                  modelType: modelType.normalized,
                  definitionId: definition.id,
                  methodName: input.methodName,
                  pid: Deno.pid,
                  hostname: hostname(),
                  initiatedBy: input.initiatedBy,
                  instanceId: input.instanceId,
                });
                deps.runTracker.register(activeRun);
              }

              const vaultService = await deps.createVaultService();
              const executionService = deps.createExecutionService();

              if (
                "modelInvocationService" in executionService &&
                !executionService.modelInvocationService
              ) {
                const { ModelInvocationService } = await import(
                  "../../domain/models/model_invocation_service.ts"
                );
                // nested runs save their own record; the top-level context gets
                // no outputRepository because this run already saves its record
                const commonDeps: CommonMethodContextDeps = {
                  dataRepository: deps.dataRepo,
                  definitionRepository: deps.definitionRepo,
                  outputRepository: deps.outputRepo,
                  vaultService,
                  redactor,
                  dataQueryService: deps.dataQueryService,
                  createCelEnvironment: createExtensionCelEnvironment,
                };
                (executionService as { modelInvocationService?: unknown })
                  .modelInvocationService = new ModelInvocationService({
                    executionService,
                    nestedRunLock: deps.nestedRunLock,
                    commonDeps,
                    runTracker: deps.runTracker,
                    instanceId: input.instanceId,
                    evaluationService,
                    repoDir: deps.repoDir,
                  });
              }

              // Gate service intentionally not wired here — approving/rejecting
              // workflow gates from model code bypasses authorization. Use the
              // CLI (swamp workflow approve/reject) or WebSocket API instead.

              if (deps.runTracker) {
                heartbeatInterval = setInterval(() => {
                  try {
                    deps.runTracker!.heartbeat(output.id);
                  } catch {
                    // Heartbeat failure is non-fatal
                  }
                }, 30_000);
              }

              preExecSpan.end();
              setupSpan.end();

              let execResult: MethodResult;
              try {
                execResult = yield* withEventBridge<
                  ModelMethodRunEvent,
                  MethodResult
                >(
                  (push) =>
                    runMethod(() =>
                      executionService.executeWorkflow(
                        evaluatedDefinition,
                        modelDef,
                        input.methodName,
                        buildMethodContext(
                          {
                            dataRepository: deps.dataRepo,
                            definitionRepository: deps.definitionRepo,
                            vaultService,
                            redactor,
                            dataQueryService: deps.dataQueryService,
                            createCelEnvironment: createExtensionCelEnvironment,
                          },
                          {
                            signal: ctx.signal,
                            repoDir: deps.repoDir,
                            modelType,
                            modelId: evaluatedDefinition.id,
                            globalArgs: evaluatedDefinition.globalArguments,
                            definition: {
                              id: evaluatedDefinition.id,
                              name: evaluatedDefinition.name,
                              version: evaluatedDefinition.version,
                              tags: evaluatedDefinition.tags,
                            },
                            methodName: input.methodName,
                            logger: runLogger,
                            outputId: output.id,
                            runtimeTags: input.runtimeTags,
                            initiatedBy: input.initiatedBy,
                            initiatorChecked: input.initiatorChecked,
                            initiatorLinked: input.initiatorLinked,
                            tagOverrides: input.initiatedBy
                              ? { initiatedBy: input.initiatedBy }
                              : undefined,
                            dataOutputOverrides: evaluatedDefinition.resources
                              ? Object.entries(
                                evaluatedDefinition.resources,
                              ).map(([specName, override]) => ({
                                specName,
                                lifetime: override.lifetime,
                                garbageCollection: override.garbageCollection,
                                vaultName: override.vaultName,
                              }))
                              : undefined,
                            vaultSecrets: secretBag,
                            skipCheckNames: input.skipCheckNames,
                            skipCheckLabels: input.skipCheckLabels,
                            skipAllChecks: input.skipAllChecks,
                            extensionFilesRoot: modelDef.extensionFilesRoot,
                            onEvent: (event: MethodExecutionEvent) => {
                              if (event.type === "output") {
                                return push({
                                  kind: "method_output",
                                  modelName: definition.name,
                                  methodName: input.methodName,
                                  stream: event.stream,
                                  line: event.line,
                                });
                              } else {
                                push({
                                  kind: "method_event",
                                  modelName: definition.name,
                                  methodName: input.methodName,
                                  event,
                                });
                              }
                            },
                          },
                        ),
                        {
                          secretLoader: evaluationService.secretLoader(
                            redactor,
                          ).scopedTo(secretsOf),
                          onArgumentsValidated: saveEvaluation,
                          argumentProvenance: runtimeResult.provenance,
                          unreadReferences: sensitiveValues,
                          anchor: input.anchor,
                        },
                      )
                    ),
                );
                methodProgress.enter("finalizing");
              } catch (error) {
                methodProgress.enter("finalizing");
                // The record, failed-run report and error event carry the
                // message and stack through the run's redactor, so an echoed
                // sensitive argument leaks nowhere.
                const failure = executionErrorFrom(error, redactor);
                const errorMessage = failure.message;

                if (heartbeatInterval) {
                  clearInterval(heartbeatInterval);
                }

                if (
                  ctx.signal.aborted ||
                  (error instanceof DOMException && error.name === "AbortError")
                ) {
                  // A plain abort names no cause, which leaves the tracker
                  // row's reason for `swamp model cancel` to fill in.
                  const cause = cancelCause(ctx.signal);
                  output.markCancelled(cause ?? "aborted");
                  await withRunProgress(methodProgress, () =>
                    withRunPhase("persisting", {}, () =>
                      deps.outputRepo.save(
                        modelType,
                        input.methodName,
                        output,
                      )));
                  if (deps.runTracker) {
                    deps.runTracker.complete(output.id, "cancelled", cause);
                  }
                  // Tell the unit the run reached its cancelled outcome before
                  // the stream says so, so on v3 the record and outputs written
                  // before the abort commit.
                  markOutcomeReported();
                } else {
                  output.markFailed(failure);
                  await withRunProgress(methodProgress, () =>
                    withRunPhase("persisting", {}, () =>
                      deps.outputRepo.save(
                        modelType,
                        input.methodName,
                        output,
                      )));
                  if (deps.runTracker) {
                    deps.runTracker.complete(output.id, "failed");
                  }
                }

                let failedReportHandles: DataHandle[] = [];
                if (
                  output.status === "failed" && !input.skipAllReports &&
                  reportRegistry.getAll().length > 0
                ) {
                  const failedMethodContext = buildMethodReportContext(
                    {
                      repoDir: deps.repoDir,
                      logger: runLogger,
                      dataRepository: deps.dataRepo,
                      definitionRepository: deps.definitionRepo,
                      swampSha: input.swampSha,
                    },
                    {
                      modelType,
                      modelId: evaluatedDefinition.id,
                      definition: {
                        id: evaluatedDefinition.id,
                        name: evaluatedDefinition.name,
                        version: evaluatedDefinition.version,
                        tags: evaluatedDefinition.tags,
                      },
                      globalArgs: reportGlobalArgs,
                      methodArgs: reportMethodArgs,
                      methodName: input.methodName,
                      executionStatus: "failed",
                      errorMessage,
                      dataHandles: recoveredDataHandles(error),
                      outputSpecs: buildOutputSpecs(modelDef),
                      provenance: output.provenance,
                      extensionFilesRoot: modelDef.extensionFilesRoot,
                    },
                  );

                  const failedSummary = await runReports(
                    reportRegistry,
                    failedMethodContext,
                    modelType,
                    evaluatedDefinition.id,
                    definition.reportSelection,
                    {
                      skipAllReports: input.skipAllReports,
                      skipReportNames: input.skipReportNames,
                      skipReportLabels: input.skipReportLabels,
                      reportNames: input.reportNames,
                      reportLabels: input.reportLabels,
                    },
                    {
                      onReportStarted: () => {},
                      onReportCompleted: () => {},
                      onReportFailed: () => {},
                    },
                    input.methodName,
                    [...BUILTIN_METHOD_REPORTS, ...(modelDef.reports ?? [])],
                  );
                  failedReportHandles = reportDataHandles(
                    failedSummary.results,
                  );

                  for (const result of failedSummary.results) {
                    yield {
                      kind: "report_started" as const,
                      reportName: result.name,
                      scope: result.scope,
                    };
                    if (result.success) {
                      yield {
                        kind: "report_completed" as const,
                        reportName: result.name,
                        scope: result.scope,
                        markdown: result.markdown!,
                        json: result.json!,
                      };
                    } else {
                      yield {
                        kind: "report_failed" as const,
                        reportName: result.name,
                        scope: result.scope,
                        error: result.error!,
                      };
                    }
                  }
                }

                deps.onWrittenVersions?.([
                  ...writtenVersionsOfHandles(
                    [
                      // a failed dispatch's writes arrive as writtenVersions
                      ...(remoteOutputsOf(error).length > 0
                        ? []
                        : recoveredDataHandles(error)),
                      ...failedReportHandles,
                    ],
                    modelType,
                    evaluatedDefinition.id,
                  ),
                  ...writtenVersionsOf(error),
                ], "failed");

                if (output.status === "cancelled") {
                  // the caller learns of a cancelled run from this event:
                  // ending the stream silently reads as a success
                  yield {
                    kind: "cancelled",
                    run: {
                      modelId: definition.id,
                      modelName: definition.name,
                      modelType: modelType.normalized,
                      methodName: input.methodName,
                      status: "cancelled",
                      duration: output.durationMs,
                      outputId: output.id,
                      logFile: logFilePath,
                      dataArtifacts: [],
                      globalArguments: reportGlobalArgs,
                      methodArguments: reportMethodArgs,
                      initiatedBy: input.initiatedBy,
                    },
                    reason: output.error?.message,
                  };
                  return;
                }

                yield {
                  kind: "error",
                  error: methodExecutionFailed(error, redactor),
                };
                return;
              } finally {
                // a reference checked but never delivered keeps no value
                stepSecretBag.registry.discardProbedValues();
              }

              const postExecSpan = getTracer().startSpan(
                "swamp.model.method.post_execute",
              );
              const dataArtifacts: DataArtifactView[] = [];
              const attributeBudget = new ResourceAttributeBudget(
                deps.resourceAttributeCapBytes,
              );
              deps.onWrittenVersions?.(
                writtenVersionsOfHandles(
                  execResult.dataHandles ?? [],
                  modelType,
                  evaluatedDefinition.id,
                ),
                "completed",
              );
              if (execResult.dataHandles && execResult.dataHandles.length > 0) {
                for (const handle of execResult.dataHandles) {
                  // a referenced log is shown as its resolved copy, the file
                  // that holds the whole log
                  const dataPath = isContentRef(handle.tags)
                    ? await deps.dataRepo.readablePath(
                      modelType,
                      definition.id,
                      handle.name,
                      handle.version,
                    )
                    : deps.dataRepo.getPath(
                      modelType,
                      definition.id,
                      handle.name,
                      handle.version,
                    );

                  output.addDataArtifact({
                    dataId: handle.dataId,
                    name: handle.name,
                    version: handle.version,
                    tags: handle.tags,
                    ...(handle.sha256 !== undefined
                      ? { sha256: handle.sha256 }
                      : {}),
                  });

                  let attributes: Record<string, unknown> | undefined;
                  let attributesOmitted = false;
                  // JSON is never zero bytes, so a size of 0 was not recorded:
                  // such content is measured after its read instead of before
                  const sized = handle.size > 0;
                  if (handle.metadata.contentType === "application/json") {
                    attributesOmitted = attributeBudget.exhausted ||
                      (sized && !attributeBudget.admit(handle.size));
                  }
                  if (
                    handle.metadata.contentType === "application/json" &&
                    !attributesOmitted
                  ) {
                    try {
                      const content = await deps.dataRepo.getContent(
                        modelType,
                        evaluatedDefinition.id,
                        handle.name,
                        handle.version,
                      );
                      if (
                        content && !sized &&
                        !attributeBudget.admit(content.length)
                      ) {
                        attributesOmitted = true;
                      } else if (content) {
                        const text = new TextDecoder().decode(content);
                        attributes = JSON.parse(text) as Record<
                          string,
                          unknown
                        >;
                      }
                    } catch {
                      // Not valid JSON, skip attributes
                    }
                  }

                  dataArtifacts.push({
                    id: handle.dataId,
                    name: handle.name,
                    path: dataPath,
                    attributes,
                    tags: handle.tags,
                    ...(attributesOmitted
                      ? { attributesOmitted: true as const }
                      : {}),
                  });
                  yield {
                    kind: "data_artifact_saved",
                    name: handle.name,
                    path: dataPath,
                  };
                }
              }

              runLogger.debug(
                "Method {method} completed on {model}",
                { method: input.methodName, model: definition.name },
              );

              if (heartbeatInterval) {
                clearInterval(heartbeatInterval);
              }
              output.markSucceeded();
              await withRunProgress(methodProgress, () =>
                withRunPhase("persisting", {}, () =>
                  deps.outputRepo.save(modelType, input.methodName, output)));
              if (deps.runTracker) {
                deps.runTracker.complete(output.id, "completed");
              }

              if (
                deps.eventBus &&
                execResult.dataHandles && execResult.dataHandles.length > 0
              ) {
                await deps.eventBus.publish(
                  createModelUpdated(
                    modelType.normalized,
                    definition.id,
                    definition.name,
                    execResult.dataHandles.map((handle) => ({
                      name: handle.name,
                      version: handle.version,
                    })),
                  ),
                );
              }

              const reportsSpan = getTracer().startSpan(
                "swamp.model.method.reports",
              );
              let reportResults: Record<string, ReportResultView> | undefined;
              let reportFailures = 0;

              if (!input.skipAllReports && reportRegistry.getAll().length > 0) {
                const dataHandles = execResult.dataHandles ?? [];

                const methodContext = buildMethodReportContext(
                  {
                    repoDir: deps.repoDir,
                    logger: runLogger,
                    dataRepository: deps.dataRepo,
                    definitionRepository: deps.definitionRepo,
                    swampSha: input.swampSha,
                  },
                  {
                    modelType,
                    modelId: evaluatedDefinition.id,
                    definition: {
                      id: evaluatedDefinition.id,
                      name: evaluatedDefinition.name,
                      version: evaluatedDefinition.version,
                      tags: evaluatedDefinition.tags,
                    },
                    globalArgs: reportGlobalArgs,
                    methodArgs: reportMethodArgs,
                    methodName: input.methodName,
                    executionStatus: "succeeded",
                    dataHandles,
                    outputSpecs: buildOutputSpecs(modelDef),
                    provenance: output.provenance,
                    extensionFilesRoot: modelDef.extensionFilesRoot,
                  },
                );

                const methodSummary = await runReports(
                  reportRegistry,
                  methodContext,
                  modelType,
                  evaluatedDefinition.id,
                  definition.reportSelection,
                  {
                    skipAllReports: input.skipAllReports,
                    skipReportNames: input.skipReportNames,
                    skipReportLabels: input.skipReportLabels,
                    reportNames: input.reportNames,
                    reportLabels: input.reportLabels,
                  },
                  {
                    onReportStarted: () => {},
                    onReportCompleted: () => {},
                    onReportFailed: () => {},
                  },
                  input.methodName,
                  [...BUILTIN_METHOD_REPORTS, ...(modelDef.reports ?? [])],
                );

                reportResults = {};
                for (const result of methodSummary.results) {
                  yield {
                    kind: "report_started" as const,
                    reportName: result.name,
                    scope: result.scope,
                  };
                  if (result.success) {
                    yield {
                      kind: "report_completed" as const,
                      reportName: result.name,
                      scope: result.scope,
                      markdown: result.markdown!,
                      json: result.json!,
                    };
                  } else {
                    yield {
                      kind: "report_failed" as const,
                      reportName: result.name,
                      scope: result.scope,
                      error: result.error!,
                    };
                  }
                  reportResults[result.name] = toReportResultView(result);
                }
                reportFailures += methodSummary.failures;

                const modelContext: ModelReportContext = {
                  ...methodContext,
                  scope: "model",
                };

                const modelSummary = await runReports(
                  reportRegistry,
                  modelContext,
                  modelType,
                  evaluatedDefinition.id,
                  definition.reportSelection,
                  {
                    skipAllReports: input.skipAllReports,
                    skipReportNames: input.skipReportNames,
                    skipReportLabels: input.skipReportLabels,
                    reportNames: input.reportNames,
                    reportLabels: input.reportLabels,
                  },
                  {
                    onReportStarted: () => {},
                    onReportCompleted: () => {},
                    onReportFailed: () => {},
                  },
                  input.methodName,
                  [...BUILTIN_METHOD_REPORTS, ...(modelDef.reports ?? [])],
                  undefined,
                  false,
                );

                for (const result of modelSummary.results) {
                  yield {
                    kind: "report_started" as const,
                    reportName: result.name,
                    scope: result.scope,
                  };
                  if (result.success) {
                    yield {
                      kind: "report_completed" as const,
                      reportName: result.name,
                      scope: result.scope,
                      markdown: result.markdown!,
                      json: result.json!,
                    };
                  } else {
                    yield {
                      kind: "report_failed" as const,
                      reportName: result.name,
                      scope: result.scope,
                      error: result.error!,
                    };
                  }
                  reportResults[result.name] = toReportResultView(result);
                }
                reportFailures += modelSummary.failures;
                // The reports ran after the method's versions were reported.
                deps.onWrittenVersions?.(
                  writtenVersionsOfHandles(
                    reportDataHandles([
                      ...methodSummary.results,
                      ...modelSummary.results,
                    ]),
                    modelType,
                    evaluatedDefinition.id,
                  ),
                  "completed",
                );
              }

              reportsSpan.end();
              postExecSpan.end();

              const view: ModelMethodRunView = {
                modelId: definition.id,
                modelName: definition.name,
                modelType: modelType.normalized,
                methodName: input.methodName,
                status: reportFailures > 0 ? "failed" : "succeeded",
                duration: output.durationMs,
                outputId: output.id,
                logFile: logFilePath,
                dataArtifacts,
                reports: reportResults,
                globalArguments: reportGlobalArgs,
                methodArguments: reportMethodArgs,
                initiatedBy: input.initiatedBy,
              };
              yield { kind: "completed", run: view };

              if (input.autoGc) {
                yield { kind: "auto_gc_started" };
                let lifecycleDeps: AutoGcLifecycleDeps | undefined;
                if (deps.workflowRunRepo) {
                  const lifecycleService = new DefaultDataLifecycleService(
                    deps.dataRepo,
                    deps.workflowRunRepo,
                  );
                  lifecycleDeps = {
                    dataRepo: deps.dataRepo,
                    lifecycleService,
                  };
                }
                const gcResult = await autoGc(
                  deps.dataRepo,
                  modelType,
                  definition.id,
                  lifecycleDeps,
                );
                if (
                  gcResult &&
                  (gcResult.versionsRemoved > 0 ||
                    gcResult.dataEntriesExpired > 0)
                ) {
                  yield {
                    kind: "auto_gc_completed" as const,
                    versionsDeleted: gcResult.versionsRemoved,
                    bytesReclaimed: gcResult.bytesReclaimed,
                    dataEntriesExpired: gcResult.dataEntriesExpired,
                  };
                }
              }
            } finally {
              runLog.cleanup();
              ephemeral.dispose();
            }
          })(),
        ),
      ));
    for await (const event of events) {
      if (event.kind === "completed") input.onStoredRun?.(event.run);
      yield shownBy === undefined || input.unmasked
        ? event
        : shownEvent(event, shownBy, warnings);
    }
    finished = true;
  } catch (error) {
    prepare?.fail(error);
    throw error;
  } finally {
    // A run that finished before setup returned after an error event; one
    // that did not finish was stopped by its consumer.
    prepare?.end(finished ? "error" : "cancelled");
    if (methodProgress) removeRunProgress(methodProgress);
  }
}

export function modelNotFound(idOrName: string): SwampError {
  return wordedSwampError(
    "model_not_found",
    wordedText((w) => `${w.Noun} not found: ${idOrName}`),
  );
}

export function definitionChangedUnderLock(idOrName: string): SwampError {
  return wordedSwampError(
    "definition_changed_under_lock",
    wordedText((w) =>
      `${w.Noun} ${idOrName} was renamed, or removed and created again, ` +
      `while this run waited for its lock: run it again`
    ),
  );
}

// names the definition as the caller sent it: run does not imply read
class DefinitionSaveRefused extends Error {
  readonly refusal: SwampError;
  constructor(
    definitionName: string,
    does: "create" | "change" | "override",
    byAdmin: boolean,
  ) {
    const needs = byAdmin
      ? "which only an admin may do for its type"
      : "which needs write on it";
    const refusal = wordedSwampError(
      "unauthorized",
      wordedText((w) =>
        does === "create"
          ? `Access denied: running a type directly would create ${w.noun} ` +
            `${definitionName}, ${needs}`
          : does === "override"
          ? `Access denied: this run would use other global arguments than ` +
            `${w.noun} ${definitionName} has, ${needs}`
          : `Access denied: running a type directly would change the global ` +
            `arguments of ${w.noun} ${definitionName}, ${needs}`
      ),
    );
    super(refusal.message);
    this.refusal = refusal;
  }
}

export function unknownModelType(type: string): SwampError {
  return wordedSwampError(
    "unknown_model_type",
    wordedText((w) => `Unknown ${w.noun} type: ${type}`),
  );
}

export function unknownMethod(
  methodName: string,
  modelType: string,
  availableMethods: string,
): SwampError {
  return {
    code: "unknown_method",
    message:
      `Unknown method '${methodName}' for type '${modelType}'. Available methods: ${
        availableMethods || "none"
      }`,
  };
}

export function noEvaluatedDefinition(
  name: string,
): SwampError {
  return {
    code: "no_evaluated_definition",
    message: `No previously evaluated definition found for "${name}".`,
  };
}

export function evaluatedCacheMayHoldSecrets(name: string): SwampError {
  return {
    code: "evaluated_cache_may_hold_secrets",
    message:
      `The evaluated definition cached for "${name}" was written by an older swamp and may hold sensitive values in plaintext, so it is not replayed. Run the method without --last-evaluated to evaluate it again; that rewrites the cache.`,
  };
}

/**
 * a value in a form this swamp does not recognise would run as it is, so
 * --last-evaluated must not replay a cache written in a newer sensitive-value
 * format
 */
export function evaluatedCacheFormatNewer(name: string): SwampError {
  return {
    code: "evaluated_cache_format_newer",
    message:
      `The evaluated definition cached for "${name}" was written by a newer swamp in a format this one cannot read safely, so it is not replayed. Run the method without --last-evaluated to evaluate it again; that rewrites the cache. Or upgrade swamp.`,
  };
}

/**
 * replaying a cache whose provenance record does not parse could evaluate data
 * as authored
 */
export function evaluatedCacheProvenanceUnreadable(name: string): SwampError {
  return {
    code: "evaluated_cache_provenance_unreadable",
    message:
      `The evaluated definition cached for "${name}" has an unreadable provenance record, so it is not replayed. Run the method without --last-evaluated to evaluate it again; that rewrites the cache.`,
  };
}

/**
 * the cache holds the mask or older plaintext in a sensitive argument, neither
 * of which --last-evaluated may replay; names the paths, never a value
 */
export function evaluatedCacheHoldsSensitiveArguments(
  name: string,
  paths: readonly string[],
): SwampError {
  return {
    code: EVALUATED_CACHE_HOLDS_SENSITIVE_ARGUMENTS_CODE,
    message: evaluatedCacheHoldsSensitiveArgumentsMessage(
      name,
      paths,
      "method",
    ),
  };
}

export const EVALUATED_CACHE_WITHOUT_PROVENANCE_CODE =
  "evaluated_cache_without_provenance";

export function evaluatedCacheWithoutProvenance(
  name: string,
  methodName: string,
): SwampError {
  return {
    code: EVALUATED_CACHE_WITHOUT_PROVENANCE_CODE,
    message: `Cannot replay ${name} ${methodName} with --last-evaluated: its ` +
      `evaluation was saved by an older swamp and does not record which ` +
      `text came from data, so it cannot be run safely. Run it without ` +
      `--last-evaluated once to save a new evaluation.`,
  };
}

/**
 * with a redactor, the message and the cause's stack pass through it, so a
 * method echoing a sensitive argument in its error never shows it
 */
export function methodExecutionFailed(
  cause: unknown,
  redactor?: ErrorRedactor,
): SwampError {
  const shown = redactedError(cause, redactor);
  // keeps the cause's model wording
  return carryModelWording(shown, {
    code: secretRefusalCode(cause) ?? lifecycleRefusalCode(cause) ??
      datastoreOutageOf(cause)?.code ?? "method_execution_failed",
    message: executionErrorFrom(cause, redactor).message,
    cause: shown instanceof Error ? shown : undefined,
  });
}

/**
 * the source definition's expressions plus those the run's inputs contributed
 * that persisted still holds, for a replay's runtime pass; a consumed input
 * expression names nothing a replay needs and may hold what the operator typed
 */
function persistedAuthoredExpressions(
  source: ReadonlySet<string>,
  authored: ReadonlySet<string>,
  persisted: Definition,
): Set<string> {
  const held = collectAuthoredExpressions(persisted.toData());
  const kept = new Set(source);
  for (const raw of authored) {
    if (held.has(raw)) kept.add(raw);
  }
  return kept;
}

export function toReportResultView(
  result: ReportExecutionResult,
): ReportResultView {
  return {
    name: result.name,
    scope: result.scope,
    success: result.success,
    markdown: result.markdown,
    json: result.json,
    error: result.error,
  };
}

/**
 * caller-supplied places that are data: values for marked method arguments,
 * the requested data inputs, and whole any definition input a marked
 * argument's own source reads through inputs.*
 */
function markedDataPaths(
  argumentsSchema: z.ZodTypeAny,
  sourceArguments: Record<string, unknown>,
  inputs: Record<string, unknown>,
  callerInputKeys: ReadonlySet<string>,
  definitionInputKeys: readonly string[],
  dataInputPaths: readonly KeyPath[],
): KeyPath[] {
  const overrides = Object.fromEntries(
    Object.entries(inputs).filter(([key]) =>
      callerInputKeys.has(key) && !definitionInputKeys.includes(key)
    ),
  );
  const paths: KeyPath[] = [
    ...dataArgumentKeys(argumentsSchema, overrides),
    ...dataInputPaths,
  ];
  for (
    const name of definitionInputsReadAsData(
      argumentsSchema,
      sourceArguments,
      definitionInputKeys,
    )
  ) {
    if (callerInputKeys.has(name)) paths.push([name]);
  }
  return paths;
}

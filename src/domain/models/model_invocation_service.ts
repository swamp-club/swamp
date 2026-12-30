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
  DefinitionNameTakenError,
  MAX_CREATE_ATTEMPTS,
} from "../definitions/definition_name_taken.ts";
import { UserError } from "../errors.ts";
import {
  type DefinitionSecrets,
  definitionSecrets,
  refuseSaveInRun,
} from "./definition_approval.ts";
import { currentConfinement } from "./caller_access.ts";
import { getLogger } from "@logtape/logtape";
import { hostname } from "node:os";
import { Definition } from "../definitions/definition.ts";
import type {
  DataHandle,
  InvocationTracking,
  MethodContext,
  ModelDefinition,
  RunModelByDefinition,
  RunModelByType,
  RunModelOptions,
  RunModelResult,
} from "./model.ts";
import { ModelType } from "./model_type.ts";
import {
  type MethodExecutionService,
  recoveredDataHandles,
} from "./method_execution_service.ts";
import type { WrittenVersion } from "../datastore/datastore_sync_service.ts";
import {
  type LentLocks,
  type LockHolderMarker,
  processLockHolderMarker,
} from "../datastore/lock_holder_marker.ts";
import { findDefinitionByIdOrName } from "./model_lookup.ts";
import { modelRegistry } from "./model.ts";
import { resolveModelType } from "../extensions/extension_auto_resolver.ts";
import { getAutoResolver } from "../extensions/auto_resolver_context.ts";
import { buildMethodContext } from "./method_context.ts";
import { ActiveRun } from "./active_run.ts";
import { cancelCause } from "./cancel_cause.ts";
import type { RunTrackerRepository } from "./run_tracker_repository.ts";
import type { CommonMethodContextDeps } from "./method_context.ts";
import { getObjectShape, isRecordSchema } from "./zod_type_coercion.ts";
import {
  collectAuthoredExpressions,
  type ExpressionEvaluationService,
} from "../expressions/expression_evaluation_service.ts";
import { UnresolvedExpressionError } from "../expressions/errors.ts";
import { assertMethodArgumentsEvaluated } from "../expressions/unresolved_expression_guard.ts";
import {
  extractExpressions,
  rewriteExpressions,
} from "../expressions/expression_parser.ts";
import { literalOccurrence } from "../expressions/cel_grammar.ts";
import {
  refusedOccurrenceLine,
  storedTextRefusal,
} from "../expressions/swamp_namespaces.ts";
import { RunSensitiveValues } from "../secrets/run_sensitive_values.ts";
import type { SecretBagRegistry } from "../vaults/secret_bag_registry.ts";
import { VaultSecretBag } from "../vaults/vault_secret_bag.ts";
import {
  creationTagsRefusal,
  unheldCreationTags,
  unheldCreationTagsText,
} from "./creation_tags.ts";
import type { SecretRedactor } from "../secrets/mod.ts";
import { checkStepAccess } from "../vaults/run_vault_access.ts";
import type { StepAccessTarget } from "../vaults/run_step_access.ts";
import type { RunTargetPolicy } from "./worker_run_targets.ts";
import { InputValidationService } from "../inputs/input_validation_service.ts";
import {
  extractSensitiveFieldValues,
  sensitiveGlobalArgPaths,
  withheldSensitiveTextLine,
} from "./sensitive_field_extractor.ts";
import {
  isAtOrUnder,
  keyPath,
  methodArgumentPath,
  ProvenanceMap,
} from "../expressions/provenance_map.ts";
import { attachBindingProvenance } from "../expressions/splice_origin.ts";
import {
  type BehaviorWords,
  markModelWording,
  type WordedText,
  wordedText,
} from "../behavior_wording.ts";

const MAX_INVOCATION_DEPTH = 10;
const MAX_INVOCATION_BREADTH = 100;

const logger = getLogger(["swamp", "model", "invocation"]);

function wordedFailure(
  build: (words: BehaviorWords) => string,
): RunModelResult {
  const worded = wordedText(build);
  return {
    ok: false,
    error: markModelWording({ message: worded.text }, worded.modelText),
  };
}

function notInstalledHint(type: string): string {
  if (!ModelType.isUserNamespace(type)) return "";
  return " If the repository's lockfile lists the extension that provides it, " +
    "run 'swamp extension install' to restore it. Otherwise install that " +
    "extension, and list it under dependencies in the calling extension's " +
    "manifest.yaml so a pull installs it.";
}

/** a workflow step's lock hook satisfies this, so steps hand in their own */
export interface NestedRunLockResult {
  /** pushes the given versions under the lock, then releases it */
  flush: (written?: readonly WrittenVersion[]) => Promise<void>;
  heldLockIds?: readonly string[];
  lentLocks?: LentLocks;
  leaseLost?: AbortSignal;
}

export type NestedRunLock = (
  modelType: string,
  modelId: string,
  step?: { readonly methodName: string; readonly behaviorName: string },
  signal?: AbortSignal,
) => Promise<NestedRunLockResult>;

export interface ModelInvocationServiceDeps {
  executionService: MethodExecutionService;
  /**
   * takes the target's per-behavior lock; absent, nested runs take none, which
   * only built-in runs whose models never call runModel may rely on
   */
  nestedRunLock?: NestedRunLock;
  lockHolderMarker?: Pick<LockHolderMarker, "holdsModel" | "runHolding">;
  commonDeps: CommonMethodContextDeps;
  /**
   * gives each nested run a tracker row of its own, so the cleanup of a dead
   * process settles a nested record as it does any other run
   */
  runTracker?: Pick<
    RunTrackerRepository,
    "register" | "heartbeat" | "complete"
  >;
  /** the serve instance driving the caller, carried on its nested runs' rows */
  instanceId?: string;
  evaluationService: Pick<
    ExpressionEvaluationService,
    | "hasDefinitionExpressions"
    | "evaluateDefinition"
    | "buildRuntimeContext"
    | "resolveRuntimeExpressionsInDefinition"
    | "secretLoader"
  >;
  repoDir: string;
}

function isRunModelByType(
  options: RunModelOptions,
): options is RunModelByType {
  return "modelType" in options;
}

interface ResolveSuccess {
  ok: true;
  definition: Definition;
  modelDef: ModelDefinition;
}

type ResolveResult = ResolveSuccess | RunModelResult;

function isResolveSuccess(r: ResolveResult): r is ResolveSuccess {
  return r.ok && "definition" in r;
}

/**
 * ephemeral data is never published; a failed method's handles can come from
 * extension code, so a missing metadata must not throw before the lock's flush
 */
function writtenVersionsOf(
  handles: readonly DataHandle[],
  modelType: string,
  modelId: string,
): WrittenVersion[] {
  return handles
    .filter((handle) => handle.metadata?.lifetime !== "ephemeral")
    .map((handle) => ({
      modelType,
      modelId,
      dataName: handle.name,
      version: handle.version,
      dataId: handle.dataId,
    }));
}

function failureOf(error: unknown): RunModelResult {
  return {
    ok: false,
    error: {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    },
  };
}

/** the definition is a plain file, and its tags reach the data it writes */
function secretTagRefusal(
  tags: Record<string, string> | undefined,
  redactor: SecretRedactor | undefined,
): WordedText | undefined {
  const key = Object.entries(tags ?? {}).find(([, value]) =>
    redactor !== undefined && redactor.redactStored(value) !== value
  )?.[0];
  return key === undefined
    ? undefined
    : wordedText(() =>
      `Tag '${key}' from definitionTags holds a sensitive value, which a tag cannot store.`
    );
}

/** source marks the caller's step output, which a nested run's data is not */
function nestedTagOverrides(
  callerTags: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (callerTags === undefined) return undefined;
  const { source: _source, ...inherited } = callerTags;
  return inherited;
}

function ancestorKey(modelType: string, method: string): string {
  return `${modelType}::${method}`;
}

interface RoutedArgs {
  globalArgs: Record<string, unknown>;
  methodArgs: Record<string, unknown>;
}

/** a name every object inherits, such as constructor, is no method */
function ownMethod(
  modelDef: ModelDefinition,
  name: string,
): ModelDefinition["methods"][string] | undefined {
  return Object.hasOwn(modelDef.methods, name)
    ? modelDef.methods[name]
    : undefined;
}

function routeArguments(
  args: Record<string, unknown>,
  methodName: string,
  modelDef: ModelDefinition,
): RoutedArgs | RunModelResult {
  const method = ownMethod(modelDef, methodName);
  if (!method) {
    return wordedFailure((w) =>
      `Method "${methodName}" not found on ${w.noun} type "${modelDef.type.normalized}".`
    );
  }

  const methodShape = getObjectShape(method.arguments);
  const methodIsRecord = isRecordSchema(method.arguments);
  const globalShape = modelDef.globalArguments
    ? getObjectShape(modelDef.globalArguments)
    : null;

  const methodKeys = methodShape
    ? new Set(Object.keys(methodShape))
    : new Set<string>();
  const globalKeys = globalShape
    ? new Set(Object.keys(globalShape))
    : new Set<string>();

  const globalArgs: Record<string, unknown> = {};
  const methodArgs: Record<string, unknown> = {};
  const unknownKeys: string[] = [];

  for (const [key, value] of Object.entries(args)) {
    // assigning it would replace the object's prototype, not add an argument
    if (key === "__proto__") {
      unknownKeys.push(key);
    } else if (methodKeys.has(key)) {
      methodArgs[key] = value;
    } else if (globalKeys.has(key)) {
      globalArgs[key] = value;
    } else if (methodIsRecord) {
      methodArgs[key] = value;
    } else {
      unknownKeys.push(key);
    }
  }

  if (unknownKeys.length > 0) {
    const allValid = [...methodKeys, ...globalKeys];
    return {
      ok: false,
      error: {
        message: `Unknown argument(s): ${unknownKeys.join(", ")}. ` +
          `Valid arguments are: ${allValid.join(", ") || "none"}`,
      },
    };
  }

  return { globalArgs, methodArgs };
}

function targetTypeRefusal(
  targets: RunTargetPolicy | undefined,
  modelType: string,
): RunModelResult | undefined {
  switch (targets?.refusal(modelType)) {
    case "hidden":
      return wordedFailure((w) =>
        `A method on a remote worker cannot run swamp's own ${w.noun} type "${modelType}".`
      );
    case "refused":
      return wordedFailure((w) =>
        `A method on a remote worker cannot run ${w.noun} type "${modelType}" on the orchestrator. ` +
        `Run the command in the method itself, or in a workflow step placed on a worker.`
      );
  }
}

function isRoutedArgs(
  r: RoutedArgs | RunModelResult,
): r is RoutedArgs {
  return "globalArgs" in r;
}

/**
 * runModel arguments come from extension code at run time, so they are applied
 * literally, never evaluated; global args holding ${{ }} text swamp would own
 * are refused, other templating text passes
 */
function refuseEvaluableGlobalArgs(
  definitionName: string,
  globalArgs: Record<string, unknown>,
  sensitivePaths: readonly string[] = [],
): RunModelResult | null {
  const refused = new Set<string>();
  for (const e of extractExpressions(globalArgs)) {
    if (sensitivePaths.some((path) => isAtOrUnder(e.path, path))) {
      refused.add(withheldSensitiveTextLine(e.path));
      continue;
    }
    const reason = storedTextRefusal(e.celExpression);
    if (reason !== undefined) {
      refused.add(refusedOccurrenceLine(e.path, e.raw, reason));
    }
  }
  if (refused.size === 0) return null;
  const allowed = sensitivePaths.length > 0
    ? "Only another system's expression text may be passed, and the definition this call creates stores none in a sensitive field."
    : "Only another system's expression text may be passed.";
  return {
    ok: false,
    error: {
      message:
        `Refusing to run '${definitionName}': the following global arguments passed to runModel hold expression text, and runModel arguments are applied as literal values, never evaluated:\n${
          [...refused].join("\n")
        }\n${allowed} Resolve the value in the calling method and pass the result instead.`,
    },
  };
}

export class ModelInvocationService {
  readonly #deps: ModelInvocationServiceDeps;

  constructor(deps: ModelInvocationServiceDeps) {
    this.#deps = deps;
  }

  async invoke(
    options: RunModelOptions,
    callerContext: MethodContext,
  ): Promise<RunModelResult> {
    callerContext._invocationTracking ??= {
      depth: 0,
      ancestors: new Set<string>(),
      breadthCounter: { count: 0 },
    };
    const tracking = callerContext._invocationTracking;
    const { targets } = tracking;

    if (tracking.depth >= MAX_INVOCATION_DEPTH) {
      return wordedFailure((w) =>
        `Maximum cross-${w.noun} invocation depth (${MAX_INVOCATION_DEPTH}) exceeded. ` +
        `Check for deep nesting chains in your runModel calls.`
      );
    }

    tracking.breadthCounter.count++;
    if (tracking.breadthCounter.count > MAX_INVOCATION_BREADTH) {
      return wordedFailure((w) =>
        `Maximum cross-${w.noun} invocation count (${MAX_INVOCATION_BREADTH}) exceeded ` +
        `in this execution. Reduce the number of runModel calls.`
      );
    }

    let definition: Definition;
    let modelDef: ModelDefinition;
    let methodName: string;

    if (isRunModelByType(options)) {
      methodName = options.method;
      const outOfReach = targetTypeRefusal(targets, options.modelType);
      if (outOfReach) return outOfReach;
      const tagsRefusal = creationTagsRefusal(
        options.definitionTags,
        () => "definitionTags",
      ) ?? secretTagRefusal(
        options.definitionTags,
        callerContext.redactor ?? this.#deps.commonDeps.redactor,
      );
      if (tagsRefusal) {
        return {
          ok: false,
          error: markModelWording(
            { message: tagsRefusal.text },
            tagsRefusal.modelText,
          ),
        };
      }
      // before the lookup, which saves a new definition under the name
      const accessTarget = (tags: Record<string, string>) => ({
        kind: "behavior" as const,
        name: options.name,
        modelType: ModelType.create(options.modelType).normalized,
        tags,
        methodName: options.method,
        typeExecution: true,
      });
      const creationTarget = () => ({
        ...accessTarget(options.definitionTags ?? {}),
        createdTags: options.definitionTags,
      });
      let judged: "existing" | "created" | undefined;
      const refused = await this.#refusedStep(async () => {
        const found = await this.#deps.commonDeps.definitionRepository
          .findByNameGlobal(options.name);
        judged = found ? "existing" : "created";
        return found ? accessTarget(found.definition.tags) : creationTarget();
      });
      if (refused) return refused;
      const resolved = await this.#resolveByType(
        options,
        async (existing) =>
          judged === (existing ? "existing" : "created")
            ? null
            : await this.#refusedStep(() =>
              existing ? accessTarget(existing.tags) : creationTarget()
            ),
        targets,
      );
      if (!isResolveSuccess(resolved)) return resolved as RunModelResult;
      definition = resolved.definition;
      modelDef = resolved.modelDef;
    } else {
      methodName = options.method;
      const resolved = await this.#resolveByDefinition(options, targets);
      if (!isResolveSuccess(resolved)) return resolved as RunModelResult;
      definition = resolved.definition;
      modelDef = resolved.modelDef;
      const target = resolved.definition;
      const refused = await this.#refusedStep(() => ({
        kind: "behavior",
        name: target.name,
        modelType: resolved.modelDef.type.normalized,
        tags: target.tags,
        methodName: options.method,
        typeExecution: false,
      }));
      if (refused) return refused;
    }

    const targetType = modelDef.type.normalized;
    const key = ancestorKey(targetType, methodName);
    if (tracking.ancestors.has(key)) {
      return {
        ok: false,
        error: {
          message:
            `Cycle detected: ${callerContext.modelType.normalized}::${callerContext.methodName} → ` +
            `${targetType}::${methodName} is already in the ancestor chain.`,
        },
      };
    }

    callerContext.onEvent?.({
      type: "nested_model_invocation",
      targetModelType: targetType,
      targetMethod: methodName,
      callerModelType: callerContext.modelType.normalized,
      callerMethod: callerContext.methodName,
    });

    const childAncestors = new Set(tracking.ancestors);
    childAncestors.add(
      ancestorKey(callerContext.modelType.normalized, callerContext.methodName),
    );

    const childTracking: InvocationTracking = {
      depth: tracking.depth + 1,
      ancestors: childAncestors,
      breadthCounter: tracking.breadthCounter,
      ...(targets ? { targets } : {}),
    };

    let routedGlobalArgs: Record<string, unknown> = {};
    let routedMethodArgs: Record<string, unknown> = {};
    if (options.arguments && Object.keys(options.arguments).length > 0) {
      const routed = routeArguments(options.arguments, methodName, modelDef);
      if (!isRoutedArgs(routed)) return routed;
      const refused = refuseEvaluableGlobalArgs(
        definition.name,
        routed.globalArgs,
      );
      if (refused) return refused;
      // a definition's settings are its author's, not the asker's
      if (
        currentConfinement() !== undefined &&
        Object.keys(routed.globalArgs).length > 0
      ) {
        return {
          ok: false,
          error: {
            message:
              `asCaller.runModel cannot change the settings of '${definition.name}': ${
                Object.keys(routed.globalArgs).join(", ")
              }`,
          },
        };
      }
      routedGlobalArgs = routed.globalArgs;
      routedMethodArgs = routed.methodArgs;
    }

    let secretsOf: DefinitionSecrets;
    try {
      secretsOf = await definitionSecrets(
        modelDef,
        definition,
        Object.keys(routedGlobalArgs).length > 0
          ? {
            altered: {
              reason: "this call changes its settings",
              remedy: "Leave out the arguments that are its settings.",
            },
          }
          : {},
      );
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return { ok: false, error: { message: error.message } };
    }

    const redactor = callerContext.redactor ?? this.#deps.commonDeps.redactor;
    let childDefinition: Definition;
    let secretBag: VaultSecretBag;
    let sensitiveValues: RunSensitiveValues;
    let argumentProvenance: ProvenanceMap;
    try {
      const resolved = await this.#resolveExpressions(
        definition,
        modelDef,
        methodName,
        routedGlobalArgs,
        routedMethodArgs,
        redactor,
        // the nested run gets its own registry inheriting only the
        // typed-secrets option, so every reference is checked anew and no
        // caller sentinel is shared
        callerContext.vaultSecrets?.registry.independent(),
        secretsOf,
      );
      childDefinition = resolved.definition;
      secretBag = resolved.secretBag;
      sensitiveValues = resolved.sensitiveValues;
      argumentProvenance = resolved.argumentProvenance;
    } catch (error) {
      return {
        ok: false,
        error: {
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error &&
              !(error instanceof UnresolvedExpressionError)
            ? error.stack
            : undefined,
        },
      };
    }

    // a scope that already holds the target (a self-call, or a call back into
    // an ancestor's behavior) runs under that lock; taking it again would wait
    // on ourselves
    const marker = this.#deps.lockHolderMarker ?? processLockHolderMarker;
    const target = { modelType: targetType, modelId: childDefinition.id };
    let lock: NestedRunLockResult | undefined;
    if (
      this.#deps.nestedRunLock !== undefined &&
      !marker.holdsModel(target.modelType, target.modelId)
    ) {
      try {
        lock = await this.#deps.nestedRunLock(
          target.modelType,
          target.modelId,
          { methodName, behaviorName: childDefinition.name },
          callerContext.signal,
        );
      } catch (error) {
        return failureOf(error);
      }
    }
    const signal = lock?.leaseLost === undefined
      ? callerContext.signal
      : AbortSignal.any([callerContext.signal, lock.leaseLost]);

    const inheritedTagOverrides = nestedTagOverrides(
      callerContext.tagOverrides,
    );

    // built inside the run so nothing can throw between the lock and its flush
    const run = async () => {
      const childContext = buildMethodContext(
        // buildMethodContext takes the redactor only from the common deps.
        { ...this.#deps.commonDeps, redactor },
        {
          signal,
          repoDir: this.#deps.repoDir,
          modelType: modelDef.type,
          modelId: childDefinition.id,
          globalArgs: childDefinition.globalArguments,
          definition: {
            id: childDefinition.id,
            name: childDefinition.name,
            version: childDefinition.version,
            tags: childDefinition.tags ?? {},
          },
          methodName,
          logger: getLogger([
            "swamp",
            "model",
            "run",
            childDefinition.name,
            methodName,
          ]),
          extensionFilesRoot: modelDef.extensionFilesRoot,
          // The nested run's own vault values; the caller's bag is never passed.
          vaultSecrets: secretBag,
          runtimeTags: callerContext.runtimeTags,
          ...(callerContext.wokenChain !== undefined
            ? { wokenChain: callerContext.wokenChain }
            : {}),
          initiatedBy: callerContext.initiatedBy,
          tagOverrides: inheritedTagOverrides,
          calledBy: Object.freeze({
            kind: "behavior" as const,
            modelType: callerContext.modelType.normalized,
            modelName: callerContext.definition.name,
            method: callerContext.methodName,
          }),
        },
      );
      childContext._invocationTracking = childTracking;
      const outer = callerContext._onVaultValueStored ?? callerContext.onEvent;
      if (outer) {
        const modelName = childDefinition.name;
        childContext._onVaultValueStored = (event) =>
          outer(
            event.modelName !== undefined ? event : {
              ...event,
              modelName,
              message: `${modelName}: ${event.message}`,
            },
          );
      }

      const callerModelDef = modelRegistry.get(callerContext.modelType);
      childContext._invocationProvenance = {
        triggeredBy: "model",
        parentOutputId: callerContext._currentOutputId,
        callerExtension: callerModelDef?.extensionName,
        initiatedBy: inheritedTagOverrides?.initiatedBy,
        workflowId: inheritedTagOverrides?.workflowId,
        workflowRunId: inheritedTagOverrides?.workflowRunId,
        stepName: inheritedTagOverrides?.step,
      };

      const row = this.#trackNestedRun(childContext, {
        modelType: modelDef.type.normalized,
        definitionId: childDefinition.id,
        methodName,
        initiatedBy: inheritedTagOverrides?.initiatedBy,
      });
      let result: Awaited<
        ReturnType<MethodExecutionService["executeWorkflow"]>
      >;
      try {
        result = await this.#deps.executionService.executeWorkflow(
          childDefinition,
          modelDef,
          methodName,
          childContext,
          {
            secretLoader: this.#deps.evaluationService.secretLoader(redactor)
              .scopedTo(secretsOf),
            unreadReferences: sensitiveValues,
            argumentProvenance,
          },
        );
      } catch (error) {
        if (signal.aborted) {
          row.complete("cancelled", cancelCause(signal));
        } else {
          row.complete("failed");
        }
        throw error;
      }
      row.complete("completed");
      return result;
    };
    if (lock === undefined) {
      try {
        const result = await run();
        return { ok: true, resources: result.dataHandles ?? [] };
      } catch (error) {
        return failureOf(error);
      }
    }

    let handles: DataHandle[];
    let outcome: RunModelResult;
    try {
      const result = await marker.runHolding(
        lock.lentLocks ?? lock.heldLockIds ?? [],
        run,
        [target],
      );
      handles = result.dataHandles ?? [];
      outcome = { ok: true, resources: handles };
    } catch (error) {
      handles = recoveredDataHandles(error);
      outcome = failureOf(error);
    }
    try {
      await lock.flush(
        writtenVersionsOf(handles, target.modelType, target.modelId),
      );
    } catch (error) {
      if (outcome.ok) return failureOf(error);
      // the method's own failure is what the caller must see
      logger.error("Publishing a failed nested run's data failed: {message}", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return outcome;
  }

  #trackNestedRun(
    childContext: MethodContext,
    run: {
      modelType: string;
      definitionId: string;
      methodName: string;
      initiatedBy?: string;
    },
  ): {
    complete(
      status: "completed" | "failed" | "cancelled",
      reason?: string,
    ): void;
  } {
    const tracker = this.#deps.runTracker;
    let rowId: string | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    if (tracker !== undefined) {
      childContext._registerNestedRun = (outputId) => {
        tracker.register(ActiveRun.createModelMethodRun({
          triggeredBy: "model",
          ...run,
          id: outputId,
          pid: Deno.pid,
          hostname: hostname(),
          instanceId: this.#deps.instanceId,
        }));
        rowId = outputId;
        heartbeat = setInterval(() => {
          try {
            tracker.heartbeat(outputId);
          } catch {
            // a missed heartbeat is not fatal
          }
        }, 30_000);
      };
    }
    return {
      complete(status, reason) {
        clearInterval(heartbeat);
        if (tracker === undefined || rowId === undefined) return;
        // the run's own outcome stands; a row left running is settled once its process is gone
        try {
          tracker.complete(rowId, status, reason);
        } catch (error) {
          logger.warn("Could not complete nested run {runId}: {error}", {
            runId: rowId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    };
  }

  /**
   * evaluates the definition in memory, in the caller's vault scope, persisting
   * nothing. Expressions are collected before any caller value is set, so
   * runModel arguments apply literally.
   */
  async #resolveExpressions(
    definition: Definition,
    modelDef: ModelDefinition,
    methodName: string,
    routedGlobalArgs: Record<string, unknown>,
    routedMethodArgs: Record<string, unknown>,
    redactor: MethodContext["redactor"],
    registry: SecretBagRegistry | undefined,
    secretsOf: DefinitionSecrets,
  ): Promise<{
    definition: Definition;
    secretBag: VaultSecretBag;
    sensitiveValues: RunSensitiveValues;
    argumentProvenance: ProvenanceMap;
  }> {
    const evaluationService = this.#deps.evaluationService;
    const authoredExpressions = collectAuthoredExpressions(definition.toData());
    const sensitiveValues = new RunSensitiveValues(redactor, registry);
    const inputs = definition.inputs
      ? new InputValidationService().applyDefaults({}, definition.inputs)
      : {};

    let evaluatedDefinition = Definition.fromData(definition.toData());
    const templatedGlobalArgs: Record<string, unknown> = {};
    // caller values are data: a template-free one set here is spliced by the
    // definition pass like any data, so it can never complete an expression
    // that reads as authored
    let definitionMap = ProvenanceMap.authored();
    for (const [key, value] of Object.entries(routedGlobalArgs)) {
      if (extractExpressions(value).length === 0) {
        evaluatedDefinition.setGlobalArgument(key, value);
        definitionMap = definitionMap.withWholeData(
          keyPath("globalArguments", key),
        );
      } else {
        templatedGlobalArgs[key] = value;
      }
    }

    let executedDefinition = evaluatedDefinition;
    const stepSecretBag = new VaultSecretBag(sensitiveValues.sentinels);
    let failedExpressions: ReadonlyMap<string, Error> = new Map();
    // Where data sits in each copy, carried into the runtime pass so data
    // the definition pass spliced is never resolved there.
    let rawProvenance = definitionMap;
    let executedProvenance = definitionMap;
    if (evaluationService.hasDefinitionExpressions(evaluatedDefinition)) {
      const evalResult = await evaluationService.evaluateDefinition(
        evaluatedDefinition,
        modelDef.type,
        sensitiveValues,
        inputs,
        undefined,
        stepSecretBag,
        { definition: { raw: definitionMap, sanitized: definitionMap } },
      );
      evaluatedDefinition = evalResult.definition;
      executedDefinition = evalResult.sanitizedDefinition ??
        evalResult.definition;
      failedExpressions = evalResult.failedExpressions ?? failedExpressions;
      rawProvenance = evalResult.provenance ?? definitionMap;
      executedProvenance = evalResult.sanitizedProvenance ?? rawProvenance;
    }

    const runtimeContext = await evaluationService.buildRuntimeContext(
      executedDefinition,
      sensitiveValues,
      inputs,
    );
    attachBindingProvenance(runtimeContext, {
      self: ProvenanceMap.authored().graft(
        "globalArguments",
        rawProvenance.subtree("globalArguments"),
      ),
    });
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
          provenance: executedProvenance,
          methodName,
        },
      );
    const resolvedDefinition = runtimeResult.definition;
    // Definition tags reach data artifacts and the catalog as they are, so a
    // sensitive value in one becomes its placeholder.
    for (const [key, value] of Object.entries(resolvedDefinition.tags)) {
      const placeholder = sensitiveValues.withPlaceholders(value);
      if (placeholder !== value) resolvedDefinition.setTag(key, placeholder);
    }

    for (const [key, value] of Object.entries(templatedGlobalArgs)) {
      resolvedDefinition.setGlobalArgument(key, value);
    }
    // an argument the calling behavior's code routes in is that code's own
    // trusted text, so it reads as authored where it replaces what the passes
    // evaluated; routed globals hold no runtime splice
    let argumentProvenance = Object.keys(routedGlobalArgs).reduce(
      (map, key) =>
        map.graft(keyPath("globalArguments", key), ProvenanceMap.authored()),
      runtimeResult.provenance,
    );
    for (const [key, value] of Object.entries(routedMethodArgs)) {
      evaluatedDefinition.setMethodArgument(methodName, key, value);
      resolvedDefinition.setMethodArgument(methodName, key, value);
      argumentProvenance = argumentProvenance.graft(
        methodArgumentPath(methodName, key),
        ProvenanceMap.authored(),
      );
    }
    // Checked after the caller's arguments are applied, so one that replaces
    // a failed expression wins, as an --input does on the CLI.
    assertMethodArgumentsEvaluated(
      methodName,
      evaluatedDefinition.getMethodArguments(methodName),
      failedExpressions,
    );

    if (redactor) {
      const schemas = [
        [modelDef.globalArguments, resolvedDefinition.globalArguments],
        [
          ownMethod(modelDef, methodName)?.arguments,
          resolvedDefinition.getMethodArguments(methodName),
        ],
      ] as const;
      for (const [schema, values] of schemas) {
        if (!schema) continue;
        for (const secret of extractSensitiveFieldValues(schema, values)) {
          redactor.addSecret(secret);
        }
      }
    }

    return {
      definition: resolvedDefinition,
      secretBag: runtimeResult.secretBag,
      sensitiveValues,
      argumentProvenance,
    };
  }

  async #resolveByDefinition(
    options: RunModelByDefinition,
    targets?: RunTargetPolicy,
  ): Promise<ResolveResult> {
    const lookup = await findDefinitionByIdOrName(
      this.#deps.commonDeps.definitionRepository,
      options.definition,
    );
    // a hidden target reads as missing
    if (!lookup || targets?.refusal(lookup.type.normalized) === "hidden") {
      return {
        ok: false,
        error: {
          message: `Definition "${options.definition}" not found.`,
        },
      };
    }

    const outOfReach = targetTypeRefusal(targets, lookup.type.normalized);
    if (outOfReach) return outOfReach;

    const modelDef = await resolveModelType(
      lookup.type,
      targets ? null : getAutoResolver(),
    );
    if (!modelDef) {
      return wordedFailure((w) =>
        `${w.Noun} type "${lookup.type}" not found for definition "${options.definition}".` +
        notInstalledHint(lookup.type.normalized)
      );
    }

    if (!ownMethod(modelDef, options.method)) {
      return wordedFailure((w) =>
        `Method "${options.method}" not found on ${w.noun} type "${modelDef.type.normalized}".`
      );
    }

    return { ok: true, definition: lookup.definition, modelDef };
  }

  async #resolveByType(
    options: RunModelByType,
    recheck: (
      existing: Definition | undefined,
    ) => Promise<RunModelResult | null>,
    targets?: RunTargetPolicy,
    mayCreate = false,
    attempt = 1,
  ): Promise<ResolveResult> {
    const modelDef = await resolveModelType(
      options.modelType,
      targets ? null : getAutoResolver(),
    );
    if (!modelDef) {
      return wordedFailure((w) =>
        `${w.Noun} type "${options.modelType}" not found.` +
        notInstalledHint(options.modelType)
      );
    }

    if (!ownMethod(modelDef, options.method)) {
      return wordedFailure((w) =>
        `Method "${options.method}" not found on ${w.noun} type "${options.modelType}".`
      );
    }

    const definitionRepo = this.#deps.commonDeps.definitionRepository;
    const existing = await definitionRepo.findByNameGlobal(options.name);
    if (!existing && !mayCreate && definitionRepo.withCreateLock) {
      try {
        return await definitionRepo.withCreateLock(
          options.name,
          () => this.#resolveByType(options, recheck, targets, true),
        );
      } catch (error) {
        return failureOf(error);
      }
    }
    let definition: Definition;

    if (existing) {
      if (existing.type.normalized !== modelDef.type.normalized) {
        if (targets?.refusal(existing.type.normalized) === "hidden") {
          return wordedFailure((w) =>
            `The name "${options.name}" is not available for a ${w.noun} of type "${modelDef.type.normalized}".`
          );
        }
        return {
          ok: false,
          error: {
            message:
              `Definition "${options.name}" exists but has type "${existing.type.normalized}", ` +
              `not "${modelDef.type.normalized}".`,
          },
        };
      }
      definition = existing.definition;
      const refused = await recheck(definition);
      if (refused) return refused;
      const unheld = unheldCreationTags(
        options.definitionTags,
        definition.tags,
      );
      if (unheld.length > 0) {
        logger.warn("{message}", {
          message: unheldCreationTagsText(definition.name, unheld).text,
        });
      }
    } else {
      let globalArgs: Record<string, unknown> = {};
      if (options.arguments && Object.keys(options.arguments).length > 0) {
        const routed = routeArguments(
          options.arguments,
          options.method,
          modelDef,
        );
        if (!isRoutedArgs(routed)) return routed;
        const refused = refuseEvaluableGlobalArgs(
          options.name,
          routed.globalArgs,
          sensitiveGlobalArgPaths(modelDef.globalArguments, routed.globalArgs),
        );
        if (refused) return refused;
        // The definition is read back as authored source on every later
        // load, so each occurrence is stored as a literal() call that
        // evaluates to the text and nothing inside it.
        globalArgs = rewriteExpressions(
          routed.globalArgs,
          (e) => literalOccurrence(e.raw),
        ) as Record<string, unknown>;
      }
      const uncreated = await recheck(undefined);
      if (uncreated) return uncreated;
      try {
        refuseSaveInRun(modelDef, options.name);
      } catch (error) {
        return failureOf(error);
      }
      definition = Definition.create({
        name: options.name,
        type: modelDef.type.normalized,
        typeVersion: modelDef.version,
        tags: options.definitionTags && { ...options.definitionTags },
        globalArguments: globalArgs,
      });
      try {
        await (definitionRepo.saveCreated
          ? definitionRepo.saveCreated(modelDef.type, definition)
          : definitionRepo.save(modelDef.type, definition));
      } catch (error) {
        if (!(error instanceof DefinitionNameTakenError)) throw error;
        if (attempt === MAX_CREATE_ATTEMPTS) return failureOf(error);
        return await this.#resolveByType(
          options,
          recheck,
          targets,
          true,
          attempt + 1,
        );
      }
      logger
        .info`Auto-created definition ${options.name} for type ${options.modelType}`;
    }

    return { ok: true, definition, modelDef };
  }

  async #refusedStep(
    target: () => StepAccessTarget | Promise<StepAccessTarget>,
  ): Promise<RunModelResult | null> {
    try {
      await checkStepAccess(target);
      return null;
    } catch (error) {
      // a target that cannot be built refuses as a failed lookup would
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: { message } };
    }
  }
}

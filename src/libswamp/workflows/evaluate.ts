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

import { UserError } from "../../domain/errors.ts";
import type { JobData } from "../../domain/workflows/job.ts";
import {
  Workflow,
  type WorkflowData,
} from "../../domain/workflows/workflow.ts";
import type { WorkflowId } from "../../domain/workflows/workflow_id.ts";
import {
  findWorkflowById,
  findWorkflowByIdOrName,
} from "../../domain/workflows/workflow_lookup.ts";
import {
  containsExpression,
  extractExpressions,
  isAssertExprPath,
  isAssertMessagePath,
  isGuardPath,
  isTaskGlobalArgsPath,
  isTaskInputsPath,
  replaceExpressionsTracked,
  type SpliceOrigin,
} from "../../domain/expressions/expression_parser.ts";
import { maskLiteralCalls } from "../../domain/expressions/cel_string_lexer.ts";
import { scanExpressions } from "../../domain/expressions/expression_scanner.ts";
import {
  containsClockExpression,
  containsRuntimeExpression,
  partitionAuthoredAt,
} from "../../domain/expressions/expression_evaluation_service.ts";
import {
  collectWorkflowAuthoredExpressions,
  createTaskTargetDeferral,
} from "../../domain/workflows/expression_evaluators.ts";
import { resolveAvailableExpressionsTracked } from "../../domain/expressions/available_expression_resolver.ts";
import {
  keySegment,
  ProvenanceMap,
} from "../../domain/expressions/provenance_map.ts";
import {
  attachBindingProvenance,
  bindingProvenanceOf,
  spliceOrigin,
} from "../../domain/expressions/splice_origin.ts";
import {
  attachInputsProvenance,
  workflowInputsProvenance,
} from "../../domain/workflows/input_provenance.ts";
import {
  hasStepOutputDependency,
  hasStepsNamespaceReference,
  requiresModelNamespace,
} from "../../domain/expressions/dependency_extractor.ts";
import type { ExpressionContext } from "../../domain/expressions/model_resolver.ts";
import {
  ExpressionEvaluationService,
  type PassEvaluator,
  type PassEvaluatorOptions,
} from "../../domain/expressions/expression_evaluation_service.ts";
import type {
  HydrateFileHook,
  UnreadableContentLookup,
} from "../../domain/datastore/datastore_sync_service.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import { YamlEvaluatedWorkflowRepository } from "../../infrastructure/persistence/yaml_evaluated_workflow_repository.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import {
  createCatalogStore,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import { DataQueryService } from "../../domain/data/data_query_service.ts";
import type { ForeignContentFetcher } from "../../domain/data/repositories.ts";
import {
  RunSensitiveValues,
  type WrittenReference,
} from "../../domain/secrets/mod.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import {
  forEachNameWithoutSecrets,
  persistEvaluatedWorkflow,
  recordableEvaluatedInputs,
  type RecordedEvaluationInputs,
} from "../../domain/workflows/persisted_workflow.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { LibSwampContext } from "../context.ts";
import { withUnitOfWork } from "../unit_of_work.ts";
import { notFound, type SwampError } from "../errors.ts";
import {
  coerceInputTypes,
  InputValidationService,
} from "../../domain/inputs/mod.ts";

export interface WorkflowEvaluateItemData {
  id: string;
  name: string;
  hadExpressions: boolean;
  forEachExpanded?: boolean;
  outputPath?: string;
  saved?: false;
  jobs?: JobData[];
}

export interface WorkflowEvaluateAllData {
  items: WorkflowEvaluateItemData[];
  total: number;
  evaluated: number;
}

export type WorkflowEvaluateEvent =
  | { kind: "evaluating" }
  | {
    kind: "completed";
    data: WorkflowEvaluateItemData | WorkflowEvaluateAllData;
  }
  | { kind: "error"; error: SwampError };

export interface WorkflowEvaluateInput {
  workflowIdOrName?: string;
  inputs: Record<string, unknown>;
  /** looks up by id only, so evaluate acts on the workflow the caller authorized */
  byId?: boolean;
  /**
   * With `byId`, the name the caller authorized: ids are not guaranteed
   * unique, so only a workflow with this name and the id is accepted.
   */
  expectedName?: string;
  /**
   * Without a workflow, evaluates and reports only the workflows this
   * accepts. Each workflow evaluates on its own, so the others are skipped.
   */
  include?: (
    workflow: { name: string; tags: Record<string, string> },
  ) => boolean;
  /**
   * saves only the evaluated workflows this accepts; the others are returned
   * unsaved with no output path. A later --last-evaluated run replays what is
   * saved, so serve saves only what the caller may run
   */
  persist?: (
    workflow: { name: string; tags: Record<string, string> },
  ) => boolean;
}

export function isWorkflowEvaluateAllData(
  data: WorkflowEvaluateItemData | WorkflowEvaluateAllData,
): data is WorkflowEvaluateAllData {
  return "items" in data;
}

export interface WorkflowEvaluateDeps {
  findWorkflowById: (id: WorkflowId) => Promise<Workflow | null>;
  findWorkflowByName: (name: string) => Promise<Workflow | null>;
  findAllWorkflows: () => Promise<Workflow[]>;
  /**
   * Builds the evaluation context. Loading every model definition is only
   * needed when the workflow reads the model or file namespaces.
   */
  buildExpressionContext: (
    needsModelNamespace: boolean,
    sensitiveValues: RunSensitiveValues,
  ) => Promise<ExpressionContext>;
  /**
   * the evaluator for the evaluation's passes, from the seam the run paths use,
   * bound to a registry so a data read returns a reference and a Secret leaves
   * as a sentinel, with no load
   */
  passEvaluatorFor: (
    sensitiveValues: RunSensitiveValues,
    options: PassEvaluatorOptions,
  ) => PassEvaluator | Promise<PassEvaluator>;
  saveEvaluatedWorkflow: (
    workflow: Workflow,
    provenance: ProvenanceMap,
    authoredExpressions: ReadonlySet<string>,
    writtenReferences?: readonly WrittenReference[],
    recorded?: RecordedEvaluationInputs,
    persistedProvenance?: ProvenanceMap,
  ) => Promise<void>;
  getEvaluatedPath: (id: WorkflowId) => string;
}

export function createWorkflowEvaluateDeps(
  repoDir: string,
  workflowRepo: WorkflowRepository,
  datastoreResolver?: DatastorePathResolver,
  injectedDefinitionRepo?: YamlDefinitionRepository,
  /**
   * the repository context's hook, so expressions reading lazily hydrated
   * content download it instead of evaluating against an empty cache entry that
   * would be saved into the evaluated workflow
   */
  hydrateFile?: HydrateFileHook,
  /**
   * the repository context's foreign content fetcher, so expressions that read
   * another namespace's data see its attributes
   */
  fetchForeignContent?: ForeignContentFetcher,
  /**
   * the repository context's lookup, so an expression reading a record the v3
   * read model could not materialise fails loudly
   */
  unreadableContent?: UnreadableContentLookup,
): WorkflowEvaluateDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const definitionRepo = injectedDefinitionRepo ??
    new YamlDefinitionRepository(repoDir);
  const catalogStore = createCatalogStore(repoDir, datastoreResolver);
  const dataRepo = new FileSystemUnifiedDataRepository(
    repoDir,
    dsPath(SWAMP_SUBDIRS.data),
    catalogStore,
    undefined,
    hydrateFile,
    namespaceFromResolver(datastoreResolver),
    undefined,
    undefined,
    fetchForeignContent,
    unreadableContent,
  );
  const dataQueryService = new DataQueryService(catalogStore, dataRepo);
  const evaluatedWorkflowRepo = new YamlEvaluatedWorkflowRepository(
    repoDir,
    dsPath(SWAMP_SUBDIRS.workflowsEvaluated),
  );
  // One service, so one resolver answers both the evaluation context and
  // the typed pass's vault check scope.
  const evaluationService = new ExpressionEvaluationService(
    definitionRepo,
    repoDir,
    { dataRepo, dataQueryService },
  );

  return {
    findWorkflowById: (id) => workflowRepo.findById(id),
    findWorkflowByName: (name) => workflowRepo.findByName(name),
    findAllWorkflows: () => workflowRepo.findAll(),
    buildExpressionContext: (needsModelNamespace, sensitiveValues) =>
      evaluationService.buildEvaluationContext(
        needsModelNamespace,
        sensitiveValues,
      ),
    passEvaluatorFor: (sensitiveValues, options) =>
      evaluationService.passEvaluatorFor(sensitiveValues, options),
    saveEvaluatedWorkflow: (
      workflow,
      provenance,
      authoredExpressions,
      writtenReferences,
      recorded,
      persistedProvenance,
    ) =>
      evaluatedWorkflowRepo.save(
        workflow,
        provenance,
        authoredExpressions,
        undefined,
        writtenReferences,
        recorded,
        persistedProvenance,
      ),
    getEvaluatedPath: (id) => evaluatedWorkflowRepo.getPath(id),
  };
}

/**
 * runtime expressions (vault, env, clock) and self.* are left raw; a forEach
 * expands here unless its forEach.in reads the clock
 */
async function evaluateWorkflowInternal(
  ctx: LibSwampContext,
  deps: WorkflowEvaluateDeps,
  workflow: Workflow,
  inputs: Record<string, unknown>,
  save = true,
): Promise<WorkflowEvaluateItemData> {
  workflow = workflow.withoutGuidance();
  const workflowData = workflow.toData();
  const expressions = extractExpressions(workflowData, "", isAssertExprPath);
  // Persisted with the cache so `workflow run --last-evaluated` can vouch
  // for the source's expressions even after the source has been edited.
  const authoredExpressions = collectWorkflowAuthoredExpressions(workflow);

  // coerces CLI inputs and applies schema defaults as run.ts does, so the cache
  // records what a fresh run records; before the early return, since a workflow
  // with no expressions still records its defaults
  const coercedInputs = workflow.inputs
    ? new InputValidationService().applyDefaults(
      coerceInputTypes(inputs, workflow.inputs),
      workflow.inputs,
    )
    : coerceInputTypes(inputs, workflow.inputs);

  if (workflow.inputs) {
    const validationService = new InputValidationService();
    const validation = validationService.validate(
      validationService.defaultsForCheck(
        coerceInputTypes(inputs, workflow.inputs),
        workflow.inputs,
        containsExpression,
      ),
      workflow.inputs,
    );
    if (!validation.valid) {
      throw new UserError(
        `Input validation failed for workflow "${workflow.name}":\n` +
          validation.errors.map((error) => `  ${error.message}`).join("\n"),
        "input_validation_failed",
      );
    }
  }

  const inputsProvenance = workflowInputsProvenance(coercedInputs, workflow);
  if (expressions.length === 0 && Object.keys(inputs).length === 0) {
    // No expressions and no inputs - still saved for consistency, unless
    // the caller may not run it
    if (!save) {
      return {
        id: workflow.id,
        name: workflow.name,
        hadExpressions: false,
        saved: false,
      };
    }
    await deps.saveEvaluatedWorkflow(
      workflow,
      ProvenanceMap.authored(),
      authoredExpressions,
      undefined,
      { inputs: coercedInputs, provenance: inputsProvenance },
    );
    return {
      id: workflow.id,
      name: workflow.name,
      hadExpressions: false,
      outputPath: deps.getEvaluatedPath(workflow.id),
    };
  }

  const sensitiveValues = new RunSensitiveValues();
  const context = await deps.buildExpressionContext(
    requiresModelNamespace(workflowData),
    sensitiveValues,
  );
  // The pass every expression of this evaluation runs through: with a typed
  // registry, sentinels for every secret it reads and no load.
  const pass = await deps.passEvaluatorFor(sensitiveValues, {
    location: workflow.name,
  });
  context.inputs = coercedInputs;
  attachInputsProvenance(
    context,
    inputsProvenance,
  );

  const forEachInExpressions = new Set<string>();
  for (const job of workflow.jobs) {
    for (const step of job.steps) {
      if (step.forEach && containsExpression(step.forEach.in)) {
        forEachInExpressions.add(step.forEach.in);
      }
    }
  }

  // Deferred by path as on the run path, and recorded so substitution below
  // cannot write the same text's value, evaluated elsewhere, into it.
  const isDeferredTaskTarget = createTaskTargetDeferral(workflow);
  const deferredPaths = new Set<string>();

  const evaluatedValues = new Map<string, unknown>();
  const origins = new Map<string, SpliceOrigin>();
  for (const expr of expressions) {
    if (containsRuntimeExpression(expr.celExpression)) {
      continue;
    }
    if (maskLiteralCalls(expr.celExpression).match(/\bself\??\./)) {
      continue;
    }
    if (hasStepsNamespaceReference(expr.celExpression)) {
      continue;
    }
    if (forEachInExpressions.has(expr.raw)) {
      continue;
    }
    if (isGuardPath(expr.path)) {
      deferredPaths.add(expr.path);
      continue;
    }
    // Skip task.inputs/globalArgs/message expressions that depend on step outputs (resource, file, execution, data, file.contents).
    // These are evaluated at step execution time when upstream step outputs are available.
    if (
      (isTaskInputsPath(expr.path) || isTaskGlobalArgsPath(expr.path) ||
        isAssertMessagePath(expr.path)) &&
      hasStepOutputDependency(expr.celExpression)
    ) {
      deferredPaths.add(expr.path);
      continue;
    }
    if (isDeferredTaskTarget(expr)) {
      deferredPaths.add(expr.path);
      continue;
    }

    try {
      // a synchronous evaluation: make what it reads local first
      await pass.prepare(expr.raw, context);
      const value = pass.evaluate(expr.celExpression, context);
      evaluatedValues.set(expr.raw, value);
      origins.set(expr.raw, spliceOrigin(expr.celExpression, context, value));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.warn(
        `Warning: Could not evaluate expression "${expr.raw}": ${message}`,
      );
    }
  }

  const evaluated = replaceExpressionsTracked(
    workflowData,
    evaluatedValues,
    ProvenanceMap.authored(),
    (raw) => origins.get(raw) ?? { map: ProvenanceMap.data() },
    (path) => isAssertExprPath(path) || deferredPaths.has(path),
  );
  const evaluatedData = evaluated.data;
  let expandedProvenance = evaluated.provenance;

  const evaluatedWorkflow = Workflow.fromData(evaluatedData as WorkflowData);

  const expandedWorkflowData = evaluatedWorkflow.toData();
  for (const [jobIndex, jobData] of expandedWorkflowData.jobs.entries()) {
    const expandedSteps: typeof jobData.steps = [];
    const expandedStepMaps: ProvenanceMap[] = [];

    for (const [stepIndex, stepData] of jobData.steps.entries()) {
      const stepMap = evaluated.provenance.subtree(
        `jobs[${jobIndex}].steps[${stepIndex}]`,
      );
      if (!stepData.forEach) {
        expandedSteps.push(stepData);
        expandedStepMaps.push(stepMap);
        continue;
      }

      const inSpan = scanExpressions(stepData.forEach.in)[0];
      // expanded here, a clock read's items would be replayed from the cache
      if (!inSpan || containsClockExpression(inSpan.inner)) {
        expandedSteps.push(stepData);
        expandedStepMaps.push(stepMap);
        continue;
      }

      // async so data.* helpers returning Promises resolve before iterating;
      // gated by position as on the run path, since forEach.in may hold data
      // spliced by the evaluation above
      const allowedIn = partitionAuthoredAt(
        extractExpressions(stepData.forEach.in),
        authoredExpressions,
        stepMap.subtree("forEach.in"),
      );
      if (allowedIn.length !== 1 || allowedIn[0].start !== inSpan.start) {
        throw new UserError("forEach.in must be an authored expression");
      }
      const items = await pass.evaluateAsync(inSpan.inner, context);
      const itemsProvenance = spliceOrigin(inSpan.inner, context, items).map;
      const itemName = stepData.forEach.item;
      const nameHasExpression = containsExpression(stepData.name);
      // each item's step is resolved synchronously against a context sharing
      // this one's model map and data namespace, so what they read is made
      // local once, here
      await pass.prepare(
        {
          name: stepData.name,
          task: stepData.task,
          target: stepData.target,
          labels: stepData.labels,
          platform: stepData.platform,
        },
        context,
      );

      const buildExpandedStep = (
        stepContext: Record<string, unknown>,
        fallbackSuffix: string,
        index: number,
        itemProvenance: ProvenanceMap,
      ) => {
        attachBindingProvenance(stepContext, {
          self: (bindingProvenanceOf(context).self ?? ProvenanceMap.authored())
            .graft(keySegment(itemName), itemProvenance),
        });
        const fields = ["name", "task", "target", "labels", "platform"];
        let fieldsMap = ProvenanceMap.authored();
        for (const field of fields) {
          fieldsMap = fieldsMap.graft(field, stepMap.subtree(field));
        }
        const tracked = resolveAvailableExpressionsTracked(
          {
            name: stepData.name,
            task: stepData.task,
            target: stepData.target,
            labels: stepData.labels,
            platform: stepData.platform,
          },
          fieldsMap,
          stepContext,
          (expression, evaluationContext) =>
            pass.evaluate(expression, evaluationContext),
          authoredExpressions,
          isAssertExprPath,
        );
        let expandedMap = stepMap;
        for (const field of fields) {
          expandedMap = expandedMap.graft(
            field,
            tracked.provenance.subtree(field),
          );
        }
        expandedStepMaps.push(expandedMap);
        const resolved = tracked.data as {
          name: string;
          task: typeof stepData.task;
          target: typeof stepData.target;
          labels: typeof stepData.labels;
          platform: typeof stepData.platform;
        };

        let expandedName: string;
        if (nameHasExpression) {
          expandedName = resolved.name;
          // If any expression in the name could not be resolved, the raw name
          // would repeat across iterations — append a suffix to keep names
          // unique (matches ForEachExpansionService.resolveForEachStepName).
          if (containsExpression(expandedName)) {
            expandedName = `${expandedName}-${fallbackSuffix}`;
          }
        } else {
          expandedName = `${stepData.name}-${fallbackSuffix}`;
        }

        return {
          ...stepData,
          // matches ForEachExpansionService: a control character in an item
          // value is escaped, never a schema failure
          name: escapeControlCharacters(
            forEachNameWithoutSecrets(expandedName, index, sensitiveValues),
          ),
          task: resolved.task,
          target: resolved.target,
          labels: resolved.labels,
          platform: resolved.platform,
          forEach: undefined,
        };
      };

      if (Array.isArray(items)) {
        for (const [index, item] of items.entries()) {
          const stepContext = {
            ...context,
            self: { ...context.self, _index: index, [itemName]: item },
          };
          // The run path's fallback-suffix policy
          // (ForEachExpansionService): the index for an object item, which
          // a typed read returns without a prototype, and for the
          // evaluation-failure path; the raw value for a primitive.
          const fallbackSuffix = nameHasExpression
            ? String(index)
            : (item !== null && typeof item === "object")
            ? String(index)
            : String(item);
          expandedSteps.push(
            buildExpandedStep(
              stepContext,
              fallbackSuffix,
              index,
              itemsProvenance.subtree(`[${index}]`),
            ),
          );
        }
      } else if (items && typeof items === "object") {
        for (const [index, [key, value]] of Object.entries(items).entries()) {
          const objItem = { key, value };
          const stepContext = {
            ...context,
            self: { ...context.self, _index: index, [itemName]: objItem },
          };
          expandedSteps.push(
            buildExpandedStep(
              stepContext,
              key,
              index,
              ProvenanceMap.authored()
                .graft(
                  "key",
                  itemsProvenance.isAuthored
                    ? ProvenanceMap.authored()
                    : ProvenanceMap.data(),
                )
                .graft("value", itemsProvenance.subtree(keySegment(key))),
            ),
          );
        }
      } else {
        expandedSteps.push(stepData);
        expandedStepMaps.push(stepMap);
      }
    }

    jobData.steps = expandedSteps;
    expandedProvenance = expandedProvenance.graft(
      `jobs[${jobIndex}].steps`,
      ProvenanceMap.authored(),
    );
    for (const [index, map] of expandedStepMaps.entries()) {
      expandedProvenance = expandedProvenance.graft(
        `jobs[${jobIndex}].steps[${index}]`,
        map,
      );
    }
  }

  const forEachExpanded = expandedWorkflowData.jobs.some(
    (j) =>
      j.steps.length !==
        workflowData.jobs.find((wj) => wj.name === j.name)?.steps.length,
  );

  // Save the expanded workflow (forEach resolved, expressions evaluated)
  // so --last-evaluated can run without inputs or further expansion
  const workflowToSave = forEachExpanded
    ? Workflow.fromData(expandedWorkflowData as WorkflowData)
    : evaluatedWorkflow;
  // Sensitive values are written as the vault references they came from.
  const persisted = persistEvaluatedWorkflow(
    workflowToSave,
    undefined,
    [],
    sensitiveValues,
    expandedProvenance,
  );
  if (save) {
    await deps.saveEvaluatedWorkflow(
      persisted.workflow,
      // Raw-copy coordinates are retained for readers; replay aligns from
      // the persisted-coordinate map.
      expandedProvenance,
      authoredExpressions,
      persisted.writtenReferences,
      recordableEvaluatedInputs(coercedInputs, sensitiveValues, {
        provenance: inputsProvenance,
      }),
      persisted.persistedProvenance,
    );
  }

  return {
    id: workflow.id,
    name: workflow.name,
    hadExpressions: evaluatedValues.size > 0 || forEachExpanded,
    forEachExpanded,
    ...(save
      ? { outputPath: deps.getEvaluatedPath(workflow.id) }
      : { saved: false as const }),
    // Shown with sensitive values masked; the cache holds references.
    jobs: sensitiveValues.masked(
      expandedWorkflowData.jobs,
    ) as typeof expandedWorkflowData.jobs,
  };
}

async function* evaluateAll(
  ctx: LibSwampContext,
  deps: WorkflowEvaluateDeps,
  inputs: Record<string, unknown>,
  include: (
    workflow: { name: string; tags: Record<string, string> },
  ) => boolean = () => true,
  persist: (
    workflow: { name: string; tags: Record<string, string> },
  ) => boolean = () => true,
): AsyncIterable<WorkflowEvaluateEvent> {
  const allWorkflows = (await deps.findAllWorkflows()).filter((workflow) =>
    include({ name: workflow.name, tags: workflow.tags ?? {} })
  );
  const items: WorkflowEvaluateItemData[] = [];

  for (const workflow of allWorkflows) {
    const result = await evaluateWorkflowInternal(
      ctx,
      deps,
      workflow,
      inputs,
      persist({ name: workflow.name, tags: workflow.tags ?? {} }),
    );
    items.push(result);
  }

  yield {
    kind: "completed",
    data: {
      items,
      total: allWorkflows.length,
      evaluated: items.filter((i) => i.hadExpressions).length,
    },
  };
}

async function* evaluateSingle(
  ctx: LibSwampContext,
  deps: WorkflowEvaluateDeps,
  workflowIdOrName: string,
  inputs: Record<string, unknown>,
  byId: boolean,
  expectedName?: string,
  persist: (
    workflow: { name: string; tags: Record<string, string> },
  ) => boolean = () => true,
): AsyncIterable<WorkflowEvaluateEvent> {
  const lookupRepo = {
    findByName: deps.findWorkflowByName,
    findById: deps.findWorkflowById,
  };
  const workflow = byId
    ? await findWorkflowById(lookupRepo, workflowIdOrName, expectedName)
    : await findWorkflowByIdOrName(lookupRepo, workflowIdOrName);

  if (!workflow) {
    yield { kind: "error", error: notFound("Workflow", workflowIdOrName) };
    return;
  }

  // Decided on the workflow looked up, the one that would be saved.
  const item = await evaluateWorkflowInternal(
    ctx,
    deps,
    workflow,
    inputs,
    persist({ name: workflow.name, tags: workflow.tags ?? {} }),
  );

  yield { kind: "completed", data: item };
}

export async function* workflowEvaluate(
  ctx: LibSwampContext,
  deps: WorkflowEvaluateDeps,
  input: WorkflowEvaluateInput,
): AsyncIterable<WorkflowEvaluateEvent> {
  yield* withUnitOfWork(ctx, async function* () {
    yield { kind: "evaluating" };

    if (!input.workflowIdOrName) {
      yield* evaluateAll(
        ctx,
        deps,
        input.inputs,
        input.include,
        input.persist,
      );
    } else {
      yield* evaluateSingle(
        ctx,
        deps,
        input.workflowIdOrName,
        input.inputs,
        input.byId ?? false,
        input.expectedName,
        input.persist,
      );
    }
  });
}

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
import { Definition } from "../../domain/definitions/definition.ts";
import { markModelWording, wordedText } from "../../domain/behavior_wording.ts";
import {
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
} from "../../domain/models/model_lookup.ts";
import { resolveModelType } from "../../domain/extensions/extension_auto_resolver.ts";
import { getAutoResolver } from "../../domain/extensions/auto_resolver_context.ts";
import {
  type CheckArgumentDelivery,
  type CheckValidationContext,
  DefaultModelValidationService,
  type EnvVarUsageDetail,
  type ExpressionPathError,
  type ForeignTemplateDetail,
  type UncheckedSecretReference,
} from "../../domain/models/validation_service.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { SWAMP_SUBDIRS } from "../../infrastructure/persistence/paths.ts";
import {
  createCatalogStore,
  namespaceFromResolver,
} from "../../infrastructure/persistence/repository_factory.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { createExtensionCelEnvironment } from "../../infrastructure/cel/cel_evaluator.ts";
import { DataQueryService } from "../../domain/data/data_query_service.ts";
import type { ForeignContentFetcher } from "../../domain/data/repositories.ts";
import type { UnreadableContentLookup } from "../../domain/datastore/datastore_sync_service.ts";
import type { DatastorePathResolver } from "../../domain/datastore/datastore_path_resolver.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import { selectLookup } from "../lookup_by_id.ts";
import type { LibSwampContext } from "../context.ts";
import {
  behaviorNotFound,
  behaviorTypeNotFound,
  type SwampError,
  wordedSwampError,
} from "../errors.ts";
import {
  collectAuthoredExpressions,
  ExpressionEvaluationService,
} from "../../domain/expressions/expression_evaluation_service.ts";
import {
  deliverStepSecrets,
  unresolvedArgumentsOf,
} from "../../domain/models/method_execution_service.ts";
import type { ModelDefinition } from "../../domain/models/model.ts";
import {
  MissingModelDataError,
  UnboundExpressionError,
} from "../../domain/expressions/errors.ts";
import { ProvenanceMap } from "../../domain/expressions/provenance_map.ts";
import { definitionDescriptionPaths } from "../../domain/expressions/description_paths.ts";
import { extractExpressions } from "../../domain/expressions/expression_parser.ts";
import { InputValidationService } from "../../domain/inputs/input_validation_service.ts";
import { RunSensitiveValues } from "../../domain/secrets/run_sensitive_values.ts";
import { SecretReferenceUncheckedError } from "../../domain/vaults/secret_reference_errors.ts";
import { VaultSecretBag } from "../../domain/vaults/vault_secret_bag.ts";
import { checkDataQueries } from "../../infrastructure/cel/data_query_check.ts";
import { diagnoseSecretMisuse } from "../../infrastructure/cel/secret_diagnostics.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
export interface ValidationItemData {
  name: string;
  passed: boolean;
  error?: string;
  expressionErrors?: readonly ExpressionPathError[];
}

export interface ValidationWarningData {
  name: string;
  message: string;
  envVars?: EnvVarUsageDetail[];
  templates?: ForeignTemplateDetail[];
  secretReferences?: UncheckedSecretReference[];
}

export interface ModelValidateData {
  modelId: string;
  modelName: string;
  type: string;
  validations: ValidationItemData[];
  warnings: ValidationWarningData[];
  passed: boolean;
}

export interface ModelValidateAllData {
  models: ModelValidateData[];
  totalPassed: number;
  totalFailed: number;
  totalWarnings: number;
  passed: boolean;
}

export type ModelValidateEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: ModelValidateData | ModelValidateAllData }
  | { kind: "error"; error: SwampError };

export interface ModelValidateInput {
  modelIdOrName?: string;
  /**
   * Treat `modelIdOrName` as a definition id the caller already resolved,
   * and look it up by id only, so validate acts on the model the caller
   * authorized.
   */
  byId?: boolean;
  /**
   * With `byId`, the name the caller authorized: ids are not guaranteed
   * unique, so only a resource with this name and the id is accepted.
   */
  expectedName?: string;
  /**
   * Without a model, validates only the models this accepts; the others are
   * neither validated nor reported. Every model's type is still resolved,
   * so cross-type references validate as they would without it.
   */
  include?: (entry: { definition: Definition; type: ModelType }) => boolean;
}

interface ValidationResult {
  name: string;
  passed: boolean;
  error?: string;
  expressionErrors?: readonly ExpressionPathError[];
  modelError?: string;
}

interface ValidationWarningResult {
  name: string;
  message: string;
  envVars?: EnvVarUsageDetail[];
  templates?: ForeignTemplateDetail[];
  secretReferences?: UncheckedSecretReference[];
  modelMessage?: string;
}

/**
 * a definition a workflow step wrote from its arguments holds the values that
 * step evaluated, so its findings can be text evaluation produced rather than
 * an author's mistake
 */
const AUTO_DEFINITION_NOTE: ValidationWarningData = {
  name: "Auto-definition",
  message:
    "This definition was written by swamp from a run's evaluated arguments, so these findings may be text that evaluation produced rather than mistakes. If a change is needed, make it in the workflow step or command that wrote the definition, not in this file.",
};

export interface ModelValidateDeps {
  lookupDefinition: (
    idOrName: string,
  ) => Promise<{ definition: Definition; type: ModelType } | null>;
  lookupDefinitionById?: (
    id: string,
    expectedName?: string,
  ) => Promise<{ definition: Definition; type: ModelType } | null>;
  findAllDefinitions: () => Promise<
    Array<{ definition: Definition; type: ModelType }>
  >;
  /**
   * Whether a definition `lookupDefinition` returned was loaded from the
   * auto-definitions directory, which swamp writes itself, rather than from
   * `models/`.
   */
  isAutoDefinition: (
    definition: Definition,
    type: ModelType,
  ) => Promise<boolean>;
  resolveModelType: (
    type: ModelType,
  ) => Promise<unknown | null>;
  validateModel: (
    definition: Definition,
    modelDef: unknown,
    type: ModelType,
  ) => Promise<{
    results: ValidationResult[];
    warnings: ValidationWarningResult[];
  }>;
}

export function createModelValidateDeps(
  repoDir: string,
  options?: {
    labels?: string[];
    method?: string;
  },
  datastoreResolver?: DatastorePathResolver,
  injectedDataRepo?: FileSystemUnifiedDataRepository,
  injectedCatalogStore?: CatalogStore,
  injectedDefinitionRepo?: YamlDefinitionRepository,
  /**
   * the repository context's foreign content fetcher, so expressions reading
   * another namespace's data see its attributes; used only by the repository
   * built here
   */
  fetchForeignContent?: ForeignContentFetcher,
  /**
   * the repository context's lookup, so a read of a record the v3 read model
   * could not materialise fails loudly; used only by the repository built here
   */
  unreadableContent?: UnreadableContentLookup,
): ModelValidateDeps {
  const dsPath = (subdir: string): string | undefined =>
    datastoreResolver?.resolvePath(subdir);
  const definitionRepo = injectedDefinitionRepo ??
    new YamlDefinitionRepository(repoDir);
  // reuse an injected shared catalog store or data repo so each request does
  // not open a new file-based SQLite store and leak its file descriptors
  const catalogStore = injectedCatalogStore ??
    createCatalogStore(repoDir, datastoreResolver);
  const dataRepo = injectedDataRepo ?? new FileSystemUnifiedDataRepository(
    repoDir,
    dsPath(SWAMP_SUBDIRS.data),
    catalogStore,
    undefined,
    undefined,
    namespaceFromResolver(datastoreResolver),
    undefined,
    undefined,
    fetchForeignContent,
    unreadableContent,
  );
  const dataQueryService = new DataQueryService(catalogStore, dataRepo);
  const validationService = new DefaultModelValidationService();
  const expressionService = new ExpressionEvaluationService(
    definitionRepo,
    repoDir,
    { dataRepo, dataQueryService },
  );

  // One validation run shares one registry, so each reference is checked once.
  const sensitiveValues = new RunSensitiveValues();

  const checkContext: CheckValidationContext = {
    repoDir,
    dataRepository: dataRepo,
    definitionRepository: definitionRepo,
    dataQueryService,
    createCelEnvironment: createExtensionCelEnvironment,
    // Checks run against definitions loaded straight from the repository, with
    // no CEL substitution applied, so every expression in them is author-written.
    labels: options?.labels,
    method: options?.method,
  };

  return {
    lookupDefinition: (idOrName) =>
      findDefinitionByIdOrName(definitionRepo, idOrName),
    lookupDefinitionById: (id, expectedName) =>
      findDefinitionByIdGlobal(definitionRepo, id, expectedName),
    findAllDefinitions: () => definitionRepo.findAllGlobal(),
    isAutoDefinition: (definition, type) =>
      definitionRepo.isAutoDefinition(definition, type),
    resolveModelType: (type) => resolveModelType(type, getAutoResolver()),
    validateModel: async (definition, modelDef, type) => {
      const model = modelDef as ModelDefinition;
      const file = definitionRepo.getPath(type, definition.id);
      const outcome = await validationService.validateModel(
        definition,
        model,
        definitionRepo,
        {
          ...checkContext,
          deliverCheckArguments: (stored, methodName) =>
            deliverCheckArguments(
              stored,
              model,
              methodName,
              expressionService,
              sensitiveValues,
            ),
        },
        // Definitions are read straight from the repository, as stored.
        // With --method, the method items read what that method's run reads.
        {
          refuseLiteralSensitiveGlobals: true,
          method: options?.method,
          checkInputSchema: true,
          // an auto-definition is direct execution's ephemeral instance, which
          // a run fills only with the global arguments it was given
          requireGlobalArguments: async () =>
            !(await definitionRepo.isAutoDefinition(definition, type)),
          checkDataQueries,
          diagnoseSecretMisuse: (expression, location, embedded) =>
            diagnoseSecretMisuse(expression, location, embedded).map((
              finding,
            ) => ({
              ...finding,
              location: `${file} ${finding.location}`,
            })),
        },
      );
      return {
        results: outcome.results,
        warnings: outcome.warnings.map((w) => ({
          name: w.name,
          message: w.message,
          envVars: w.details,
          templates: w.templates,
          secretReferences: w.secretReferences,
          modelMessage: w.modelMessage,
        })),
      };
    },
  };
}

/**
 * the runtime pass checks every vault.get reference into a bag of the
 * validation's registry; the shared step refuses a secret at a destination that
 * takes none and loads the references once
 */
async function deliverCheckArguments(
  definition: Definition,
  modelDef: ModelDefinition,
  methodName: string,
  expressionService: ExpressionEvaluationService,
  sensitiveValues: RunSensitiveValues,
): Promise<CheckArgumentDelivery> {
  // only the global arguments and the selected method's arguments are
  // evaluated, the scope a run's runtime pass has; another method's expressions
  // are not this validation's to resolve or fail on
  const method = Object.hasOwn(modelDef.methods, methodName)
    ? modelDef.methods[methodName]
    : undefined;
  // Bound as a run binds them: the definition's input defaults, and the
  // environment of the machine validate runs on.
  const inputs = definition.inputs
    ? new InputValidationService().applyDefaults({}, definition.inputs)
    : {};
  const stored = definition.toData();
  const selected = Definition.fromData({
    ...stored,
    methods: methodName && stored.methods?.[methodName]
      ? { [methodName]: stored.methods[methodName] }
      : {},
  });
  const context = await expressionService.buildRuntimeContext(
    selected,
    sensitiveValues,
    inputs,
  );
  const issuingBag = new VaultSecretBag(sensitiveValues.sentinels);
  const evaluated = await expressionService.evaluateDefinition(
    selected,
    modelDef.type,
    sensitiveValues,
    inputs,
    context,
    issuingBag,
  );
  // A failure only in description prose never fails the run, which delivers
  // none of it, so it does not fail the checks either.
  const selectedData = selected.toData();
  const isDescription = definitionDescriptionPaths(selectedData);
  const delivered = new Set(
    extractExpressions(selectedData)
      .filter((expr) => !isDescription(expr.path))
      .map((expr) => expr.raw),
  );
  const unchecked = new UncheckedReferences();
  for (const [raw, error] of evaluated.failedExpressions ?? []) {
    if (!delivered.has(raw) || isEvaluationFailure(error)) continue;
    if (!unchecked.record(error)) throw error;
  }
  // what validate cannot evaluate (input with no default, unset env var, data
  // not yet produced) stays as stored text per expression, so a bad reference
  // beside it still fails the checks as it would the run
  const { definition: resolved, secretBag, failedExpressions } =
    await expressionService.resolveRuntimeExpressionsInDefinition(
      evaluated.definition,
      sensitiveValues.probeRedactor,
      context,
      collectAuthoredExpressions(definition.toData()),
      {
        secretBag: issuingBag,
        // The definition is read from the repository as stored, so every
        // position in it is authored.
        provenance: evaluated.provenance ?? ProvenanceMap.authored(),
        methodName,
        keepUnevaluated: (error) =>
          isEvaluationFailure(error) ||
          error instanceof SecretReferenceUncheckedError,
      },
    );
  for (const error of failedExpressions?.values() ?? []) {
    unchecked.record(error);
  }
  const delivery = await deliverStepSecrets({
    definition: resolved,
    modelDef,
    method,
    methodName,
    vaultSecrets: secretBag,
    secretLoader: expressionService.secretLoader(sensitiveValues.probeRedactor),
    localPlacement: true,
  });
  const loaded = delivery.vaultSecrets;
  return {
    globalArgs: loaded?.resolvesAny
      ? loaded.resolveDeep(resolved.globalArguments) as Record<string, unknown>
      : resolved.globalArguments,
    unresolvedMethodArgs: delivery.sentinelArguments ??
      unresolvedArgumentsOf(resolved, methodName),
    vaultSecrets: loaded,
    ...(unchecked.size > 0 ? { uncheckedReferences: unchecked.list() } : {}),
  };
}

/** one entry per reference and location, however many passes met it */
class UncheckedReferences {
  readonly #byId = new Map<string, UncheckedSecretReference>();

  get size(): number {
    return this.#byId.size;
  }

  record(error: unknown): boolean {
    if (!(error instanceof SecretReferenceUncheckedError)) return false;
    const { vaultName, key } = error.reference;
    this.#byId.set(`${error.location}\u0000${vaultName}\u0000${key}`, {
      location: error.location,
      vaultName,
      key,
      reason: error.reason,
    });
    return true;
  }

  list(): UncheckedSecretReference[] {
    return [...this.#byId.values()];
  }
}

/**
 * a gap a later run fills leaves the expression as stored text: an input with
 * no default, an env var unset here, or model data not produced yet; anything
 * else fails the checks as it would fail the run
 */
function isEvaluationFailure(error: unknown): boolean {
  return error instanceof UnboundExpressionError ||
    error instanceof MissingModelDataError;
}

function toValidationItemData(
  results: ValidationResult[],
): ValidationItemData[] {
  return results.map((r) => {
    const data: ValidationItemData = {
      name: r.name,
      passed: r.passed,
      error: r.error,
      expressionErrors: r.expressionErrors,
    };
    // a hidden marker holding error in model words, so the JSON shape is
    // unchanged; each expression error carries its own
    return r.modelError === undefined || r.modelError === r.error
      ? data
      : markModelWording(data, r.modelError);
  });
}

function toValidationWarningData(
  warnings: ValidationWarningResult[],
): ValidationWarningData[] {
  return warnings.map((w) => {
    const data: ValidationWarningData = {
      name: w.name,
      message: w.message,
      envVars: w.envVars,
      templates: w.templates,
      secretReferences: w.secretReferences,
    };
    // a hidden marker, so the JSON shape is unchanged
    return w.modelMessage === undefined
      ? data
      : markModelWording(data, w.modelMessage);
  });
}

export function isModelValidateAllData(
  data: ModelValidateData | ModelValidateAllData,
): data is ModelValidateAllData {
  return "models" in data;
}

async function* validateAll(
  deps: ModelValidateDeps,
  include: (entry: { definition: Definition; type: ModelType }) => boolean =
    () => true,
): AsyncIterable<ModelValidateEvent> {
  const allDefinitions = await deps.findAllDefinitions();

  const accepted = new Set(allDefinitions.filter(include));
  if (accepted.size === 0) {
    yield {
      kind: "error",
      error: wordedSwampError(
        "validation_failed",
        wordedText((w) => `No ${w.nouns} found`),
      ),
    };
    return;
  }

  const results: ModelValidateData[] = [];
  for (const entry of allDefinitions) {
    const { definition, type } = entry;
    const modelDef = await deps.resolveModelType(type);
    if (!modelDef || !accepted.has(entry)) {
      continue;
    }

    const outcome = await deps.validateModel(
      definition,
      modelDef,
      type,
    );

    const validations = toValidationItemData(outcome.results);
    const warnings = toValidationWarningData(outcome.warnings);
    const allPassed = outcome.results.every((r) => r.passed);

    results.push({
      modelId: definition.id,
      modelName: definition.name,
      type: type.normalized,
      validations,
      warnings,
      passed: allPassed,
    });
  }

  const totalPassed = results.filter((m) => m.passed).length;
  const totalFailed = results.length - totalPassed;
  const totalWarnings = results.reduce(
    (sum, m) => sum + m.warnings.length,
    0,
  );

  yield {
    kind: "completed",
    data: {
      models: results,
      totalPassed,
      totalFailed,
      totalWarnings,
      passed: totalFailed === 0,
    },
  };
}

async function* validateSingle(
  deps: ModelValidateDeps,
  modelIdOrName: string,
  byId: boolean,
  expectedName?: string,
): AsyncIterable<ModelValidateEvent> {
  const lookupDefinition = selectLookup(
    "model validate",
    byId,
    deps.lookupDefinition,
    deps.lookupDefinitionById,
    expectedName,
  );
  const result = await lookupDefinition(modelIdOrName);
  if (!result) {
    yield { kind: "error", error: behaviorNotFound(modelIdOrName) };
    return;
  }
  const { definition, type: modelType } = result;

  const modelDef = await deps.resolveModelType(modelType);
  if (!modelDef) {
    yield {
      kind: "error",
      error: behaviorTypeNotFound(modelType.normalized),
    };
    return;
  }

  // Ensure all model types in the repo are resolved so cross-type
  // expression references can be validated (matches validateAll behavior)
  const allDefinitions = await deps.findAllDefinitions();
  for (const { type } of allDefinitions) {
    await deps.resolveModelType(type);
  }

  const outcome = await deps.validateModel(definition, modelDef, modelType);
  const validations = toValidationItemData(outcome.results);
  const warnings = toValidationWarningData(outcome.warnings);
  // Only when there is a finding to explain: a clean auto-definition needs no
  // note, and would otherwise report a warning for nothing.
  const allPassed = outcome.results.every((r) => r.passed);
  const hasFindings = !allPassed || warnings.length > 0;
  // Only reached with findings, so an auto-definition's walk of models/ is
  // paid only when the note has something to explain.
  if (hasFindings && await deps.isAutoDefinition(definition, modelType)) {
    warnings.push({ ...AUTO_DEFINITION_NOTE });
  }

  yield {
    kind: "completed",
    data: {
      modelId: definition.id,
      modelName: definition.name,
      type: modelType.normalized,
      validations,
      warnings,
      passed: allPassed,
    },
  };
}

export async function* modelValidate(
  _ctx: LibSwampContext,
  deps: ModelValidateDeps,
  input: ModelValidateInput,
): AsyncIterable<ModelValidateEvent> {
  yield* withGeneratorSpan(
    "swamp.model.validate",
    {},
    (async function* () {
      yield { kind: "resolving" };

      if (!input.modelIdOrName) {
        yield* validateAll(deps, input.include);
      } else {
        yield* validateSingle(
          deps,
          input.modelIdOrName,
          input.byId ?? false,
          input.expectedName,
        );
      }
    })(),
  );
}

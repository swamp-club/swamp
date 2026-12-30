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

import type {
  RefusedCreateFound,
  RefusedCreateRecovery,
} from "../../domain/definitions/refused_create_recovery.ts";
import {
  type RunSensitiveValues,
  toPersistedForm,
  vaultReferenceText,
} from "../../domain/secrets/mod.ts";
import {
  Definition,
  definitionNameViolation,
} from "../../domain/definitions/definition.ts";
import { integrationDefinitionId } from "../../domain/models/access/integration_model.ts";
import { isIntegrationModelType } from "../../domain/models/control_plane_types.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import type { ModelDefinition } from "../../domain/models/model.ts";
import {
  coerceMethodArgs,
  getObjectShape,
  isRecordSchema,
  parseGlobalArgumentsLeniently,
} from "../../domain/models/zod_type_coercion.ts";
import type { ExpressionLocation } from "../../domain/expressions/expression.ts";
import {
  extractExpressions,
  readSetMap,
  rewriteExpressions,
  stripExpressionFields,
} from "../../domain/expressions/expression_parser.ts";
import {
  type DirectInputsProvenance,
  isAtOrUnder,
  keySegment,
  ProvenanceMap,
  routedGlobalProvenance,
} from "../../domain/expressions/provenance_map.ts";
import { isDeferredExpression } from "../../domain/expressions/deferred_expression.ts";
import {
  refusedOccurrenceLine,
  storedTextRefusal,
} from "../../domain/expressions/swamp_namespaces.ts";
import { literalOccurrence } from "../../domain/expressions/cel_grammar.ts";
import {
  type AuthoredExpressions,
  collectAuthoredExpressions,
} from "../../domain/expressions/expression_evaluation_service.ts";
import {
  findLiteralSensitiveGlobalArgs,
  literalSensitiveGlobalArgsMessage,
  maskRefusedIssues,
  schemaThrowMessage,
  sensitiveGlobalArgPaths,
  withheldSensitiveTextLine,
} from "../../domain/models/sensitive_field_extractor.ts";
import {
  type CreationTags,
  creationTagsRefusal,
  unheldCreationTags,
} from "../../domain/models/creation_tags.ts";
import { DefinitionUpgradeService } from "../../domain/models/definition_upgrade_service.ts";
import type { RunOnlyArgsCheck } from "../../domain/models/definition_approval.ts";
import { DefaultModelValidationService } from "../../domain/models/validation_service.ts";
import {
  jsonSuffixedInputBase,
  jsonSuffixHint,
} from "../../domain/inputs/input_validation_service.ts";
import type { SwampError } from "../errors.ts";
import {
  DEFINITION_NAME_TAKEN_CODE,
  DefinitionNameTakenError,
  MAX_CREATE_ATTEMPTS,
} from "../../domain/definitions/definition_name_taken.ts";
import type { UnreadableDefinitionsLookup } from "../unreadable_definitions.ts";
import {
  behaviorOrphaned,
  validationFailed,
  wordedSwampError,
} from "../errors.ts";
import type { RecordedDataOwner } from "../../domain/data/data_query_service.ts";
import { wordedText } from "../../domain/behavior_wording.ts";
import {
  AUTO_DEFINITION_LOCK_RETRY_INTERVAL_MS,
  autoDefinitionLockKey,
  createAutoDefinitionLock,
} from "../../infrastructure/persistence/auto_definition_lock.ts";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import {
  observeDiagnosticPhase,
  withDiagnosticAttributes,
} from "../../domain/diagnostics/diagnostic_phase.ts";

export interface DirectExecutionDeps {
  lookupDefinition: (
    name: string,
  ) => Promise<{ definition: Definition; type: ModelType } | null>;
  getModelDef: (
    type: ModelType,
  ) => ModelDefinition | undefined | Promise<ModelDefinition | undefined>;
  /**
   * `creates` is true for a definition no lookup found: it goes to the
   * repository's saveCreated, which throws DefinitionNameTakenError when
   * another checkout's create won
   */
  saveDefinition: (
    type: ModelType,
    definition: Definition,
    creates: boolean,
  ) => Promise<void>;
  /** `authored` asks for the file in models/, not the auto-definition */
  getDefinitionPath: (type: ModelType, id: string, authored: boolean) => string;
  /** decides whether a changed global argument is saved or is for this run only */
  isAutoDefinition: (
    definition: Definition,
    type: ModelType,
  ) => Promise<boolean>;
  /** throws to refuse a run that changes a models/ definition's settings */
  authorizeRunOnlyArgs: RunOnlyArgsCheck;
  /** false on a v3 datastore, where reconnect refuses */
  orphansReconnectable?: boolean;
  /** true once the lookup could not reach the datastore */
  datastoreUnchecked?: () => boolean;
  unreadableDefinitions?: UnreadableDefinitionsLookup;
  /** absent where no catalog is at hand; a create then checks nothing */
  findOrphanedOwners?: (
    name: string,
    type: ModelType,
  ) => Promise<readonly RecordedDataOwner[]>;
  /** absent where no create is ever refused after its data landed */
  refusedCreates?: RefusedCreateRecovery;
  /** why nothing may run under a definition, by its id */
  runRefusal?: (id: string) => Error | undefined;
}

export interface RoutedInputs {
  globalArguments: Record<string, unknown>;
  methodArguments: Record<string, unknown>;
}

export type DirectExecutionResult =
  | {
    ok: true;
    definition: Definition;
    modelType: ModelType;
    modelDef: ModelDefinition;
    created: boolean;
    /** absent for a definition found and used as it is */
    definitionPath?: string;
    routedInputs: RoutedInputs;
    globalArgsUpdated?: boolean;
    /**
     * names of the global arguments this run used in place of what models/
     * holds; nothing was saved
     */
    runOnlyArguments?: string[];
    /** `definition` with vault references where it holds sensitive values */
    persistedDefinition: Definition;
    unheldTags?: string[];
    /** set when this run saved a definition whose create was refused before */
    broughtBack?: BroughtBack;
    /** created offline, under a name this checkout had refused before */
    refusedBefore?: boolean;
    /**
     * Raw text of every expression in the definition as it was stored on
     * disk, before any caller-supplied global arguments were applied. Empty
     * for a freshly created definition, which is synthesised from inputs.
     */
    authoredExpressions: ReadonlySet<string>;
  }
  | { ok: false; error: SwampError };

export interface BroughtBack {
  readonly id: string;
  readonly recordedAt?: string;
}

export function refusedBeforeText(name: string, id: string): string {
  return `Created ${name} (${id}) in this checkout only: serve is out of ` +
    `reach, and it refused an earlier ${name} created here while offline. If ` +
    `the name is still taken, this one and its data are refused too`;
}

export function broughtBackText(
  name: string,
  { id, recordedAt }: BroughtBack,
): string {
  return `Brought back ${name} (${id})` +
    (recordedAt === undefined
      ? ", which has data recorded earlier"
      : ` with data recorded ${recordedAt}`);
}

export function runOnlyArgumentsText(
  name: string,
  argumentNames: readonly string[],
): string {
  return `${argumentNames.join(", ")} given for this run only: ${name} is ` +
    `defined in models/ and keeps its own. To change it, run ` +
    `swamp behavior edit ${name}`;
}

/** method arguments take precedence over global arguments on ambiguous keys */
export function routeInputsBySchema(
  inputs: Record<string, unknown>,
  methodName: string,
  modelDef: ModelDefinition,
): RoutedInputs | { error: SwampError } {
  const method = modelDef.methods[methodName];
  if (!method) {
    return {
      error: {
        code: "unknown_method",
        message: `Unknown method '${methodName}'. Available methods: ${
          Object.keys(modelDef.methods).join(", ") || "none"
        }`,
      },
    };
  }

  const methodShape = getObjectShape(method.arguments);
  const methodIsRecord = isRecordSchema(method.arguments);
  const globalShape = modelDef.globalArguments
    ? getObjectShape(modelDef.globalArguments)
    : null;

  const methodKeys = methodShape ? new Set(Object.keys(methodShape)) : new Set<
    string
  >();
  const globalKeys = globalShape
    ? new Set(Object.keys(globalShape))
    : new Set<string>();

  const globalArguments: Record<string, unknown> = {};
  const methodArguments: Record<string, unknown> = {};
  const unknownKeys: string[] = [];

  for (const [key, value] of Object.entries(inputs)) {
    if (methodKeys.has(key)) {
      methodArguments[key] = value;
    } else if (globalKeys.has(key)) {
      globalArguments[key] = value;
    } else if (methodIsRecord) {
      methodArguments[key] = value;
    } else {
      unknownKeys.push(key);
    }
  }

  if (unknownKeys.length > 0) {
    const allValid = [...methodKeys, ...globalKeys];
    const hints = unknownKeys.flatMap((key) => {
      const base = jsonSuffixedInputBase(
        key,
        (name) => methodKeys.has(name) || globalKeys.has(name),
      );
      return base === undefined ? [] : [`${key}: ${jsonSuffixHint(base)}`];
    });
    return {
      error: validationFailed(
        `Unknown input(s): ${unknownKeys.join(", ")}. ` +
          `Valid inputs are: ${allValid.join(", ") || "none"}` +
          hints.map((hint) => `. ${hint}`).join(""),
      ),
    };
  }

  if (modelDef.globalArguments) {
    const coerced = coerceMethodArgs(
      globalArguments,
      modelDef.globalArguments,
    );
    Object.assign(globalArguments, coerced);
  }

  return { globalArguments, methodArguments };
}

/**
 * The definition as the step runs it: the stored one with the caller's
 * routed global arguments at their real values, where the store holds vault
 * references for sensitive values.
 */
function withRealGlobals(
  definition: Definition,
  routedGlobals: Record<string, unknown>,
): Definition {
  const stored = definition.globalArguments as Record<string, unknown>;
  const differs = Object.entries(routedGlobals).some(([key, value]) =>
    JSON.stringify(stored[key]) !== JSON.stringify(value)
  );
  if (!differs) return definition;
  const inMemory = Definition.fromData(definition.toData());
  for (const [key, value] of Object.entries(routedGlobals)) {
    inMemory.setGlobalArgument(key, value);
  }
  return inMemory;
}

export {
  AUTO_DEFINITION_LOCK_RETRY_INTERVAL_MS,
  autoDefinitionLockKey,
  createAutoDefinitionLock,
};

/**
 * expressions that arrived through data substitution, not written by an author;
 * persisting them as-is would make them authored on every later load, so they
 * are wrapped in literal() or refused
 */
function findUnvouchedGlobalArgExpressions(
  globalArgs: Record<string, unknown>,
  authored: AuthoredExpressions,
): ExpressionLocation[] {
  if (authored === "unrestricted") return [];
  return extractExpressions(globalArgs).filter((e) => !authored.has(e.raw));
}

/**
 * decided by position, whatever the authored set says: the stored definition is
 * read back as authored source, so data must never reach it as expression text
 * swamp would evaluate
 */
function findDataRangeGlobalArgExpressions(
  persistedGlobal: Record<string, unknown>,
  routedGlobal: Record<string, unknown>,
  routedMap: ProvenanceMap,
  writtenReferenceTexts: ReadonlySet<string>,
): ExpressionLocation[] {
  if (routedMap.isAuthored) return [];
  // Values toPersistedForm rewrote hold swamp's own vault references; those
  // are authored where they now sit, the rest of a rewritten value is data.
  let map = routedMap;
  for (const [key, value] of Object.entries(persistedGlobal)) {
    if (
      JSON.stringify(value) === JSON.stringify(routedGlobal[key]) ||
      !map.hasDataAtOrBelow(keySegment(key))
    ) continue;
    map = map.graft(keySegment(key), readSetMap(value, writtenReferenceTexts));
  }
  return extractExpressions(persistedGlobal).filter((e) =>
    e.start === undefined || e.end === undefined
      ? map.hasDataAtOrBelow(e.path)
      : map.overlapsData(e.path, e.start, e.end)
  );
}

/**
 * another templating system's text is stored wrapped in its own literal() so
 * later loads evaluate it as data; text swamp would own is refused, as is any
 * expression text in a sensitive field, which would be stored in cleartext
 */
function storableGlobalArgs(
  globalArgs: Record<string, unknown>,
  found: ExpressionLocation[],
  sensitivePaths: readonly string[],
): { stored: Record<string, unknown>; refused: string[] } {
  if (found.length === 0) return { stored: globalArgs, refused: [] };
  const occurrenceKey = (e: ExpressionLocation) => `${e.path}\0${e.start}`;
  const unvouched = new Set(found.map(occurrenceKey));
  const refused = new Set<string>();
  const stored = rewriteExpressions(globalArgs, (e) => {
    if (!unvouched.has(occurrenceKey(e))) return undefined;
    if (sensitivePaths.some((path) => isAtOrUnder(e.path, path))) {
      refused.add(withheldSensitiveTextLine(e.path));
      return undefined;
    }
    const reason = storedTextRefusal(e.celExpression);
    if (reason === undefined) return literalOccurrence(e.raw);
    refused.add(refusedOccurrenceLine(e.path, e.raw, reason));
    return undefined;
  }) as Record<string, unknown>;
  return { stored, refused: [...refused] };
}

function unvouchedGlobalArgsMessage(
  definitionName: string,
  unvouched: string[],
  runOnly = false,
): string {
  const [refusing, why] = runOnly
    ? ["run", "a global argument cannot hold it"]
    : ["persist", "it cannot be stored"];
  return `Refusing to ${refusing} definition '${definitionName}': the following global arguments hold expression text that was not written as an expression in the workflow or definition source (it came from data or from literal()), and ${why}:\n${
    unvouched.join("\n")
  }\nA global argument stores another system's expression text as text, and refuses swamp's own expressions and any expression text in a sensitive field. Write the expression into the definition itself, or pass the value as a method argument instead of a global argument.`;
}

/** a run that gives no global arguments leaves none out: it keeps the stored set */
export function leftOutGlobalArgs(
  stored: Record<string, unknown>,
  routed: Record<string, unknown>,
  hiddenKeys: ReadonlySet<string>,
): string[] {
  if (Object.keys(routed).length === 0) return [];
  return Object.keys(stored).filter((key) =>
    !Object.hasOwn(routed, key) && !hiddenKeys.has(key)
  );
}

/**
 * the stored global arguments a run does without: a models/ definition supplies
 * all of its own, since someone wrote them
 */
export function droppedGlobalArgs(
  stored: Record<string, unknown>,
  routed: Record<string, unknown>,
  hiddenKeys: ReadonlySet<string>,
  auto: boolean,
): string[] {
  return auto ? leftOutGlobalArgs(stored, routed, hiddenKeys) : [];
}

/**
 * the stored definition in the installed type's terms, so the run's own upgrade
 * cannot replace a value the run gave. Undefined when that upgrade must wait
 * for the run to evaluate the expressions it holds
 */
function upgradedForRun(
  definition: Definition,
  modelDef: ModelDefinition,
): Definition | undefined {
  const copy = Definition.fromData(definition.toData());
  const upgrades = new DefinitionUpgradeService();
  if (
    upgrades.isPending(copy, modelDef) &&
    extractExpressions(copy.globalArguments).length > 0
  ) return undefined;
  return upgrades.upgrade(copy, modelDef).definition;
}

function upgradePendingMessage(name: string): string {
  return `Cannot use other global arguments for one run of '${name}' yet: it was written for an older version of its type, and the upgrade could replace the values given. Run it once without them, which upgrades it, or change them for good with swamp behavior edit ${name}`;
}

/** global argument names an input cannot reach, since the method has its own */
export function globalArgsHiddenByMethod(
  modelDef: ModelDefinition,
  methodName: string,
): ReadonlySet<string> {
  const shape = getObjectShape(modelDef.methods[methodName].arguments);
  return new Set(Object.keys(shape ?? {}));
}

type RefusedCreateReady = Extract<RefusedCreateFound, { kind: "ready" }>;

function refusedCreateKept(
  name: string,
  { modelType, modelId }: { modelType: string; modelId: string },
  found: Exclude<RefusedCreateFound, { kind: "ready" | "unknown" }>,
): SwampError {
  return wordedSwampError(
    "behavior_orphaned",
    wordedText((w) =>
      `The ${w.noun} ${name} (${modelId}) has data recorded, but its ` +
      `definition was refused when this checkout sent it, so nothing was run. ` +
      (found.kind === "offline"
        ? `Run the command again once serve is reachable: it then saves the ` +
          `definition first.`
        : found.kind === "unreadable"
        ? `This checkout has no readable copy of the definition left to save ` +
          `again. The data is kept. To go on, run the method under another ` +
          `name. 'swamp data prune --dry-run --json' lists the data.`
        : `swamp would save the definition again, but its file was changed ` +
          `since: ${found.path}. Move that file away and run the command again ` +
          `to save it as swamp recorded it, with the arguments you pass.`)
    ),
    { idOrName: name, owners: [{ modelType, modelId, modelName: name }] },
  );
}

/**
 * shared by the lookup fast path and the locked re-check, where a caller that
 * lost the auto-creation race adopts the winner's definition and applies its
 * own global arguments
 */
function adoptExistingDefinition(
  ...args: Parameters<typeof adoptDefinition>
): Promise<DirectExecutionResult> {
  return observeDiagnosticPhase("definition_adopt", {
    "swamp.diagnostic.definition_outcome": "reused",
  }, () => adoptDefinition(...args));
}

/**
 * a given value and a stored one can fail a rule across fields together, and
 * only this message can say which of them the caller never typed
 */
function mergedGlobalArgsError(
  definition: Definition,
  modelDef: ModelDefinition,
  runOnlyArguments: readonly string[],
): SwampError | undefined {
  const schema = modelDef.globalArguments;
  if (!schema) return undefined;
  const merged = definition.globalArguments as Record<string, unknown>;
  const fromStored = Object.keys(merged).filter((key) =>
    !runOnlyArguments.includes(key)
  );
  if (fromStored.length === 0) return undefined;
  const problem = globalArgsProblem(
    schema,
    coerceMethodArgs(merged, schema),
  );
  if (problem === undefined) return undefined;
  return validationFailed(
    `Invalid global arguments for '${definition.name}'${problem}\n` +
      `This run gave ${runOnlyArguments.join(", ")}. The stored definition ` +
      `supplied ${fromStored.join(", ")}.`,
  );
}

/**
 * provided arguments only, not missing ones: direct execution creates ephemeral
 * instances, and the cloud API enforces required fields at call time for
 * methods that need them. Undefined when they are valid
 */
function globalArgsProblem(
  schema: NonNullable<ModelDefinition["globalArguments"]>,
  globalArguments: Record<string, unknown>,
): string | undefined {
  // Validate only static fields: expression fields resolve at runtime and a
  // sentinel would fail constrained schemas; stripped keys are passed as
  // skipped.
  const staticArgs = stripExpressionFields(globalArguments);
  const strippedKeys = new Set(
    Object.keys(globalArguments).filter((key) =>
      !Object.hasOwn(staticArgs, key)
    ),
  );
  // described as a run's refusal is, so the schema's own code cannot spell a
  // sensitive value, and a schema that throws while parsing is reported as a
  // run reports it
  let result: ReturnType<typeof parseGlobalArgumentsLeniently>;
  try {
    result = parseGlobalArgumentsLeniently(schema, staticArgs, strippedKeys);
  } catch (error) {
    return `: ${schemaThrowMessage(error, schema, "Global arguments")}`;
  }
  if (result.success) return undefined;
  return ":\n" + maskRefusedIssues(schema, staticArgs, result.issues)
    .map((i) => {
      const path = i.path.length > 0 ? `${i.path.join(".")}: ` : "";
      return `  ${path}${i.message}`;
    }).join("\n");
}

async function adoptDefinition(
  deps: DirectExecutionDeps,
  existing: { definition: Definition; type: ModelType },
  typeArg: string,
  definitionName: string,
  resolvedType: ModelType,
  modelDef: ModelDefinition,
  routed: RoutedInputs,
  hiddenKeys: ReadonlySet<string>,
  authoredExpressions: AuthoredExpressions,
  persistedGlobal: Record<string, unknown> = routed.globalArguments,
  dataRangeCheck: () => ExpressionLocation[] = () => [],
  creation?: CreationTags,
  replays = false,
): Promise<DirectExecutionResult> {
  if (existing.type.normalized !== resolvedType.normalized) {
    return {
      ok: false,
      error: validationFailed(
        `Definition '${definitionName}' exists with type '${existing.type.normalized}' ` +
          `but '${typeArg}' resolves to '${resolvedType.normalized}'. ` +
          `Type mismatch — delete the existing definition or use a different name.`,
      ),
    };
  }

  await creation?.recheck?.(existing.definition);

  const storedExpressions = collectAuthoredExpressions(
    existing.definition.toData(),
  );
  const storedGlobal = existing.definition
    .globalArguments as Record<string, unknown>;
  // Compared and written in persisted form, so a sensitive value read through
  // data is stored as its vault reference, text from data is compared in the
  // literal() form it is stored in, and an unchanged value causes no re-save.
  const { stored: routedGlobal, refused: unvouched } = storableGlobalArgs(
    persistedGlobal,
    [
      ...findUnvouchedGlobalArgExpressions(
        persistedGlobal,
        authoredExpressions,
      ),
      ...dataRangeCheck(),
    ],
    sensitiveGlobalArgPaths(modelDef.globalArguments, persistedGlobal),
  );
  const valuesDiffer = Object.entries(routedGlobal).some(([k, v]) =>
    JSON.stringify(storedGlobal?.[k]) !== JSON.stringify(v)
  );
  const leavesOut = leftOutGlobalArgs(
    storedGlobal ?? {},
    routedGlobal,
    hiddenKeys,
  ).length > 0;
  const auto = (valuesDiffer || leavesOut) &&
    await deps.isAutoDefinition(existing.definition, existing.type);
  const dropped = droppedGlobalArgs(
    storedGlobal ?? {},
    routedGlobal,
    hiddenKeys,
    auto,
  );
  const saves = auto && (valuesDiffer || dropped.length > 0);
  const overrides = valuesDiffer && !auto;
  // a replay runs the last run's values, not the ones given now
  const runOnly = overrides && !replays;

  // never existing.definition itself, which a lookup may hand to others
  let definition = existing.definition;
  const runOnlyArguments: string[] = [];
  if (saves || runOnly) {
    if (unvouched.length > 0) {
      return {
        ok: false,
        error: validationFailed(
          unvouchedGlobalArgsMessage(definitionName, unvouched, runOnly),
        ),
      };
    }
    const copy = runOnly
      ? upgradedForRun(existing.definition, modelDef)
      : Definition.fromData(existing.definition.toData());
    if (copy === undefined) {
      return {
        ok: false,
        error: validationFailed(upgradePendingMessage(definitionName)),
      };
    }
    definition = copy;
    const before = definition.globalArguments as Record<string, unknown>;
    for (const key of dropped) definition.removeGlobalArgument(key);
    for (const [key, value] of Object.entries(routedGlobal)) {
      if (runOnly && JSON.stringify(before[key]) !== JSON.stringify(value)) {
        runOnlyArguments.push(key);
      }
      definition.setGlobalArgument(key, value);
    }
  }
  // as stored, so an approval of its content still holds
  const asStored = overrides && runOnlyArguments.length === 0;
  if (asStored) definition = existing.definition;
  // checked even when the globals did not change, since a hand-edited
  // definition skips the save-time refusal; checks the persisted form after its
  // upgrade chain, never real values, which may hold plaintext
  const leakedArgs = new DefaultModelValidationService()
    .findLiteralSensitiveGlobals(definition, modelDef);
  if (leakedArgs.length > 0) {
    return {
      ok: false,
      error: validationFailed(
        literalSensitiveGlobalArgsMessage(leakedArgs),
      ),
    };
  }
  if (saves) {
    await deps.saveDefinition(existing.type, definition, false);
  }
  if (runOnlyArguments.length > 0) {
    await deps.authorizeRunOnlyArgs(modelDef, definition, runOnlyArguments);
    const invalid = mergedGlobalArgsError(
      definition,
      modelDef,
      runOnlyArguments,
    );
    if (invalid) return { ok: false, error: invalid };
  }

  return {
    ok: true,
    definition: asStored
      ? definition
      : withRealGlobals(definition, routed.globalArguments),
    persistedDefinition: definition,
    modelType: existing.type,
    modelDef,
    created: false,
    ...(saves || runOnlyArguments.length > 0
      ? {
        definitionPath: deps.getDefinitionPath(
          existing.type,
          existing.definition.id,
          !saves,
        ),
      }
      : {}),
    routedInputs: routed,
    globalArgsUpdated: saves,
    ...(runOnlyArguments.length > 0 ? { runOnlyArguments } : {}),
    unheldTags: unheldCreationTags(creation?.tags, existing.definition.tags),
    authoredExpressions: storedExpressions,
  };
}

/**
 * authoredExpressions is the provenance of the inputs: unrestricted when an
 * operator typed them, else the workflow source's set; expressions outside it
 * are refused, not persisted. `replays` runs the last evaluated definition, so
 * arguments given over a models/ definition go unused
 */
export async function resolveOrCreateDefinition(
  deps: DirectExecutionDeps,
  typeArg: string,
  definitionName: string,
  methodName: string,
  inputs: Record<string, unknown>,
  resolvedType: ModelType,
  modelDef: ModelDefinition,
  explicitGlobalArgs?: Record<string, unknown>,
  lockDir?: string,
  authoredExpressions: AuthoredExpressions = "unrestricted",
  sensitiveValues?: RunSensitiveValues,
  provenance?: DirectInputsProvenance,
  creation?: CreationTags,
  replays = false,
): Promise<DirectExecutionResult> {
  const tagsRefusal = creationTagsRefusal(
    creation?.tags,
    () => "the requested definition tags",
  );
  if (tagsRefusal) {
    return {
      ok: false,
      error: wordedSwampError("validation_failed", tagsRefusal),
    };
  }
  let routed: RoutedInputs;
  let hiddenKeys: ReadonlySet<string> = new Set();
  if (explicitGlobalArgs) {
    const method = modelDef.methods[methodName];
    if (!method) {
      return {
        ok: false,
        error: {
          code: "unknown_method",
          message: `Unknown method '${methodName}'. Available methods: ${
            Object.keys(modelDef.methods).join(", ") || "none"
          }`,
        },
      };
    }
    const globalArgs = { ...explicitGlobalArgs };
    if (modelDef.globalArguments) {
      const coerced = coerceMethodArgs(
        globalArgs,
        modelDef.globalArguments,
      );
      Object.assign(globalArgs, coerced);
    }
    routed = {
      globalArguments: globalArgs,
      methodArguments: inputs,
    };
  } else {
    const routeResult = routeInputsBySchema(inputs, methodName, modelDef);
    if ("error" in routeResult) {
      return { ok: false, error: routeResult.error };
    }
    routed = routeResult;
    hiddenKeys = globalArgsHiddenByMethod(modelDef, methodName);
  }

  // A parent-scoped runtime expression only resolves against the run that
  // passed it in, so it can never live in a persisted definition.
  const scoped = extractExpressions(routed.globalArguments).filter((e) =>
    isDeferredExpression(e.celExpression)
  );
  if (scoped.length > 0) {
    const found = await deps.lookupDefinition(definitionName);
    const refusing = found &&
        !await deps.isAutoDefinition(found.definition, found.type)
      ? "run"
      : "persist";
    return {
      ok: false,
      error: validationFailed(
        `Refusing to ${refusing} definition '${definitionName}': global argument(s) ${
          scoped.map((e) => e.path).join(", ")
        } hold a runtime expression scoped to the calling workflow run (it reads the parent's inputs, self, run or steps), which a definition cannot hold. Pass a literal value, or an expression that does not read parent scope.`,
      ),
    };
  }

  // Global arguments as they are written: a sensitive value read through
  // data becomes the vault reference it came from. Those references are
  // swamp's own text, so they are vouched for alongside the authored set.
  const persisted = sensitiveValues
    ? toPersistedForm(routed.globalArguments, sensitiveValues)
    : { data: routed.globalArguments, writtenReferences: [] };
  const persistedGlobal = persisted.data;
  const vouched: AuthoredExpressions = authoredExpressions === "unrestricted"
    ? authoredExpressions
    : new Set([
      ...authoredExpressions,
      ...persisted.writtenReferences.map((ref) => vaultReferenceText(ref)),
    ]);

  const routedMap = provenance
    ? routedGlobalProvenance(
      routed.globalArguments,
      explicitGlobalArgs ?? inputs,
      explicitGlobalArgs ? provenance.globalArgs : provenance.inputs,
    )
    : ProvenanceMap.authored();
  const writtenReferenceTexts = new Set(
    persisted.writtenReferences.map((ref) => vaultReferenceText(ref)),
  );
  const dataRangeCheck = () =>
    findDataRangeGlobalArgExpressions(
      persistedGlobal,
      routed.globalArguments,
      routedMap,
      writtenReferenceTexts,
    );

  const existing = await withDiagnosticAttributes(
    { "swamp.diagnostic.lookup_attempt": "initial" },
    () => deps.lookupDefinition(definitionName),
  );

  if (existing) {
    // before anything is saved to it
    const refusal = deps.runRefusal?.(existing.definition.id);
    if (refusal !== undefined) throw refusal;
    return await adoptExistingDefinition(
      deps,
      existing,
      typeArg,
      definitionName,
      resolvedType,
      modelDef,
      routed,
      hiddenKeys,
      vouched,
      persistedGlobal,
      dataRangeCheck,
      creation,
      replays,
    );
  }

  // data recorded under the name with no definition is a run whose binding
  // was lost: a new id would leave it orphaned for good
  let refused: RefusedCreateReady | undefined;
  if (
    deps.findOrphanedOwners &&
    !isIntegrationModelType(resolvedType.normalized)
  ) {
    const orphaned = await deps.findOrphanedOwners(
      definitionName,
      resolvedType,
    );
    const found = orphaned.length === 1
      ? await deps.refusedCreates?.find(
        orphaned[0].modelType,
        orphaned[0].modelId,
      )
      : undefined;
    if (found?.kind === "ready") refused = found;
    else if (found?.kind === "unknown") {
      const { code, message } = found.error;
      return { ok: false, error: { code: code ?? "unknown", message } };
    } else if (found !== undefined) {
      return {
        ok: false,
        error: refusedCreateKept(definitionName, orphaned[0], found),
      };
    } else if (orphaned.length > 0) {
      return {
        ok: false,
        error: behaviorOrphaned(
          definitionName,
          orphaned,
          deps.orphansReconnectable,
          deps.datastoreUnchecked?.(),
          await deps.unreadableDefinitions?.(),
        ),
      };
    }
  }

  // Only a new definition must meet the naming rule; an existing one whose
  // name predates it was adopted above and stays runnable.
  const nameViolation = definitionNameViolation(definitionName);
  if (nameViolation) {
    return {
      ok: false,
      error: wordedSwampError(
        "validation_failed",
        wordedText((w) =>
          `Invalid ${w.noun} name: ${definitionName}. ${nameViolation}`
        ),
      ),
    };
  }

  if (modelDef.globalArguments) {
    const problem = globalArgsProblem(
      modelDef.globalArguments,
      routed.globalArguments,
    );
    if (problem !== undefined) {
      return {
        ok: false,
        error: validationFailed(
          `Invalid global arguments for type '${resolvedType.normalized}'${problem}`,
        ),
      };
    }
  }

  // refuse a literal sensitive global argument before persisting it in
  // cleartext; the persistence chokepoint enforces this too, but checking here
  // gives a typed error. Expression values pass
  const leakedArgs = findLiteralSensitiveGlobalArgs(
    modelDef.globalArguments,
    persistedGlobal,
  );
  if (leakedArgs.length > 0) {
    return {
      ok: false,
      error: validationFailed(literalSensitiveGlobalArgsMessage(leakedArgs)),
    };
  }
  const { stored: storedGlobal, refused: unvouched } = storableGlobalArgs(
    persistedGlobal,
    [
      ...findUnvouchedGlobalArgExpressions(persistedGlobal, vouched),
      ...dataRangeCheck(),
    ],
    sensitiveGlobalArgPaths(modelDef.globalArguments, persistedGlobal),
  );
  if (unvouched.length > 0) {
    return {
      ok: false,
      error: validationFailed(
        unvouchedGlobalArgsMessage(definitionName, unvouched),
      ),
    };
  }

  const createResult = async (): Promise<DirectExecutionResult> => {
    await creation?.recheck?.(undefined);
    const definition = Definition.create({
      id: isIntegrationModelType(resolvedType.normalized)
        ? await integrationDefinitionId(definitionName)
        : undefined,
      name: definitionName,
      type: resolvedType.normalized,
      typeVersion: modelDef.version,
      tags: creation && { ...creation.tags },
      globalArguments: storedGlobal,
    });
    await observeDiagnosticPhase("definition_save", {
      "swamp.diagnostic.definition_outcome": "created",
    }, () => deps.saveDefinition(resolvedType, definition, true));
    const refusedBefore = await deps.refusedCreates?.refusedBefore(
      resolvedType.normalized,
      definitionName,
    );
    return {
      ...(refusedBefore ? { refusedBefore } : {}),
      ok: true,
      definition: withRealGlobals(definition, routed.globalArguments),
      persistedDefinition: definition,
      modelType: resolvedType,
      modelDef,
      created: true,
      definitionPath: deps.getDefinitionPath(
        resolvedType,
        definition.id,
        false,
      ),
      routedInputs: routed,
      authoredExpressions: new Set(),
    };
  };

  const bringBack = async (
    { definition, type, recordedAt }: RefusedCreateReady,
  ): Promise<DirectExecutionResult> => {
    let saved = false;
    const create = async (saveType: ModelType, changed: Definition) => {
      await deps.saveDefinition(saveType, changed, true);
      saved = true;
    };
    const adopted = await adoptExistingDefinition(
      {
        ...deps,
        saveDefinition: create,
        isAutoDefinition: () => Promise.resolve(true),
      },
      { definition, type },
      typeArg,
      definitionName,
      resolvedType,
      modelDef,
      routed,
      hiddenKeys,
      vouched,
      persistedGlobal,
      dataRangeCheck,
      creation,
    );
    if (!adopted.ok) return adopted;
    if (!saved) await create(type, definition);
    // serve can go out of reach during the save, which then only queues it
    if (await deps.refusedCreates?.saved(definition.id) !== true) {
      return {
        ok: false,
        error: refusedCreateKept(
          definitionName,
          { modelType: type.normalized, modelId: definition.id },
          { kind: "offline" },
        ),
      };
    }
    return {
      ...adopted,
      broughtBack: {
        id: definition.id,
        ...(recordedAt === undefined ? {} : { recordedAt }),
      },
    };
  };

  const adoptRaceWinner = async (): Promise<DirectExecutionResult | null> => {
    // Re-check under lock — race losers adopt the winner's definition,
    // then apply their own global arguments to it: forEach iterations
    // sharing one modelName can each pass different globalArgs, so a
    // loser must not run with the winner's.
    const raceWinner = await withDiagnosticAttributes(
      { "swamp.diagnostic.lookup_attempt": "recheck" },
      () => deps.lookupDefinition(definitionName),
    );
    if (raceWinner) {
      return await adoptExistingDefinition(
        deps,
        raceWinner,
        typeArg,
        definitionName,
        resolvedType,
        modelDef,
        routed,
        hiddenKeys,
        // Compared and stored in persisted form, as on the fast path, so
        // the occurrences dataRangeCheck finds are positions in the value
        // that is stored.
        vouched,
        persistedGlobal,
        dataRangeCheck,
        creation,
        replays,
      );
    }
    return null;
  };

  // the lock orders this checkout's creates; another checkout's commit can
  // still come first, and its definition is then the one to run
  const adoptOrCreate = async (): Promise<DirectExecutionResult> => {
    for (let attempt = 1;; attempt++) {
      const adopted = await adoptRaceWinner();
      if (adopted !== null) return adopted;
      try {
        return await (refused === undefined
          ? createResult()
          : bringBack(refused));
      } catch (error) {
        if (!(error instanceof DefinitionNameTakenError)) {
          if (refused === undefined) throw error;
          // the definition may have landed since, from here or elsewhere
          await deps.refusedCreates?.refresh();
          const live = await adoptRaceWinner();
          if (live === null) throw error;
          return live;
        }
        if (attempt === MAX_CREATE_ATTEMPTS) {
          return {
            ok: false,
            error: { code: DEFINITION_NAME_TAKEN_CODE, message: error.message },
          };
        }
      }
    }
  };

  // Serialize auto-creation with a name-based file lock so concurrent
  // processes converge on a single definition instead of creating duplicates.
  if (lockDir) {
    const lock = createAutoDefinitionLock(lockDir, definitionName);
    try {
      return await lock.withLock(adoptOrCreate);
    } catch (e) {
      if (e instanceof LockTimeoutError) {
        return {
          ok: false,
          error: {
            code: "lock_timeout",
            message:
              `Timed out waiting for auto-definition lock on '${definitionName}'. ` +
              `Another process may be creating this definition.`,
          },
        };
      }
      throw e;
    }
  }

  return await adoptOrCreate();
}

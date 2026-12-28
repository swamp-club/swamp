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

import type { Definition } from "../../domain/definitions/definition.ts";
import {
  resolveStaleness,
  type StalenessState,
} from "../../domain/definitions/definition_staleness.ts";
export type { StalenessState };
import type { ModelDefinition } from "../../domain/models/model.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import type { ModelType } from "../../domain/models/model_type.ts";
import {
  type AutoDefinitionRecovery,
  type DefinitionLookupResult,
  findDefinitionByIdGlobal,
  findDefinitionByIdOrNameRecovering,
} from "../../domain/models/model_lookup.ts";
import type { RecordedDataOwner } from "../../domain/data/data_query_service.ts";
import { redactSensitiveValues } from "../../domain/models/sensitive_field_extractor.ts";
import { PromotionItem } from "../../domain/promotion/promotion_item.ts";
import { refusedSensitivePaths } from "../../domain/promotion/vault_reference_rule.ts";
import type { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import {
  type AdoptedView,
  invalidLifecycleView,
  isInvalidLifecycle,
  type LifecycleDefinition,
  type LifecycleIntent,
  type LifecycleRecord,
  type LifecycleView,
  lifecycleView,
  resolvedLifecycleGraph,
  resolveLifecycle,
  unreadableLifecycleView,
} from "../../domain/models/lifecycle.ts";
import {
  readLifecycleIntent,
  readLifecycleRecord,
} from "../../domain/models/lifecycle_store.ts";
import {
  type AdoptResult,
  adoptState,
} from "../../domain/models/lifecycle_adopt.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { behaviorNotFound, behaviorOrphaned } from "../errors.ts";
import type { UnreadableDefinitionsLookup } from "../unreadable_definitions.ts";
import { type LookupOptions, selectLookup } from "../lookup_by_id.ts";
import type { MethodDescribeData } from "../types/schema_helpers.ts";
import { modelTypeDetail } from "./type_detail.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
export interface ModelGetData {
  id: string;
  name: string;
  description?: string;
  type: string;
  version: number;
  tags: Record<string, string>;
  globalArguments: Record<string, unknown>;
  autoCreated?: boolean;
  /**
   * the type version this definition's global arguments were authored or
   * migrated for, as recorded in the definition; absent when it records none,
   * in which case the upgrade chain does not run
   */
  typeVersion?: string;
  currentTypeVersion?: string;
  staleness?: StalenessState;
  globalArgumentsSchema?: object;
  methods?: MethodDescribeData[];
  configuredMethods?: Record<
    string,
    { arguments: Record<string, unknown> }
  >;
  /**
   * the stored definition whole, vault references unmasked; only for a caller
   * mayReturnDefinition allows, and only when refusedSensitivePaths refuses nothing
   */
  definition?: Record<string, unknown>;
  /** present only for a behavior whose type has a lifecycle */
  lifecycle?: LifecycleView;
}

export interface ModelGetOptions extends LookupOptions {
  /** asked about the definition this call loaded; absent, none is returned */
  mayReturnDefinition?: (definition: Definition, type: ModelType) => boolean;
  withLifecycleGraph?: boolean;
}

export type ModelGetEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: ModelGetData }
  | { kind: "error"; error: SwampError };

type ModelGetLookupResult = {
  definition: Definition;
  type: ModelType;
  autoCreated?: boolean;
} | null;

export interface ModelGetDeps {
  lookupDefinition: (idOrName: string) => Promise<ModelGetLookupResult>;
  lookupDefinitionById?: (
    id: string,
    expectedName?: string,
  ) => Promise<ModelGetLookupResult>;
  getModelDef: (
    type: ModelType,
  ) => ModelDefinition | undefined | Promise<ModelDefinition | undefined>;
  /** a miss names the data still recorded under the name or id */
  findOrphanedOwners?: (
    idOrName: string,
  ) => Promise<readonly RecordedDataOwner[]>;
  orphansReconnectable?: boolean;
  datastoreUnchecked?: () => boolean;
  unreadableDefinitions?: UnreadableDefinitionsLookup;
  /** absent where no data repository is at hand; then no block is shown */
  readLifecycle?: (
    type: ModelType,
    modelId: string,
  ) => Promise<
    {
      record?: LifecycleRecord;
      intent?: LifecycleIntent;
      unreadable?: "_lifecycle" | "_lifecycle_intent";
    }
  >;
  /** runs the lifecycle's adopt for a behavior with no record */
  adoptLifecycle?: (
    lifecycle: LifecycleDefinition,
    type: ModelType,
    behavior: { id: string; name: string },
    resources: ModelDefinition["resources"],
  ) => Promise<AdoptResult>;
}

export async function createModelGetDeps(
  definitionRepo: YamlDefinitionRepository,
  options: {
    recover?: AutoDefinitionRecovery;
    findOrphanedOwners?: ModelGetDeps["findOrphanedOwners"];
    orphansReconnectable?: boolean;
    unreadableDefinitions?: UnreadableDefinitionsLookup;
    dataRepo?: UnifiedDataRepository;
  } = {},
): Promise<ModelGetDeps> {
  await modelRegistry.ensureLoaded();
  const withAutoCreated = async (
    result: DefinitionLookupResult | null,
  ): Promise<ModelGetLookupResult> => {
    if (!result) return null;
    const autoCreated = await definitionRepo.isAutoDefinition(
      result.definition,
      result.type,
    );
    return { ...result, autoCreated };
  };
  let unchecked = false;
  const onUnreachable = () => {
    unchecked = true;
  };
  return {
    datastoreUnchecked: () => unchecked,
    lookupDefinition: async (idOrName) =>
      withAutoCreated(
        await findDefinitionByIdOrNameRecovering(
          definitionRepo,
          idOrName,
          options.recover,
          undefined,
          onUnreachable,
        ),
      ),
    lookupDefinitionById: async (id, expectedName) => {
      const found = await findDefinitionByIdGlobal(
        definitionRepo,
        id,
        expectedName,
      );
      if (found || !options.recover) return withAutoCreated(found);
      const outcome = await options.recover({});
      if (outcome === "unreachable") onUnreachable();
      if (outcome !== "changed") return withAutoCreated(found);
      return withAutoCreated(
        await findDefinitionByIdGlobal(definitionRepo, id, expectedName),
      );
    },
    ...(options.findOrphanedOwners
      ? { findOrphanedOwners: options.findOrphanedOwners }
      : {}),
    ...(options.orphansReconnectable === undefined
      ? {}
      : { orphansReconnectable: options.orphansReconnectable }),
    ...(options.unreadableDefinitions
      ? { unreadableDefinitions: options.unreadableDefinitions }
      : {}),
    getModelDef: async (type) => {
      await modelRegistry.ensureTypeLoaded(type);
      return modelRegistry.get(type);
    },
    ...(options.dataRepo
      ? {
        readLifecycle: lifecycleReader(options.dataRepo),
        adoptLifecycle: lifecycleAdopter(options.dataRepo),
      }
      : {}),
  };
}

function lifecycleAdopter(
  repo: UnifiedDataRepository,
): NonNullable<ModelGetDeps["adoptLifecycle"]> {
  return (lifecycle, type, behavior, resources) =>
    adoptState(lifecycle, {
      repo,
      type,
      behavior,
      ...(resources ? { resources } : {}),
    });
}

function adoptedView(result: AdoptResult): AdoptedView | undefined {
  return result.kind === "none" ? undefined : result;
}

function lifecycleReader(
  repo: UnifiedDataRepository,
): NonNullable<ModelGetDeps["readLifecycle"]> {
  return async (type, modelId) => {
    const key = { repo, type, modelId };
    const record = await readLifecycleRecord(key);
    const intent = await readLifecycleIntent(key);
    return {
      ...(record.kind === "read" ? { record: record.value } : {}),
      ...(intent.kind === "read" ? { intent: intent.value } : {}),
      ...(record.kind === "unreadable"
        ? { unreadable: "_lifecycle" as const }
        : intent.kind === "unreadable"
        ? { unreadable: "_lifecycle_intent" as const }
        : {}),
    };
  };
}

// the rule checks the very content returned, never a second read of the store
function storedDefinition(
  ctx: LibSwampContext,
  definition: Definition,
  type: ModelType,
  modelDef: ModelDefinition | undefined,
): Record<string, unknown> | undefined {
  try {
    const item = PromotionItem.behavior(type.normalized, definition.toData());
    return refusedSensitivePaths(item, modelDef).length === 0
      ? { ...item.content }
      : undefined;
  } catch {
    // a schema's error can hold a value, so nothing of it is logged
    ctx.logger
      .debug`Left the stored definition out of the reply for ${definition.name}`;
    return undefined;
  }
}

export async function* modelGet(
  ctx: LibSwampContext,
  deps: ModelGetDeps,
  modelIdOrName: string,
  options: ModelGetOptions = {},
): AsyncIterable<ModelGetEvent> {
  yield* withGeneratorSpan(
    "swamp.model.get",
    { "model.id_or_name": modelIdOrName },
    (async function* () {
      yield { kind: "resolving" };

      const lookup = selectLookup(
        "model get",
        options.byId,
        deps.lookupDefinition,
        deps.lookupDefinitionById,
        options.expectedName,
      );
      const result = await lookup(modelIdOrName);
      if (!result) {
        const orphaned = await deps.findOrphanedOwners?.(modelIdOrName) ?? [];
        yield {
          kind: "error",
          error: orphaned.length > 0
            ? behaviorOrphaned(
              modelIdOrName,
              orphaned,
              deps.orphansReconnectable,
              deps.datastoreUnchecked?.(),
              await deps.unreadableDefinitions?.(),
            )
            : behaviorNotFound(modelIdOrName),
        };
        return;
      }

      const { definition, type: modelType, autoCreated } = result;
      const modelDef = await deps.getModelDef(modelType);

      // redact sensitive global arguments before they enter the read model so
      // every output mode and consumer inherits it; when the model type is
      // unavailable the schema is unknown and values pass through unredacted
      const globalArguments = modelDef?.globalArguments
        ? redactSensitiveValues(
          modelDef.globalArguments,
          definition.globalArguments,
        )
        : definition.globalArguments;

      const configuredMethods: Record<
        string,
        { arguments: Record<string, unknown> }
      > = {};
      for (const [name, methodData] of Object.entries(definition.methodData)) {
        if (methodData.arguments === undefined) continue;
        const schema = modelDef?.methods[name]?.arguments;
        configuredMethods[name] = {
          arguments: schema
            ? redactSensitiveValues(schema, methodData.arguments)
            : methodData.arguments,
        };
      }

      const data: ModelGetData = {
        id: definition.id,
        name: definition.name,
        description: definition.description,
        type: modelType.normalized,
        version: definition.version,
        tags: definition.tags,
        globalArguments,
        autoCreated: autoCreated || undefined,
        typeVersion: definition.typeVersion,
        currentTypeVersion: modelDef?.version,
        staleness: modelDef
          ? resolveStaleness(
            definition.typeVersion,
            modelDef.version,
            (modelDef.upgrades ?? []).map((u) => u.toVersion),
          ).state
          : undefined,
        ...modelTypeDetail(modelDef),
        configuredMethods: Object.keys(configuredMethods).length > 0
          ? configuredMethods
          : undefined,
      };

      // the behavior's own type: attachments are recorded by it
      const resolved = modelDef
        ? resolveLifecycle(
          { type: modelType, lifecycle: modelDef.lifecycle },
          definition,
        )
        : undefined;
      if (resolved && isInvalidLifecycle(resolved)) {
        data.lifecycle = invalidLifecycleView(resolved);
      } else if (resolved && deps.readLifecycle) {
        const { record, intent, unreadable } = await deps.readLifecycle(
          modelType,
          definition.id,
        );
        const adopted = !unreadable && record === undefined &&
            resolved.lifecycle.adopt !== undefined && deps.adoptLifecycle
          ? adoptedView(
            await deps.adoptLifecycle(
              resolved.lifecycle,
              modelType,
              { id: definition.id, name: definition.name },
              modelDef!.resources,
            ),
          )
          : undefined;
        const view = unreadable
          ? unreadableLifecycleView(definition.name, unreadable)
          : lifecycleView(
            resolved.lifecycle,
            record,
            intent,
            Object.keys(modelDef!.methods),
            definition.name,
            adopted,
          );
        data.lifecycle = {
          ...view,
          owner: resolved.owner,
          ...(resolved.select === undefined ? {} : { select: resolved.select }),
          ...(options.withLifecycleGraph
            ? { graph: resolvedLifecycleGraph(resolved, modelDef!.methods) }
            : {}),
        };
      }

      if (options.mayReturnDefinition?.(definition, modelType)) {
        const stored = storedDefinition(ctx, definition, modelType, modelDef);
        if (stored !== undefined) data.definition = stored;
      }

      yield { kind: "completed", data };
    })(),
  );
}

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
  createDefinitionId,
  Definition,
  type DefinitionId,
} from "../../domain/definitions/definition.ts";
import type { RecordedDataOwner } from "../../domain/data/data_query_service.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import {
  findDefinitionByIdGlobal,
  findDefinitionByIdOrName,
} from "../../domain/models/model_lookup.ts";
import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";
import type { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import type { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { recordedOwnerFinder } from "../data/recorded_owner.ts";
import type { LibSwampContext } from "../context.ts";
import { isSwampError, type SwampError, validationFailed } from "../errors.ts";

export interface ModelReconnectDeps {
  lookupDefinition: (
    name: string,
  ) => Promise<{ definition: Definition; type: ModelType } | null>;
  /** whether a live definition holds the id, under any name */
  definitionHoldsId: (id: string) => Promise<boolean>;
  isAutoDefinition: (
    definition: Definition,
    type: ModelType,
  ) => Promise<boolean>;
  findRecordedOwners: (name: string) => Promise<readonly RecordedDataOwner[]>;
  countData: (type: ModelType, id: DefinitionId) => Promise<number>;
  typeVersion: (type: ModelType) => Promise<string | undefined>;
  saveDefinition: (type: ModelType, definition: Definition) => Promise<void>;
  deleteDefinition: (
    type: ModelType,
    id: DefinitionId,
    name: string,
  ) => Promise<void>;
}

export interface ModelReconnectInput {
  name: string;
  id?: string;
}

export interface ModelReconnectBinding {
  id: string;
  dataCount: number;
}

export interface ModelReconnectPlan {
  name: string;
  type: string;
  current: ModelReconnectBinding | null;
  target: ModelReconnectBinding;
  alreadyConnected: boolean;
  /** where the definition written takes its body from */
  source: "current" | "minimal";
}

export interface ModelReconnectData extends ModelReconnectPlan {
  written: boolean;
}

export type ModelReconnectEvent =
  | { kind: "completed"; data: ModelReconnectData }
  | { kind: "error"; error: SwampError };

function reconnectRefused(code: string, message: string): SwampError {
  return { code, message };
}

/**
 * the id to bind a name to must hold data recorded under that same name and
 * no live definition, so a reconnect never takes another behavior's run
 */
export async function modelReconnectPlan(
  ctx: LibSwampContext,
  deps: ModelReconnectDeps,
  input: ModelReconnectInput,
): Promise<{
  plan: ModelReconnectPlan;
  definition: Definition;
  replaced: Definition | null;
}> {
  const { name } = input;
  const current = await deps.lookupDefinition(name);
  if (
    current && !(await deps.isAutoDefinition(current.definition, current.type))
  ) {
    throw reconnectRefused(
      "reconnect_refused",
      `${name} is an authored definition in models/; reconnect only rebinds ` +
        `a definition swamp created on a run. Edit it instead.`,
    );
  }
  const owners = (await deps.findRecordedOwners(name)).filter((owner) =>
    owner.modelName === name &&
    (current === null || owner.modelType === current.type.normalized)
  );
  let chosen: RecordedDataOwner | undefined;
  if (input.id !== undefined) {
    chosen = owners.find((owner) => owner.modelId === input.id);
    if (!chosen) {
      throw reconnectRefused(
        "reconnect_refused",
        `No data is recorded for ${name} under ${input.id}; reconnect binds ` +
          `a name only to an id that holds its data.`,
      );
    }
  } else {
    const candidates: RecordedDataOwner[] = [];
    for (const owner of owners) {
      // a renamed behavior keeps its id: its data is no orphan of this name
      if (
        owner.modelId !== current?.definition.id &&
        !(await deps.definitionHoldsId(owner.modelId))
      ) {
        candidates.push(owner);
      }
    }
    if (candidates.length === 0) {
      throw reconnectRefused(
        "reconnect_nothing_to_do",
        current
          ? `${name} is bound to ${current.definition.id} and no other id ` +
            `holds data recorded under the name; nothing to reconnect.`
          : `No data is recorded under the name ${name}; nothing to reconnect.`,
      );
    }
    if (candidates.length > 1) {
      throw validationFailed(
        `Data for ${name} is recorded under ${candidates.length} ids: ${
          candidates.map((c) => `${c.modelId} (${c.modelType})`).join(", ")
        }. Pass the one to keep with --id.`,
        { name, candidates: candidates.map((c) => ({ ...c })) },
      );
    }
    chosen = candidates[0];
  }

  const type = ModelType.create(chosen.modelType);
  const targetId = createDefinitionId(chosen.modelId);
  const alreadyConnected = current?.definition.id === targetId;
  if (!alreadyConnected && await deps.definitionHoldsId(targetId)) {
    throw reconnectRefused(
      "reconnect_refused",
      `${targetId} is held by another definition; reconnect binds a name ` +
        `only to an id no definition holds.`,
    );
  }

  // never the evaluated copy: it holds resolved values, which a stored
  // definition must keep as the expressions they came from
  let definition: Definition;
  let source: ModelReconnectPlan["source"];
  if (alreadyConnected && current) {
    definition = current.definition;
    source = "current";
  } else if (current) {
    definition = Definition.fromData({
      ...current.definition.toData(),
      id: targetId,
    });
    source = "current";
  } else {
    definition = Definition.create({
      id: targetId,
      name,
      type: type.normalized,
      typeVersion: await deps.typeVersion(type),
      globalArguments: {},
    });
    source = "minimal";
  }

  ctx.logger.debug`Reconnect ${name} to ${targetId} from ${source}`;
  const plan: ModelReconnectPlan = {
    name,
    type: type.normalized,
    current: current
      ? {
        id: current.definition.id,
        dataCount: await deps.countData(current.type, current.definition.id),
      }
      : null,
    target: { id: targetId, dataCount: await deps.countData(type, targetId) },
    alreadyConnected,
    source,
  };
  return { plan, definition, replaced: current?.definition ?? null };
}

export async function* modelReconnect(
  ctx: LibSwampContext,
  deps: ModelReconnectDeps,
  input: ModelReconnectInput & {
    write: boolean;
    /** the binding the caller previewed and locked; another one is refused */
    expectedCurrentId?: string | null;
  },
): AsyncIterable<ModelReconnectEvent> {
  let planned: Awaited<ReturnType<typeof modelReconnectPlan>>;
  try {
    planned = await modelReconnectPlan(ctx, deps, input);
  } catch (error) {
    if (isSwampError(error)) {
      yield { kind: "error", error };
      return;
    }
    throw error;
  }
  const { plan, definition, replaced } = planned;
  const currentId = plan.current?.id ?? null;
  if (
    input.expectedCurrentId !== undefined &&
    currentId !== input.expectedCurrentId
  ) {
    yield {
      kind: "error",
      error: reconnectRefused(
        "reconnect_refused",
        `${plan.name} is now bound to ${
          currentId ?? "no definition"
        }, not the ${
          input.expectedCurrentId ?? "missing binding"
        } shown before; run reconnect again to see the new plan.`,
      ),
    };
    return;
  }
  if (!input.write || plan.alreadyConnected) {
    yield { kind: "completed", data: { ...plan, written: false } };
    return;
  }
  const type = ModelType.create(plan.type);
  if (replaced) {
    // a name outside the filename-safe rule is stored under its id, which the
    // save would not overwrite
    await deps.deleteDefinition(type, replaced.id, plan.name);
  }
  try {
    await deps.saveDefinition(type, definition);
  } catch (error) {
    // the name keeps the binding it had rather than none
    if (replaced) {
      try {
        await deps.saveDefinition(type, replaced);
      } catch (restoreError) {
        ctx.logger
          .error`${plan.name} is bound to no definition: restoring ${replaced.id} failed: ${restoreError}`;
      }
    }
    throw error;
  }
  yield { kind: "completed", data: { ...plan, written: true } };
}

export async function createModelReconnectDeps(repos: {
  definitionRepo: YamlDefinitionRepository;
  autoDefinitionRepo: YamlDefinitionRepository;
  dataRepo: UnifiedDataRepository;
  catalogStore: CatalogStore;
}): Promise<ModelReconnectDeps> {
  await modelRegistry.ensureLoaded();
  const recorded = recordedOwnerFinder(repos.catalogStore, repos.dataRepo);
  return {
    lookupDefinition: (name) =>
      findDefinitionByIdOrName(repos.definitionRepo, name),
    definitionHoldsId: async (id) =>
      (await findDefinitionByIdGlobal(repos.definitionRepo, id)) !== null,
    isAutoDefinition: (definition, type) =>
      repos.definitionRepo.isAutoDefinition(definition, type),
    findRecordedOwners: async (name) => recorded ? await recorded(name) : [],
    countData: async (type, id) =>
      (await repos.dataRepo.findAllForModel(type, id)).length,
    typeVersion: async (type) => {
      await modelRegistry.ensureTypeLoaded(type);
      return modelRegistry.get(type)?.version;
    },
    saveDefinition: (type, definition) =>
      repos.autoDefinitionRepo.save(type, definition),
    deleteDefinition: (type, id, name) =>
      repos.autoDefinitionRepo.delete(type, id, name),
  };
}

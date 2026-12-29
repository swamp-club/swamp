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
  isInvalidLifecycle,
  type LifecycleDefinition,
  type LifecycleTrigger,
  resolveLifecycle,
} from "../domain/models/lifecycle.ts";
import {
  listLifecycleRecordVersions,
  readLifecycleRecordVersion,
  readLifecycleRecordVersioned,
} from "../domain/models/lifecycle_store.ts";
import {
  createDefinitionId,
  type Definition,
} from "../domain/definitions/definition.ts";
import type { ModelDefinition, ModelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type {
  TimerBehavior,
  VersionedLifecycleRead,
} from "./lifecycle_timer_index.ts";
import {
  type TriggerDeclarations,
  triggerDeclarations,
  type TriggerWatch,
} from "./lifecycle_trigger_service.ts";

const logger = getSwampLogger(["serve", "lifecycle-triggers"]);

function triggersOf(lifecycle: LifecycleDefinition | undefined) {
  return lifecycle?.triggers ?? [];
}

/**
 * the loaded types whose own or attached lifecycle declares triggers, after
 * loading every type the catalog says may carry a lifecycle or cannot answer for
 */
export async function loadedTriggerTypes(
  registry: ModelRegistry,
): Promise<string[]> {
  const { bearing, unverified } = registry.lifecycleBearingTypes();
  for (const type of [...bearing, ...unverified]) {
    // a registered type too: the extension attaching its lifecycle may still be loading
    try {
      await registry.getOrLoad(type);
    } catch (error) {
      logger
        .warn`Loading ${type} to find its lifecycle triggers failed: ${error}`;
    }
  }
  return [...lifecycleTriggerDeclarations(registry).types];
}

/** read from the types already loaded, so it loads none */
export function lifecycleTriggerDeclarations(
  registry: ModelRegistry,
): TriggerDeclarations {
  const declared: Array<[string, LifecycleTrigger[]]> = [];
  for (const type of registry.types()) {
    const definition = registry.get(type);
    if (definition === undefined) continue;
    const attached = [...registry.lifecycleAttachmentsOf(type).applied.values()]
      .flatMap((attachment) => triggersOf(attachment.lifecycle));
    declared.push([
      type.normalized,
      [...triggersOf(definition.lifecycle), ...attached],
    ]);
  }
  return triggerDeclarations(declared);
}

function watchOfDefinition(
  source: ModelDefinition,
  definition: Definition,
): TriggerWatch | undefined {
  const resolved = resolveLifecycle(source, {
    name: definition.name,
    tags: definition.tags,
  });
  if (resolved === undefined || isInvalidLifecycle(resolved)) return undefined;
  return {
    behavior: {
      id: definition.id,
      name: definition.name,
      type: source.type.normalized,
      tags: definition.tags,
    },
    definition,
    lifecycle: resolved.lifecycle,
  };
}

/** the watch of one behavior, for one created since the behaviors were last listed */
export function lifecycleTriggerWatch(
  registry: ModelRegistry,
  repoContext: Pick<RepositoryContext, "definitionRepo">,
): (type: string, id: string) => Promise<TriggerWatch | undefined> {
  return async (type, id) => {
    const source = await registry.getOrLoad(type);
    if (source === undefined) return undefined;
    const definition = await repoContext.definitionRepo.findById(
      ModelType.create(type),
      createDefinitionId(id),
    );
    return definition === null
      ? undefined
      : watchOfDefinition(source, definition);
  };
}

/**
 * each behavior of a trigger-bearing type whose own lifecycle has triggers;
 * with sources, also every behavior of a type another type's trigger names
 */
export function lifecycleTriggerWatches(
  registry: ModelRegistry,
  repoContext: Pick<RepositoryContext, "definitionRepo">,
): (includeSources: boolean) => Promise<TriggerWatch[]> {
  return async (includeSources) => {
    const watches: TriggerWatch[] = [];
    const watchType = async (type: string, needTriggers: boolean) => {
      const source = registry.get(type);
      if (source === undefined) return;
      let definitions;
      try {
        definitions = await repoContext.definitionRepo.findAllIncludingAuto(
          ModelType.create(type),
        );
      } catch (error) {
        logger
          .warn`Listing behaviors of ${type} for lifecycle triggers failed: ${error}`;
        return;
      }
      for (const definition of definitions) {
        const watch = watchOfDefinition(source, definition);
        if (watch === undefined) continue;
        if (needTriggers && triggersOf(watch.lifecycle).length === 0) continue;
        watches.push(watch);
      }
    };
    const triggerTypes = await loadedTriggerTypes(registry);
    for (const type of triggerTypes) await watchType(type, true);
    if (includeSources) {
      const watched = new Set(triggerTypes);
      // named by declaration, so a source is watched before its first target exists
      const { onOtherType } = lifecycleTriggerDeclarations(registry);
      for (const type of onOtherType.keys()) {
        if (watched.has(type)) continue;
        try {
          await registry.getOrLoad(type);
        } catch (error) {
          logger
            .warn`Loading ${type} to watch its transitions for triggers failed: ${error}`;
          continue;
        }
        await watchType(type, false);
      }
    }
    return watches;
  };
}

export function lifecycleTriggerRecordReader(
  repoContext: Pick<RepositoryContext, "unifiedDataRepo">,
): (behavior: TimerBehavior) => Promise<VersionedLifecycleRead> {
  return (behavior) =>
    readLifecycleRecordVersioned({
      repo: repoContext.unifiedDataRepo,
      type: ModelType.create(behavior.type),
      modelId: behavior.id,
    });
}

export function lifecycleTriggerVersionReader(
  repoContext: Pick<RepositoryContext, "unifiedDataRepo">,
): {
  readVersions(behavior: TimerBehavior): Promise<number[]>;
  readVersion(
    behavior: TimerBehavior,
    version: number,
  ): Promise<VersionedLifecycleRead>;
} {
  const key = (behavior: TimerBehavior) => ({
    repo: repoContext.unifiedDataRepo,
    type: ModelType.create(behavior.type),
    modelId: behavior.id,
  });
  return {
    readVersions: (behavior) => listLifecycleRecordVersions(key(behavior)),
    readVersion: (behavior, version) =>
      readLifecycleRecordVersion(key(behavior), version),
  };
}

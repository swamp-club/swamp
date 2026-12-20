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
  resolveLifecycle,
} from "../domain/models/lifecycle.ts";
import {
  listLifecycleRecordVersions,
  readLifecycleRecordVersion,
  readLifecycleRecordVersioned,
} from "../domain/models/lifecycle_store.ts";
import type { ModelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type {
  TimerBehavior,
  VersionedLifecycleRead,
} from "./lifecycle_timer_index.ts";
import type { TriggerWatch } from "./lifecycle_trigger_service.ts";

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
    if (registry.get(type) !== undefined) continue;
    try {
      await registry.getOrLoad(type);
    } catch (error) {
      logger
        .warn`Loading ${type} to find its lifecycle triggers failed: ${error}`;
    }
  }
  const types: string[] = [];
  for (const type of registry.types()) {
    const definition = registry.get(type);
    if (definition === undefined) continue;
    const attached = [...registry.lifecycleAttachmentsOf(type).applied.values()]
      .some((attachment) => triggersOf(attachment.lifecycle).length > 0);
    if (triggersOf(definition.lifecycle).length > 0 || attached) {
      types.push(type.normalized);
    }
  }
  return types;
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
    const sourceTypes = new Set<string>();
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
        const resolved = resolveLifecycle(source, {
          name: definition.name,
          tags: definition.tags,
        });
        if (resolved === undefined || isInvalidLifecycle(resolved)) continue;
        const triggers = triggersOf(resolved.lifecycle);
        if (needTriggers && triggers.length === 0) continue;
        for (const trigger of triggers) {
          if ("transition" in trigger.on && trigger.on.transition.type) {
            sourceTypes.add(
              ModelType.create(trigger.on.transition.type).normalized,
            );
          }
        }
        watches.push({
          behavior: {
            id: definition.id,
            name: definition.name,
            type: ModelType.create(type).normalized,
            tags: definition.tags,
          },
          definition,
          lifecycle: resolved.lifecycle,
        });
      }
    };
    const triggerTypes = await loadedTriggerTypes(registry);
    for (const type of triggerTypes) await watchType(type, true);
    if (includeSources) {
      const watched = new Set(triggerTypes);
      for (const type of sourceTypes) {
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

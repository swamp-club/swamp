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
  isUnrecordedIntent,
  LIFECYCLE_ERROR_CODES,
  LIFECYCLE_INTENT_NAME,
  LIFECYCLE_RECORD_NAME,
  type LifecycleIntent,
  LifecycleIntentSchema,
  type LifecycleRecord,
  LifecycleRecordSchema,
  resolveLifecycle,
} from "../../domain/models/lifecycle.ts";
import { adoptState } from "../../domain/models/lifecycle_adopt.ts";
import { LIFECYCLE_TYPE_UNLOADED_CODE } from "../../domain/expressions/lifecycle_namespace.ts";
import type { ModelDefinition } from "../../domain/models/model.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { DataQueryService } from "../../domain/data/data_query_service.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import type { UnifiedDataRepository } from "../../domain/data/repositories.ts";

/** the state a filter asks for when a behavior's state cannot be determined */
export const UNKNOWN_LIFECYCLE_STATE = "unknown";

/** an initial state --adopt was asked for but not allowed to run adopt on */
export const ADOPT_NOT_PERMITTED = "adopt_not_permitted";

export type LifecycleStateReason =
  | typeof LIFECYCLE_ERROR_CODES.lifecycleChanged
  | typeof LIFECYCLE_ERROR_CODES.lifecycleInvalid
  | typeof LIFECYCLE_ERROR_CODES.transitionLost
  | typeof LIFECYCLE_ERROR_CODES.notSelected
  | typeof LIFECYCLE_TYPE_UNLOADED_CODE
  | typeof ADOPT_NOT_PERMITTED;

export interface BehaviorLifecycleState {
  /** null when the state cannot be determined; reason says why */
  state: string | null;
  noRecord?: true;
  reason?: LifecycleStateReason;
  /**
   * with lifecycle_transition_lost, the move that has no record: its run may
   * still be in progress
   */
  pending?: { method: string; from: string; to: string; startedAt: string };
}

export interface LifecycleStatesDefinition {
  id: string;
  name: string;
  type: string;
  tags: Readonly<Record<string, string>>;
  /** made by running its type by name; adopt never runs for it */
  autoCreated?: true;
}

export interface LifecycleStatesDeps {
  bearingTypes(): { bearing: Set<string>; unverified: Set<string> };
  /** loads an unverified type, to learn whether it carries a lifecycle */
  typeDefinition(type: string): Promise<ModelDefinition | undefined>;
  /** latest rows only; attributes are read only when asked for */
  queryLatest(
    predicate: string,
    withAttributes: boolean,
  ): Promise<
    Array<
      {
        modelType: string;
        modelId: string;
        attributes?: Record<string, unknown>;
      }
    >
  >;
  adoptState(
    definition: ModelDefinition,
    behavior: { id: string; name: string },
  ): ReturnType<typeof adoptState>;
}

export interface LifecycleStatesResult {
  /**
   * by the definition passed in, only those whose state is one of the
   * requested. Not by id: a copied file keeps its id, whatever name or type it
   * is given
   */
  states: Map<LifecycleStatesDefinition, BehaviorLifecycleState>;
  /**
   * requested states no behavior's lifecycle declares; empty whenever any
   * type failed to load or any behavior's lifecycle could not be read, since
   * the states it would declare are unknown
   */
  undeclared: string[];
  /** auto-definitions adopt would have run for, had they been in models/ */
  adoptLeftOut?: number;
}

export interface LifecycleStatesInput {
  states: readonly string[];
  adopt?: boolean;
  /**
   * every behavior of the repo, for the declared states only; absent, the
   * candidates themselves. Records are read for the candidates alone
   */
  allDefinitions?: readonly LifecycleStatesDefinition[];
  /** absent, adopt runs for every candidate; serve allows it only where run is */
  mayAdopt?: (definition: LifecycleStatesDefinition) => boolean;
}

function key(type: string, id: string): string {
  return `${type}\u0000${id}`;
}

function anyOf(field: string, values: Iterable<string>): string {
  return `(${
    [...values].map((v) => `${field} == ${JSON.stringify(v)}`).join(" || ")
  })`;
}

/**
 * the state of each definition whose state is one of `states`; a
 * definition of a type without a lifecycle is never returned
 */
export async function lookUpLifecycleStates(
  deps: LifecycleStatesDeps,
  definitions: readonly LifecycleStatesDefinition[],
  input: LifecycleStatesInput,
): Promise<LifecycleStatesResult> {
  const wanted = new Set(input.states);
  const wantUnknown = wanted.has(UNKNOWN_LIFECYCLE_STATE);
  const matches = new Map<LifecycleStatesDefinition, BehaviorLifecycleState>();

  const { bearing, unverified } = deps.bearingTypes();
  const sources = new Map<string, ModelDefinition>();
  const unloaded = new Set<string>();
  const everyDefinition = input.allDefinitions ?? definitions;
  for (const type of new Set(everyDefinition.map((d) => d.type))) {
    if (!bearing.has(type) && !unverified.has(type)) continue;
    let def: ModelDefinition | undefined;
    try {
      def = await deps.typeDefinition(type);
    } catch {
      // one broken extension leaves its own behaviors unknown, not the search
      unloaded.add(type);
      continue;
    }
    if (def === undefined) continue;
    if (
      resolveLifecycle({ type: def.type, lifecycle: def.lifecycle }) ===
        undefined
    ) {
      continue;
    }
    sources.set(type, def);
  }
  // per behavior, as the gate resolves it: a type-level resolution ignores
  // each attachment's select and reads two disjoint ones as invalid
  const declared = new Set<string>();
  let unreadable = unloaded.size > 0;
  for (const definition of everyDefinition) {
    const source = sources.get(definition.type);
    if (source === undefined) continue;
    const resolved = resolveLifecycle(
      { type: source.type, lifecycle: source.lifecycle },
      definition,
    );
    if (resolved === undefined) continue;
    if (isInvalidLifecycle(resolved)) {
      unreadable = true;
      continue;
    }
    for (const state of resolved.lifecycle.states) declared.add(state);
  }
  const undeclared = unreadable
    ? []
    : [...wanted].filter((state) =>
      state !== UNKNOWN_LIFECYCLE_STATE && !declared.has(state)
    );
  if (wantUnknown) {
    for (const definition of definitions) {
      if (unloaded.has(definition.type)) {
        matches.set(definition, {
          state: null,
          reason: LIFECYCLE_TYPE_UNLOADED_CODE,
        });
      }
    }
  }
  const candidates = definitions.filter((d) => sources.has(d.type));
  if (candidates.length === 0) return { states: matches, undeclared };
  const types = anyOf("modelType", sources.keys());
  const recordName = `name == ${JSON.stringify(LIFECYCLE_RECORD_NAME)}`;

  const withRecord = new Set(
    (await deps.queryLatest(`${recordName} && ${types}`, false))
      .map((row) => key(row.modelType, row.modelId)),
  );
  const named = [...wanted].filter((s) => s !== UNKNOWN_LIFECYCLE_STATE);
  const records = new Map<string, LifecycleRecord | null>();
  const readRecords = async (predicate: string) => {
    for (const row of await deps.queryLatest(predicate, true)) {
      const parsed = LifecycleRecordSchema.safeParse(row.attributes);
      records.set(
        key(row.modelType, row.modelId),
        parsed.success ? parsed.data : null,
      );
    }
  };
  if (wantUnknown) {
    await readRecords(`${recordName} && ${types}`);
  } else if (named.length > 0 && withRecord.size > 0) {
    await readRecords(
      `${recordName} && ${types} && ${anyOf("attributes.state", named)}`,
    );
  }

  const intents = new Map<string, LifecycleIntent>();
  for (
    const row of await deps.queryLatest(
      `name == ${JSON.stringify(LIFECYCLE_INTENT_NAME)} && ${types} && ` +
        `attributes.settled == false`,
      true,
    )
  ) {
    const parsed = LifecycleIntentSchema.safeParse(row.attributes);
    if (parsed.success) {
      intents.set(key(row.modelType, row.modelId), parsed.data);
    }
  }
  const keep = (
    definition: LifecycleStatesDefinition,
    found: BehaviorLifecycleState,
  ) => {
    if (wanted.has(found.state ?? UNKNOWN_LIFECYCLE_STATE)) {
      matches.set(definition, found);
    }
  };
  const unknown = (reason: LifecycleStateReason): BehaviorLifecycleState => ({
    state: null,
    reason,
  });

  let adoptLeftOut = 0;
  for (const definition of candidates) {
    const source = sources.get(definition.type)!;
    const k = key(definition.type, definition.id);
    const hasRecord = withRecord.has(k);
    const resolved = resolveLifecycle(
      { type: source.type, lifecycle: source.lifecycle },
      definition,
    );
    if (resolved === undefined) {
      if (hasRecord) {
        keep(definition, unknown(LIFECYCLE_ERROR_CODES.notSelected));
      }
      continue;
    }
    if (isInvalidLifecycle(resolved)) {
      keep(definition, unknown(LIFECYCLE_ERROR_CODES.lifecycleInvalid));
      continue;
    }
    const record = records.get(k);
    // unread: its state is none of the named ones and unknown was not asked,
    // so it cannot match whatever its intent says
    if (hasRecord && record === undefined) continue;
    const intent = intents.get(k);
    if (isUnrecordedIntent(intent, record ?? undefined)) {
      const { method, from, to, startedAt } = intent;
      keep(definition, {
        ...unknown(LIFECYCLE_ERROR_CODES.transitionLost),
        pending: { method, from, to, startedAt },
      });
      continue;
    }
    if (record !== undefined) {
      if (
        record === null ||
        record.lifecycleOwner !== resolved.owner ||
        !resolved.lifecycle.states.includes(record.state)
      ) {
        keep(definition, unknown(LIFECYCLE_ERROR_CODES.lifecycleChanged));
      } else {
        keep(definition, { state: record.state });
      }
      continue;
    }
    if (
      input.adopt === true && resolved.lifecycle.adopt !== undefined &&
      definition.autoCreated
    ) {
      adoptLeftOut++;
      keep(definition, { state: resolved.lifecycle.initial, noRecord: true });
      continue;
    }
    if (
      input.adopt === true && resolved.lifecycle.adopt !== undefined &&
      input.mayAdopt?.(definition) === false
    ) {
      keep(definition, {
        state: resolved.lifecycle.initial,
        noRecord: true,
        reason: ADOPT_NOT_PERMITTED,
      });
      continue;
    }
    if (input.adopt === true && resolved.lifecycle.adopt !== undefined) {
      const adopted = await deps.adoptState(
        { ...source, lifecycle: resolved.lifecycle },
        { id: definition.id, name: definition.name },
      );
      if (adopted.kind === "invalid") {
        keep(definition, unknown(LIFECYCLE_ERROR_CODES.lifecycleInvalid));
        continue;
      }
      if (adopted.kind === "adopted") {
        keep(definition, { state: adopted.state, noRecord: true });
        continue;
      }
    }
    keep(definition, { state: resolved.lifecycle.initial, noRecord: true });
  }
  return { states: matches, undeclared, adoptLeftOut };
}

/** every type a behavior in a lifecycle state can have */
export function lifecycleTypes(): ModelType[] {
  const { bearing, unverified } = modelRegistry.lifecycleBearingTypes();
  return [...bearing, ...unverified].map((type) => ModelType.create(type));
}

export function createLifecycleStatesDeps(
  queryService: DataQueryService,
  dataRepo: UnifiedDataRepository,
): LifecycleStatesDeps {
  return {
    bearingTypes: () => modelRegistry.lifecycleBearingTypes(),
    typeDefinition: (type) => modelRegistry.getOrLoad(ModelType.create(type)),
    queryLatest: async (predicate, withAttributes) => {
      const rows = await queryService.query(
        predicate,
        withAttributes ? { loadAttributes: true } : undefined,
      ) as DataRecord[];
      return rows.map((row) => ({
        modelType: row.modelType,
        modelId: row.modelId,
        ...(withAttributes ? { attributes: row.attributes } : {}),
      }));
    },
    adoptState: (definition, behavior) =>
      adoptState(definition.lifecycle!, {
        repo: dataRepo,
        type: definition.type,
        behavior,
        ...(definition.resources ? { resources: definition.resources } : {}),
      }),
  };
}

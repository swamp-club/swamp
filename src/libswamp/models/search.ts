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

import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import { matchBehavior } from "../../domain/models/behavior_match.ts";
import { parseBehaviorQuery } from "../../domain/models/behavior_query.ts";
import {
  type BehaviorWorkspace,
  createBehaviorSummary,
} from "../../domain/models/behavior_summary.ts";
import {
  lookUpCurrentWorkspace,
  lookUpRegisteredWorkspaceNames,
} from "../workspace/current_workspace.ts";
import type {
  BehaviorLifecycleState,
  LifecycleStatesDefinition,
  LifecycleStatesInput,
  LifecycleStatesResult,
} from "./lifecycle_states.ts";
import {
  BEHAVIOR_SEARCH_FOREIGN_FILTERS,
  type SearchScopeWarning,
  searchScopeWarnings,
} from "../../domain/workspace/search_scope_warnings.ts";

export interface ModelSearchItem {
  id: string;
  name: string;
  type: string;
  description?: string;
  tags?: Record<string, string>;
  /** the current repo's registered name; never its folder */
  workspace?: string;
  /** made by running its type by name, so it has no file under models/ */
  autoCreated?: true;
  /** present only on a search filtered by state */
  lifecycle?: BehaviorLifecycleState;
}

export type ModelSearchStateItem = ModelSearchItem;

export interface ModelSearchData {
  query: string;
  results: ModelSearchItem[];
  /** absent from an older serve's reply */
  warnings?: SearchScopeWarning[];
  /** the --state filter applied, so an empty result can say so */
  state?: string[];
  /** auto-definitions were searched too; absent from an older serve's reply */
  includesAuto?: true;
}

export type ModelSearchEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: ModelSearchData }
  | { kind: "error"; error: SwampError };

export interface ModelSearchDefinition {
  definition: {
    id: string;
    name: string;
    description?: string;
    tags?: Record<string, string>;
  };
  type: { normalized: string };
}

export interface ModelSearchDeps {
  findAllGlobal(): Promise<ModelSearchDefinition[]>;
  /**
   * called only with state or includeAuto; "lifecycle" is those of types that
   * may carry a lifecycle, since no other can be in a state
   */
  findAutoDefinitions?: (
    scope: "all" | "lifecycle",
  ) => Promise<ModelSearchDefinition[]>;
  /** called only for a search filtered by state, which cannot read theirs */
  autoTypesNotInstalled?: () => Promise<readonly string[]>;
  isInternalType?: (type: string) => boolean;
  currentWorkspace?: () => Promise<BehaviorWorkspace | undefined>;
  /** left out over serve, so a remote caller never learns the host's other workspaces */
  registeredWorkspaceNames?: () => Promise<readonly string[]>;
  /** called only for a search filtered by state */
  lifecycleStates?: (
    definitions: readonly LifecycleStatesDefinition[],
    input: LifecycleStatesInput,
  ) => Promise<LifecycleStatesResult>;
}

export interface ModelSearchInput {
  query?: string;
  /** what warnings read, when the picker filters the typed text itself; defaults to query */
  scopeQuery?: string;
  includeInternal?: boolean;
  /** also searches auto-definitions; a search by state always does */
  includeAuto?: boolean;
  /** keeps only behaviors in one of these states; unknown selects undeterminable ones */
  state?: readonly string[];
  /** runs adopt for behaviors with no record; only with state */
  adopt?: boolean;
}

/**
 * Applying it to its own output changes nothing, so the renderer and serve may
 * filter results that were already filtered.
 */
export function filterModelSearchItems(
  items: readonly ModelSearchItem[],
  queryText: string | undefined,
): ModelSearchItem[] {
  const query = parseBehaviorQuery(queryText ?? "");
  return items.filter((item) =>
    matchBehavior(
      query,
      createBehaviorSummary({
        // matchBehavior reads only the workspace name
        ...(item.workspace !== undefined
          ? { workspace: { name: item.workspace, folder: "" } }
          : {}),
        id: item.id,
        name: item.name,
        type: item.type,
        ...(item.description !== undefined
          ? { description: item.description }
          : {}),
        tags: item.tags ?? {},
      }),
    )
  );
}

async function withStates(
  deps: ModelSearchDeps,
  items: readonly ModelSearchStateItem[],
  every: readonly ModelSearchStateItem[],
  state: readonly string[],
  adopt: boolean | undefined,
): Promise<
  { items: ModelSearchStateItem[]; undeclared: string[]; adoptLeftOut: number }
> {
  if (deps.lifecycleStates === undefined) {
    throw new Error("a search filtered by state needs lifecycleStates");
  }
  const definitions = items.map((item) => ({
    id: item.id,
    name: item.name,
    type: item.type,
    tags: item.tags ?? {},
    ...(item.autoCreated ? { autoCreated: true as const } : {}),
  }));
  const { states, undeclared, adoptLeftOut = 0 } = await deps.lifecycleStates(
    definitions,
    {
      states: state,
      ...(adopt === undefined ? {} : { adopt }),
      // the undeclared-state warning speaks for the repo, not the query
      allDefinitions: every.map((item) => ({
        id: item.id,
        name: item.name,
        type: item.type,
        tags: item.tags ?? {},
      })),
    },
  );
  return {
    items: items.flatMap((item, index) => {
      const lifecycle = states.get(definitions[index]);
      return lifecycle === undefined ? [] : [{ ...item, lifecycle }];
    }),
    undeclared,
    adoptLeftOut,
  };
}

export async function* modelSearch(
  ctx: LibSwampContext,
  deps: ModelSearchDeps,
  input: ModelSearchInput,
): AsyncGenerator<ModelSearchEvent> {
  yield* withGeneratorSpan(
    "swamp.model.search",
    { "search.query": input.query ?? "" },
    (async function* () {
      yield { kind: "resolving" };

      const includesAuto = (input.includeAuto || input.state !== undefined) &&
        deps.findAutoDefinitions !== undefined;
      const [primary, auto, notInstalled, workspace, registered] = await Promise
        .all([
          deps.findAllGlobal(),
          includesAuto
            ? deps.findAutoDefinitions!(
              input.state === undefined ? "all" : "lifecycle",
            )
            : [],
          input.state === undefined ? [] : deps.autoTypesNotInstalled?.() ?? [],
          lookUpCurrentWorkspace(ctx, deps.currentWorkspace),
          lookUpRegisteredWorkspaceNames(ctx, deps.registeredWorkspaceNames),
        ]);
      const allResults: Array<ModelSearchDefinition & { auto?: true }> = [
        ...primary,
        ...auto.map((found) => ({ ...found, auto: true as const })),
      ];
      const scope = parseBehaviorQuery(input.scopeQuery ?? input.query ?? "");
      const visible = input.includeInternal || !deps.isInternalType
        ? allResults
        : allResults.filter((r) => !deps.isInternalType!(r.type.normalized));
      const items: ModelSearchStateItem[] = visible.map(
        ({ definition, type, auto }) => ({
          id: definition.id,
          name: definition.name,
          type: type.normalized,
          ...(definition.description !== undefined
            ? { description: definition.description }
            : {}),
          tags: { ...(definition.tags ?? {}) },
          ...(workspace !== undefined ? { workspace: workspace.name } : {}),
          ...(auto ? { autoCreated: true as const } : {}),
        }),
      );
      const matched = filterModelSearchItems(items, input.query);
      // over the typed query's matches even for the picker, which gets no
      // query, so adopt runs only for behaviors the query keeps
      const filtered = input.state === undefined ? undefined : await withStates(
        deps,
        filterModelSearchItems(matched, input.scopeQuery ?? input.query),
        items,
        input.state,
        input.adopt,
      );
      const results = filtered?.items ?? matched;

      yield {
        kind: "completed",
        data: {
          query: input.query ?? "",
          results,
          warnings: [
            ...(filtered?.undeclared ?? []).map((state) => ({
              code: "undeclared_lifecycle_state" as const,
              state,
            })),
            ...(filtered !== undefined && filtered.adoptLeftOut > 0
              ? [{
                code: "adopt_left_out_auto" as const,
                count: filtered.adoptLeftOut,
              }]
              : []),
            ...(notInstalled.length > 0
              ? [{
                code: "types_not_installed" as const,
                types: [...notInstalled],
              }]
              : []),
            ...searchScopeWarnings({
              workspaceFilters: scope.workspaces,
              terms: scope.terms,
              foreignFilters: BEHAVIOR_SEARCH_FOREIGN_FILTERS,
              registered,
              searched: {
                kind: "current_repo",
                ...(workspace !== undefined
                  ? { workspace: workspace.name }
                  : {}),
              },
            }),
          ],
          ...(input.state === undefined ? {} : { state: [...input.state] }),
          ...(includesAuto ? { includesAuto: true as const } : {}),
        },
      };
    })(),
  );
}

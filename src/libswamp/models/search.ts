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

export interface ModelSearchItem {
  id: string;
  name: string;
  type: string;
  description?: string;
  tags?: Record<string, string>;
  /** the current repo's registered name; never its folder */
  workspace?: string;
}

export interface ModelSearchData {
  query: string;
  results: ModelSearchItem[];
}

export type ModelSearchEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: ModelSearchData }
  | { kind: "error"; error: SwampError };

export interface ModelSearchDeps {
  findAllGlobal(): Promise<
    Array<{
      definition: {
        id: string;
        name: string;
        description?: string;
        tags?: Record<string, string>;
      };
      type: { normalized: string };
    }>
  >;
  isInternalType?: (type: string) => boolean;
  currentWorkspace?: () => Promise<BehaviorWorkspace | undefined>;
}

export interface ModelSearchInput {
  query?: string;
  includeInternal?: boolean;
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

async function lookUpWorkspace(
  ctx: LibSwampContext,
  deps: ModelSearchDeps,
): Promise<BehaviorWorkspace | undefined> {
  if (!deps.currentWorkspace) return undefined;
  try {
    return await deps.currentWorkspace();
  } catch (error) {
    // a broken registry never fails a search; the repo reads as unregistered
    ctx.logger.debug`Workspace lookup failed: ${String(error)}`;
    return undefined;
  }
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

      const [allResults, workspace] = await Promise.all([
        deps.findAllGlobal(),
        lookUpWorkspace(ctx, deps),
      ]);
      const visible = input.includeInternal || !deps.isInternalType
        ? allResults
        : allResults.filter((r) => !deps.isInternalType!(r.type.normalized));
      const items: ModelSearchItem[] = visible.map(
        ({ definition, type }) => ({
          id: definition.id,
          name: definition.name,
          type: type.normalized,
          ...(definition.description !== undefined
            ? { description: definition.description }
            : {}),
          tags: { ...(definition.tags ?? {}) },
          ...(workspace !== undefined ? { workspace: workspace.name } : {}),
        }),
      );

      yield {
        kind: "completed",
        data: {
          query: input.query ?? "",
          results: filterModelSearchItems(items, input.query),
        },
      };
    })(),
  );
}

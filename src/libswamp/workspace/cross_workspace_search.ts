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

import { matchBehavior } from "../../domain/models/behavior_match.ts";
import {
  type BehaviorQuery,
  printBehaviorQuery,
} from "../../domain/models/behavior_query.ts";
import type {
  BehaviorSummary,
  BehaviorWorkspace,
} from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceBehaviorSource,
  WorkspaceScanLimit,
  WorkspaceSkipReason,
} from "../../domain/models/workspace_behavior_source.ts";
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
} from "../../domain/workspace/workspace_registry.ts";
import {
  BEHAVIOR_SEARCH_FOREIGN_FILTERS,
  type SearchScopeWarning,
} from "../../domain/workspace/search_scope_warnings.ts";
import { behaviorIndexPath } from "../../infrastructure/persistence/behavior_index.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  DefinitionScanSource,
} from "../../infrastructure/persistence/definition_scan_source.ts";
import { IndexedBehaviorSource } from "../../infrastructure/persistence/indexed_behavior_source.ts";
import { getSwampDataDir } from "../../infrastructure/persistence/paths.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import { cancelled, type SwampError } from "../errors.ts";
import { workspaceErrorEvent } from "./workspace_error_event.ts";
import {
  chooseWorkspaces,
  compareText,
  crossWorkspaceRegistryAccess,
  namedByEveryWorkspaceFilter,
  scanEachWorkspace,
  selectionScopeWarnings,
  selectionSkipWarnings,
  skippedOf,
} from "./cross_workspace_scan.ts";
import {
  loadWorkspaceRegistry,
  type WorkspaceRegistryAccess,
} from "./workspace_store.ts";

// chosen from measurements; see Application service in
// cross-workspace-behavior-search.md
export const DEFAULT_CROSS_WORKSPACE_SCAN_CONCURRENCY = 4;
export const DEFAULT_CROSS_WORKSPACE_SCAN_TIMEOUT_MS = 60_000;

/** timed_out is the service's own: no source imposes a timeout */
export type CrossWorkspaceSkipReason = WorkspaceSkipReason | "timed_out";

/** trust is read from the registry at search time, never stored on a summary */
export interface CrossWorkspaceBehaviorResult extends BehaviorSummary {
  readonly workspace: BehaviorWorkspace;
  readonly trusted: boolean;
}

export interface CrossWorkspaceScanned {
  readonly workspace: string;
  readonly brokenFiles: number;
  readonly matched: number;
}

export interface CrossWorkspaceSkipped {
  readonly workspace: string;
  readonly reason: CrossWorkspaceSkipReason;
  /** set only for too_large */
  readonly limit?: WorkspaceScanLimit;
}

export interface CrossWorkspaceSearchData {
  readonly query: string;
  readonly results: readonly CrossWorkspaceBehaviorResult[];
  readonly scanned: readonly CrossWorkspaceScanned[];
  readonly skipped: readonly CrossWorkspaceSkipped[];
  readonly warnings: readonly SearchScopeWarning[];
}

export type CrossWorkspaceSearchEvent =
  | { kind: "workspace_scanned"; data: CrossWorkspaceScanned }
  | { kind: "workspace_skipped"; data: CrossWorkspaceSkipped }
  | { kind: "completed"; data: CrossWorkspaceSearchData }
  | { kind: "error"; error: SwampError };

export interface CrossWorkspaceSearchInput {
  readonly query: BehaviorQuery;
  /** what warnings read, when the picker filters the typed text itself; defaults to query */
  readonly scopeQuery?: BehaviorQuery;
  readonly workspaces: "all" | readonly string[];
  readonly includeInternal?: boolean;
}

export interface CrossWorkspaceSearchDeps {
  readonly registryAccess: WorkspaceRegistryAccess;
  readonly source: WorkspaceBehaviorSource;
  readonly concurrency: number;
  readonly scanTimeoutMs: number;
  /** knows only this process's types, so another workspace's internal extension type is shown */
  readonly isInternalType?: (type: string) => boolean;
  /** drops what a source caches for workspaces no longer registered; must touch no workspace folder, and never changes results */
  readonly forgetUnregistered?: (
    registered: readonly BehaviorWorkspace[],
  ) => void;
}

/** dispose it to close the behavior index */
export function createCrossWorkspaceSearchDeps(
  options: {
    configDir?: string;
    dataDir?: string;
    limits?: DefinitionScanLimits;
    isInternalType?: (type: string) => boolean;
    /** for tests: the clock that decides whether a file's stat is too recent to index */
    indexClock?: () => number;
    /** how long a write waits on another process's lock on the index; unset keeps the index's default */
    indexBusyTimeoutMs?: number;
  } = {},
): CrossWorkspaceSearchDeps & Disposable {
  const dataDir = options.dataDir ?? getSwampDataDir();
  const source = new IndexedBehaviorSource({
    indexPath: behaviorIndexPath(dataDir),
    scan: new DefinitionScanSource(
      options.limits ?? DEFAULT_DEFINITION_SCAN_LIMITS,
    ),
    ...(options.indexClock !== undefined ? { now: options.indexClock } : {}),
    ...(options.indexBusyTimeoutMs !== undefined
      ? { index: { busyTimeoutMs: options.indexBusyTimeoutMs } }
      : {}),
  });
  return {
    registryAccess: crossWorkspaceRegistryAccess(dataDir, options.configDir),
    source,
    forgetUnregistered: (registered) => source.forgetUnregistered(registered),
    concurrency: DEFAULT_CROSS_WORKSPACE_SCAN_CONCURRENCY,
    scanTimeoutMs: DEFAULT_CROSS_WORKSPACE_SCAN_TIMEOUT_MS,
    ...(options.isInternalType !== undefined
      ? { isInternalType: options.isInternalType }
      : {}),
    [Symbol.dispose]: () => source[Symbol.dispose](),
  };
}

/** a failure only leaves cached rows behind */
function forgetUnregistered(
  ctx: LibSwampContext,
  deps: CrossWorkspaceSearchDeps,
  registry: WorkspaceRegistry,
): void {
  if (deps.forgetUnregistered === undefined) return;
  try {
    deps.forgetUnregistered(
      registry.list().map((entry) => ({
        name: entry.name,
        folder: entry.path,
      })),
    );
  } catch (error) {
    ctx.logger.debug`Forgetting unregistered workspaces failed: ${
      String(error)
    }`;
  }
}

function compareResults(
  a: CrossWorkspaceBehaviorResult,
  b: CrossWorkspaceBehaviorResult,
): number {
  return compareText(a.workspace.name, b.workspace.name) ||
    compareText(a.name, b.name) || compareText(a.id, b.id);
}

/**
 * Reaches another workspace only through the source: it never opens that
 * workspace's repo context, loads its extensions or resolves its datastore.
 */
export async function* crossWorkspaceBehaviorSearch(
  ctx: LibSwampContext,
  deps: CrossWorkspaceSearchDeps,
  input: CrossWorkspaceSearchInput,
): AsyncIterable<CrossWorkspaceSearchEvent> {
  const queryText = printBehaviorQuery(input.query);
  yield* withGeneratorSpan(
    "swamp.workspace.behavior_search",
    { "search.query": queryText },
    (async function* () {
      let chosen: WorkspaceEntry[];
      let registry: WorkspaceRegistry;
      try {
        registry = await loadWorkspaceRegistry(deps.registryAccess, {
          readOnly: true,
        });
        chosen = chooseWorkspaces(registry, input.workspaces);
      } catch (error) {
        yield workspaceErrorEvent(error);
        return;
      }
      const warnings = selectionScopeWarnings(
        registry,
        chosen,
        input.scopeQuery ?? input.query,
        BEHAVIOR_SEARCH_FOREIGN_FILTERS,
      );
      chosen = chosen.filter((entry) =>
        namedByEveryWorkspaceFilter(input.query.workspaces, entry)
      );
      ctx.logger.debug`Searching ${chosen.length} workspaces`;
      const isInternalType = input.includeInternal
        ? undefined
        : deps.isInternalType;

      const results: CrossWorkspaceBehaviorResult[] = [];
      const scanned: CrossWorkspaceScanned[] = [];
      const skipped: CrossWorkspaceSkipped[] = [];

      for await (
        const { entry, outcome } of scanEachWorkspace(
          ctx,
          chosen,
          (workspace, signal) => deps.source.summaries(workspace, signal),
          { concurrency: deps.concurrency, scanTimeoutMs: deps.scanTimeoutMs },
        )
      ) {
        if (outcome.kind === "scanned") {
          const workspace = {
            name: entry.name,
            folder: outcome.workspace.folder,
          };
          const trusted = registry.isTrusted(entry.path);
          let matched = 0;
          for (const summary of outcome.summaries) {
            if (isInternalType?.(summary.type)) continue;
            const result = { ...summary, workspace, trusted };
            if (!matchBehavior(input.query, result)) continue;
            results.push(result);
            matched++;
          }
          const data = {
            workspace: entry.name,
            brokenFiles: outcome.brokenFiles,
            matched,
          };
          scanned.push(data);
          yield { kind: "workspace_scanned" as const, data };
        } else {
          const data = skippedOf(entry, outcome);
          skipped.push(data);
          yield { kind: "workspace_skipped" as const, data };
        }
      }

      if (!ctx.signal.aborted) forgetUnregistered(ctx, deps, registry);
      if (ctx.signal.aborted) {
        yield { kind: "error" as const, error: cancelled() };
        return;
      }
      yield {
        kind: "completed" as const,
        data: {
          query: queryText,
          results: results.sort(compareResults),
          scanned: scanned.sort((a, b) =>
            compareText(a.workspace, b.workspace)
          ),
          skipped: skipped.sort((a, b) =>
            compareText(a.workspace, b.workspace)
          ),
          warnings: [
            ...warnings,
            ...selectionSkipWarnings(input.workspaces, skipped),
          ],
        },
      };
    })(),
  );
}

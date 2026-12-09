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

import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceBehaviorSource,
  WorkspaceScanLimit,
  WorkspaceSkipReason,
} from "../../domain/models/workspace_behavior_source.ts";
import {
  DefinitionTypeLookup,
  typesThroughDefinitions,
} from "../../domain/workflows/definition_types.ts";
import { matchWorkflow } from "../../domain/workflows/workflow_match.ts";
import {
  printWorkflowQuery,
  type WorkflowQuery,
} from "../../domain/workflows/workflow_query.ts";
import type { WorkflowSummary } from "../../domain/workflows/workflow_summary.ts";
import type {
  UnsearchedWorkflowFolder,
  WorkspaceWorkflows,
  WorkspaceWorkflowSource,
} from "../../domain/workflows/workspace_workflow_source.ts";
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
} from "../../domain/workspace/workspace_registry.ts";
import {
  type SearchScopeWarning,
  WORKFLOW_SEARCH_FOREIGN_FILTERS,
} from "../../domain/workspace/search_scope_warnings.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  DefinitionScanSource,
} from "../../infrastructure/persistence/definition_scan_source.ts";
import { behaviorIndexPath } from "../../infrastructure/persistence/behavior_index.ts";
import { IndexedBehaviorSource } from "../../infrastructure/persistence/indexed_behavior_source.ts";
import { IndexedWorkflowSource } from "../../infrastructure/persistence/indexed_workflow_source.ts";
import { getSwampDataDir } from "../../infrastructure/persistence/paths.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import { cancelled, type SwampError } from "../errors.ts";
import {
  chooseWorkspaces,
  compareText,
  crossWorkspaceRegistryAccess,
  forgetUnregistered,
  namedByEveryWorkspaceFilter,
  scanEachWorkspace,
  selectionScopeWarnings,
  selectionSkipWarnings,
  skippedOf,
} from "./cross_workspace_scan.ts";
import {
  type CrossWorkspaceScanned,
  type CrossWorkspaceSkipped,
  DEFAULT_CROSS_WORKSPACE_SCAN_CONCURRENCY,
  DEFAULT_CROSS_WORKSPACE_SCAN_TIMEOUT_MS,
} from "./cross_workspace_search.ts";
import { workspaceErrorEvent } from "./workspace_error_event.ts";
import {
  loadWorkspaceRegistry,
  type WorkspaceRegistryAccess,
} from "./workspace_store.ts";

/** trust is read from the registry at search time, never stored on a summary */
export interface CrossWorkspaceWorkflowResult extends WorkflowSummary {
  readonly workspace: BehaviorWorkspace;
  readonly trusted: boolean;
  /** absent when the workspace's definitions were not read */
  readonly typesFromDefinitions?: readonly string[];
}

/** why a workspace's definitions were not read, so uses:<type> saw only types its steps name */
export interface UnresolvedDefinitionTypes {
  readonly reason: WorkspaceSkipReason | "timed_out";
  /** set only for too_large */
  readonly limit?: WorkspaceScanLimit;
}

export interface CrossWorkspaceWorkflowScanned extends CrossWorkspaceScanned {
  /** absent when every folder that may hold workflows was searched */
  readonly unsearched?: readonly UnsearchedWorkflowFolder[];
  /** absent when the workspace's definitions were read */
  readonly unresolvedDefinitionTypes?: UnresolvedDefinitionTypes;
}

export interface CrossWorkspaceWorkflowSearchData {
  readonly query: string;
  readonly results: readonly CrossWorkspaceWorkflowResult[];
  readonly scanned: readonly CrossWorkspaceWorkflowScanned[];
  readonly skipped: readonly CrossWorkspaceSkipped[];
  readonly warnings: readonly SearchScopeWarning[];
}

export type CrossWorkspaceWorkflowSearchEvent =
  | { kind: "workspace_scanned"; data: CrossWorkspaceWorkflowScanned }
  | { kind: "workspace_skipped"; data: CrossWorkspaceSkipped }
  | { kind: "completed"; data: CrossWorkspaceWorkflowSearchData }
  | { kind: "error"; error: SwampError };

export interface CrossWorkspaceWorkflowSearchInput {
  readonly query: WorkflowQuery;
  /** what warnings read, when the picker filters the typed text itself; defaults to query */
  readonly scopeQuery?: WorkflowQuery;
  readonly workspaces: "all" | readonly string[];
}

export interface CrossWorkspaceWorkflowSearchDeps {
  readonly registryAccess: WorkspaceRegistryAccess;
  readonly source: WorkspaceWorkflowSource;
  /** reads the definitions uses:<type> resolves steps' definition names through; without it they are not resolved */
  readonly behaviors?: WorkspaceBehaviorSource;
  readonly concurrency: number;
  readonly scanTimeoutMs: number;
  /** drops what a source caches for workspaces no longer registered; must touch no workspace folder, and never changes results */
  readonly forgetUnregistered?: (
    registered: readonly BehaviorWorkspace[],
  ) => void;
}

/** dispose it to close the behavior index */
export function createCrossWorkspaceWorkflowSearchDeps(
  options: {
    configDir?: string;
    dataDir?: string;
    limits?: DefinitionScanLimits;
    /** for tests: the clock that decides whether a file's stat is too recent to index */
    indexClock?: () => number;
    /** how long a write waits on another process's lock on the index; unset keeps the index's default */
    indexBusyTimeoutMs?: number;
  } = {},
): CrossWorkspaceWorkflowSearchDeps & Disposable {
  const dataDir = options.dataDir ?? getSwampDataDir();
  const limits = options.limits ?? DEFAULT_DEFINITION_SCAN_LIMITS;
  const index = {
    ...(options.indexClock !== undefined ? { now: options.indexClock } : {}),
    ...(options.indexBusyTimeoutMs !== undefined
      ? { index: { busyTimeoutMs: options.indexBusyTimeoutMs } }
      : {}),
  };
  const source = new IndexedWorkflowSource({
    indexPath: behaviorIndexPath(dataDir),
    limits,
    ...index,
  });
  const behaviors = new IndexedBehaviorSource({
    indexPath: behaviorIndexPath(dataDir),
    scan: new DefinitionScanSource(limits),
    ...index,
  });
  return {
    registryAccess: crossWorkspaceRegistryAccess(dataDir, options.configDir),
    source,
    behaviors,
    forgetUnregistered: (registered) => {
      source.forgetUnregistered(registered);
      behaviors.forgetUnregistered(registered);
    },
    concurrency: DEFAULT_CROSS_WORKSPACE_SCAN_CONCURRENCY,
    scanTimeoutMs: DEFAULT_CROSS_WORKSPACE_SCAN_TIMEOUT_MS,
    [Symbol.dispose]: () => {
      try {
        source[Symbol.dispose]();
      } finally {
        behaviors[Symbol.dispose]();
      }
    },
  };
}

type DefinitionTypes =
  | { readonly kind: "resolved"; readonly lookup: DefinitionTypeLookup }
  | { readonly kind: "unresolved"; readonly why: UnresolvedDefinitionTypes }
  | { readonly kind: "not_read" };

type WorkspaceRead =
  | Exclude<WorkspaceWorkflows, { readonly kind: "scanned" }>
  | (Extract<WorkspaceWorkflows, { readonly kind: "scanned" }> & {
    readonly definitionTypes: DefinitionTypes;
  });

// ends before the workspace's own timeout, so a slow definition read costs
// only resolution and never the workflows already found
function definitionReadBudgetMs(scanTimeoutMs: number): number {
  return Math.floor(scanTimeoutMs * 3 / 4);
}

async function readDefinitionTypes(
  behaviors: WorkspaceBehaviorSource,
  workspace: BehaviorWorkspace,
  signal: AbortSignal,
  budgetMs: number,
): Promise<DefinitionTypes> {
  const outOfTime = new AbortController();
  const timer = setTimeout(() => outOfTime.abort(), budgetMs);
  try {
    const read = await behaviors.summaries(
      workspace,
      AbortSignal.any([signal, outOfTime.signal]),
    );
    if (read.kind === "scanned") {
      return {
        kind: "resolved",
        lookup: DefinitionTypeLookup.of(read.summaries),
      };
    }
    if (read.kind === "skipped") {
      return {
        kind: "unresolved",
        why: {
          reason: read.reason,
          ...(read.limit !== undefined ? { limit: read.limit } : {}),
        },
      };
    }
    return { kind: "unresolved", why: { reason: "timed_out" } };
  } catch {
    return { kind: "unresolved", why: { reason: "unreadable" } };
  } finally {
    clearTimeout(timer);
  }
}

async function readWorkspace(
  deps: CrossWorkspaceWorkflowSearchDeps,
  workspace: BehaviorWorkspace,
  signal: AbortSignal,
): Promise<WorkspaceRead> {
  const behaviors = deps.behaviors;
  const [workflows, definitionTypes] = await Promise.all([
    deps.source.summaries(workspace, signal),
    behaviors === undefined
      ? Promise.resolve<DefinitionTypes>({ kind: "not_read" })
      : readDefinitionTypes(
        behaviors,
        workspace,
        signal,
        definitionReadBudgetMs(deps.scanTimeoutMs),
      ),
  ]);
  if (workflows.kind !== "scanned") return workflows;
  return { ...workflows, definitionTypes };
}

function compareResults(
  a: CrossWorkspaceWorkflowResult,
  b: CrossWorkspaceWorkflowResult,
): number {
  return compareText(a.workspace.name, b.workspace.name) ||
    compareText(a.name, b.name) || compareText(a.id, b.id);
}

/**
 * Reaches another workspace only through the source: it never opens that
 * workspace's repo context, loads its extensions or resolves its datastore.
 */
export async function* crossWorkspaceWorkflowSearch(
  ctx: LibSwampContext,
  deps: CrossWorkspaceWorkflowSearchDeps,
  input: CrossWorkspaceWorkflowSearchInput,
): AsyncIterable<CrossWorkspaceWorkflowSearchEvent> {
  const queryText = printWorkflowQuery(input.query);
  yield* withGeneratorSpan(
    "swamp.workspace.workflow_search",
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
        WORKFLOW_SEARCH_FOREIGN_FILTERS,
      );
      chosen = chosen.filter((entry) =>
        namedByEveryWorkspaceFilter(input.query.workspaces, entry)
      );
      ctx.logger.debug`Searching ${chosen.length} workspaces for workflows`;

      const results: CrossWorkspaceWorkflowResult[] = [];
      const scanned: CrossWorkspaceWorkflowScanned[] = [];
      const skipped: CrossWorkspaceSkipped[] = [];

      for await (
        const { entry, outcome } of scanEachWorkspace(
          ctx,
          chosen,
          (workspace, signal) => readWorkspace(deps, workspace, signal),
          { concurrency: deps.concurrency, scanTimeoutMs: deps.scanTimeoutMs },
        )
      ) {
        if (outcome.kind === "scanned") {
          const workspace = {
            name: entry.name,
            folder: outcome.workspace.folder,
          };
          const trusted = registry.isTrusted(entry.path);
          const types = outcome.definitionTypes;
          let matched = 0;
          for (const summary of outcome.summaries) {
            const result: CrossWorkspaceWorkflowResult = {
              ...summary,
              workspace,
              trusted,
              ...(types.kind === "resolved"
                ? {
                  typesFromDefinitions: typesThroughDefinitions(
                    summary.references,
                    types.lookup,
                  ),
                }
                : {}),
            };
            if (!matchWorkflow(input.query, result)) continue;
            results.push(result);
            matched++;
          }
          const data: CrossWorkspaceWorkflowScanned = {
            workspace: entry.name,
            brokenFiles: outcome.brokenFiles,
            matched,
            ...(outcome.unsearched !== undefined
              ? { unsearched: outcome.unsearched }
              : {}),
            ...(types.kind === "unresolved"
              ? { unresolvedDefinitionTypes: types.why }
              : {}),
          };
          scanned.push(data);
          yield { kind: "workspace_scanned" as const, data };
        } else {
          const data = skippedOf(entry, outcome);
          skipped.push(data);
          yield { kind: "workspace_skipped" as const, data };
        }
      }

      if (!ctx.signal.aborted) {
        forgetUnregistered(ctx, deps.forgetUnregistered, registry);
      }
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

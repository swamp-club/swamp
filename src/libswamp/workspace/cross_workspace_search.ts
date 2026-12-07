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

import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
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
  WorkspaceBehaviors,
  WorkspaceBehaviorSource,
  WorkspaceScanLimit,
  WorkspaceSkipReason,
} from "../../domain/models/workspace_behavior_source.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
} from "../../domain/workspace/workspace_registry.ts";
import { behaviorIndexPath } from "../../infrastructure/persistence/behavior_index.ts";
import {
  DEFAULT_DEFINITION_SCAN_LIMITS,
  type DefinitionScanLimits,
  DefinitionScanSource,
} from "../../infrastructure/persistence/definition_scan_source.ts";
import { IndexedBehaviorSource } from "../../infrastructure/persistence/indexed_behavior_source.ts";
import { getSwampDataDir } from "../../infrastructure/persistence/paths.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import { cancelled, type SwampError } from "../errors.ts";
import { workspaceErrorEvent } from "./workspace_error_event.ts";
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
}

export type CrossWorkspaceSearchEvent =
  | { kind: "workspace_scanned"; data: CrossWorkspaceScanned }
  | { kind: "workspace_skipped"; data: CrossWorkspaceSkipped }
  | { kind: "completed"; data: CrossWorkspaceSearchData }
  | { kind: "error"; error: SwampError };

export interface CrossWorkspaceSearchInput {
  readonly query: BehaviorQuery;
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
    registryAccess: {
      dataDir,
      registry: new WorkspaceRegistryFileRepository(options.configDir),
      now: () => new Date(),
      repo: {
        isRepo: async (path) => {
          try {
            return (await Deno.stat(join(path, ".swamp.yaml"))).isFile;
          } catch {
            return false;
          }
        },
      },
    },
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

function chooseWorkspaces(
  registry: WorkspaceRegistry,
  selection: CrossWorkspaceSearchInput["workspaces"],
): WorkspaceEntry[] {
  if (selection === "all") return registry.list();
  const names = [...new Set(selection.map(parseWorkspaceName))];
  const unknown = names.filter((name) => registry.get(name) === undefined);
  if (unknown.length > 0) {
    const quoted = unknown.map((name) => `"${name}"`).join(", ");
    throw new UserError(
      `No workspace named ${quoted}. Run 'swamp workspace list' to see them.`,
      "not_found",
    );
  }
  return names.flatMap((name) => registry.get(name) ?? []);
}

// matchBehavior needs every workspace: filter to name the result's workspace,
// so a workspace no filter names can contribute nothing and is not scanned.
function namedByEveryWorkspaceFilter(
  query: BehaviorQuery,
  entry: WorkspaceEntry,
): boolean {
  const name = entry.name.toLowerCase();
  return query.workspaces.every((w) => w.toLowerCase() === name);
}

type ScanOutcome = WorkspaceBehaviors | { readonly kind: "timed_out" };

async function scanWithTimeout(
  ctx: LibSwampContext,
  source: WorkspaceBehaviorSource,
  workspace: BehaviorWorkspace,
  timeoutMs: number,
  stop: AbortSignal,
): Promise<ScanOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<ScanOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timed_out" }), timeoutMs);
  });
  let onStop: (() => void) | undefined;
  const stopped = new Promise<ScanOutcome>((resolve) => {
    onStop = () => resolve({ kind: "stopped", workspace });
    if (stop.aborted) onStop();
    else stop.addEventListener("abort", onStop, { once: true });
  });
  // aborted once this scan is no longer awaited, so an abandoned one stops
  // between files instead of running on outside the concurrency bound
  const abandoned = new AbortController();
  const scan = Promise.resolve().then(() =>
    source.summaries(workspace, AbortSignal.any([stop, abandoned.signal]))
  );
  try {
    return await Promise.race([scan, timedOut, stopped]);
  } catch (error) {
    ctx.logger.debug`Scan of workspace ${workspace.name} failed: ${
      String(error)
    }`;
    return {
      kind: "skipped",
      workspace,
      reason: "unreadable",
    };
  } finally {
    clearTimeout(timer);
    if (onStop) stop.removeEventListener("abort", onStop);
    abandoned.abort();
    // Deno cannot cancel a blocked open: an abandoned scan keeps its blocking
    // thread, outside the concurrency bound, until the open returns. It must
    // never reject unhandled.
    scan.catch(() => {});
  }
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

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareResults(
  a: CrossWorkspaceBehaviorResult,
  b: CrossWorkspaceBehaviorResult,
): number {
  return compareText(a.workspace.name, b.workspace.name) ||
    compareText(a.name, b.name) || compareText(a.id, b.id);
}

interface Settled {
  readonly slot: number;
  readonly entry: WorkspaceEntry;
  readonly outcome: ScanOutcome;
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
      chosen = chosen.filter((entry) =>
        namedByEveryWorkspaceFilter(input.query, entry)
      );
      ctx.logger.debug`Searching ${chosen.length} workspaces`;
      const isInternalType = input.includeInternal
        ? undefined
        : deps.isInternalType;

      const concurrency = Math.max(1, Math.floor(deps.concurrency));
      let nextIndex = 0;
      const inFlight = new Map<number, Promise<Settled>>();
      let nextSlot = 0;
      const results: CrossWorkspaceBehaviorResult[] = [];
      const scanned: CrossWorkspaceScanned[] = [];
      const skipped: CrossWorkspaceSkipped[] = [];
      const done = new AbortController();
      const stop = AbortSignal.any([ctx.signal, done.signal]);

      try {
        while (nextIndex < chosen.length || inFlight.size > 0) {
          while (
            !ctx.signal.aborted && nextIndex < chosen.length &&
            inFlight.size < concurrency
          ) {
            const entry = chosen[nextIndex++];
            const slot = nextSlot++;
            const workspace = { name: entry.name, folder: entry.path };
            inFlight.set(
              slot,
              scanWithTimeout(
                ctx,
                deps.source,
                workspace,
                deps.scanTimeoutMs,
                stop,
              ).then((outcome) => ({ slot, entry, outcome })),
            );
          }
          if (inFlight.size === 0) break;
          const { slot, entry, outcome } = await Promise.race(
            inFlight.values(),
          );
          inFlight.delete(slot);
          // a source stops only once its signal aborts, which means the search stopped
          if (outcome.kind === "stopped" || ctx.signal.aborted) break;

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
            const data: CrossWorkspaceSkipped = outcome.kind === "timed_out"
              ? { workspace: entry.name, reason: "timed_out" }
              : {
                workspace: entry.name,
                reason: outcome.reason,
                ...(outcome.reason === "too_large" &&
                    outcome.limit !== undefined
                  ? { limit: outcome.limit }
                  : {}),
              };
            skipped.push(data);
            yield { kind: "workspace_skipped" as const, data };
          }
        }
      } finally {
        // stopping settles every started scan at once, so this never waits
        done.abort();
        await Promise.allSettled(inFlight.values());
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
        },
      };
    })(),
  );
}

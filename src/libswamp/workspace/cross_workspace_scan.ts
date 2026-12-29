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
import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type {
  WorkspaceScanLimit,
  WorkspaceSkipReason,
} from "../../domain/models/workspace_behavior_source.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import {
  type ForeignFilter,
  namedWorkspaceSkipWarnings,
  type SearchScopeWarning,
  searchScopeWarnings,
} from "../../domain/workspace/search_scope_warnings.ts";
import { findClosestMatch } from "../../domain/string_distance.ts";
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
} from "../../domain/workspace/workspace_registry.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import type { LibSwampContext } from "../context.ts";
import type { CrossWorkspaceSkipped } from "./cross_workspace_search.ts";
import type { WorkspaceRegistryAccess } from "./workspace_store.ts";

/** the outcomes every workspace source shares, whatever it summarizes */
export type WorkspaceScanEnd =
  | { readonly kind: "stopped"; readonly workspace: BehaviorWorkspace }
  | {
    readonly kind: "skipped";
    readonly workspace: BehaviorWorkspace;
    readonly reason: WorkspaceSkipReason;
    readonly limit?: WorkspaceScanLimit;
  };

type ScanOutcome<T> = T | WorkspaceScanEnd | { readonly kind: "timed_out" };

/** a settled scan; a stopped one ends the walk instead */
export interface SettledWorkspaceScan<T> {
  readonly entry: WorkspaceEntry;
  readonly outcome: Exclude<ScanOutcome<T>, { readonly kind: "stopped" }>;
}

/** a failure only leaves cached rows behind */
export function forgetUnregistered(
  ctx: LibSwampContext,
  forget: ((registered: readonly BehaviorWorkspace[]) => void) | undefined,
  registry: WorkspaceRegistry,
): void {
  if (forget === undefined) return;
  try {
    forget(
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

// writable: a search must load it with readOnly: true
export function crossWorkspaceRegistryAccess(
  dataDir: string,
  configDir?: string,
): WorkspaceRegistryAccess {
  return {
    dataDir,
    registry: new WorkspaceRegistryFileRepository(configDir),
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
  };
}

export function chooseWorkspaces(
  registry: WorkspaceRegistry,
  selection: "all" | readonly string[],
): WorkspaceEntry[] {
  if (selection === "all") return registry.list();
  const names = [...new Set(selection.map(parseWorkspaceName))];
  const unknown = names.filter((name) => registry.get(name) === undefined);
  if (unknown.length > 0) {
    const quoted = unknown.map((name) => `"${name}"`).join(", ");
    const registered = registry.list().map((entry) => entry.name);
    const hints = unknown.flatMap((name) => {
      const closest = findClosestMatch(name, registered);
      return closest === undefined ? [] : [`"${closest}"`];
    });
    const didYouMean = hints.length > 0
      ? ` Did you mean ${[...new Set(hints)].join(", ")}?`
      : "";
    throw new UserError(
      `No workspace named ${quoted}.${didYouMean} Run 'swamp workspace list' to see them.`,
      "not_found",
    );
  }
  return names.flatMap((name) => registry.get(name) ?? []);
}

/** `chosen` is the selection before workspace: filters prune it */
export function selectionScopeWarnings(
  registry: WorkspaceRegistry,
  chosen: readonly WorkspaceEntry[],
  query: {
    readonly workspaces: readonly string[];
    readonly terms: readonly string[];
  },
  foreignFilters: readonly ForeignFilter[],
): SearchScopeWarning[] {
  return searchScopeWarnings({
    workspaceFilters: query.workspaces,
    terms: query.terms,
    foreignFilters,
    registered: registry.list().map((entry) => entry.name),
    searched: { kind: "workspaces", names: chosen.map((entry) => entry.name) },
  });
}

export function selectionSkipWarnings(
  selection: "all" | readonly string[],
  skipped: readonly CrossWorkspaceSkipped[],
): SearchScopeWarning[] {
  return selection === "all"
    ? []
    : namedWorkspaceSkipWarnings(selection, skipped);
}

// a match needs every workspace: filter to name the result's workspace, so a
// workspace no filter names can contribute nothing and is not scanned
export function namedByEveryWorkspaceFilter(
  workspaces: readonly string[],
  entry: WorkspaceEntry,
): boolean {
  const name = entry.name.toLowerCase();
  return workspaces.every((w) => w.toLowerCase() === name);
}

async function scanWithTimeout<T>(
  ctx: LibSwampContext,
  summaries: (
    workspace: BehaviorWorkspace,
    signal: AbortSignal,
  ) => Promise<T>,
  workspace: BehaviorWorkspace,
  timeoutMs: number,
  stop: AbortSignal,
): Promise<ScanOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<ScanOutcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timed_out" }), timeoutMs);
  });
  let onStop: (() => void) | undefined;
  const stopped = new Promise<ScanOutcome<T>>((resolve) => {
    onStop = () => resolve({ kind: "stopped", workspace });
    if (stop.aborted) onStop();
    else stop.addEventListener("abort", onStop, { once: true });
  });
  // aborted once this scan is no longer awaited, so an abandoned one stops
  // between files instead of running on outside the concurrency bound
  const abandoned = new AbortController();
  const scan = Promise.resolve().then(() =>
    summaries(workspace, AbortSignal.any([stop, abandoned.signal]))
  );
  try {
    return await Promise.race<ScanOutcome<T>>([scan, timedOut, stopped]);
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

/**
 * scans the chosen workspaces at most concurrency at a time, yielding each as
 * it settles; ends at the first stopped scan or once ctx.signal aborts
 */
export async function* scanEachWorkspace<T extends { readonly kind: string }>(
  ctx: LibSwampContext,
  chosen: readonly WorkspaceEntry[],
  summaries: (
    workspace: BehaviorWorkspace,
    signal: AbortSignal,
  ) => Promise<T>,
  options: { readonly concurrency: number; readonly scanTimeoutMs: number },
): AsyncGenerator<SettledWorkspaceScan<T>> {
  const concurrency = Math.max(1, Math.floor(options.concurrency));
  let nextIndex = 0;
  const inFlight = new Map<
    number,
    Promise<{ slot: number; entry: WorkspaceEntry; outcome: ScanOutcome<T> }>
  >();
  let nextSlot = 0;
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
            summaries,
            workspace,
            options.scanTimeoutMs,
            stop,
          ).then((outcome) => ({ slot, entry, outcome })),
        );
      }
      if (inFlight.size === 0) break;
      const { slot, entry, outcome } = await Promise.race(inFlight.values());
      inFlight.delete(slot);
      // a source stops only once its signal aborts, which means the search stopped
      if (outcome.kind === "stopped" || ctx.signal.aborted) break;
      yield {
        entry,
        outcome: outcome as SettledWorkspaceScan<T>["outcome"],
      };
    }
  } finally {
    // stopping settles every started scan at once, so this never waits
    done.abort();
    await Promise.allSettled(inFlight.values());
  }
}

export function skippedOf(
  entry: WorkspaceEntry,
  outcome:
    | Extract<WorkspaceScanEnd, { readonly kind: "skipped" }>
    | { readonly kind: "timed_out" },
): CrossWorkspaceSkipped {
  if (outcome.kind === "timed_out") {
    return { workspace: entry.name, reason: "timed_out" };
  }
  return {
    workspace: entry.name,
    reason: outcome.reason,
    ...(outcome.reason === "too_large" && outcome.limit !== undefined
      ? { limit: outcome.limit }
      : {}),
  };
}

export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

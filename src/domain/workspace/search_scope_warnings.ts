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

import { z } from "zod";
import { startsWithFilterPrefix } from "../models/query_tokens.ts";
import { TYPE_PREFIX } from "../models/behavior_query.ts";
import { USES_PREFIX } from "../workflows/workflow_query.ts";
import { findClosestMatch } from "../string_distance.ts";

export type SearchKind = "behavior" | "workflow";

/** Structured only: each surface words a warning for its own remedy. */
export type SearchScopeWarning =
  | {
    readonly code: "undeclared_lifecycle_state";
    readonly state: string;
  }
  | {
    /** behaviors created by running a type, which adopt never runs for */
    readonly code: "adopt_left_out_auto";
    readonly count: number;
  }
  | {
    /** types of such behaviors whose states cannot be read here */
    readonly code: "types_not_installed";
    readonly types: readonly string[];
  }
  | {
    readonly code: "contradictory_workspace_filters";
    readonly workspaces: readonly string[];
  }
  | {
    readonly code: "unknown_workspace";
    readonly workspace: string;
    readonly suggestion?: string;
  }
  | {
    readonly code: "workspace_not_searched";
    readonly workspace: string;
    readonly scope: "current_repo" | "workspaces";
    /** current_repo only: the name this repo is registered under, absent when unregistered or unknown */
    readonly currentWorkspace?: string;
  }
  | {
    readonly code: "named_workspace_skipped";
    readonly workspace: string;
    readonly reason: string;
  }
  | {
    readonly code: "foreign_filter";
    readonly term: string;
    readonly prefix: string;
    readonly understoodBy: SearchKind;
  };

export interface ForeignFilter {
  readonly prefix: string;
  readonly understoodBy: SearchKind;
}

/** filters the other search knows, which this one matches as text */
export const BEHAVIOR_SEARCH_FOREIGN_FILTERS: readonly ForeignFilter[] = [
  { prefix: USES_PREFIX, understoodBy: "workflow" },
];
export const WORKFLOW_SEARCH_FOREIGN_FILTERS: readonly ForeignFilter[] = [
  { prefix: TYPE_PREFIX, understoodBy: "behavior" },
];

export type SearchedScope =
  | { readonly kind: "current_repo"; readonly workspace?: string }
  | { readonly kind: "workspaces"; readonly names: readonly string[] };

export interface SearchScopeInput {
  readonly workspaceFilters: readonly string[];
  readonly terms: readonly string[];
  readonly foreignFilters: readonly ForeignFilter[];
  /**
   * Undefined when unknown, as over serve: then warnings name only the query's
   * values and the current repo's own name, and suggest nothing, so a remote
   * caller learns nothing about the host's other workspaces.
   */
  readonly registered?: readonly string[];
  readonly searched: SearchedScope;
}

function distinctIgnoringCase(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/** Never changes results: it only describes a scope that may not mean what was typed. */
export function searchScopeWarnings(
  input: SearchScopeInput,
): SearchScopeWarning[] {
  const warnings: SearchScopeWarning[] = [];
  const filters = distinctIgnoringCase(input.workspaceFilters);
  if (filters.length > 1) {
    warnings.push({
      code: "contradictory_workspace_filters",
      workspaces: filters,
    });
  }
  const registered = input.registered === undefined ? undefined : {
    names: [...input.registered],
    keys: new Set(input.registered.map((n) => n.toLowerCase())),
  };
  const searched = input.searched.kind === "workspaces"
    ? new Set(input.searched.names.map((n) => n.toLowerCase()))
    : new Set(
      input.searched.workspace === undefined
        ? []
        : [input.searched.workspace.toLowerCase()],
    );
  for (const workspace of filters) {
    const key = workspace.toLowerCase();
    if (searched.has(key)) continue;
    if (registered !== undefined && !registered.keys.has(key)) {
      const suggestion = findClosestMatch(key, registered.names);
      warnings.push({
        code: "unknown_workspace",
        workspace,
        ...(suggestion !== undefined ? { suggestion } : {}),
      });
      continue;
    }
    if (input.searched.kind === "current_repo") {
      warnings.push({
        code: "workspace_not_searched",
        workspace,
        scope: "current_repo",
        ...(input.searched.workspace !== undefined
          ? { currentWorkspace: input.searched.workspace }
          : {}),
      });
    } else {
      warnings.push({
        code: "workspace_not_searched",
        workspace,
        scope: "workspaces",
      });
    }
  }
  for (const term of input.terms) {
    const foreign = input.foreignFilters.find((f) =>
      term.length > f.prefix.length && startsWithFilterPrefix(term, f.prefix)
    );
    if (foreign !== undefined) {
      warnings.push({
        code: "foreign_filter",
        term,
        prefix: foreign.prefix,
        understoodBy: foreign.understoodBy,
      });
    }
  }
  return warnings;
}

/** only workspaces the user named: a sweep of every workspace already lists its skips */
export function namedWorkspaceSkipWarnings(
  named: readonly string[],
  skipped: readonly { readonly workspace: string; readonly reason: string }[],
): SearchScopeWarning[] {
  const wanted = new Set(named.map((n) => n.toLowerCase()));
  return skipped
    .filter((s) => wanted.has(s.workspace.toLowerCase()))
    .map((s) => ({
      code: "named_workspace_skipped" as const,
      workspace: s.workspace,
      reason: s.reason,
    }));
}

const SearchScopeWarningSchema = z.discriminatedUnion("code", [
  z.object({
    code: z.literal("undeclared_lifecycle_state"),
    state: z.string(),
  }),
  z.object({
    code: z.literal("adopt_left_out_auto"),
    count: z.number().int().positive(),
  }),
  z.object({
    code: z.literal("types_not_installed"),
    types: z.array(z.string()).min(1),
  }),
  z.object({
    code: z.literal("contradictory_workspace_filters"),
    workspaces: z.array(z.string()),
  }),
  z.object({
    code: z.literal("unknown_workspace"),
    workspace: z.string(),
    suggestion: z.string().optional(),
  }),
  z.object({
    code: z.literal("workspace_not_searched"),
    workspace: z.string(),
    scope: z.enum(["current_repo", "workspaces"]),
    currentWorkspace: z.string().optional(),
  }),
  z.object({
    code: z.literal("named_workspace_skipped"),
    workspace: z.string(),
    reason: z.string(),
  }),
  z.object({
    code: z.literal("foreign_filter"),
    term: z.string(),
    prefix: z.string(),
    understoodBy: z.enum(["behavior", "workflow"]),
  }),
]);

/**
 * Reads warnings from a serve reply, which may come from a newer or broken
 * serve: an entry with an unknown code or a missing field is dropped.
 */
export function readSearchScopeWarnings(value: unknown): SearchScopeWarning[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = SearchScopeWarningSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

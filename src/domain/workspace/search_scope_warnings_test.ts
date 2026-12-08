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

import { assertEquals } from "@std/assert";
import {
  BEHAVIOR_SEARCH_FOREIGN_FILTERS,
  namedWorkspaceSkipWarnings,
  readSearchScopeWarnings,
  type SearchScopeInput,
  searchScopeWarnings,
  WORKFLOW_SEARCH_FOREIGN_FILTERS,
} from "./search_scope_warnings.ts";

function input(partial: Partial<SearchScopeInput>): SearchScopeInput {
  return {
    workspaceFilters: [],
    terms: [],
    foreignFilters: BEHAVIOR_SEARCH_FOREIGN_FILTERS,
    registered: ["platform-infra", "apps", "alpha", "beta"],
    searched: {
      kind: "workspaces",
      names: ["platform-infra", "apps", "alpha", "beta"],
    },
    ...partial,
  };
}

Deno.test("searchScopeWarnings: a valid scope has no warnings", () => {
  assertEquals(
    searchScopeWarnings(input({ workspaceFilters: ["apps"], terms: ["web"] })),
    [],
  );
});

Deno.test("searchScopeWarnings: an unknown workspace: name suggests the closest registered one", () => {
  assertEquals(
    searchScopeWarnings(input({ workspaceFilters: ["platform-infr"] })),
    [{
      code: "unknown_workspace",
      workspace: "platform-infr",
      suggestion: "platform-infra",
    }],
  );
});

Deno.test("searchScopeWarnings: an unknown name with nothing close has no suggestion", () => {
  assertEquals(
    searchScopeWarnings(input({ workspaceFilters: ["zzzzzzzzzzzz"] })),
    [{ code: "unknown_workspace", workspace: "zzzzzzzzzzzz" }],
  );
});

Deno.test("searchScopeWarnings: a registered workspace outside the chosen set is not searched", () => {
  assertEquals(
    searchScopeWarnings(input({
      workspaceFilters: ["alpha"],
      searched: { kind: "workspaces", names: ["beta"] },
    })),
    [{
      code: "workspace_not_searched",
      workspace: "alpha",
      scope: "workspaces",
    }],
  );
});

Deno.test("searchScopeWarnings: two different workspace: filters contradict, whatever their case", () => {
  assertEquals(
    searchScopeWarnings(
      input({ workspaceFilters: ["alpha", "BETA", "Alpha"] }),
    ),
    [{
      code: "contradictory_workspace_filters",
      workspaces: ["alpha", "BETA"],
    }],
  );
});

Deno.test("searchScopeWarnings: a filter matches a workspace name ignoring case", () => {
  assertEquals(searchScopeWarnings(input({ workspaceFilters: ["APPS"] })), []);
});

Deno.test("searchScopeWarnings: in the current repo another registered workspace is not searched", () => {
  assertEquals(
    searchScopeWarnings(input({
      workspaceFilters: ["apps"],
      searched: { kind: "current_repo", workspace: "alpha" },
    })),
    [{
      code: "workspace_not_searched",
      workspace: "apps",
      scope: "current_repo",
      currentWorkspace: "alpha",
    }],
  );
});

Deno.test("searchScopeWarnings: the current repo's own name has no warning", () => {
  assertEquals(
    searchScopeWarnings(input({
      workspaceFilters: ["alpha"],
      searched: { kind: "current_repo", workspace: "alpha" },
    })),
    [],
  );
});

Deno.test("searchScopeWarnings: without the registry no name is called unknown or suggested", () => {
  assertEquals(
    searchScopeWarnings(input({
      workspaceFilters: ["platform-infr"],
      registered: undefined,
      searched: { kind: "current_repo", workspace: "alpha" },
    })),
    [{
      code: "workspace_not_searched",
      workspace: "platform-infr",
      scope: "current_repo",
      currentWorkspace: "alpha",
    }],
  );
});

Deno.test("searchScopeWarnings: an unregistered current repo carries no current name", () => {
  assertEquals(
    searchScopeWarnings(input({
      workspaceFilters: ["apps"],
      searched: { kind: "current_repo" },
    })),
    [{
      code: "workspace_not_searched",
      workspace: "apps",
      scope: "current_repo",
    }],
  );
});

Deno.test("searchScopeWarnings: a filter the other search knows is matched as text", () => {
  assertEquals(
    searchScopeWarnings(input({ terms: ["USES:aws", "uses:", "web"] })),
    [{
      code: "foreign_filter",
      term: "USES:aws",
      prefix: "uses:",
      understoodBy: "workflow",
    }],
  );
  assertEquals(
    searchScopeWarnings(input({
      terms: ["type:aws"],
      foreignFilters: WORKFLOW_SEARCH_FOREIGN_FILTERS,
    })),
    [{
      code: "foreign_filter",
      term: "type:aws",
      prefix: "type:",
      understoodBy: "behavior",
    }],
  );
});

Deno.test("namedWorkspaceSkipWarnings: warns only for skipped workspaces the user named", () => {
  assertEquals(
    namedWorkspaceSkipWarnings(["alpha"], [
      { workspace: "alpha", reason: "missing" },
      { workspace: "beta", reason: "unreadable" },
    ]),
    [{
      code: "named_workspace_skipped",
      workspace: "alpha",
      reason: "missing",
    }],
  );
});

Deno.test("readSearchScopeWarnings: keeps well-formed entries and drops unknown codes and missing fields", () => {
  assertEquals(
    readSearchScopeWarnings([
      {
        code: "foreign_filter",
        term: "uses:x",
        prefix: "uses:",
        understoodBy: "workflow",
      },
      { code: "foreign_filter", term: "uses:x" },
      { code: "something_new" },
      null,
    ]),
    [{
      code: "foreign_filter",
      term: "uses:x",
      prefix: "uses:",
      understoodBy: "workflow",
    }],
  );
  assertEquals(readSearchScopeWarnings(undefined), []);
});

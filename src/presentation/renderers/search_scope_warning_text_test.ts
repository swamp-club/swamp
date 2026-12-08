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

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  searchScopeWarningLines,
  searchScopeWarningsJson,
  searchScopeWarningText,
} from "./search_scope_warning_text.ts";

Deno.test("searchScopeWarningText: names --workspace as the remedy for another workspace", () => {
  assertEquals(
    searchScopeWarningText({
      code: "workspace_not_searched",
      workspace: "apps",
      scope: "workspaces",
    }),
    "workspace:apps names a workspace this search left out; add --workspace apps",
  );
});

Deno.test("searchScopeWarningText: an unregistered repo is never said to be registered", () => {
  const text = searchScopeWarningText({
    code: "workspace_not_searched",
    workspace: "apps",
    scope: "current_repo",
  });
  assertStringIncludes(text, "which is not a registered workspace");
  assertStringIncludes(text, "--workspace apps");
});

Deno.test("searchScopeWarningText: an unknown name without a suggestion points at workspace list", () => {
  assertStringIncludes(
    searchScopeWarningText({ code: "unknown_workspace", workspace: "zz" }),
    "swamp workspace list",
  );
});

Deno.test("searchScopeWarningText: contradictory filters name every value", () => {
  assertEquals(
    searchScopeWarningText({
      code: "contradictory_workspace_filters",
      workspaces: ["a", "b"],
    }),
    "workspace:a and workspace:b can't all match: a result belongs to one workspace. Keep one, or drop the workspace: filters and pass --workspace a --workspace b",
  );
});

Deno.test("searchScopeWarningText: over --server no remedy names --workspace, which --server refuses", () => {
  for (
    const warning of [
      {
        code: "workspace_not_searched" as const,
        workspace: "apps",
        scope: "current_repo" as const,
        currentWorkspace: "infra",
      },
      {
        code: "workspace_not_searched" as const,
        workspace: "apps",
        scope: "current_repo" as const,
      },
      {
        code: "contradictory_workspace_filters" as const,
        workspaces: ["a", "b"],
      },
    ]
  ) {
    const text = searchScopeWarningText(warning, "server");
    assertEquals(text.includes("--workspace"), false, text);
  }
  assertEquals(
    searchScopeWarningText({
      code: "workspace_not_searched",
      workspace: "apps",
      scope: "current_repo",
      currentWorkspace: "infra",
    }, "server"),
    'workspace:apps only filters the server\'s repo, registered as "infra"',
  );
});

Deno.test("searchScopeWarningsJson: an unknown code or a malformed entry from a serve reply is dropped", () => {
  assertEquals(
    searchScopeWarningsJson([
      { code: "from_a_newer_serve", workspace: "x" },
      { code: "contradictory_workspace_filters" },
      "not an object",
      { code: "unknown_workspace", workspace: "zz" },
    ]).map((w) => w.code),
    ["unknown_workspace"],
  );
  assertEquals(searchScopeWarningsJson({ not: "an array" }), []);
});

Deno.test("searchScopeWarningLines: a named skip is left to the footer, which gives its plain reason", () => {
  assertEquals(
    searchScopeWarningLines([{
      code: "named_workspace_skipped",
      workspace: "gone",
      reason: "missing",
    }]),
    [],
  );
});

Deno.test("searchScopeWarningLines: control characters from the query are escaped", () => {
  const [line] = searchScopeWarningLines([{
    code: "unknown_workspace",
    workspace: "x\u001b[2Jy",
  }]);
  assertEquals(line.includes("\u001b[2J"), false);
});

Deno.test("searchScopeWarningsJson: an older serve's missing warnings read as none", () => {
  assertEquals(searchScopeWarningsJson(undefined), []);
});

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

import { assert } from "@std/assert";
import fc from "fast-check";
import {
  BEHAVIOR_SEARCH_FOREIGN_FILTERS,
  searchScopeWarnings,
} from "./search_scope_warnings.ts";

const name = fc.stringOf(fc.constantFrom("a", "b", "c", "-", "1"), {
  minLength: 1,
  maxLength: 6,
});

Deno.test("searchScopeWarnings: without the registry no warning names a workspace the query did not", () => {
  fc.assert(
    fc.property(
      fc.array(name, { maxLength: 4 }),
      fc.option(name, { nil: undefined }),
      (filters, current) => {
        const warnings = searchScopeWarnings({
          workspaceFilters: filters,
          terms: [],
          foreignFilters: BEHAVIOR_SEARCH_FOREIGN_FILTERS,
          searched: { kind: "current_repo", workspace: current },
        });
        const allowed = new Set([...filters, ...(current ? [current] : [])]);
        for (const w of warnings) {
          assert(w.code !== "unknown_workspace");
          if (w.code === "workspace_not_searched") {
            assert(allowed.has(w.workspace));
            if (w.currentWorkspace !== undefined) {
              assert(allowed.has(w.currentWorkspace));
            }
          }
        }
      },
    ),
    { numRuns: 500 },
  );
});

Deno.test("searchScopeWarnings: a filter naming a searched workspace never warns alone", () => {
  fc.assert(
    fc.property(fc.array(name, { minLength: 1, maxLength: 4 }), (names) => {
      const warnings = searchScopeWarnings({
        workspaceFilters: [names[0]],
        terms: [],
        foreignFilters: [],
        registered: names,
        searched: { kind: "workspaces", names },
      });
      assert(warnings.length === 0);
    }),
    { numRuns: 500 },
  );
});

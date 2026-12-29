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
import { join } from "@std/path";
import { ROOT } from "./arch_fitness_helpers.ts";

const SERVER_RULE = join(
  ROOT,
  "src",
  "domain",
  "workspace",
  "workspace_name.ts",
);
// the dashboard may not import this from core, so these copy the rule
const DASHBOARD_COPIES = [
  join(ROOT, "packages", "dashboard", "src", "client", "console_route.ts"),
  join(ROOT, "packages", "dashboard", "src", "views", "start", "helpers.ts"),
];

async function namePattern(path: string, constant: RegExp): Promise<string> {
  const source = await Deno.readTextFile(path);
  const found = source.match(constant);
  if (found === null) throw new Error(`no workspace name pattern in ${path}`);
  return found[1];
}

Deno.test("dashboard: every copy of the workspace name rule matches parseWorkspaceName", async () => {
  const rule = await namePattern(
    SERVER_RULE,
    /const WORKSPACE_NAME_PATTERN = (\/.+\/);/,
  );
  for (const path of DASHBOARD_COPIES) {
    assertEquals(
      await namePattern(path, /const WORKSPACE_NAME(?:_PATTERN)? = (\/.+\/);/),
      rule,
      path,
    );
  }
});

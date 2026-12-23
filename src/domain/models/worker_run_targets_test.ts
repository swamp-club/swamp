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

import { assert, assertEquals } from "@std/assert";
import "./models.ts";
import { modelRegistry } from "./model.ts";
import { CONTROL_PLANE_STORED_TYPES } from "./control_plane_types.ts";
import { WORKER_RUN_TARGETS } from "./worker_run_targets.ts";

Deno.test("WORKER_RUN_TARGETS: hides every control-plane type in any spelling", () => {
  for (const type of CONTROL_PLANE_STORED_TYPES) {
    assertEquals(WORKER_RUN_TARGETS.refusal(type), "hidden", type);
  }
  for (const type of ["SWAMP::Grant", " swamp.grant ", "@swamp//grant"]) {
    assertEquals(WORKER_RUN_TARGETS.refusal(type), "hidden", type);
  }
});

Deno.test("WORKER_RUN_TARGETS: no built-in type is reachable", () => {
  const types = modelRegistry.types().map((type) => type.normalized);
  assert(types.includes("swamp/serve-member"));
  assertEquals(
    types.filter((type) => WORKER_RUN_TARGETS.refusal(type) === undefined),
    [],
    "A worker could run these on serve's host: refuse them, or except them " +
      "here if serve trusts nothing they write",
  );
});

Deno.test("WORKER_RUN_TARGETS: refuses the shell in any spelling and allows other types", () => {
  for (const type of ["command/shell", "Command::Shell", "command.shell"]) {
    assertEquals(WORKER_RUN_TARGETS.refusal(type), "refused", type);
  }
  for (const type of ["@acme/findings", "@swamp/git", "command/shell-notes"]) {
    assertEquals(WORKER_RUN_TARGETS.refusal(type), undefined, type);
  }
});

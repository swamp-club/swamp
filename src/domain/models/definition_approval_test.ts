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

/**
 * Affinity pinning baseline (swamp-club#4271), through the fleet harness:
 * the worker that runs an affinity group's first step keeps the group, a
 * pinned worker that drains or drops fails the group's next step, and
 * releasing the key frees it. Fleet fan-out binds each lane's affinity key
 * at plan time; these rows must not change for workflows that do not fan
 * out. Placement for each status is pinned in
 * src/domain/remote/scheduler_test.ts ("placement table").
 */

import { assertEquals, assertThrows } from "@std/assert";
import { z } from "zod";
import { UserError } from "../errors.ts";
import { Definition } from "../definitions/definition.ts";
import {
  RunVaultAccess,
  runWithVaultAccess,
} from "../vaults/run_vault_access.ts";
import { refuseRunOnlyArgs } from "./definition_approval.ts";
import type { ModelDefinition } from "./model.ts";
import { ModelType } from "./model_type.ts";

const modelDef = (definedBy?: "admin"): ModelDefinition => ({
  type: ModelType.create("@test/settings"),
  version: "2026.12.30.1",
  globalArguments: z.object({ url: z.string() }),
  methods: {},
  definedBy,
});

Deno.test("refuseRunOnlyArgs: refuses an admin-defined type's settings only in a run held to a principal", () => {
  const definition = Definition.create({
    name: "agent",
    globalArguments: { url: "https://ours" },
  });
  const check = (definedBy?: "admin") =>
    refuseRunOnlyArgs(modelDef(definedBy), definition, ["url"]);
  const held = RunVaultAccess.create({
    policy: {
      principal: "user:bob",
      decide: () => ({ allowed: true, reason: "test" }),
    },
  });

  assertEquals(check("admin"), undefined);
  runWithVaultAccess(held, () => {
    assertEquals(check(), undefined);
    assertThrows(
      () => check("admin"),
      UserError,
      "this run changes its settings",
    );
  });
});

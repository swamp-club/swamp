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
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

Deno.test("createModelReconnectCommand: both spellings name reconnect and take --id and --yes", async () => {
  const m = await import("./model_reconnect.ts");
  for (
    const syntax of [m.BEHAVIOR_RECONNECT_SYNTAX, m.MODEL_RECONNECT_SYNTAX]
  ) {
    const command = m.createModelReconnectCommand(syntax);
    assertEquals(command.getName(), "reconnect");
    assertEquals(command.getOption("id") !== undefined, true);
    assertEquals(command.getOption("yes") !== undefined, true);
    assertStringIncludes(command.getDescription(), "reconnect_refused");
  }
});

Deno.test("createModelReconnectCommand: registered under the behavior group", async () => {
  const { BEHAVIOR_ROUTES, MODEL_ROUTES } = await import("./model_routes.ts");
  for (const routes of [BEHAVIOR_ROUTES, MODEL_ROUTES]) {
    const route = routes.find((r) => r.name === "reconnect");
    assertEquals(route?.module, "src/cli/commands/model_reconnect.ts");
  }
});

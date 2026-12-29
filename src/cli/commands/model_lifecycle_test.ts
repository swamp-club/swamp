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
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

Deno.test("createModelLifecycleCommand: offers history with --limit and --before on both surfaces", async () => {
  const { createModelLifecycleCommand } = await import("./model_lifecycle.ts");
  for (const surface of ["behavior", "model"] as const) {
    const history = createModelLifecycleCommand(surface).getCommand("history");
    assertEquals(history !== undefined, true, surface);
    assertEquals(history?.getOption("limit")?.flags, ["--limit"], surface);
    assertEquals(history?.getOption("before")?.flags, ["--before"], surface);
  }
});

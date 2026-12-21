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

import { assertEquals, assertThrows } from "@std/assert";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { createDataRenameRenderer } from "./data_rename.ts";
import type { DataRenameEvent } from "../../libswamp/data/rename.ts";
import { validationFailed } from "../../libswamp/errors.ts";
import { UserError } from "../../domain/errors.ts";

await initializeLogging({});

Deno.test("createDataRenameRenderer: an error keeps its code in log and json mode", () => {
  for (const mode of ["log", "json"] as const) {
    const handlers = createDataRenameRenderer(mode).handlers();
    const throwFor = (error: DataRenameEvent & { kind: "error" }) =>
      assertThrows(() => handlers.error!(error), UserError);
    assertEquals(
      throwFor({ kind: "error", error: validationFailed("shared") }).code,
      "validation_failed",
    );
    assertEquals(
      throwFor({ kind: "error", error: { code: "not_found", message: "x" } })
        .code,
      "not_found",
    );
  }
});

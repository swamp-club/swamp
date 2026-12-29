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

import { assertStringIncludes } from "@std/assert";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { createModelEditRenderer } from "./model_edit.ts";

await initializeLogging({});

Deno.test("model edit log renderer: prints a server warning's braces literally and escapes its control characters", async () => {
  const lines: string[] = [];
  const { log, info, warn } = console;
  console.log = console.info = console.warn = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  try {
    await createModelEditRenderer("log").handlers().completed({
      kind: "completed",
      data: {
        id: "i",
        name: "m",
        type: "t",
        path: "p",
        editType: "definition",
        status: "updated",
        warnings: ["use ${{ inputs.x }} or {name}\x1b[2J"],
      },
    } as never);
  } finally {
    Object.assign(console, { log, info, warn });
  }
  assertStringIncludes(
    lines.join("\n"),
    "use ${{ inputs.x }} or {name}\\x1b[2J",
  );
});

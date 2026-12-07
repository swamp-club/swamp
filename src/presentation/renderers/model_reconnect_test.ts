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
import { UserError } from "../../domain/errors.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { createModelReconnectRenderer } from "./model_reconnect.ts";
import type { ModelReconnectData } from "../../libswamp/models/reconnect.ts";

await initializeLogging({});

const DATA: ModelReconnectData = {
  name: "item-1",
  type: "command/shell",
  current: { id: "c11ccc07-1e2b-489f-9cb6-2b45266e4f46", dataCount: 1 },
  target: { id: "46407732-d828-4573-a35b-d95c86faa7ef", dataCount: 4 },
  alreadyConnected: false,
  source: "current",
  written: true,
};

Deno.test("createModelReconnectRenderer: json prints the plan with what was written", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    createModelReconnectRenderer("json").handlers().completed({
      kind: "completed",
      data: DATA,
    });
  } finally {
    console.log = original;
  }
  assertEquals(JSON.parse(lines.join("\n")), DATA);
});

Deno.test("createModelReconnectRenderer: a refusal keeps its code in both modes", () => {
  for (const mode of ["json", "log"] as const) {
    const error = assertThrows(
      () =>
        createModelReconnectRenderer(mode).handlers().error({
          kind: "error",
          error: { code: "reconnect_nothing_to_do", message: "nothing" },
        }),
      UserError,
    );
    assertEquals(error.code, "reconnect_nothing_to_do");
  }
});

Deno.test("createModelReconnectRenderer: log mode renders preview, write and no-op without failing", () => {
  const handlers = createModelReconnectRenderer("log").handlers();
  handlers.completed({ kind: "completed", data: DATA });
  handlers.completed({ kind: "completed", data: { ...DATA, written: false } });
  handlers.completed({
    kind: "completed",
    data: { ...DATA, alreadyConnected: true, written: false },
  });
});

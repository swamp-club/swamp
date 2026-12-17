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
import { consumeStream } from "../../libswamp/stream.ts";
import type { RepoSchemaEvent } from "../../libswamp/repo/schema.ts";
import { createRepoSchemaRenderer } from "./repo_schema.ts";
import { UserError } from "../../domain/errors.ts";

async function* toStream(
  events: RepoSchemaEvent[],
): AsyncGenerator<RepoSchemaEvent> {
  for (const event of events) yield event;
}

for (const mode of ["log", "json"] as const) {
  Deno.test(`createRepoSchemaRenderer(${mode}): prints the JSON Schema itself`, async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg: string) => logs.push(msg);

    try {
      await consumeStream(
        toStream([{
          kind: "completed",
          data: { schema: { title: ".swamp.yaml", type: "object" } },
        }]),
        createRepoSchemaRenderer(mode).handlers(),
      );
      assertEquals(logs.length, 1);
      assertEquals(JSON.parse(logs[0]), {
        title: ".swamp.yaml",
        type: "object",
      });
    } finally {
      console.log = originalLog;
    }
  });
}

Deno.test("createRepoSchemaRenderer: an error event throws a UserError", () => {
  const handlers = createRepoSchemaRenderer("log").handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "test", message: "boom" },
      }),
    UserError,
    "boom",
  );
});

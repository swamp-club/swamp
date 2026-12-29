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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { captureRaw } from "../src/presentation/output/terminal_output_test_helpers.ts";
import {
  ModelEvaluateReplySchema,
  ModelGetReplySchema,
} from "../src/serve/reply_schemas.ts";
import { renderModelGet } from "../src/presentation/renderers/model_get.ts";
import { createModelEvaluateRenderer } from "../src/presentation/renderers/model_evaluate.ts";
import type { ModelGetData } from "../src/libswamp/models/get.ts";

await initializeLogging({});

function modelGetReply(propertyType: unknown) {
  return {
    data: {
      id: "i",
      name: "n",
      type: "t",
      version: 1,
      tags: { team: "a" },
      globalArguments: { region: "r" },
      globalArgumentsSchema: {
        properties: { region: { type: propertyType, enum: ["r", 1] } },
        required: ["region"],
      },
      methods: [{
        name: "run",
        description: "d",
        kind: "action",
        kindSource: "inferred",
        arguments: { properties: { force: { type: "boolean" } } },
      }],
      configuredMethods: { run: { arguments: { force: true } } },
    },
  };
}

Deno.test("reply schemas: a model get reply with schemas and methods renders", () => {
  for (const type of ["string", ["string", "null"], undefined]) {
    const reply = modelGetReply(type);
    assert(ModelGetReplySchema.safeParse(reply).success, String(type));
    captureRaw(() => renderModelGet(reply.data as ModelGetData, "log"));
  }
});

Deno.test("reply schemas: a model get reply may hold the stored definition, as an object only", () => {
  const { data } = modelGetReply("string");
  for (
    const [definition, accepted] of [
      [{ name: "n" }, true],
      [undefined, true],
      [null, true],
      ["n", false],
    ] as const
  ) {
    assertEquals(
      ModelGetReplySchema.safeParse({ data: { ...data, definition } }).success,
      accepted,
    );
  }
});

Deno.test("reply schemas: a schema property type of null is refused, since the renderer throws on it", () => {
  const reply = modelGetReply(null);
  assert(!ModelGetReplySchema.safeParse(reply).success);
  assertThrows(() =>
    captureRaw(() => renderModelGet(reply.data as ModelGetData, "log"))
  );
});

Deno.test("reply schemas: a single model evaluate reply carrying items is refused, since the renderer reads it as the list", () => {
  const reply = { data: { name: "n", type: "t", items: 1 } };
  assert(!ModelEvaluateReplySchema.safeParse(reply).success);
  assertThrows(() =>
    captureRaw(() =>
      createModelEvaluateRenderer("log").handlers().completed({
        kind: "completed",
        data: reply.data as never,
      })
    )
  );
});

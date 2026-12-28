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
import fc from "fast-check";
import { withTempDir } from "./remote_secrets_baseline_harness.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { definitionContent } from "../src/domain/models/definition_approval.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";

const TYPE = ModelType.create("@acme/agent");

const TEXT = fc.oneof(
  fc.string({ unit: "binary" }),
  fc.constantFrom(
    "null",
    "yes",
    "0x1f",
    "1e3",
    "2026-01-01",
    " lead",
    "trail ",
    "a: b",
    "# no",
    "---",
    "line\nline\n",
    "\r\n",
    "${{ vault.get('main', 'key') }}",
  ),
);

const SETTINGS = fc.dictionary(
  fc.string({ minLength: 1 }).filter((key) => key !== "__proto__"),
  fc.jsonValue({ depthSize: "small", stringUnit: "binary" }).map((value) =>
    JSON.parse(JSON.stringify(value))
  ).chain((value) => fc.oneof(fc.constant(value), TEXT)),
);

Deno.test("definition approval: a definition read back from its file is the one the admin saved", async () => {
  await withTempDir(async (dir) => {
    const repo = new YamlDefinitionRepository(dir);
    await fc.assert(
      fc.asyncProperty(SETTINGS, TEXT, async (globalArguments, tag) => {
        const saved = Definition.create({
          name: "helper",
          tags: { note: tag },
          globalArguments,
          methods: { ask: { arguments: globalArguments } },
        });
        await repo.save(TYPE, saved);
        const read = await repo.findById(TYPE, saved.id);
        await repo.delete(TYPE, saved.id);
        assertEquals(
          definitionContent(TYPE, read!).digest,
          definitionContent(TYPE, saved).digest,
        );
      }),
      { numRuns: 200 },
    );
  });
});

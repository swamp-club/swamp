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
import { unknownLifecycleFields } from "./lifecycle.ts";
import { type ModelDefinition, modelRegistry } from "./model.ts";
import { ModelType } from "./model_type.ts";
import "./models.ts";

/** each built-in exports its raw definition, keys the parse drops included */
async function builtInDefinitions(): Promise<ModelDefinition[]> {
  const barrel = await Deno.readTextFile(
    new URL("./models.ts", import.meta.url),
  );
  const definitions: ModelDefinition[] = [];
  for (const [, path] of barrel.matchAll(/^import "(\.\/[^"]+)";$/gm)) {
    const module = await import(new URL(path, import.meta.url).href);
    for (const value of Object.values(module)) {
      const candidate = value as Partial<ModelDefinition> | null;
      if (candidate?.type instanceof ModelType && candidate.methods) {
        definitions.push(candidate as ModelDefinition);
      }
    }
  }
  return definitions;
}

Deno.test("built-in types: no lifecycle declares a field this swamp does not know", async () => {
  const definitions = await builtInDefinitions();
  const builtIn = modelRegistry.types()
    .filter((type) => modelRegistry.isBuiltIn(type))
    .map((type) => type.normalized)
    .sort();
  // every built-in must be read here, or one could warn without this test seeing it
  assertEquals(
    [...new Set(definitions.map((d) => d.type.normalized))].sort(),
    builtIn,
  );
  const unknown = definitions.flatMap((d) =>
    d.lifecycle === undefined
      ? []
      : unknownLifecycleFields(d.lifecycle).map((issue) =>
        `${d.type.normalized}: ${issue.message}`
      )
  );
  assertEquals(unknown, []);
});

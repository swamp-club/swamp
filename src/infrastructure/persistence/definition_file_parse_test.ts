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

import { assert, assertEquals } from "@std/assert";
import { parseDefinitionText } from "./definition_file_parse.ts";

const ID = "8f6f1f5e-3c39-4c39-9d5b-0a9f6d8f2b11";

function definitionYaml(extra = ""): string {
  return `id: ${ID}\nname: web\nversion: 1\n${extra}`;
}

Deno.test("parseDefinitionText: a declared type wins over the folder path", () => {
  const parsed = parseDefinitionText(
    definitionYaml("type: '@swamp/aws/ec2'\n"),
    ["other", "folder"],
  );
  assert(parsed.kind === "definition");
  assertEquals(parsed.type.normalized, "@swamp/aws/ec2");
  assertEquals(parsed.definition.id, ID);
});

Deno.test("parseDefinitionText: without a declared type the folder path is the type", () => {
  const parsed = parseDefinitionText(definitionYaml(), ["@swamp", "echo"]);
  assert(parsed.kind === "definition");
  assertEquals(parsed.type.normalized, "@swamp/echo");
});

Deno.test("parseDefinitionText: YAML that parses to nothing is empty", () => {
  assertEquals(parseDefinitionText("", ["t"]).kind, "empty");
  assertEquals(parseDefinitionText("# only a comment\n", ["t"]).kind, "empty");
});

Deno.test("parseDefinitionText: unparseable YAML is broken, not thrown", () => {
  const parsed = parseDefinitionText("this: is: not: valid: [", ["t"]);
  assertEquals(parsed.kind, "broken");
});

Deno.test("parseDefinitionText: a file failing the definition schema is broken", () => {
  assertEquals(parseDefinitionText("name: web\n", ["t"]).kind, "broken");
});

Deno.test("parseDefinitionText: no declared type and no folder is broken", () => {
  assertEquals(parseDefinitionText(definitionYaml(), []).kind, "broken");
});

Deno.test("parseDefinitionText: flow collections nested past the parser's stack are broken", () => {
  const depth = 100_000;
  const text = definitionYaml(
    `globalArguments:\n  deep: ${"[".repeat(depth)}${"]".repeat(depth)}\n`,
  );
  assertEquals(parseDefinitionText(text, ["t"]).kind, "broken");
});

Deno.test("parseDefinitionText: aliases are not expanded while the definition is built", () => {
  // expanded, these aliases would never finish building
  const lines = [
    "globalArguments:",
    "  l0: &l0 [x, x, x, x, x, x, x, x, x, x]",
  ];
  for (let i = 1; i <= 25; i++) {
    lines.push(`  l${i}: &l${i} [${Array(10).fill(`*l${i - 1}`).join(", ")}]`);
  }
  const parsed = parseDefinitionText(definitionYaml(lines.join("\n")), ["t"]);
  assert(parsed.kind === "definition");
  assertEquals(parsed.definition.name, "web");
});

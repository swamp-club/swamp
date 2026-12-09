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
import { join } from "@std/path";
import { BEHAVIOR_INDEX_VERSION } from "../src/infrastructure/persistence/behavior_index.ts";
import {
  extractImports,
  ROOT,
  staticImportClosure,
} from "./arch_fitness_helpers.ts";

// the code that turns a definition file into the summary a row stores, and back
const PARSE_ENTRIES = [
  "src/infrastructure/persistence/definition_file_parse.ts",
  "src/domain/models/behavior_summary.ts",
  "src/infrastructure/persistence/workflow_file_parse.ts",
  "src/domain/workflows/workflow_summary.ts",
];
// these decide whether a file is broken, and broken files keep no row
const BROKEN_FILE_FUNCTIONS = [
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "listedFileOutcome",
  ],
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "readListedDefinition",
  ],
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "readListedText",
  ],
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "holdsYamlAlias",
  ],
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "readBoundedText",
  ],
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "readBoundedTextWithoutOpenFlags",
  ],
  ["src/infrastructure/persistence/definition_scan_source.ts", "readExactly"],
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "listedWorkflowOutcome",
  ],
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "readListedWorkflow",
  ],
  [
    "src/infrastructure/persistence/definition_scan_source.ts",
    "aliasesExpandPast",
  ],
] as const;
// these set what a row stores and how it reads back
const STORED_FORM_FUNCTIONS = [
  ["src/infrastructure/persistence/behavior_index.ts", "storedSummary"],
  ["src/infrastructure/persistence/behavior_index.ts", "collectRows"],
  ["src/infrastructure/persistence/behavior_index.ts", "storedWorkflowSummary"],
  ["src/infrastructure/persistence/behavior_index.ts", "collectWorkflowRows"],
] as const;

const PINNED = {
  version: 3,
  digest: "ea19f093441783c7067fb7b8438388f1e41aedb33b63ab603be0c1e53be541f6",
};

function functionSource(source: string, name: string): string {
  const start = source.search(
    new RegExp(`^(export )?(async )?function ${name}\\(`, "m"),
  );
  if (start < 0) throw new Error(`function ${name} not found`);
  const end = source.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`end of function ${name} not found`);
  return source.slice(start, end + 3);
}

async function parseDigest(): Promise<string> {
  const read = async (path: string) =>
    (await Deno.readTextFile(join(ROOT, path))).replaceAll("\r\n", "\n");
  const files = new Set<string>();
  for (const entry of PARSE_ENTRIES) {
    for (
      const file of await staticImportClosure(entry, { runtimeOnly: true })
    ) {
      files.add(file);
    }
  }
  const imports = JSON.parse(await read("deno.json")).imports as Record<
    string,
    string
  >;
  const locked = JSON.parse(await read("deno.lock")).specifiers as Record<
    string,
    string
  >;
  const parts: string[] = [];
  const libraries = new Set<string>();
  const addLibraries = (source: string) => {
    for (const specifier of extractImports(source)) {
      if (specifier.startsWith(".")) continue;
      const mapped = imports[specifier] ?? specifier;
      libraries.add(`${specifier} ${mapped} ${locked[mapped] ?? "?"}`);
    }
  };
  for (const file of [...files].sort()) {
    const source = await read(file);
    parts.push(`file ${file}\n${source}`);
    addLibraries(source);
  }
  // the yaml package the alias check uses is imported only here
  addLibraries(
    await read("src/infrastructure/persistence/definition_scan_source.ts"),
  );
  for (
    const [file, name] of [...BROKEN_FILE_FUNCTIONS, ...STORED_FORM_FUNCTIONS]
  ) {
    parts.push(
      `function ${file} ${name}\n${functionSource(await read(file), name)}`,
    );
  }
  parts.push(`libraries\n${[...libraries].sort().join("\n")}`);
  const bytes = new TextEncoder().encode(parts.join("\n\0\n"));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.test("behavior index: a change to how a definition or workflow parses into a stored summary is pinned with the stored-form version", async () => {
  const digest = await parseDigest();
  assertEquals(
    { version: BEHAVIOR_INDEX_VERSION, digest },
    PINNED,
    "The code that parses a definition or workflow file into the summary a\n" +
      "BehaviorIndex row stores has changed (or a library it uses was\n" +
      "upgraded). A row is\n" +
      "served while its file's stat matches, so if this change could make any\n" +
      "file's summary differ, bump BEHAVIOR_INDEX_VERSION in behavior_index.ts\n" +
      "and pin both values here; old rows are then rebuilt. If no summary can\n" +
      "differ (a comment, an error message), pin only the new digest.",
  );
});

Deno.test("behavior index: functionSource takes exactly one function's text", () => {
  const source =
    "function a() {\n  return 1;\n}\n\nexport async function b() {\n}\n";
  assertEquals(functionSource(source, "a"), "function a() {\n  return 1;\n}\n");
  assertEquals(
    functionSource(source, "b"),
    "export async function b() {\n}\n",
  );
});

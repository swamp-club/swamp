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

// main.ts runs in every helper process, so what it loads before dispatch is
// paid by each one; parsed with Babel so comments and strings never count
import { parse } from "@babel/parser";
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  assertPinnedSet,
  resolveImport,
  ROOT,
  staticImportClosure,
} from "./arch_fitness_helpers.ts";

const ENTRY = "main.ts";
const CLI_MAIN = "cli_main.ts";

const CODE_CACHE_RULE =
  "A compiled swamp writes its V8 code cache once, when the first module graph\n" +
  "finishes loading. A module loaded after that, or by a second import() running\n" +
  "beside it, is never cached and compiles on every start. So main.ts loads each\n" +
  "path's code through exactly one import() with a literal specifier: the CLI\n" +
  "through cli_main.ts, each helper through its runner.";

interface Node {
  type: string;
  [key: string]: unknown;
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null &&
    typeof (value as Node).type === "string";
}

function children(node: Node): Node[] {
  const found: Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key.endsWith("Comments")) continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) found.push(child);
    }
  }
  return found;
}

/** each import() in source order: its literal specifier, or undefined */
function dynamicImports(source: string): (string | undefined)[] {
  const ast = parse(source, {
    sourceType: "module",
    plugins: ["typescript", "importAttributes"],
    createImportExpressions: true,
  });
  const found: { start: number; specifier: string | undefined }[] = [];
  const pending: Node[] = [ast.program as unknown as Node];
  while (pending.length > 0) {
    const node = pending.pop()!;
    const argument = node.type === "ImportExpression"
      ? node.source
      : node.type === "CallExpression" &&
          isNode(node.callee) && node.callee.type === "Import"
      ? (node.arguments as unknown[])[0]
      : null;
    if (argument !== null) {
      found.push({
        start: node.start as number,
        specifier: isNode(argument) && argument.type === "StringLiteral"
          ? argument.value as string
          : undefined,
      });
    }
    pending.push(...children(node));
  }
  return found.sort((a, b) => a.start - b.start).map((f) => f.specifier);
}

Deno.test("main entry: main.ts statically loads only the bootstrap, the ambient context and the helper markers", async () => {
  const startup = await staticImportClosure(ENTRY, { runtimeOnly: true });
  assertPinnedSet(
    [...startup].filter((path) => path !== ENTRY),
    [
      "src/infrastructure/datastore_v3/litestream/litestream_processes.ts",
      "src/infrastructure/logging/rolling_log_file.ts",
      "src/infrastructure/runtime/ambient_context.ts",
      "src/infrastructure/runtime/build_info.ts",
      "src/infrastructure/runtime/bundle_probe_host_marker.ts",
      "src/infrastructure/runtime/helper_process_env.ts",
      "src/infrastructure/runtime/process_ancestry.ts",
      "src/infrastructure/runtime/process_runtime.ts",
      "src/infrastructure/runtime/tls_trust.ts",
      "src/infrastructure/runtime/tls_trust_bootstrap.ts",
      "src/infrastructure/telemetry/telemetry_sender_process.ts",
      "src/serve/host/host_log_relay.ts",
    ],
    "modules in the static import closure of main.ts",
    "Every helper process (telemetry sender, Litestream supervisor, bundle probe\n" +
      "host, host log relay) loads these before it reaches its own code, and\n" +
      "src/cli/mod.ts must never be among them. Import what a helper needs from\n" +
      "its runner, which main.ts loads with import(), and keep the marker\n" +
      "modules free of heavy imports.",
  );
});

Deno.test("main entry: main.ts loads the CLI through exactly one import() of cli_main.ts", async () => {
  const path = join(ROOT, ENTRY);
  const specifiers = dynamicImports(await Deno.readTextFile(path));
  assertEquals(
    specifiers.filter((specifier) => specifier === undefined).length,
    0,
    `main.ts has an import() without a literal specifier.\n\n${CODE_CACHE_RULE}`,
  );
  const targets = specifiers.map((specifier) =>
    resolveImport(path, specifier!) ?? specifier!
  );
  assertEquals(
    targets.filter((target) => target === CLI_MAIN).length,
    1,
    `main.ts must import ${CLI_MAIN} exactly once.\n\n${CODE_CACHE_RULE}`,
  );
  assertPinnedSet(
    targets,
    [
      CLI_MAIN,
      "src/infrastructure/datastore_v3/litestream/replication_supervisor_entry.ts",
      "src/infrastructure/runtime/bundle_probe_host.ts",
      "src/infrastructure/telemetry/telemetry_sender_main.ts",
      "src/serve/detached_host_process.ts",
    ],
    "modules main.ts loads with import()",
    CODE_CACHE_RULE,
  );
  assertEquals(
    targets.length,
    new Set(targets).size,
    `main.ts imports a module twice.\n\n${CODE_CACHE_RULE}`,
  );
});

Deno.test("main entry: the import() finder reads the syntax tree, not the text", () => {
  assertEquals(
    dynamicImports(
      [
        "// await import('./in_a_comment.ts')",
        "const text = \"import('./in_a_string.ts')\";",
        'const a = await import("./literal.ts");',
        "const b = await import(name);",
        "const c = await import(`./${name}.ts`);",
      ].join("\n"),
    ),
    ["./literal.ts", undefined, undefined],
  );
});

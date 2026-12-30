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

import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import {
  collectReferenceEdges,
  extractImports,
  isUnder,
  productionSourceFiles,
  repoRelative,
  resolveImport,
  ROOT,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";
import { buildCommandTree } from "../src/cli/mod.ts";
import {
  buildCliSchema,
  type CliCommandSchema,
  type CliSchema,
} from "../src/cli/cli_schema.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../src/domain/serve/serve_via_host_gate.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";

await initializeLogging({});

const GATE_MODULE = "src/domain/serve/serve_via_host_gate.ts";
const SERVE_MODULE = "src/cli/commands/serve.ts";
const ATTACH_MODULE = "src/cli/commands/serve_attach.ts";

Deno.test("serve via host: only the gate module names the variable", async () => {
  const naming: string[] = [];
  for await (const file of productionSourceFiles(SRC_DIR)) {
    if (
      (await Deno.readTextFile(file)).includes(SERVE_VIA_HOST_GATE_VARIABLE)
    ) {
      naming.push(repoRelative(file));
    }
  }
  assertEquals(naming, [GATE_MODULE]);
});

Deno.test("serve via host: only swamp serve reaches the attach, by one import inside the branch on the opt-in", async () => {
  assertEquals(
    await collectReferenceEdges(SRC_DIR, (path) => path === ATTACH_MODULE),
    [`${SERVE_MODULE} -> ${ATTACH_MODULE}`],
  );
  const source = await Deno.readTextFile(join(ROOT, SERVE_MODULE));
  assertEquals(source.split("serve_attach.ts").length - 1, 1);
  assertMatch(
    source,
    /const viaHost = serveViaHostOptIn\(\s*options\.viaHost === true,\s*\(name\) => Deno\.env\.get\(name\),\s*\);\s*if \(viaHost !== null\) \{\s*const \{ runServeAttach \} = await import\("\.\/serve_attach\.ts"\);\s*return await runServeAttach\(/,
  );
});

Deno.test("serve via host: a workspace's serve is never started with the flag", async () => {
  const naming: string[] = [];
  for await (const file of productionSourceFiles(join(SRC_DIR, "serve"))) {
    if (/["'`]--via-host["'`]/.test(await Deno.readTextFile(file))) {
      naming.push(repoRelative(file));
    }
  }
  assertEquals(naming, []);
});

Deno.test("serve via host: a host's message that says to run swamp serve names the flag", async () => {
  const plain =
    /\b(?:run|next|then) swamp serve(?! (?:--via-host|host|workspace|daemon)\b)/i;
  const naming: string[] = [];
  for await (const file of productionSourceFiles(join(SRC_DIR, "serve/host"))) {
    if (plain.test(await Deno.readTextFile(file))) {
      naming.push(repoRelative(file));
    }
  }
  assertEquals(naming, []);
});

Deno.test("serve via host: the gate module imports nothing outside the domain layer", async () => {
  const file = join(ROOT, GATE_MODULE);
  for (const specifier of extractImports(await Deno.readTextFile(file))) {
    const target = resolveImport(file, specifier);
    assert(
      target !== undefined && isUnder(target, "src/domain"),
      `${GATE_MODULE} imports ${specifier}`,
    );
  }
});

// a tree's schema is read before the next tree is built, since building one
// re-parents the workspace group's shared subcommand instances
async function schemasWith(
  value: string | undefined,
): Promise<[CliSchema, CliSchema]> {
  const tree = await withMockedEnv(
    { [SERVE_VIA_HOST_GATE_VARIABLE]: value },
    () => buildCommandTree(),
  );
  return [
    buildCliSchema(tree, VERSION, { includeHidden: false }),
    buildCliSchema(tree, VERSION, { includeHidden: true }),
  ];
}

function commandAt(schema: CliSchema, ...path: string[]): CliCommandSchema {
  let node = schema.root;
  for (const name of path) {
    const child = node.subcommands.find((command) => command.name === name);
    assert(child !== undefined, path.join(" "));
    node = child;
  }
  return node;
}

const viaHostOf = (command: CliCommandSchema) =>
  command.options.find((option) => option.flags.includes("--via-host"));

Deno.test("serve via host: help shows --via-host as a preview on swamp serve alone, and names no variable for it", async () => {
  const [visible, all] = await schemasWith(undefined);
  const description = viaHostOf(commandAt(visible, "serve"))?.description ?? "";
  assertStringIncludes(description, "Preview:");
  assertStringIncludes(description, "<host address>/w/<name>");
  assert(!description.includes("env:"), description);
  for (
    const path of [
      ["serve", "daemon", "enable"],
      ["serve", "check-config"],
      ["serve", "host"],
    ]
  ) {
    assertEquals(viaHostOf(commandAt(all, ...path)), undefined, path.join(" "));
  }
});

Deno.test("serve via host: the help schema is the same whatever the variable says", async () => {
  const unset = await schemasWith(undefined);
  for (const value of ["0", "1", "true"]) {
    assertEquals(
      await schemasWith(value),
      unset,
      `the variable set to ${value}`,
    );
  }
});

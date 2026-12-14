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
import { join } from "@std/path";
import {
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

Deno.test("serve via host gate: only the gate module names the gate variable", async () => {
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

Deno.test("serve via host gate: the gate module imports nothing outside the domain layer", async () => {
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

const GATED_PATHS = ["serve host status", "serve host stop"];

function commandPaths(node: CliCommandSchema, prefix = ""): string[] {
  return node.subcommands.flatMap((child) => {
    const path = prefix === "" ? child.name : `${prefix} ${child.name}`;
    return [path, ...commandPaths(child, path)];
  });
}

function withoutGatedPaths(
  node: CliCommandSchema,
  prefix = "",
): CliCommandSchema {
  return {
    ...node,
    subcommands: node.subcommands
      .filter((child) => {
        const path = prefix === "" ? child.name : `${prefix} ${child.name}`;
        return !GATED_PATHS.includes(path);
      })
      .map((child) =>
        withoutGatedPaths(
          child,
          prefix === "" ? child.name : `${prefix} ${child.name}`,
        )
      ),
  };
}

Deno.test("serve via host gate: with the gate off, the help schema has no serve host status or stop, hidden or not", async () => {
  for (const value of [undefined, "0", "true"]) {
    for (const schema of await schemasWith(value)) {
      const paths = commandPaths(schema.root);
      for (const gated of GATED_PATHS) {
        assert(
          !paths.includes(gated),
          `${gated} with the gate set to ${value}`,
        );
      }
    }
  }
});

Deno.test("serve via host gate: with the gate on, the help schema lists serve host status and stop", async () => {
  const [visible] = await schemasWith("1");
  const paths = commandPaths(visible.root);
  for (const gated of GATED_PATHS) assert(paths.includes(gated), gated);
});

Deno.test("serve via host gate: the gate changes the help schema by serve host status and stop alone", async () => {
  const off = await schemasWith(undefined);
  const on = await schemasWith("1");
  assertEquals(
    on.map((schema) => ({ ...schema, root: withoutGatedPaths(schema.root) })),
    off,
  );
});

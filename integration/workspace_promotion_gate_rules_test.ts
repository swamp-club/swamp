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
import {
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";
import { buildCommandTree } from "../src/cli/mod.ts";
import {
  buildCliSchema,
  type CliCommandSchema,
} from "../src/cli/cli_schema.ts";
import { resolveStartupRepo } from "../src/cli/startup_repo.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { PROMOTION_GATE_VARIABLE } from "../src/domain/promotion/promotion_gate.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";

await initializeLogging({});

const GATE_OFF = { [PROMOTION_GATE_VARIABLE]: undefined };
const GATE_ON = { [PROMOTION_GATE_VARIABLE]: "1" };

function schemaCommandPaths(
  node: CliCommandSchema,
  prefix: string[] = [],
): string[] {
  const path = [...prefix, node.name];
  return [
    path.join(" "),
    ...node.subcommands.flatMap((child) => schemaCommandPaths(child, path)),
  ];
}

Deno.test("promotion gate: with the gate off, the help schema has no workspace promote, hidden or not", async () => {
  for (const value of [undefined, "", "0", "true"]) {
    const tree = await withMockedEnv(
      { [PROMOTION_GATE_VARIABLE]: value },
      () => buildCommandTree(),
    );
    for (const includeHidden of [false, true]) {
      const paths = schemaCommandPaths(
        buildCliSchema(tree, VERSION, { includeHidden }).root,
      );
      assert(
        paths.some((path) => path.endsWith(" workspace list")),
        "the workspace group is still there",
      );
      assert(
        !paths.some((path) => path.endsWith(" workspace promote")),
        `${value} (includeHidden: ${includeHidden})`,
      );
    }
  }
});

Deno.test("promotion gate: with the gate off, a promote opens no workspace at startup", async () => {
  const tree = await withMockedEnv(GATE_OFF, () => buildCommandTree());
  const asked: string[] = [];
  assertEquals(
    await resolveStartupRepo(tree, ["workspace", "promote", "edge"], "/cwd", {
      workspaceFolder: (name) => {
        asked.push(name);
        return Promise.resolve("/edge");
      },
    }),
    { kind: "current", repoDir: "/cwd" },
  );
  assertEquals(asked, []);
});

Deno.test("promotion gate: only the gate module names the gate variable", async () => {
  const naming: string[] = [];
  for await (const file of productionSourceFiles(SRC_DIR)) {
    if ((await Deno.readTextFile(file)).includes(PROMOTION_GATE_VARIABLE)) {
      naming.push(repoRelative(file));
    }
  }
  assertEquals(naming, ["src/domain/promotion/promotion_gate.ts"]);
});

// the workspace group re-parents shared subcommand instances, so the gate-on
// tree is built only after every gate-off one
Deno.test("promotion gate: with the gate on, the help schema lists workspace promote", async () => {
  const tree = await withMockedEnv(GATE_ON, () => buildCommandTree());
  const paths = schemaCommandPaths(buildCliSchema(tree, VERSION).root);
  assert(paths.some((path) => path.endsWith(" workspace promote")));
});

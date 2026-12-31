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
import type { AnyCommand } from "../src/cli/cli_schema.ts";
import {
  LOCAL_SERVE_COMMANDS,
  localServeCommandRule,
} from "../src/cli/local_serve_commands.ts";
import { buildCommandTree } from "../src/cli/mod.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

interface Leaf {
  readonly path: string[];
  readonly takesServer: boolean;
  readonly onlyByFlag: boolean;
}

function leavesOf(command: AnyCommand, above: readonly string[] = []): Leaf[] {
  const children = command.getCommands(true);
  if (children.length === 0) {
    const server = command.getOptions(true).find((o) => o.name === "server");
    return [{
      path: [...above],
      takesServer: server !== undefined,
      // such a command ignores the address of the local serve
      onlyByFlag: /\. Only this flag sends/.test(server?.description ?? ""),
    }];
  }
  return children.flatMap((child) =>
    leavesOf(child, [...above, child.getName()])
  );
}

const leaves = leavesOf(await buildCommandTree());

Deno.test("local serve: every command says what it does in a repo served locally", () => {
  assertEquals(
    leaves.filter(({ path }) => localServeCommandRule(path) === undefined)
      .map(({ path }) => path.join(" ")),
    [],
    "add each to LOCAL_SERVE_COMMANDS in src/cli/local_serve_commands.ts",
  );
});

Deno.test("local serve: a command that takes no --server, or no address but that flag's, is never sent to the serve", () => {
  // it would write beside the serve while its row says it goes there
  assertEquals(
    leaves.filter(({ path, takesServer, onlyByFlag }) =>
      (!takesServer || onlyByFlag) && localServeCommandRule(path) === "serve"
    ).map(({ path }) => path.join(" ")),
    [],
    "answer refuse if it writes the repo's datastore, else here",
  );
});

Deno.test("local serve: no row names a command that is gone", () => {
  const gone = Object.keys(LOCAL_SERVE_COMMANDS).filter((row) =>
    !leaves.some(({ path }) => `${path.join(" ")} `.startsWith(`${row} `))
  );
  assertEquals(gone, []);
});

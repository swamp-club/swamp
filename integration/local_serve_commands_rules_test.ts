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
  readonly options: string[];
}

function leavesOf(command: AnyCommand, above: readonly string[] = []): Leaf[] {
  const children = command.getCommands(true);
  if (children.length === 0) {
    const server = command.getOptions(true).find((o) => o.name === "server");
    return [{
      path: [...above],
      takesServer: server !== undefined,
      options: command.getOptions(true).map((o) => `--${o.name}`),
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

Deno.test("local serve: a command that takes no --server is never sent to the serve", () => {
  // it would write beside the serve while its row says it goes there
  assertEquals(
    leaves.filter(({ path, takesServer }) =>
      !takesServer && localServeCommandRule(path) === "serve"
    ).map(({ path }) => path.join(" ")),
    [],
    "answer refuse if it writes the repo's datastore, else here",
  );
});

Deno.test("local serve: no row names a command that is gone", () => {
  const gone = Object.keys(LOCAL_SERVE_COMMANDS).filter((row) =>
    !leaves.some(({ path, options }) => {
      const [command, option] = row.split(/ (?=--)/);
      return `${path.join(" ")} `.startsWith(`${command} `) &&
        (option === undefined || options.includes(option));
    })
  );
  assertEquals(gone, []);
});

/** each was read: its row is right, or it only names, checks or reports the address */
const READS_SERVER_ITSELF = [
  "data_get.ts",
  "datastore_compact.ts",
  "datastore_log.ts",
  "datastore_migrate_v3.ts",
  "doctor_datastores.ts",
  "model_search.ts",
  "profile.ts",
  "repo_init.ts",
  "workflow_approvals.ts",
  "workflow_approve.ts",
  "workflow_cancel.ts",
  "workflow_create_from.ts",
  "workflow_recover.ts",
  "workflow_reject.ts",
  "workflow_resume.ts",
  "workflow_run.ts",
  "workflow_search.ts",
  "workspace_promote.ts",
];

Deno.test("local serve: a command that reads --server without resolveServeUrl is a known one", async () => {
  const dir = new URL("../src/cli/commands/", import.meta.url);
  const found: string[] = [];
  for await (const { name } of Deno.readDir(dir)) {
    if (!name.endsWith(".ts") || name.endsWith("_test.ts")) continue;
    const text = (await Deno.readTextFile(new URL(name, dir)))
      .replaceAll(/resolveServeUrl\(\s*options\.server\b/g, "");
    if (/\boptions\.server\b/.test(text)) found.push(name);
  }
  assertEquals(
    found.toSorted(),
    READS_SERVER_ITSELF,
    "it may ignore the local serve's address: give its command a refuse or here row, then add it",
  );
});

Deno.test("local serve: compact goes to the serve only with --history", () => {
  const rule = (options: string[]) =>
    localServeCommandRule(["datastore", "compact"], options);
  assertEquals([rule([]), rule(["--json"]), rule(["--json", "--history"])], [
    "refuse",
    "refuse",
    "serve",
  ]);
});

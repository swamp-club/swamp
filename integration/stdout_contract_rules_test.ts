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
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";
import type { AnyCommand } from "../src/cli/cli_schema.ts";
import {
  JSON_LOG_LINE_COMMANDS,
  VALUE_ONLY_STDOUT_COMMANDS,
} from "../src/cli/stdout_contract.ts";
import { SERVE_ROUTES } from "../src/cli/commands/serve_routes.ts";
import { inviteCommand } from "../src/cli/commands/invite.ts";
import { firstRuleCommand } from "../src/cli/commands/invite_link.ts";
import { createVaultCommand } from "../src/cli/commands/vault.ts";
import { workerCommand } from "../src/cli/commands/worker.ts";
import { repoCommand } from "../src/cli/commands/repo_init.ts";

// Importing the command modules pulls in the CLI command tree, which needs
// logging initialised and the model barrel loaded before it will construct.
await initializeLogging({});

// Cliffy's Command carries eight generic parameters that change with every
// chained call; cli_schema.ts already owns the relaxed alias for exactly this
// reason, so reuse it rather than opening a second escape hatch here.
type Resolvable = AnyCommand & {
  getName(): string;
  getCommand(name: string, hidden?: boolean): AnyCommand | undefined;
};

/**
 * resolved through the exported command objects, not buildCliSchema, which
 * skips hidden commands such as first-rule, the entry most likely to be renamed
 */
const ROOTS: Record<string, Resolvable> = {
  invite: inviteCommand as unknown as Resolvable,
  vault: await createVaultCommand() as unknown as Resolvable,
  "first-rule": firstRuleCommand as unknown as Resolvable,
  worker: workerCommand as unknown as Resolvable,
  repo: repoCommand as unknown as Resolvable,
};

Deno.test("every value-on-stdout registry entry names a registered command", () => {
  const unresolved: string[] = [];

  for (const path of VALUE_ONLY_STDOUT_COMMANDS) {
    const [command, subcommand] = path;
    const root = ROOTS[command];

    if (root === undefined) {
      unresolved.push(
        `${path.join(" ")} — no top-level command "${command}" is registered ` +
          `here; add it to ROOTS in this test if the command tree changed`,
      );
      continue;
    }

    if (subcommand === undefined) {
      if (root.getName() !== command) {
        unresolved.push(
          `${path.join(" ")} — command is registered as "${root.getName()}"`,
        );
      }
      continue;
    }

    // Hidden subcommands count: `worker exec-dispatch` is one.
    if (root.getCommand(subcommand, true) === undefined) {
      unresolved.push(
        `${path.join(" ")} — "${command}" has no subcommand "${subcommand}"`,
      );
    }
  }

  // an entry that names nothing is worse than none: the runCli lookup just
  // misses, stderrOnly stays off, and the only symptom is a log line in
  // whatever the user was piping
  assertEquals(
    unresolved,
    [],
    `stdout_contract.ts lists commands that do not exist:\n  ${
      unresolved.join("\n  ")
    }`,
  );
});

Deno.test("every JSON-log-line registry entry names a serve subcommand", () => {
  const routed = new Set(SERVE_ROUTES.map((route) => route.name));
  const unresolved = JSON_LOG_LINE_COMMANDS
    .filter(([command, subcommand]) =>
      command !== "serve" || subcommand === undefined || !routed.has(subcommand)
    )
    .map((path) => path.join(" "));
  // a stale entry leaves that command's diagnostics dropped in --json mode
  assertEquals(
    unresolved,
    [],
    `stdout_contract.ts lists JSON-log-line commands that are not serve subcommands:\n  ${
      unresolved.join("\n  ")
    }`,
  );
});

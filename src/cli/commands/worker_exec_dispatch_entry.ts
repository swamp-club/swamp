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

/**
 * Standalone entry point for the dispatch runner when running under
 * `deno run` (development and tests). The compiled binary uses the CLI
 * command path instead (`swamp worker exec-dispatch`).
 */

import { setColorEnabled } from "@std/fmt/colors";
import "../../domain/models/models.ts";
import { dropClubCredentials } from "../../domain/auth/credential_env.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { runDispatchRunner } from "../../worker/exec_dispatch.ts";
import { runSourceRunner } from "../../worker/exec_source.ts";
import { EVENT_SOURCE_FLAG } from "../../worker/runner_protocol.ts";
import { redirectConsoleToStderr } from "../dispatch_runner_stdio.ts";

// stdout is handed to the dispatch protocol below, where a stray escape
// sequence is a parse failure rather than a cosmetic problem, and this process
// has no interactive output to lose. The command path gets the same result from
// the colour policy in `runCli`.
setColorEnabled(false);

redirectConsoleToStderr();

await initializeLogging({
  logLevel: "info",
  prettyOutput: false,
  noColor: true,
  stderrOnly: true,
});

dropClubCredentials();

if (Deno.args.includes(EVENT_SOURCE_FLAG)) {
  await runSourceRunner(Deno.stdin.readable, Deno.stdout.writable, {
    exit: Deno.exit,
    keepGuards: true,
  });
} else {
  await runDispatchRunner(Deno.stdin.readable, Deno.stdout.writable, {
    retainRedactorUntilExit: true,
  });
}
// The runner returns once its result frame is flushed; the open stdin reader
// would otherwise keep this process alive.
Deno.exit(0);

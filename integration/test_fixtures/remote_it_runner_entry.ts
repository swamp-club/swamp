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

import "../../src/domain/models/models.ts";
import "../remote_execution_test_model.ts";
import "../remote_run_model_test_models.ts";
import { initializeLogging } from "../../src/infrastructure/logging/logger.ts";
import { runDispatchRunner } from "../../src/worker/exec_dispatch.ts";
import { runSourceRunner } from "../../src/worker/exec_source.ts";
import { EVENT_SOURCE_FLAG } from "../../src/worker/runner_protocol.ts";

const encoder = new TextEncoder();
const write = (line: string) => {
  Deno.stderr.writeSync(encoder.encode(line + "\n"));
};
console.log = (...args: unknown[]) => write(args.map(String).join(" "));
console.info = (...args: unknown[]) => write(args.map(String).join(" "));
console.debug = (...args: unknown[]) => write(args.map(String).join(" "));
console.warn = (...args: unknown[]) =>
  write("[WARN] " + args.map(String).join(" "));
console.error = (...args: unknown[]) =>
  write("[ERROR] " + args.map(String).join(" "));

await initializeLogging({
  logLevel: "info",
  prettyOutput: false,
  noColor: true,
  stderrOnly: true,
});

if (Deno.args.includes(EVENT_SOURCE_FLAG)) {
  await runSourceRunner(Deno.stdin.readable, Deno.stdout.writable, {
    exit: Deno.exit,
    keepGuards: true,
  });
} else {
  await runDispatchRunner(Deno.stdin.readable, Deno.stdout.writable);
}
// The runner returns once its result frame is flushed; the open stdin reader
// would otherwise keep this process alive.
Deno.exit(0);

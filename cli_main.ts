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

import { runCli } from "./src/cli/mod.ts";
import { withheldChildEnvironment } from "./src/domain/models/method_scope.ts";
import { awaitedCommand } from "./src/infrastructure/process/awaited_command.ts";
import { processLockHolderMarker } from "./src/domain/datastore/lock_holder_marker.ts";
import { initializeLogging } from "./src/infrastructure/logging/logger.ts";
import {
  exitCodeForError,
  renderError,
} from "./src/presentation/output/error_output.ts";
import { flushDatastoreSync } from "./src/infrastructure/persistence/datastore_sync_coordinator.ts";
import { getOutputModeFromArgs } from "./src/cli/context.ts";
import {
  initTracing,
  runWithParentTrace,
  shutdownObservability,
} from "./src/infrastructure/tracing/mod.ts";
import { VERSION } from "./src/infrastructure/runtime/build_info.ts";
import { initExecutionMetrics } from "./src/infrastructure/tracing/otel_metrics_init.ts";
import { commandSurfaceFromArgs } from "./src/cli/command_surface_args.ts";
import { extractCommandInfo } from "./src/cli/telemetry_integration.ts";
import {
  commandLanded,
  commandMayHaveLanded,
} from "./src/infrastructure/datastore_v3/command_landed.ts";
import {
  isDispatchRunnerInvocation,
  redirectConsoleToStderr,
} from "./src/cli/dispatch_runner_stdio.ts";

export async function runCliMain(): Promise<never> {
  Deno.env.set("SWAMP_BUILD_VERSION", VERSION);
  // The dispatch runner's stdout is an RPC frame stream; nothing, including
  // a console span exporter, may print there.
  if (isDispatchRunnerInvocation(Deno.args)) redirectConsoleToStderr();
  Deno.Command = awaitedCommand(
    Deno.Command,
    processLockHolderMarker,
    withheldChildEnvironment,
  );
  const parentCtx = await initTracing();
  await initExecutionMetrics();
  // Set on the error path; the exit waits until telemetry has drained, so a
  // failing command's spans and logs — its swamp.cli root included — are not
  // cut off by Deno.exit.
  let errorExitCode: number | undefined;
  try {
    await runWithParentTrace(parentCtx, () => runCli(Deno.args));
  } catch (error) {
    // Release datastore lock if still held (safety net for uncaught errors)
    await flushDatastoreSync();
    const outputMode = getOutputModeFromArgs(Deno.args);
    await initializeLogging({
      jsonMode: outputMode === "json",
    });
    const context = {
      commandLanded: commandLanded(),
      commandMayHaveLanded: commandMayHaveLanded(),
      workflowCommand:
        extractCommandInfo([...Deno.args]).command === "workflow",
    };
    renderError(error, outputMode, commandSurfaceFromArgs(Deno.args), context);
    errorExitCode = exitCodeForError(error, context);
  } finally {
    await shutdownObservability();
  }

  // Explicit exit so fire-and-forget promises (background update check,
  // telemetry cleanup) can never keep the event loop alive after the CLI
  // finishes. Telemetry flush is awaited inside runCli before reaching here.
  // On the error path, exit with the error's code. Otherwise Deno.exit()
  // with no arg honors Deno.exitCode set by commands (e.g. exitCode=1 on
  // workflow/method failure). Do NOT pass 0 — it overwrites the failure code.
  Deno.exit(errorExitCode);
}

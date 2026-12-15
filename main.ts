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

// MUST be first: configures the TLS trust store before any other module is
// evaluated. Deno caches its root store on the first TLS handshake, which a
// heavy dependency (AWS SDK, OpenTelemetry, …) can trigger at import time —
// before main()'s body runs. See tls_trust_bootstrap.ts for the full rationale.
import "./src/infrastructure/runtime/tls_trust_bootstrap.ts";
import { runCli } from "./src/cli/mod.ts";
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
import {
  isSupervisorInvocation,
  runSupervisorMain,
} from "./src/infrastructure/datastore_v3/litestream/replication_supervisor_entry.ts";
import {
  isBundleProbeHostInvocation,
  runBundleProbeHost,
} from "./src/infrastructure/runtime/bundle_probe_host.ts";
import { isTelemetrySenderInvocation } from "./src/infrastructure/telemetry/telemetry_sender_process.ts";
import { runTelemetrySenderMain } from "./src/infrastructure/telemetry/telemetry_sender_main.ts";
import { isHostLogRelayInvocation } from "./src/serve/host/host_log_relay.ts";
import { runHostLogRelayMain } from "./src/serve/detached_host_process.ts";

if (import.meta.main) {
  // A v3 writer's Litestream supervisor (swamp-club#3416) runs none of the
  // CLI: no environment, tracing, auth gate or telemetry.
  if (isSupervisorInvocation(Deno.args)) {
    Deno.exit(await runSupervisorMain(Deno.args));
  }
  // A probe host imports extension bundles for a parent swamp, so nothing
  // a bundle does at import runs in the parent (swamp-club#3494). It reads
  // the parent's SWAMP_BUILD_VERSION, so it runs before that is set below.
  if (isBundleProbeHostInvocation(Deno.args)) {
    Deno.exit(await runBundleProbeHost(VERSION));
  }
  // The detached telemetry sender a command starts: no tracing, no CLI.
  if (isTelemetrySenderInvocation(Deno.args)) {
    Deno.exit(await runTelemetrySenderMain(Deno.args));
  }
  // A detached serve host's log relay: no tracing, no CLI.
  if (isHostLogRelayInvocation(Deno.args)) {
    Deno.exit(await runHostLogRelayMain());
  }
  Deno.env.set("SWAMP_BUILD_VERSION", VERSION);
  // The dispatch runner's stdout is an RPC frame stream; nothing, including
  // a console span exporter, may print there.
  if (isDispatchRunnerInvocation(Deno.args)) redirectConsoleToStderr();
  Deno.Command = awaitedCommand(Deno.Command, processLockHolderMarker);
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

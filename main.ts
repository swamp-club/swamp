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
// snapshots the root async context before any import() below can leave one behind
import "./src/infrastructure/runtime/ambient_context.ts";
import { VERSION } from "./src/infrastructure/runtime/build_info.ts";
import { isSupervisorInvocation } from "./src/infrastructure/datastore_v3/litestream/litestream_processes.ts";
import { isBundleProbeHostInvocation } from "./src/infrastructure/runtime/bundle_probe_host_marker.ts";
import { isTelemetrySenderInvocation } from "./src/infrastructure/telemetry/telemetry_sender_process.ts";
import { isHostLogRelayInvocation } from "./src/serve/host/host_log_relay.ts";

// Every path loads its code through exactly one import(): a compiled binary
// writes its V8 code cache once, when the first module graph finishes loading,
// so a module loaded after it, or beside it, runs uncached on every start.
if (import.meta.main) {
  // A v3 writer's Litestream supervisor (swamp-club#3416) runs none of the
  // CLI: no environment, tracing, auth gate or telemetry.
  if (isSupervisorInvocation(Deno.args)) {
    const { runSupervisorMain } = await import(
      "./src/infrastructure/datastore_v3/litestream/replication_supervisor_entry.ts"
    );
    Deno.exit(await runSupervisorMain(Deno.args));
  }
  // A probe host imports extension bundles for a parent swamp, so nothing
  // a bundle does at import runs in the parent (swamp-club#3494). It reads
  // the parent's SWAMP_BUILD_VERSION, which only the CLI sets.
  if (isBundleProbeHostInvocation(Deno.args)) {
    const { runBundleProbeHost } = await import(
      "./src/infrastructure/runtime/bundle_probe_host.ts"
    );
    Deno.exit(await runBundleProbeHost(VERSION));
  }
  // The detached telemetry sender a command starts: no tracing, no CLI.
  if (isTelemetrySenderInvocation(Deno.args)) {
    const { runTelemetrySenderMain } = await import(
      "./src/infrastructure/telemetry/telemetry_sender_main.ts"
    );
    Deno.exit(await runTelemetrySenderMain(Deno.args));
  }
  // A detached serve host's log relay: no tracing, no CLI.
  if (isHostLogRelayInvocation(Deno.args)) {
    const { runHostLogRelayMain } = await import(
      "./src/serve/detached_host_process.ts"
    );
    Deno.exit(await runHostLogRelayMain());
  }
  const { runCliMain } = await import("./cli_main.ts");
  await runCliMain();
}

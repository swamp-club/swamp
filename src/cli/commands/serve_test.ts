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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { isAbsolute, join, resolve } from "@std/path";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { DATASTORE_FORMAT_MARKER_KEY } from "../../domain/datastore/datastore_format.ts";
import { WRITER_LEASE_PREFIX } from "../../domain/datastore_v3/writer_lease.ts";
import {
  assertOffLoopbackSecurity,
  authorizeCancelRequest,
  boundedListenerGraceMs,
  cancelAllExecutions,
  type CancelAuthorizationRequest,
  cancelExecution,
  cancelSuccessBody,
  checkOAuthClientSecret,
  collectServeExtraArgs,
  forwardedPrefixOf,
  isUnreachableBindHost,
  legacyHealthBody,
  listenerGraceElapsed,
  loadServeCaCerts,
  MAX_CANCEL_BODY_BYTES,
  parseContinuationSweepInterval,
  parseDashboardIdleTimeout,
  parseDatastorePollInterval,
  parseMaxSignalWaitTimeout,
  parseShutdownDrainTimeout,
  parseShutdownListenerGrace,
  parseTokenGcSettings,
  parseWebhookRoutesPoll,
  readBulkCancelBody,
  readCancelRequestReason,
  readTlsFile,
  resolveServeStartupSettings,
  respondToBulkCancel,
  shouldWarnGroupRefreshIgnored,
  teamModeManagedConfigWarning,
  unclaimedHubWarning,
  validateDashboardSessionOrigin,
  validateNoAuthApiRequest,
  validateWebSocketOrigin,
} from "./serve.ts";
import { ROOT_CONTROL_PLANE_IMPORT_PREFIXES } from "../../infrastructure/persistence/root_control_plane_import.ts";
import {
  type ActiveRun,
  ActiveRunRegistry,
} from "../../serve/active_run_registry.ts";
import { RunCancelRegistry } from "../../serve/run_cancel_registry.ts";
import { RunEventBuffer } from "../../serve/run_event_buffer.ts";
import { UserError } from "../../domain/errors.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { mergeServeOptions } from "../../serve/serve_config.ts";
import type { AuditEvent } from "../../domain/serve_audit/audit_event.ts";
import type {
  AccessDecision,
  AccessDecisionService,
} from "../../domain/access/access_decision_service.ts";
import type { PolicySnapshotLoader } from "../../domain/access/policy_snapshot_loader.ts";

await initializeLogging({});

Deno.test("serveCommand module loads", async () => {
  const { serveCommand } = await import("./serve.ts");
  assertEquals(serveCommand.getName(), "serve");
});

Deno.test("isUnreachableBindHost: wildcard and loopback hosts in any spelling, never a routable one (swamp-club#4096)", () => {
  for (
    const host of [
      "0.0.0.0",
      "::",
      "[::]",
      "localhost",
      "LOCALHOST",
      "127.0.0.1",
      "127.0.0.2",
      "::1",
      "[::1]",
      "::ffff:127.0.0.1",
      "0:0:0:0:0:0:0:1",
      "0:0:0:0:0:0:0:0",
      "::ffff:7f00:1",
    ]
  ) {
    assertEquals(isUnreachableBindHost(host), true, host);
  }
  for (const host of ["10.0.0.7", "serve.example", "fd00::1", "128.0.0.1"]) {
    assertEquals(isUnreachableBindHost(host), false, host);
  }
});

Deno.test("ROOT_CONTROL_PLANE_IMPORT_PREFIXES: never copies a datastore-wide record into a namespace", () => {
  for (
    const key of [
      `${WRITER_LEASE_PREFIX}fence-000000000001`,
      DATASTORE_FORMAT_MARKER_KEY,
    ]
  ) {
    for (const prefix of ROOT_CONTROL_PLANE_IMPORT_PREFIXES) {
      assert(
        !key.startsWith(prefix) && !prefix.startsWith(key),
        `serve's root import prefix ${prefix} must not cover ${key}`,
      );
    }
  }
});

Deno.test("serveCommand has correct description", async () => {
  const { serveCommand } = await import("./serve.ts");
  const description = serveCommand.getDescription();
  assertStringIncludes(
    description,
    "Start a WebSocket API server for workflow and behavior execution",
  );
  // service deployments need HOME set; the description documents this so the
  // guidance is discoverable via `swamp serve --help`
  assertStringIncludes(description, "HOME");
});

Deno.test("serveCommand has --port option", async () => {
  const { serveCommand } = await import("./serve.ts");
  const options = serveCommand.getOptions();
  const portOpt = options.find((o) => o.name === "port");
  assertEquals(portOpt !== undefined, true);
});

Deno.test("serveCommand has --host option", async () => {
  const { serveCommand } = await import("./serve.ts");
  const options = serveCommand.getOptions();
  const hostOpt = options.find((o) => o.name === "host");
  assertEquals(hostOpt !== undefined, true);
});

Deno.test("serveCommand has --repo-dir option", async () => {
  const { serveCommand } = await import("./serve.ts");
  const options = serveCommand.getOptions();
  const repoDirOpt = options.find((o) => o.name === "repo-dir");
  assertEquals(repoDirOpt !== undefined, true);
});

Deno.test("serveCommand has --cert-file option", async () => {
  const { serveCommand } = await import("./serve.ts");
  const options = serveCommand.getOptions();
  const certOpt = options.find((o) => o.name === "cert-file");
  assertEquals(certOpt !== undefined, true);
});

Deno.test("serveCommand has --key-file option", async () => {
  const { serveCommand } = await import("./serve.ts");
  const options = serveCommand.getOptions();
  const keyOpt = options.find((o) => o.name === "key-file");
  assertEquals(keyOpt !== undefined, true);
});

Deno.test("serveCommand has a hidden --exit-on-stdin-close option that serve daemon enable does not", async () => {
  const { serveCommand } = await import("./serve.ts");
  const opt = serveCommand.getOptions(true).find((o) =>
    o.name === "exit-on-stdin-close"
  );
  assertEquals(opt?.hidden, true);
  const daemonEnable = serveCommand.getCommand("daemon")!.getCommand(
    "enable",
  )!;
  assertEquals(
    daemonEnable.getOptions(true).some((o) => o.name === "exit-on-stdin-close"),
    false,
  );
});

Deno.test("serveCommand has hidden host-child options that serve daemon enable does not", async () => {
  const { serveCommand } = await import("./serve.ts");
  const daemonEnable = serveCommand.getCommand("daemon")!.getCommand(
    "enable",
  )!;
  for (
    const name of [
      "host-workspaces-dir",
      "host-address",
      "host-console",
      "root-address",
      "root-listener",
      "hosted-workspace",
      "json-log-lines",
    ]
  ) {
    const opt = serveCommand.getOptions(true).find((o) => o.name === name);
    assertEquals(opt?.hidden, true, name);
    assertEquals(
      daemonEnable.getOptions(true).some((o) => o.name === name),
      false,
      name,
    );
  }
  assertEquals(
    serveCommand.getOptions(true).some((o) => o.name === "host-no-folder"),
    false,
  );
});

Deno.test("serveCommand has --datastore-poll-interval option", async () => {
  const { serveCommand } = await import("./serve.ts");
  const options = serveCommand.getOptions();
  const pollOpt = options.find((o) => o.name === "datastore-poll-interval");
  assertEquals(pollOpt !== undefined, true);
  assertStringIncludes(
    pollOpt!.description,
    "SWAMP_DATASTORE_POLL_INTERVAL",
  );
});

for (const name of ["token-gc-interval", "token-gc-grace-period"]) {
  Deno.test(`serveCommand and serve daemon enable have --${name}`, async () => {
    const { serveCommand } = await import("./serve.ts");
    const envVar = `SWAMP_${name.toUpperCase().replaceAll("-", "_")}`;
    const daemonEnable = serveCommand.getCommand("daemon")!.getCommand(
      "enable",
    )!;
    for (const command of [serveCommand, daemonEnable]) {
      const opt = command.getOptions().find((o) => o.name === name);
      assertEquals(opt !== undefined, true);
      assertStringIncludes(opt!.description, envVar);
    }
  });
}

Deno.test("parseTokenGcSettings: unset gives the 1h defaults", () => {
  assertEquals(parseTokenGcSettings(undefined, undefined), {
    intervalMs: 3_600_000,
    gracePeriodMs: 3_600_000,
  });
});

Deno.test("parseTokenGcSettings: accepts seconds and larger units", () => {
  assertEquals(parseTokenGcSettings("30", "2m"), {
    intervalMs: 30_000,
    gracePeriodMs: 120_000,
  });
  assertEquals(parseTokenGcSettings("6h", "1d"), {
    intervalMs: 21_600_000,
    gracePeriodMs: 86_400_000,
  });
});

Deno.test("parseTokenGcSettings: zero disables the GC or removes the grace period", () => {
  for (
    const zero of ["0", "0s", "0ms", "0m", "0h", "0d", "0w", "0mo", "0y", " 0 "]
  ) {
    assertEquals(parseTokenGcSettings(zero, zero), {
      intervalMs: 0,
      gracePeriodMs: 0,
    });
  }
});

Deno.test("parseTokenGcSettings: rejects milliseconds, naming the flag", () => {
  assertThrows(
    () => parseTokenGcSettings("500ms", undefined),
    UserError,
    "--token-gc-interval must be in whole seconds or larger units",
  );
  assertThrows(
    () => parseTokenGcSettings(undefined, "500ms"),
    UserError,
    "--token-gc-grace-period must be in whole seconds or larger units",
  );
});

Deno.test("parseTokenGcSettings: rejects invalid values", () => {
  assertThrows(
    () => parseTokenGcSettings("abc", undefined),
    Error,
    "Invalid duration format",
  );
  assertThrows(
    () => parseTokenGcSettings(undefined, "abc"),
    Error,
    "Invalid duration format",
  );
});

Deno.test("parseTokenGcSettings: caps the interval at the timer ceiling but not the grace period", () => {
  assertThrows(
    () => parseTokenGcSettings("1mo", undefined),
    UserError,
    "--token-gc-interval (1mo) exceeds the maximum safe timer duration",
  );
  assertEquals(
    parseTokenGcSettings(undefined, "60d").gracePeriodMs,
    60 * 86_400_000,
  );
});

Deno.test("parseShutdownListenerGrace: unset is 1s, or 0 with reuse-port", () => {
  assertEquals(parseShutdownListenerGrace(undefined, false), 1_000);
  assertEquals(parseShutdownListenerGrace(undefined, true), 0);
});

Deno.test("parseShutdownListenerGrace: an explicit value wins over the reuse-port default", () => {
  assertEquals(parseShutdownListenerGrace("20s", true), 20_000);
  assertEquals(parseShutdownListenerGrace("0s", false), 0);
});

Deno.test("boundedListenerGraceMs: the drain timeout in force bounds the grace, raised or lowered", () => {
  assertEquals(boundedListenerGraceMs(10_000, 5_000), 5_000);
  assertEquals(boundedListenerGraceMs(10_000, 30_000), 10_000);
  assertEquals(boundedListenerGraceMs(0, 30_000), 0);
});

Deno.test("listenerGraceElapsed: resolves at once when the grace has passed", async () => {
  await listenerGraceElapsed(1_000, 5_000, () => 6_000);
  await listenerGraceElapsed(1_000, 0, () => 1_000);
});

Deno.test("listenerGraceElapsed: waits out what is left of the grace", async () => {
  const startedAt = Date.now();
  let settled = false;
  const waiting = listenerGraceElapsed(startedAt, 50).then(() => {
    settled = true;
  });
  assertEquals(settled, false);
  await waiting;
  assertEquals(settled, true);
});

Deno.test("legacyHealthBody: reports draining while keeping its shape", () => {
  assertEquals(legacyHealthBody(true), { status: "draining", version: "1" });
});

Deno.test("collectServeExtraArgs: forwards --reuse-port and --shutdown-listener-grace", () => {
  assertEquals(collectServeExtraArgs({ reusePort: true }), ["--reuse-port"]);
  assertEquals(
    collectServeExtraArgs({ shutdownListenerGrace: "10s" }),
    ["--shutdown-listener-grace", "10s"],
  );
});

Deno.test("parseShutdownDrainTimeout: unset keeps the 30s default", () => {
  assertEquals(parseShutdownDrainTimeout(undefined), 30_000);
});

Deno.test("parseShutdownDrainTimeout: zero with or without a unit disables the drain", () => {
  for (const raw of ["0", "0s", "0ms", " 0m ", "00"]) {
    assertEquals(parseShutdownDrainTimeout(raw), 0);
  }
});

Deno.test("parseShutdownDrainTimeout: accepts seconds and larger units", () => {
  assertEquals(parseShutdownDrainTimeout("90"), 90_000);
  assertEquals(parseShutdownDrainTimeout("90s"), 90_000);
  assertEquals(parseShutdownDrainTimeout("5m"), 300_000);
});

Deno.test("parseShutdownDrainTimeout: rejects malformed and oversized values", () => {
  assertThrows(
    () => parseShutdownDrainTimeout("soon"),
    UserError,
  );
  assertThrows(
    () => parseShutdownDrainTimeout("1mo"),
    UserError,
    "--shutdown-drain-timeout (1mo) exceeds the maximum safe timer duration",
  );
});

Deno.test("parseContinuationSweepInterval: unset gives the default, and 0 disables", () => {
  assertEquals(parseContinuationSweepInterval(undefined), 30_000);
  for (const raw of ["0", "0s", "00", "0m"]) {
    assertEquals(parseContinuationSweepInterval(raw), 0, raw);
  }
});

Deno.test("parseContinuationSweepInterval: accepts seconds and larger units, and rejects milliseconds", () => {
  assertEquals(parseContinuationSweepInterval("5s"), 5_000);
  assertEquals(parseContinuationSweepInterval("5"), 5_000);
  assertEquals(parseContinuationSweepInterval("2m"), 120_000);
  assertThrows(
    () => parseContinuationSweepInterval("500ms"),
    UserError,
    "--continuation-sweep-interval must be in whole seconds or larger units",
  );
});

Deno.test("parseMaxSignalWaitTimeout: unset is no maximum, and a value is read as seconds", () => {
  assertEquals(parseMaxSignalWaitTimeout(undefined), undefined);
  assertEquals(parseMaxSignalWaitTimeout("3600"), 3600);
  assertEquals(parseMaxSignalWaitTimeout("90s"), 90);
  assertEquals(parseMaxSignalWaitTimeout("1h"), 3600);
  assertEquals(parseMaxSignalWaitTimeout("7d"), 7 * 24 * 60 * 60);
  assertEquals(parseMaxSignalWaitTimeout("1y"), 365 * 24 * 60 * 60);
});

Deno.test("parseMaxSignalWaitTimeout: refuses zero and anything above one year", () => {
  assertThrows(
    () => parseMaxSignalWaitTimeout("0"),
    UserError,
    "--max-signal-wait-timeout",
  );
  assertThrows(
    () => parseMaxSignalWaitTimeout("2y"),
    UserError,
    "--max-signal-wait-timeout (2y) is more than the one year",
  );
});

Deno.test("parseDashboardIdleTimeout: unset gives 24 hours", () => {
  assertEquals(parseDashboardIdleTimeout(undefined), 24 * 60 * 60 * 1000);
});

Deno.test("parseDashboardIdleTimeout: accepts 1h to 30d in any unit", () => {
  assertEquals(parseDashboardIdleTimeout("1h"), 60 * 60 * 1000);
  assertEquals(parseDashboardIdleTimeout("3600"), 60 * 60 * 1000);
  assertEquals(parseDashboardIdleTimeout("7d"), 7 * 24 * 60 * 60 * 1000);
  assertEquals(parseDashboardIdleTimeout("30d"), 30 * 24 * 60 * 60 * 1000);
});

Deno.test("parseDashboardIdleTimeout: refuses values outside 1h to 30d", () => {
  assertThrows(() => parseDashboardIdleTimeout("59m"), UserError);
  for (const value of ["31d", "0", "0h"]) {
    assertThrows(
      () => parseDashboardIdleTimeout(value),
      UserError,
      "--dashboard-idle-timeout must be between 1h and 30d",
    );
  }
});

Deno.test("parseWebhookRoutesPoll: unset and off leave polling off", () => {
  assertEquals(parseWebhookRoutesPoll(undefined), undefined);
  assertEquals(parseWebhookRoutesPoll("off"), undefined);
  assertEquals(parseWebhookRoutesPoll(" OFF "), undefined);
});

Deno.test("parseWebhookRoutesPoll: accepts seconds and larger units", () => {
  assertEquals(parseWebhookRoutesPoll("10s"), 10_000);
  assertEquals(parseWebhookRoutesPoll("1m"), 60_000);
});

Deno.test("parseWebhookRoutesPoll: rejects milliseconds with the 1s floor", () => {
  assertThrows(
    () => parseWebhookRoutesPoll("500ms"),
    UserError,
    "--webhook-routes-poll must be off or whole seconds or larger units",
  );
});

Deno.test("parseWebhookRoutesPoll: rejects bad formats", () => {
  assertThrows(() => parseWebhookRoutesPoll("soon"), UserError);
});

Deno.test("parseDatastorePollInterval: unset returns undefined", () => {
  assertEquals(parseDatastorePollInterval(undefined), undefined);
});

Deno.test("parseDatastorePollInterval: accepts seconds and larger units", () => {
  assertEquals(parseDatastorePollInterval("2s"), 2_000);
  assertEquals(parseDatastorePollInterval("2"), 2_000);
  assertEquals(parseDatastorePollInterval("1m"), 60_000);
});

Deno.test("parseDatastorePollInterval: rejects milliseconds with the 1s floor", () => {
  for (const raw of ["500ms", "500MS", "1500ms"]) {
    assertThrows(
      () => parseDatastorePollInterval(raw),
      UserError,
      "--datastore-poll-interval must be in whole seconds or larger units (minimum 1s",
    );
  }
});

Deno.test("parseDatastorePollInterval: rejects values above the timer ceiling", () => {
  assertThrows(
    () => parseDatastorePollInterval("1mo"),
    UserError,
    "--datastore-poll-interval (1mo) exceeds the maximum safe timer duration",
  );
});

Deno.test("parseDatastorePollInterval: rejects zero and bad formats", () => {
  assertThrows(
    () => parseDatastorePollInterval("0"),
    UserError,
    "must be positive",
  );
  assertThrows(
    () => parseDatastorePollInterval("abc"),
    UserError,
    "Invalid duration format",
  );
});

Deno.test("teamModeManagedConfigWarning: a v3 datastore without managedConfig warns and names the migration", () => {
  const warning = teamModeManagedConfigWarning("v3", undefined);
  assertStringIncludes(warning ?? "", "Team mode needs managedConfig");
  assertStringIncludes(warning ?? "", "swamp datastore config migrate");
  assertStringIncludes(warning ?? "", "runs serve starts itself");
  assertStringIncludes(warning ?? "", "a serve no member writes through");
  assertEquals(teamModeManagedConfigWarning("v3", false) !== undefined, true);
});

Deno.test("teamModeManagedConfigWarning: only managedConfig exactly true keeps a v3 serve quiet", () => {
  assertEquals(teamModeManagedConfigWarning("v3", true), undefined);
  // an unresolved expression is not true, so managed config is not on
  assertEquals(
    teamModeManagedConfigWarning("v3", "${{ env.MANAGED }}") !== undefined,
    true,
  );
});

Deno.test("teamModeManagedConfigWarning: a v2 datastore never warns", () => {
  assertEquals(teamModeManagedConfigWarning("v2", undefined), undefined);
  assertEquals(teamModeManagedConfigWarning("v2", true), undefined);
});

const DEFAULT_GROUP_REFRESH_MS = 4 * 60 * 60 * 1000;

Deno.test("shouldWarnGroupRefreshIgnored: unset interval never warns", () => {
  assertEquals(
    shouldWarnGroupRefreshIgnored(undefined, DEFAULT_GROUP_REFRESH_MS, false),
    false,
  );
  assertEquals(
    shouldWarnGroupRefreshIgnored(undefined, DEFAULT_GROUP_REFRESH_MS, true),
    false,
  );
});

Deno.test("shouldWarnGroupRefreshIgnored: explicit interval warns without OAuth", () => {
  assertEquals(shouldWarnGroupRefreshIgnored("2h", 7_200_000, false), true);
});

Deno.test("shouldWarnGroupRefreshIgnored: explicit zero never warns", () => {
  assertEquals(shouldWarnGroupRefreshIgnored("0", 0, false), false);
});

Deno.test("shouldWarnGroupRefreshIgnored: explicit interval with OAuth ready does not warn", () => {
  assertEquals(shouldWarnGroupRefreshIgnored("2h", 7_200_000, true), false);
});

Deno.test("assertOffLoopbackSecurity: off-loopback without TLS refuses", () => {
  assertThrows(
    () => assertOffLoopbackSecurity("0.0.0.0", false, "none"),
    UserError,
    "Off-loopback binding requires TLS",
  );
});

Deno.test("assertOffLoopbackSecurity: off-loopback with TLS but no auth refuses", () => {
  assertThrows(
    () => assertOffLoopbackSecurity("0.0.0.0", true, "none"),
    UserError,
    "Off-loopback binding requires authentication",
  );
});

Deno.test("assertOffLoopbackSecurity: off-loopback without TLS but with auth refuses", () => {
  assertThrows(
    () => assertOffLoopbackSecurity("0.0.0.0", false, "token"),
    UserError,
    "Off-loopback binding requires TLS",
  );
});

Deno.test("assertOffLoopbackSecurity: off-loopback with TLS and auth passes", () => {
  assertOffLoopbackSecurity("0.0.0.0", true, "token");
});

Deno.test("assertOffLoopbackSecurity: loopback 127.0.0.1 with no TLS and no auth passes", () => {
  assertOffLoopbackSecurity("127.0.0.1", false, "none");
});

Deno.test("assertOffLoopbackSecurity: loopback localhost with no TLS and no auth passes", () => {
  assertOffLoopbackSecurity("localhost", false, "none");
});

Deno.test("assertOffLoopbackSecurity: IPv6 loopback ::1 with no TLS and no auth passes", () => {
  assertOffLoopbackSecurity("::1", false, "none");
});

Deno.test("validateDashboardSessionOrigin: requires the exact browser origin including port", () => {
  const request = new Request("http://localhost:9090/auth/dashboard/session", {
    headers: {
      host: "localhost:9090",
      origin: "http://localhost:3000",
    },
  });
  const result = validateDashboardSessionOrigin(request, false, false);
  assertEquals(result.allowed, false);
});

Deno.test("validateDashboardSessionOrigin: honors public HTTPS proxy headers", () => {
  const request = new Request("http://127.0.0.1:9090/auth/dashboard/session", {
    headers: {
      host: "127.0.0.1:9090",
      origin: "https://swamp.example.test",
      "x-forwarded-host": "swamp.example.test",
      "x-forwarded-proto": "https",
    },
  });
  const result = validateDashboardSessionOrigin(request, false, true);
  assertEquals(result, {
    allowed: true,
    origin: "https://swamp.example.test",
    secure: true,
  });
});

Deno.test("validateDashboardSessionOrigin: accepts direct request authority when a proxy omits its protocol header", () => {
  const request = new Request("http://localhost:9090/auth/dashboard/session", {
    headers: {
      host: "localhost:9090",
      origin: "http://localhost:9090",
    },
  });

  assertEquals(validateDashboardSessionOrigin(request, false, true), {
    allowed: true,
    origin: "http://localhost:9090",
    secure: false,
  });
});

Deno.test("validateDashboardSessionOrigin: reads the authority from the request URL when HTTP/2 sends no Host header", () => {
  const request = new Request("https://localhost:9443/auth/dashboard/session", {
    headers: { origin: "https://localhost:9443" },
  });

  assertEquals(validateDashboardSessionOrigin(request, true, false), {
    allowed: true,
    origin: "https://localhost:9443",
    secure: true,
  });
});

Deno.test("validateDashboardSessionOrigin: refuses a foreign origin when HTTP/2 sends no Host header", () => {
  const request = new Request("https://localhost:9443/auth/dashboard/session", {
    headers: { origin: "https://attacker.example.test" },
  });

  const result = validateDashboardSessionOrigin(request, true, false);

  assertEquals(result.allowed, false);
  assertEquals(
    result.reason,
    "origin does not match request authority: https://attacker.example.test",
  );
});

Deno.test("validateDashboardSessionOrigin: honors a configured public host when HTTP/2 sends no Host header", () => {
  const request = new Request("https://127.0.0.1:9443/auth/dashboard/session", {
    headers: { origin: "https://swamp.example.test" },
  });

  assertEquals(
    validateDashboardSessionOrigin(request, true, false, [
      "swamp.example.test",
    ]),
    {
      allowed: true,
      origin: "https://swamp.example.test",
      secure: true,
    },
  );
});

Deno.test("validateDashboardSessionOrigin: prefers the forwarded host over the request URL when HTTP/2 sends no Host header", () => {
  const request = new Request("https://127.0.0.1:9443/auth/dashboard/session", {
    headers: {
      origin: "https://swamp.example.test",
      "x-forwarded-host": "swamp.example.test",
      "x-forwarded-proto": "https",
    },
  });

  assertEquals(validateDashboardSessionOrigin(request, true, true), {
    allowed: true,
    origin: "https://swamp.example.test",
    secure: true,
  });
});

Deno.test("validateDashboardSessionOrigin: refuses an empty Host header rather than falling back to the request URL", () => {
  const request = new Request("https://localhost:9443/auth/dashboard/session", {
    headers: { host: "", origin: "https://localhost:9443" },
  });

  const result = validateDashboardSessionOrigin(request, true, false);

  assertEquals(result.allowed, false);
  assertEquals(result.reason, "missing host");
});

Deno.test("validateDashboardSessionOrigin: honors a configured public host without proxy headers", () => {
  const request = new Request("http://127.0.0.1:9090/auth/dashboard/session", {
    headers: {
      host: "127.0.0.1:9090",
      origin: "https://swamp.example.test",
    },
  });
  const result = validateDashboardSessionOrigin(request, false, true, [
    "swamp.example.test",
  ]);
  assertEquals(result, {
    allowed: true,
    origin: "https://swamp.example.test",
    secure: true,
  });
});

Deno.test("validateDashboardSessionOrigin: requires the exact configured trusted origin", () => {
  const trustedHosts = ["swamp.example.test"];
  for (
    const origin of [
      "http://swamp.example.test",
      "https://swamp.example.test:3000",
    ]
  ) {
    const request = new Request(
      "http://127.0.0.1:9090/auth/dashboard/session",
      { headers: { host: "127.0.0.1:9090", origin } },
    );
    assertEquals(
      validateDashboardSessionOrigin(request, false, false, trustedHosts)
        .allowed,
      false,
    );
  }
});

Deno.test("validateDashboardSessionOrigin: a host:port trusted host passes both browser origin checks", () => {
  const trustedHosts = ["swamp.example.ts.net:9443"];
  const origin = "https://swamp.example.ts.net:9443";
  const host = "swamp.example.ts.net:9443";
  const request = new Request(
    "http://127.0.0.1:9090/auth/dashboard/session",
    { headers: { host, origin } },
  );
  assertEquals(
    validateDashboardSessionOrigin(request, false, false, trustedHosts).allowed,
    true,
  );
  assertEquals(
    validateWebSocketOrigin(origin, host, "127.0.0.1", false, trustedHosts),
    { allowed: true },
  );
});

Deno.test("validateWebSocketOrigin: rejects cross-origin http://evil.com", () => {
  const result = validateWebSocketOrigin(
    "http://evil.com",
    "127.0.0.1:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, false);
  assertStringIncludes(result.reason!, "untrusted origin");
});

Deno.test("validateNoAuthApiRequest: scopes Origin and Host checks to no-auth API routes", () => {
  const untrustedRequest = new Request("http://127.0.0.1:9090/api/v1/health", {
    headers: {
      host: "rebind.attacker.example:9090",
      origin: "https://attacker.example",
    },
  });
  assertEquals(
    validateNoAuthApiRequest(
      untrustedRequest,
      "token",
      "127.0.0.1",
      false,
    ),
    { allowed: true },
  );
  assertEquals(
    validateNoAuthApiRequest(
      new Request("http://127.0.0.1:9090/health", {
        headers: untrustedRequest.headers,
      }),
      "none",
      "127.0.0.1",
      false,
    ),
    { allowed: true },
  );
  assertEquals(
    validateNoAuthApiRequest(
      untrustedRequest,
      "none",
      "127.0.0.1",
      false,
    ).allowed,
    false,
  );
  assertEquals(
    validateNoAuthApiRequest(
      new Request("http://127.0.0.1:9090/internal/runs", {
        headers: untrustedRequest.headers,
      }),
      "none",
      "127.0.0.1",
      false,
    ).allowed,
    false,
  );
});

Deno.test("validateNoAuthApiRequest: uses the request authority when HTTP/2 omits Host", () => {
  const request = new Request("https://127.0.0.1:9090/api/v1/health");
  assertEquals(request.headers.get("host"), null);
  assertEquals(
    validateNoAuthApiRequest(
      request,
      "none",
      "127.0.0.1",
      true,
    ),
    { allowed: true },
  );
});

Deno.test("validateWebSocketOrigin: rejects attacker-controlled origin", () => {
  const result = validateWebSocketOrigin(
    "http://attacker.example.com",
    "127.0.0.1:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, false);
  assertStringIncludes(result.reason!, "untrusted origin");
});

Deno.test("validateWebSocketOrigin: accepts http://127.0.0.1", () => {
  const result = validateWebSocketOrigin(
    "http://127.0.0.1",
    "127.0.0.1:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: accepts http://127.0.0.1 with port", () => {
  const result = validateWebSocketOrigin(
    "http://127.0.0.1:9090",
    "127.0.0.1:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: accepts http://localhost", () => {
  const result = validateWebSocketOrigin(
    "http://localhost",
    "localhost:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: accepts absent origin (non-browser client)", () => {
  const result = validateWebSocketOrigin(
    null,
    "127.0.0.1:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: accepts an empty origin as absent", () => {
  const result = validateWebSocketOrigin(
    "",
    "127.0.0.1:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: accepts proxy host on loopback bind", () => {
  const result = validateWebSocketOrigin(
    null,
    "demo.swamp-club.ai",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: rejects untrusted host on off-loopback bind", () => {
  const result = validateWebSocketOrigin(
    null,
    "evil.com:9090",
    "0.0.0.0",
    true,
  );
  assertEquals(result.allowed, false);
  assertStringIncludes(result.reason!, "untrusted host");
});

Deno.test("validateWebSocketOrigin: accepts host 127.0.0.1", () => {
  const result = validateWebSocketOrigin(
    null,
    "127.0.0.1:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: accepts host localhost", () => {
  const result = validateWebSocketOrigin(
    null,
    "localhost:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: accepts host matching --host flag", () => {
  const result = validateWebSocketOrigin(
    null,
    "myhost.local:9090",
    "myhost.local",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: TLS adds server domain to trusted origins", () => {
  const result = validateWebSocketOrigin(
    "https://myserver.example.com",
    "myserver.example.com:443",
    "myserver.example.com",
    true,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: TLS server domain rejected without TLS", () => {
  const result = validateWebSocketOrigin(
    "https://myserver.example.com",
    "myserver.example.com:443",
    "myserver.example.com",
    false,
  );
  assertEquals(result.allowed, false);
  assertStringIncludes(result.reason!, "untrusted origin");
});

Deno.test("validateWebSocketOrigin: absent host header passes", () => {
  const result = validateWebSocketOrigin(null, null, "127.0.0.1", false);
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: accepts IPv6 loopback host [::1]:9090", () => {
  const result = validateWebSocketOrigin(
    null,
    "[::1]:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: rejects malformed origin", () => {
  const result = validateWebSocketOrigin(
    "not-a-url",
    "127.0.0.1:9090",
    "127.0.0.1",
    false,
  );
  assertEquals(result.allowed, false);
  assertStringIncludes(result.reason!, "malformed origin");
});

Deno.test("validateWebSocketOrigin: accepts trusted host on off-loopback bind", () => {
  const result = validateWebSocketOrigin(
    null,
    "host.docker.internal:9090",
    "0.0.0.0",
    true,
    ["host.docker.internal"],
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: rejects untrusted host even with other trusted hosts", () => {
  const result = validateWebSocketOrigin(
    null,
    "evil.com:9090",
    "0.0.0.0",
    true,
    ["host.docker.internal"],
  );
  assertEquals(result.allowed, false);
  assertStringIncludes(result.reason!, "untrusted host");
});

Deno.test("validateWebSocketOrigin: trusted hosts are case-insensitive", () => {
  const result = validateWebSocketOrigin(
    null,
    "Host.Docker.Internal:9090",
    "0.0.0.0",
    true,
    ["host.docker.internal"],
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: multiple trusted hosts", () => {
  const result1 = validateWebSocketOrigin(
    null,
    "host.docker.internal:9090",
    "0.0.0.0",
    true,
    ["host.docker.internal", "host.minikube.internal"],
  );
  assertEquals(result1.allowed, true);

  const result2 = validateWebSocketOrigin(
    null,
    "host.minikube.internal:9090",
    "0.0.0.0",
    true,
    ["host.docker.internal", "host.minikube.internal"],
  );
  assertEquals(result2.allowed, true);
});

Deno.test("validateWebSocketOrigin: trusted hosts seed origin allowlist with https", () => {
  const result = validateWebSocketOrigin(
    "https://swamp.k3s-dev.example.com",
    "swamp.k3s-dev.example.com:9090",
    "0.0.0.0",
    true,
    ["swamp.k3s-dev.example.com"],
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: trusted hosts seed origin allowlist with http", () => {
  const result = validateWebSocketOrigin(
    "http://swamp.k3s-dev.example.com",
    "swamp.k3s-dev.example.com:9090",
    "0.0.0.0",
    false,
    ["swamp.k3s-dev.example.com"],
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: untrusted origin still rejected with trusted hosts set", () => {
  const result = validateWebSocketOrigin(
    "https://evil.com",
    "swamp.k3s-dev.example.com:9090",
    "0.0.0.0",
    true,
    ["swamp.k3s-dev.example.com"],
  );
  assertEquals(result.allowed, false);
  assertStringIncludes(result.reason!, "untrusted origin");
});

Deno.test("validateWebSocketOrigin: multiple trusted hosts seed origin allowlist", () => {
  const result1 = validateWebSocketOrigin(
    "https://host-a.example.com",
    "host-a.example.com:9090",
    "0.0.0.0",
    true,
    ["host-a.example.com", "host-b.example.com"],
  );
  assertEquals(result1.allowed, true);

  const result2 = validateWebSocketOrigin(
    "https://host-b.example.com",
    "host-b.example.com:9090",
    "0.0.0.0",
    true,
    ["host-a.example.com", "host-b.example.com"],
  );
  assertEquals(result2.allowed, true);
});

Deno.test("validateWebSocketOrigin: trusted hosts origin check is case-insensitive", () => {
  const result = validateWebSocketOrigin(
    "https://Swamp.K3S-Dev.Example.Com",
    "swamp.k3s-dev.example.com:9090",
    "0.0.0.0",
    true,
    ["swamp.k3s-dev.example.com"],
  );
  assertEquals(result.allowed, true);
});

Deno.test("validateWebSocketOrigin: empty trusted hosts array has no effect", () => {
  const result = validateWebSocketOrigin(
    null,
    "evil.com:9090",
    "0.0.0.0",
    true,
    [],
  );
  assertEquals(result.allowed, false);
  assertStringIncludes(result.reason!, "untrusted host");
});

Deno.test("collectServeExtraArgs: forwards --trusted-hosts", () => {
  const args = collectServeExtraArgs({
    trustedHosts: "host.docker.internal,host.minikube.internal",
  });
  assertEquals(args, [
    "--trusted-hosts",
    "host.docker.internal,host.minikube.internal",
  ]);
});

Deno.test("collectServeExtraArgs: forwards --club-api-key-file as an absolute path", () => {
  const args = collectServeExtraArgs({ clubApiKeyFile: "secrets/key" });
  assertEquals(args, [
    "--club-api-key-file",
    resolve("secrets/key"),
  ]);
  assert(isAbsolute(args[1]));
});

Deno.test("collectServeExtraArgs: forwards --oauth-client-secret-file as an absolute path", () => {
  const args = collectServeExtraArgs({
    oauthClientSecretFile: "secrets/oauth",
  });
  assertEquals(args, [
    "--oauth-client-secret-file",
    resolve("secrets/oauth"),
  ]);
  assert(isAbsolute(args[1]));
});

Deno.test("collectServeExtraArgs: forwards --keep-oauth-client-in-vault", () => {
  assertEquals(collectServeExtraArgs({ keepOauthClientInVault: true }), [
    "--keep-oauth-client-in-vault",
  ]);
});

const NO_CLIENT_SECRET_ENV = {
  SWAMP_OAUTH_CLIENT_SECRET: undefined,
  SWAMP_OAUTH_CLIENT_SECRET_FILE: undefined,
};

Deno.test("checkOAuthClientSecret: passes with no secret, or a secret and a client id", () => {
  withMockedEnv(NO_CLIENT_SECRET_ENV, () => {
    assertEquals(checkOAuthClientSecret(undefined, undefined), undefined);
    assertEquals(checkOAuthClientSecret(undefined, "client-id"), undefined);
  });
  withMockedEnv({
    ...NO_CLIENT_SECRET_ENV,
    SWAMP_OAUTH_CLIENT_SECRET: "secret",
  }, () => {
    assertEquals(checkOAuthClientSecret(undefined, "client-id"), undefined);
  });
});

Deno.test("serve check-config: declares --oauth-client-id beside --oauth-client-secret-file, and the flag reaches the merged options", async () => {
  const { serveCommand } = await import("./serve.ts");
  const checkConfig = serveCommand.getCommand("check-config")!;
  const flags = checkConfig.getOptions().flatMap((o) => o.flags);
  assert(flags.includes("--oauth-client-id"));
  assert(flags.includes("--oauth-client-secret-file"));
  const merged = mergeServeOptions(
    null,
    { oauthClientId: "flag-id" },
    new Set(["oauth-client-id"]),
    () => undefined,
  );
  assertEquals(merged.oauthClientId, "flag-id");
});

Deno.test("checkOAuthClientSecret: reports a secret without a client id", () => {
  withMockedEnv({
    ...NO_CLIENT_SECRET_ENV,
    SWAMP_OAUTH_CLIENT_SECRET: "secret",
  }, () => {
    assertStringIncludes(
      checkOAuthClientSecret(undefined, undefined) ?? "",
      "supplied without a client id",
    );
  });
});

Deno.test("checkOAuthClientSecret: reports an unreadable file and conflicting env vars", () => {
  withMockedEnv(NO_CLIENT_SECRET_ENV, () => {
    assertStringIncludes(
      checkOAuthClientSecret(join(Deno.cwd(), "no-such-oauth-secret"), "id") ??
        "",
      "file not found",
    );
  });
  withMockedEnv({
    SWAMP_OAUTH_CLIENT_SECRET: "secret",
    SWAMP_OAUTH_CLIENT_SECRET_FILE: "/run/secrets/oauth",
  }, () => {
    assertStringIncludes(
      checkOAuthClientSecret(undefined, "id") ?? "",
      "mutually exclusive",
    );
  });
});

Deno.test("collectServeExtraArgs: forwards --dispatch-env-allow names", () => {
  assertEquals(collectServeExtraArgs({ dispatchEnvAllow: "DEPLOY_ENV,A" }), [
    "--dispatch-env-allow",
    "DEPLOY_ENV,A",
  ]);
});

Deno.test("collectServeExtraArgs: forwards --reserved-worker-labels, so a daemon re-launch keeps them", () => {
  assertEquals(
    collectServeExtraArgs({ reservedWorkerLabels: "fleet,region" }),
    ["--reserved-worker-labels", "fleet,region"],
  );
  assertEquals(collectServeExtraArgs({ reservedWorkerLabels: "" }), []);
});

Deno.test("collectServeExtraArgs: forwards --max-signal-wait-timeout", () => {
  assertEquals(collectServeExtraArgs({ maxSignalWaitTimeout: "7d" }), [
    "--max-signal-wait-timeout",
    "7d",
  ]);
});

Deno.test("collectServeExtraArgs: never forwards an empty --dispatch-env-allow", () => {
  // The flag needs a value; an empty one would stop the daemon starting.
  assertEquals(collectServeExtraArgs({ dispatchEnvAllow: "" }), []);
});

Deno.test("collectServeExtraArgs: omits --trusted-hosts when not set", () => {
  const args = collectServeExtraArgs({});
  assertEquals(args, []);
});

Deno.test("collectServeExtraArgs: forwards --shutdown-drain-timeout, including 0", () => {
  assertEquals(collectServeExtraArgs({ shutdownDrainTimeout: "2m" }), [
    "--shutdown-drain-timeout",
    "2m",
  ]);
  assertEquals(collectServeExtraArgs({ shutdownDrainTimeout: "0" }), [
    "--shutdown-drain-timeout",
    "0",
  ]);
});

Deno.test("collectServeExtraArgs: forwards --hot-reload", () => {
  const args = collectServeExtraArgs({ hotReload: true });
  assertEquals(args, ["--hot-reload"]);
});

Deno.test("collectServeExtraArgs: omits --hot-reload when false", () => {
  const args = collectServeExtraArgs({ hotReload: false });
  assertEquals(args, []);
});

Deno.test("collectServeExtraArgs: forwards --auto-resume", () => {
  const args = collectServeExtraArgs({ autoResume: true });
  assertEquals(args, ["--auto-resume"]);
});

Deno.test("collectServeExtraArgs: forwards --restart-on-heap-pressure", () => {
  const args = collectServeExtraArgs({ restartOnHeapPressure: true });
  assertEquals(args, ["--restart-on-heap-pressure"]);
});

Deno.test("collectServeExtraArgs: forwards --approve-requires-explicit-grant", () => {
  const args = collectServeExtraArgs({ approveRequiresExplicitGrant: true });
  assertEquals(args, ["--approve-requires-explicit-grant"]);
});

Deno.test("collectServeExtraArgs: omits --approve-requires-explicit-grant when not set", () => {
  const args = collectServeExtraArgs({});
  assertEquals(args.includes("--approve-requires-explicit-grant"), false);
});

Deno.test("collectServeExtraArgs: forwards --signal-requires-explicit-grant", () => {
  const args = collectServeExtraArgs({ signalRequiresExplicitGrant: true });
  assertEquals(args, ["--signal-requires-explicit-grant"]);
});

Deno.test("collectServeExtraArgs: omits --signal-requires-explicit-grant when not set", () => {
  const args = collectServeExtraArgs({});
  assertEquals(args.includes("--signal-requires-explicit-grant"), false);
});

Deno.test("collectServeExtraArgs: forwards --steps-require-explicit-grant", () => {
  const args = collectServeExtraArgs({ stepsRequireExplicitGrant: true });
  assertEquals(args, ["--steps-require-explicit-grant"]);
});

Deno.test("collectServeExtraArgs: omits --steps-require-explicit-grant when not set", () => {
  const args = collectServeExtraArgs({});
  assertEquals(args.includes("--steps-require-explicit-grant"), false);
});

Deno.test("collectServeExtraArgs: forwards --tag-requires-explicit-grant", () => {
  const args = collectServeExtraArgs({ tagRequiresExplicitGrant: true });
  assertEquals(args, ["--tag-requires-explicit-grant"]);
});

Deno.test("collectServeExtraArgs: omits --tag-requires-explicit-grant when not set", () => {
  const args = collectServeExtraArgs({});
  assertEquals(args.includes("--tag-requires-explicit-grant"), false);
});

Deno.test("collectServeExtraArgs: forwards --mcp", () => {
  assertEquals(collectServeExtraArgs({ mcp: true }), ["--mcp"]);
});

Deno.test("collectServeExtraArgs: forwards --enable-internal-api", () => {
  const args = collectServeExtraArgs({ enableInternalApi: true });
  assertEquals(args, ["--enable-internal-api"]);
});

Deno.test("collectServeExtraArgs: forwards --min-workers", () => {
  assertEquals(collectServeExtraArgs({ minWorkers: 2 }), [
    "--min-workers",
    "2",
  ]);
});

Deno.test("collectServeExtraArgs: forwards --max-concurrent-runs", () => {
  const args = collectServeExtraArgs({ maxConcurrentRuns: 50 });
  assertEquals(args, ["--max-concurrent-runs", "50"]);
});

Deno.test("collectServeExtraArgs: forwards --max-concurrent-scheduled-runs", () => {
  const args = collectServeExtraArgs({ maxConcurrentScheduledRuns: 3 });
  assertEquals(args, ["--max-concurrent-scheduled-runs", "3"]);
});

Deno.test("collectServeExtraArgs: leaves out --max-concurrent-scheduled-runs when unset", () => {
  assertEquals(collectServeExtraArgs({}), []);
});

Deno.test("collectServeExtraArgs: forwards --max-concurrent-signal-runs", () => {
  const args = collectServeExtraArgs({ maxConcurrentSignalRuns: 6 });
  assertEquals(args, ["--max-concurrent-signal-runs", "6"]);
});

Deno.test("collectServeExtraArgs: forwards --max-concurrent-webhook-runs", () => {
  const args = collectServeExtraArgs({ maxConcurrentWebhookRuns: 8 });
  assertEquals(args, ["--max-concurrent-webhook-runs", "8"]);
});

Deno.test("collectServeExtraArgs: forwards --webhook-routes-dir", () => {
  const args = collectServeExtraArgs({ webhookRoutesDir: "routes" });
  assertEquals(args, ["--webhook-routes-dir", "routes"]);
});

Deno.test("collectServeExtraArgs: forwards --webhook-routes-poll", () => {
  const args = collectServeExtraArgs({ webhookRoutesPoll: "30s" });
  assertEquals(args, ["--webhook-routes-poll", "30s"]);
});

Deno.test("collectServeExtraArgs: forwards --max-runs-per-principal", () => {
  const args = collectServeExtraArgs({ maxRunsPerPrincipal: 10 });
  assertEquals(args, ["--max-runs-per-principal", "10"]);
});

Deno.test("collectServeExtraArgs: forwards --max-run-duration", () => {
  const args = collectServeExtraArgs({ maxRunDuration: "1h" });
  assertEquals(args, ["--max-run-duration", "1h"]);
});

function makeActiveRun(
  runId: string,
  completion: Promise<void>,
): ActiveRun {
  return {
    runId,
    kind: "workflow-run",
    resourceName: "test-workflow",
    buffer: new RunEventBuffer(100),
    controller: new AbortController(),
    startedAt: new Date(),
    completion,
    principalId: null,
  };
}

Deno.test("cancelExecution: returns not_found when run is absent from all registries", async () => {
  const cancelRegistry = new RunCancelRegistry();
  const activeRunRegistry = new ActiveRunRegistry();
  const result = await cancelExecution(
    "workflow-run",
    "missing-run",
    { cancelRegistry, activeRunRegistry },
  );
  assertEquals(result.status, "not_found");
  assertEquals(result.executionId, "missing-run");
});

Deno.test("cancelExecution: returns cancelled when run deregisters within grace period", async () => {
  const cancelRegistry = new RunCancelRegistry();
  const activeRunRegistry = new ActiveRunRegistry();
  const controller = new AbortController();
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((r) => {
    resolveCompletion = r;
  });
  const run = makeActiveRun("run-1", completion);
  Object.assign(run, { controller });

  cancelRegistry.register("workflow-run", "run-1", controller);
  activeRunRegistry.register(run);

  const resultPromise = cancelExecution(
    "workflow-run",
    "run-1",
    { cancelRegistry, activeRunRegistry },
    100,
  );

  activeRunRegistry.deregister("run-1");
  resolveCompletion();

  const result = await resultPromise;
  assertEquals(result.status, "cancelled");
  assertEquals(result.executionType, "workflow-run");
  assertEquals(result.executionId, "run-1");
});

Deno.test("cancelExecution: returns cancellation_requested when run stays active past grace period", async () => {
  const cancelRegistry = new RunCancelRegistry();
  const activeRunRegistry = new ActiveRunRegistry();
  const controller = new AbortController();
  const completion = new Promise<void>(() => {});
  const run = makeActiveRun("run-stuck", completion);
  Object.assign(run, { controller });

  cancelRegistry.register("workflow-run", "run-stuck", controller);
  activeRunRegistry.register(run);

  const result = await cancelExecution(
    "workflow-run",
    "run-stuck",
    { cancelRegistry, activeRunRegistry },
    50,
  );
  assertEquals(result.status, "cancellation_requested");
  assertEquals(result.executionId, "run-stuck");

  activeRunRegistry.deregister("run-stuck");
});

Deno.test("cancelExecution: returns cancellation_requested for scheduled runs", async () => {
  const cancelRegistry = new RunCancelRegistry();
  const activeRunRegistry = new ActiveRunRegistry();

  const result = await cancelExecution(
    "workflow-run",
    "sched-1",
    {
      cancelRegistry,
      activeRunRegistry,
      scheduledCancelByRunId: (id) => id === "sched-1",
    },
  );
  assertEquals(result.status, "cancellation_requested");
  assertEquals(result.executionId, "sched-1");
});

Deno.test("cancelExecution: returns cancellation_requested for webhook runs (swamp-club#3740)", async () => {
  const cancelled: string[] = [];
  let suspendedTried = false;

  const result = await cancelExecution(
    "workflow-run",
    "hook-1",
    {
      cancelRegistry: new RunCancelRegistry(),
      activeRunRegistry: new ActiveRunRegistry(),
      scheduledCancelByRunId: () => false,
      webhookCancelByRunId: (id) => {
        cancelled.push(id);
        return id === "hook-1";
      },
      cancelSuspended: () => {
        suspendedTried = true;
        return Promise.resolve({ status: "not_suspended", message: "alive" });
      },
    },
  );
  assertEquals(result.status, "cancellation_requested");
  assertEquals(cancelled, ["hook-1"]);
  // A webhook run never reaches the persisted-run owner check.
  assertEquals(suspendedTried, false);
});

Deno.test("cancelExecution: webhook lookup not checked for method-run type (swamp-club#3740)", async () => {
  let webhookCalled = false;

  const result = await cancelExecution(
    "method-run",
    "run-x",
    {
      cancelRegistry: new RunCancelRegistry(),
      webhookCancelByRunId: () => {
        webhookCalled = true;
        return true;
      },
    },
  );
  assertEquals(result.status, "not_found");
  assertEquals(webhookCalled, false);
});

Deno.test("cancelAllExecutions: counts every holder's runs, and webhook and scheduled runs only as workflow runs (swamp-club#3740)", () => {
  const reasons: string[] = [];
  const deps = () => {
    const cancelRegistry = new RunCancelRegistry();
    cancelRegistry.register("workflow-run", "ws-wf", new AbortController());
    cancelRegistry.register("method-run", "ws-method", new AbortController());
    return {
      cancelRegistry,
      activeRunRegistry: new ActiveRunRegistry(),
      scheduledCancelAll: (reason: string) => {
        reasons.push(`scheduled:${reason}`);
        return 2;
      },
      webhookCancelAll: (reason: string) => {
        reasons.push(`webhook:${reason}`);
        return 3;
      },
    };
  };

  assertEquals(cancelAllExecutions(deps(), undefined, "r"), 7);
  assertEquals(cancelAllExecutions(deps(), "workflow-run", "r"), 6);
  assertEquals(reasons, [
    "scheduled:r",
    "webhook:r",
    "scheduled:r",
    "webhook:r",
  ]);
  reasons.length = 0;
  assertEquals(cancelAllExecutions(deps(), "method-run", "r"), 1);
  assertEquals(reasons, []);
});

Deno.test("cancelExecution: returns cancelled when run already left active registry", async () => {
  const cancelRegistry = new RunCancelRegistry();
  const activeRunRegistry = new ActiveRunRegistry();
  const controller = new AbortController();
  cancelRegistry.register("method-run", "run-done", controller);
  // Run is in cancel registry but not in active registry (already completed)

  const result = await cancelExecution(
    "method-run",
    "run-done",
    { cancelRegistry, activeRunRegistry },
  );
  assertEquals(result.status, "cancelled");
  assertEquals(result.executionType, "method-run");
  assertEquals(result.executionId, "run-done");
});

Deno.test("cancelExecution: scheduled fallback not checked for method-run type", async () => {
  const cancelRegistry = new RunCancelRegistry();
  let scheduledCalled = false;

  const result = await cancelExecution(
    "method-run",
    "run-x",
    {
      cancelRegistry,
      scheduledCancelByRunId: (_id) => {
        scheduledCalled = true;
        return true;
      },
    },
  );
  assertEquals(result.status, "not_found");
  assertEquals(scheduledCalled, false);
});

Deno.test("cancelExecution: falls back to cancelling a persisted suspended run", async () => {
  const calls: string[] = [];
  const result = await cancelExecution("workflow-run", "suspended-run", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry: new ActiveRunRegistry(),
    cancelSuspended: (id) => {
      calls.push(id);
      return Promise.resolve({
        status: "cancelled",
        runId: id,
        workflowName: "wf",
      });
    },
  });
  assertEquals(result.status, "cancelled");
  assertEquals(calls, ["suspended-run"]);
});

Deno.test("cancelExecution: tries the suspended fallback only after every registry misses", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  activeRunRegistry.register(makeActiveRun("live", Promise.resolve()));
  let fallbackCalls = 0;
  await cancelExecution("workflow-run", "live", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    cancelSuspended: () => {
      fallbackCalls++;
      return Promise.resolve({ status: "not_found", message: "x" });
    },
  }, 10);
  await cancelExecution("workflow-run", "scheduled", {
    cancelRegistry: new RunCancelRegistry(),
    scheduledCancelByRunId: () => true,
    cancelSuspended: () => {
      fallbackCalls++;
      return Promise.resolve({ status: "not_found", message: "x" });
    },
  });
  assertEquals(fallbackCalls, 0);
});

Deno.test("cancelExecution: never tries the suspended fallback for a method-run", async () => {
  let fallbackCalls = 0;
  const result = await cancelExecution("method-run", "m1", {
    cancelRegistry: new RunCancelRegistry(),
    cancelSuspended: () => {
      fallbackCalls++;
      return Promise.resolve({ status: "not_found", message: "x" });
    },
  });
  assertEquals(result.status, "not_found");
  assertEquals(fallbackCalls, 0);
});

Deno.test("cancelExecution: keeps not_found when the fallback finds nothing", async () => {
  const result = await cancelExecution("workflow-run", "gone", {
    cancelRegistry: new RunCancelRegistry(),
    cancelSuspended: () =>
      Promise.resolve({ status: "not_found", message: "hidden" }),
  });
  assertEquals(result.status, "not_found");
  assertEquals(result.message, "No cancellable workflow-run with id gone");
});

Deno.test("cancelExecution: the not_found message names a method-run", async () => {
  const result = await cancelExecution("method-run", "gone", {
    cancelRegistry: new RunCancelRegistry(),
  });
  assertEquals(result.status, "not_found");
  assertEquals(result.message, "No cancellable method-run with id gone");
});

function registryWithAbortableRun(runId: string): ActiveRunRegistry {
  const registry = new ActiveRunRegistry();
  const run = makeActiveRun(runId, Promise.resolve());
  run.controller.signal.addEventListener(
    "abort",
    () => registry.deregister(runId),
    { once: true },
  );
  registry.register(run);
  return registry;
}

Deno.test("cancelExecution: a run the abort itself ended has its nested runs cancelled, and the reply lists them", async () => {
  const cascaded: string[] = [];
  const child = {
    workflowId: "child-id",
    workflowName: "child",
    runId: "child-run",
    jobName: "main",
    stepName: "step",
  };

  const result = await cancelExecution("workflow-run", "run-ended", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry: registryWithAbortableRun("run-ended"),
    // The aborted run settled itself: nothing is left suspended to cancel.
    cancelSuspended: () =>
      Promise.resolve({ status: "not_suspended", message: "not suspended" }),
    cascadeEnded: (id) => {
      cascaded.push(id);
      return Promise.resolve({ cancelledNestedRuns: [child] });
    },
  });

  assertEquals(cascaded, ["run-ended"]);
  assertEquals(result, {
    status: "cancelled",
    executionType: "workflow-run",
    executionId: "run-ended",
    cancelledNestedRuns: [child],
  });
});

Deno.test("cancelExecution: a run the abort ended is reported cancelled when nothing cascades for it", async () => {
  const result = await cancelExecution("workflow-run", "run-ended", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry: registryWithAbortableRun("run-ended"),
    cancelSuspended: () =>
      Promise.resolve({ status: "not_suspended", message: "not suspended" }),
  });

  assertEquals(result, {
    status: "cancelled",
    executionType: "workflow-run",
    executionId: "run-ended",
  });
});

Deno.test("cancelExecution: a persisted cancel reports its own nested runs and is not cascaded a second time", async () => {
  let cascaded = 0;
  const child = {
    workflowId: "child-id",
    workflowName: "child",
    runId: "child-run",
    jobName: "main",
    stepName: "step",
  };

  const result = await cancelExecution("workflow-run", "run-left", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry: registryWithAbortableRun("run-left"),
    cancelSuspended: (id) =>
      Promise.resolve({
        status: "cancelled",
        runId: id,
        workflowName: "parent",
        cancelledNestedRuns: [child],
      }),
    cascadeEnded: () => {
      cascaded++;
      return Promise.resolve({});
    },
  });

  assertEquals(cascaded, 0);
  assertEquals(result, {
    status: "cancelled",
    executionType: "workflow-run",
    executionId: "run-left",
    cancelledNestedRuns: [child],
  });
});

function bulkCancelRequest(body?: string): Request {
  return new Request("http://localhost/api/v1/cancel", {
    method: "POST",
    body,
  });
}

Deno.test("readBulkCancelBody: returns the JSON object, or no filter when the body is not one", async () => {
  assertEquals(
    await readBulkCancelBody(
      bulkCancelRequest(JSON.stringify({ executionType: "method-run" })),
    ),
    { ok: true, body: { executionType: "method-run" } },
  );
  assertEquals(await readBulkCancelBody(bulkCancelRequest()), {
    ok: true,
    body: {},
  });
  for (const body of ["not json", "null", "5", '"text"', '["method-run"]']) {
    assertEquals(await readBulkCancelBody(bulkCancelRequest(body)), {
      ok: true,
      body: {},
    }, body);
  }
});

Deno.test("readBulkCancelBody: refuses a body over the cap with 413", async () => {
  const result = await readBulkCancelBody(
    bulkCancelRequest("x".repeat(MAX_CANCEL_BODY_BYTES + 1)),
  );
  assertEquals(result.ok, false);
  assertEquals(!result.ok && result.status, 413);
});

function cancelRequest(body?: string): Request {
  return new Request("http://localhost/api/v1/cancel/workflow-run/r1", {
    method: "POST",
    body,
  });
}

Deno.test("readCancelRequestReason: an empty or missing body gives no reason", async () => {
  assertEquals(await readCancelRequestReason(cancelRequest()), { ok: true });
  assertEquals(await readCancelRequestReason(cancelRequest("")), { ok: true });
  assertEquals(await readCancelRequestReason(cancelRequest("  \n")), {
    ok: true,
  });
});

Deno.test("readCancelRequestReason: returns the reason from a JSON object", async () => {
  assertEquals(
    await readCancelRequestReason(
      cancelRequest(JSON.stringify({ reason: "deploy window closed" })),
    ),
    { ok: true, reason: "deploy window closed" },
  );
});

Deno.test("readCancelRequestReason: an object without a reason, or an empty one, gives no reason", async () => {
  assertEquals(await readCancelRequestReason(cancelRequest("{}")), {
    ok: true,
  });
  assertEquals(
    await readCancelRequestReason(
      cancelRequest(JSON.stringify({ reason: "" })),
    ),
    { ok: true },
  );
});

Deno.test("readCancelRequestReason: refuses a body that is not a JSON object with 400", async () => {
  for (const body of ["not json", "[]", "null", '"text"', "42"]) {
    const result = await readCancelRequestReason(cancelRequest(body));
    assertEquals(result.ok, false, body);
    if (!result.ok) assertEquals(result.status, 400, body);
  }
});

Deno.test("readCancelRequestReason: refuses a non-string reason with 400", async () => {
  const result = await readCancelRequestReason(
    cancelRequest(JSON.stringify({ reason: 7 })),
  );
  assertEquals(result, {
    ok: false,
    status: 400,
    message: "reason must be a string",
  });
});

Deno.test("readCancelRequestReason: accepts 1024 characters and refuses 1025 with 400", async () => {
  assertEquals(
    await readCancelRequestReason(
      cancelRequest(JSON.stringify({ reason: "x".repeat(1024) })),
    ),
    { ok: true, reason: "x".repeat(1024) },
  );
  const result = await readCancelRequestReason(
    cancelRequest(JSON.stringify({ reason: "x".repeat(1025) })),
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.status, 400);
    assertStringIncludes(result.message, "1024");
  }
});

Deno.test("readCancelRequestReason: refuses an oversized body with 413", async () => {
  const result = await readCancelRequestReason(
    cancelRequest("x".repeat(MAX_CANCEL_BODY_BYTES + 1)),
  );
  assertEquals(result.ok, false);
  if (!result.ok) assertEquals(result.status, 413);
});

Deno.test("legacyHealthBody: names no schedule, webhook or setting", () => {
  assertEquals(legacyHealthBody(), { status: "ok", version: "1" });
});

Deno.test("cancelSuccessBody: a workflow run reports the reason serve applied", () => {
  for (const status of ["cancelled", "cancellation_requested"] as const) {
    assertEquals(
      cancelSuccessBody(
        { status, executionType: "workflow-run", executionId: "r1" },
        "x (cancelled by user:alice)",
      ),
      {
        status,
        executionType: "workflow-run",
        executionId: "r1",
        reason: "x (cancelled by user:alice)",
      },
    );
  }
});

Deno.test("cancelSuccessBody: a method run reports no reason, since it records none", () => {
  assertEquals(
    cancelSuccessBody(
      { status: "cancelled", executionType: "method-run", executionId: "m1" },
      "x (cancelled by user:alice)",
    ),
    { status: "cancelled", executionType: "method-run", executionId: "m1" },
  );
});

Deno.test("cancelExecution: reports conflict for a busy or no-longer-suspended run", async () => {
  for (const status of ["busy", "not_suspended"] as const) {
    const result = await cancelExecution("workflow-run", "r1", {
      cancelRegistry: new RunCancelRegistry(),
      cancelSuspended: () => Promise.resolve({ status, message: "why" }),
    });
    assertEquals(result.status, "conflict");
    assertEquals(result.message, "why");
  }
});

Deno.test("cancelExecution: cancels a resume that registered after the registry miss", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  const run = makeActiveRun("r1", new Promise<void>(() => {}));
  const result = await cancelExecution("workflow-run", "r1", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    cancelSuspended: () => {
      activeRunRegistry.register(run);
      return Promise.resolve({ status: "active" });
    },
  }, 10);
  assertEquals(run.controller.signal.aborted, true);
  assertEquals(result.status, "cancellation_requested");
});

Deno.test("cancelExecution: passes its reason to the registry that aborts the run", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  const run = makeActiveRun("r1", Promise.resolve());
  activeRunRegistry.register(run);

  await cancelExecution("workflow-run", "r1", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    reason: "cancelled by user:alice",
  }, 10);

  const reason = run.controller.signal.reason;
  assertEquals(
    reason instanceof Error ? reason.message : reason,
    "cancelled by user:alice",
  );
});

function exitingRun(registry: ActiveRunRegistry, runId: string): ActiveRun {
  let resolve!: () => void;
  const run = makeActiveRun(
    runId,
    new Promise<void>((r) => {
      resolve = r;
    }),
  );
  run.controller.signal.addEventListener("abort", () => {
    registry.deregister(runId);
    resolve();
  });
  registry.register(run);
  return run;
}

Deno.test("cancelExecution: cancels the persisted run when an aborted resume left it suspended", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  exitingRun(activeRunRegistry, "r1");
  const calls: string[] = [];

  const result = await cancelExecution("workflow-run", "r1", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    cancelSuspended: (id) => {
      calls.push(id);
      return Promise.resolve({
        status: "cancelled",
        runId: id,
        workflowName: "wf",
      });
    },
  }, 1_000);

  assertEquals(result.status, "cancelled");
  assertEquals(calls, ["r1"]);
});

Deno.test("cancelExecution: an aborted run that left nothing suspended is cancelled", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  exitingRun(activeRunRegistry, "r1");

  const result = await cancelExecution("workflow-run", "r1", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    cancelSuspended: () =>
      Promise.resolve({ status: "not_found", message: "none" }),
  }, 1_000);

  assertEquals(result.status, "cancelled");
});

Deno.test("cancelExecution: reports conflict when another operation holds the run after the abort", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  exitingRun(activeRunRegistry, "r1");

  const result = await cancelExecution("workflow-run", "r1", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    cancelSuspended: () => Promise.resolve({ status: "busy", message: "busy" }),
  }, 1_000);

  assertEquals(result.status, "conflict");
  assertEquals(result.message, "busy");
});

Deno.test("cancelExecution: does not re-check a run still registered after the grace period", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  activeRunRegistry.register(
    makeActiveRun("r1", new Promise<void>(() => {})),
  );
  let calls = 0;

  const result = await cancelExecution("workflow-run", "r1", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    cancelSuspended: () => {
      calls++;
      return Promise.resolve({ status: "not_found", message: "none" });
    },
  }, 10);

  assertEquals(result.status, "cancellation_requested");
  assertEquals(calls, 0);
});

Deno.test("cancelExecution: a run a resume registered after the decision is left alone when the caller may not abort it", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  const controller = new AbortController();
  // the registry miss that sends a run to cancelSuspended came before this
  const cancelSuspended = () => {
    activeRunRegistry.register({
      runId: "r1",
      kind: "workflow-resume",
      resourceName: "wf",
      buffer: new RunEventBuffer(16),
      controller,
      startedAt: new Date(),
      completion: Promise.resolve(),
      principalId: null,
      completedRun: {},
    });
    return Promise.resolve({ status: "active" as const });
  };
  const result = await cancelExecution("workflow-run", "r1", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    cancelSuspended,
    mayAbortActive: () => Promise.resolve(false),
  });
  assertEquals(result.status, "not_found");
  assertEquals(controller.signal.aborted, false);
});

Deno.test("cancelExecution: a run re-registered during the grace is reported not found when the caller may not abort it", async () => {
  const activeRunRegistry = new ActiveRunRegistry();
  let mayAbort = true;
  const registerRun = (
    controller: AbortController,
    completion: Promise<void>,
  ) =>
    activeRunRegistry.register({
      runId: "r1",
      kind: "workflow-resume",
      resourceName: "wf",
      buffer: new RunEventBuffer(16),
      controller,
      startedAt: new Date(),
      completion,
      principalId: null,
      completedRun: {},
    });
  const first = new AbortController();
  let finish!: () => void;
  registerRun(first, new Promise<void>((r) => finish = r));
  first.signal.addEventListener("abort", () => {
    activeRunRegistry.deregister("r1");
    finish();
  });
  const second = new AbortController();
  const result = await cancelExecution("workflow-run", "r1", {
    cancelRegistry: new RunCancelRegistry(),
    activeRunRegistry,
    cancelSuspended: () => {
      registerRun(second, Promise.resolve());
      mayAbort = false;
      return Promise.resolve({ status: "active" as const });
    },
    mayAbortActive: () => Promise.resolve(mayAbort),
  });
  assertEquals(result.status, "not_found");
  assertEquals(first.signal.aborted, true);
  assertEquals(second.signal.aborted, false);
});

interface CancelAuthHarness {
  events: AuditEvent[];
  asked: Parameters<AccessDecisionService["decide"]>[];
  loader: Pick<PolicySnapshotLoader, "decisionService">;
}

function cancelAuthHarness(
  effect: AccessDecision["effect"] | null,
): CancelAuthHarness {
  const events: AuditEvent[] = [];
  const asked: CancelAuthHarness["asked"] = [];
  const decisionService = {
    decide: (...args: Parameters<AccessDecisionService["decide"]>) => {
      asked.push(args);
      return effect === null ? null : { effect } as AccessDecision;
    },
  };
  return {
    events,
    asked,
    loader: { decisionService } as unknown as CancelAuthHarness["loader"],
  };
}

function cancelAuthCtx(events: AuditEvent[]) {
  return {
    instanceId: "inst-1",
    resolvedUserNames: { "u-1": "alice" },
    auditEmitter: { emit: (e: AuditEvent) => events.push(e) },
  } as unknown as Parameters<typeof authorizeCancelRequest>[0];
}

const cancelAuthRequest: CancelAuthorizationRequest = {
  principal: { kind: "user", id: "u-1" },
  collectives: ["acme"],
  groups: ["ops"],
  sourceIp: "10.0.0.1",
  execution: { type: "workflow-run", id: "run-1" },
};

Deno.test("authorizeCancelRequest: refuses without a policy snapshot and audits the refusal", async () => {
  const events: AuditEvent[] = [];

  const response = authorizeCancelRequest(
    cancelAuthCtx(events),
    undefined,
    cancelAuthRequest,
  );

  assert("refusal" in response);
  assertEquals(response.refusal.status, 403);
  assertEquals(await response.refusal.json(), {
    status: "error",
    message:
      "Authorization enforcement is enabled but no policy snapshot is available",
  });
  assertEquals(events.length, 1);
  assertEquals(events[0].outcome, "denied");
  assertEquals(events[0].detail, "access_not_configured");
  assertEquals(events[0].initiatedBy, "user:alice");
});

Deno.test("authorizeCancelRequest: the refusal records the caller's client", () => {
  const events: AuditEvent[] = [];
  authorizeCancelRequest(cancelAuthCtx(events), undefined, {
    ...cancelAuthRequest,
    client: "integration:ops-slack",
  });
  assertEquals(events[0].client, "integration:ops-slack");
});

Deno.test("authorizeCancelRequest: the refusal records the caller's login identity (swamp-club#3076)", () => {
  const events: AuditEvent[] = [];

  authorizeCancelRequest(cancelAuthCtx(events), undefined, {
    ...cancelAuthRequest,
    loginIdentity: { email: "alice@example.com", username: "alice-login" },
  });

  assertEquals(events[0].principalUsername, "alice-login");
  assertEquals(events[0].principalEmail, "alice@example.com");
});

for (const effect of ["deny", null] as const) {
  for (
    const execution of [
      { type: "method-run" as const, id: "run-1" },
      undefined,
    ]
  ) {
    Deno.test(
      `authorizeCancelRequest: refuses a caller without admin (decision ${effect}) on ${
        execution?.type ?? "bulk"
      } and audits the refusal`,
      async () => {
        const h = cancelAuthHarness(effect);

        const response = authorizeCancelRequest(
          cancelAuthCtx(h.events),
          h.loader,
          { ...cancelAuthRequest, execution },
        );

        assert("refusal" in response);
        assertEquals(response.refusal.status, 403);
        assertEquals(await response.refusal.json(), {
          status: "error",
          message: "Access denied: cancel requires admin permission",
        });
        assertEquals(h.asked, [[
          {
            principal: { kind: "user", id: "u-1" },
            collectives: ["acme"],
            groups: ["ops"],
            client: undefined,
            delegation: undefined,
            agent: undefined,
          },
          "admin",
          { kind: "access", name: "*", fields: {} },
        ]]);
        assertEquals(refusalFields(h).map((e) => [e.outcome, e.detail]), [[
          "denied",
          "admin required",
        ]]);
      },
    );
  }

  Deno.test(`authorizeCancelRequest: a workflow-run cancel without admin (decision ${effect}) is left to the per-run decision, unaudited`, () => {
    const h = cancelAuthHarness(effect);

    const result = authorizeCancelRequest(
      cancelAuthCtx(h.events),
      h.loader,
      cancelAuthRequest,
    );

    assertEquals(result, { authority: "run" });
    assertEquals(h.events, []);
  });
}

Deno.test("authorizeCancelRequest: audits a refused method-run and bulk cancel against their own targets", () => {
  const h = cancelAuthHarness("deny");

  authorizeCancelRequest(cancelAuthCtx(h.events), h.loader, {
    ...cancelAuthRequest,
    execution: { type: "method-run", id: "run-2" },
  });
  authorizeCancelRequest(cancelAuthCtx(h.events), h.loader, {
    ...cancelAuthRequest,
    execution: undefined,
  });

  assertEquals(
    refusalFields(h).map(({ action, resourceKind, resourceName }) => ({
      action,
      resourceKind,
      resourceName,
    })),
    [
      { action: "cancel", resourceKind: "model", resourceName: "run-2" },
      { action: "cancel.all", resourceKind: "execution", resourceName: "*" },
    ],
  );
});

Deno.test("authorizeCancelRequest: lets an admin through without auditing", () => {
  const h = cancelAuthHarness("allow");

  for (
    const execution of [
      cancelAuthRequest.execution,
      { type: "method-run" as const, id: "run-1" },
      undefined,
    ]
  ) {
    assertEquals(
      authorizeCancelRequest(cancelAuthCtx(h.events), h.loader, {
        ...cancelAuthRequest,
        execution,
      }),
      { authority: "admin" },
    );
  }
  assertEquals(h.asked.length, 3);
  assertEquals(h.asked[0][1], "admin");
  assertEquals(h.events, []);
});

function refusalFields(h: CancelAuthHarness) {
  return h.events.map((e) => ({
    action: e.action,
    resourceKind: e.resourceKind,
    resourceName: e.resourceName,
    outcome: e.outcome,
    detail: e.detail,
    principalId: e.principalId,
    initiatedBy: e.initiatedBy,
    sourceIp: e.sourceIp,
  }));
}

function mergedServeOptions(flags: Record<string, unknown> = {}) {
  return mergeServeOptions(
    null,
    {
      port: 9090,
      host: "127.0.0.1",
      schedule: true,
      grantReload: "manual",
      authMode: "none",
      ...flags,
    },
    new Set(
      Object.keys(flags).map((k) =>
        k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
      ),
    ),
    () => undefined,
  );
}

Deno.test("resolveServeStartupSettings: refuses more than one trusted proxy hop without trust-proxy", () => {
  assertThrows(
    () =>
      resolveServeStartupSettings(mergedServeOptions({ trustedProxyHops: 2 })),
    UserError,
    "set trust-proxy as well",
  );
  resolveServeStartupSettings(
    mergedServeOptions({ trustProxy: true, trustedProxyHops: 2 }),
  );
  resolveServeStartupSettings(mergedServeOptions({ trustedProxyHops: 1 }));
});

Deno.test("resolveServeStartupSettings: refuses a plain-http advertise address off loopback unless allowed", () => {
  assertThrows(
    () =>
      resolveServeStartupSettings(
        mergedServeOptions({ advertiseAddress: "http://10.0.0.5:9090" }),
      ),
    UserError,
    "--allow-cleartext-advertise",
  );
  assertThrows(
    () =>
      resolveServeStartupSettings(
        mergedServeOptions({ advertiseAddress: "HTTP://10.0.0.5:9090" }),
      ),
    UserError,
    "--allow-cleartext-advertise",
  );
  const allowed = resolveServeStartupSettings(
    mergedServeOptions({
      advertiseAddress: "http://10.0.0.5:9090",
      allowCleartextAdvertise: true,
    }),
  );
  assertEquals(allowed.advertiseAddress, "http://10.0.0.5:9090");
  for (
    const advertiseAddress of [
      "http://127.0.0.1:9090",
      "http://127.1:9090",
      "https://node-1.internal:9090",
    ]
  ) {
    resolveServeStartupSettings(mergedServeOptions({ advertiseAddress }));
  }
  resolveServeStartupSettings(mergedServeOptions({}));
});

Deno.test("resolveServeStartupSettings: refuses a trusted proxy hop count below 1", () => {
  for (const trustedProxyHops of [0, -2]) {
    assertThrows(
      () =>
        resolveServeStartupSettings(
          mergedServeOptions({ trustProxy: true, trustedProxyHops }),
        ),
      UserError,
      "--trusted-proxy-hops must be an integer of at least 1",
    );
  }
});

Deno.test("resolveServeStartupSettings: applies the startup defaults", () => {
  const settings = resolveServeStartupSettings(mergedServeOptions());
  assertEquals(settings.authConfig.mode, "none");
  assertEquals(settings.tlsEnabled, false);
  assertEquals(settings.hydrationTimeoutMs, 60_000);
  assertEquals(settings.shutdownDrainTimeoutMs, 30_000);
  assertEquals(settings.wsIdleTimeoutSeconds, undefined);
  assertEquals(settings.queueTimeoutMs, undefined);
  assertEquals(settings.grantReloadMode, "manual");
});

Deno.test("resolveServeStartupSettings: max-concurrent-scheduled-runs is unset by default and kept when set", () => {
  assertEquals(
    resolveServeStartupSettings(mergedServeOptions())
      .maxConcurrentScheduledRuns,
    undefined,
  );
  assertEquals(
    resolveServeStartupSettings(
      mergedServeOptions({ maxConcurrentScheduledRuns: 4 }),
    ).maxConcurrentScheduledRuns,
    4,
  );
});

Deno.test("resolveServeStartupSettings: rejects a max-concurrent-scheduled-runs below 1 or not an integer", () => {
  for (const value of [0, -1, 1.5]) {
    assertThrows(
      () =>
        resolveServeStartupSettings(
          mergedServeOptions({ maxConcurrentScheduledRuns: value }),
        ),
      UserError,
      `--max-concurrent-scheduled-runs must be a positive integer, got ${value}`,
    );
  }
});

Deno.test("resolveServeStartupSettings: max-concurrent-webhook-runs is unset by default and kept when set", () => {
  assertEquals(
    resolveServeStartupSettings(mergedServeOptions())
      .maxConcurrentWebhookRuns,
    undefined,
  );
  assertEquals(
    resolveServeStartupSettings(
      mergedServeOptions({ maxConcurrentWebhookRuns: 6 }),
    ).maxConcurrentWebhookRuns,
    6,
  );
});

Deno.test("resolveServeStartupSettings: rejects a max-concurrent-webhook-runs below 1 or not an integer", () => {
  for (const value of [0, -1, 1.5]) {
    assertThrows(
      () =>
        resolveServeStartupSettings(
          mergedServeOptions({ maxConcurrentWebhookRuns: value }),
        ),
      UserError,
      `--max-concurrent-webhook-runs must be a positive integer, got ${value}`,
    );
  }
});

Deno.test("resolveServeStartupSettings: rejects a max-concurrent-signal-runs below 1 or not an integer, and keeps a valid one", () => {
  for (const value of [0, -1, 1.5]) {
    assertThrows(
      () =>
        resolveServeStartupSettings(
          mergedServeOptions({ maxConcurrentSignalRuns: value }),
        ),
      UserError,
      `--max-concurrent-signal-runs must be a positive integer, got ${value}`,
    );
  }
  assertEquals(
    resolveServeStartupSettings(
      mergedServeOptions({ maxConcurrentSignalRuns: 4 }),
    ).maxConcurrentSignalRuns,
    4,
  );
});

Deno.test("resolveServeStartupSettings: min-workers is unset by default and kept when set", () => {
  assertEquals(
    resolveServeStartupSettings(mergedServeOptions()).minWorkers,
    undefined,
  );
  assertEquals(
    resolveServeStartupSettings(mergedServeOptions({ minWorkers: 2 }))
      .minWorkers,
    2,
  );
});

Deno.test("resolveServeStartupSettings: rejects a min-workers below 1 or not an integer", () => {
  for (const value of [0, -1, 1.5]) {
    assertThrows(
      () =>
        resolveServeStartupSettings(
          mergedServeOptions({ minWorkers: value }),
        ),
      UserError,
      `--min-workers must be a positive integer, got ${value}`,
    );
  }
});

Deno.test("resolveServeStartupSettings: 0 disables the ws idle and queue timeouts", () => {
  const settings = resolveServeStartupSettings(
    mergedServeOptions({ wsIdleTimeout: "0", queueTimeout: "0s" }),
  );
  assertEquals(settings.wsIdleTimeoutSeconds, 0);
  assertEquals(settings.queueTimeoutMs, 0);
});

Deno.test("resolveServeStartupSettings: TLS is enabled when both cert and key are set", () => {
  const settings = resolveServeStartupSettings(
    mergedServeOptions({ certFile: "cert.pem", keyFile: "key.pem" }),
  );
  assertEquals(settings.tlsEnabled, true);
});

Deno.test("loadServeCaCerts: no --ca-cert reads nothing", async () => {
  assertEquals(await loadServeCaCerts(undefined), undefined);
});

Deno.test("loadServeCaCerts: returns the PEM file's content", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "ca.pem");
    await Deno.writeTextFile(path, "PEM");
    assertEquals(await loadServeCaCerts(path), ["PEM"]);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("loadServeCaCerts: an unreadable file is a UserError naming --ca-cert", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "missing.pem");
    await assertRejects(
      () => loadServeCaCerts(path),
      UserError,
      `Could not read the CA certificate file '${path}' given by --ca-cert`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("readTlsFile: returns the file content", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "server.pem");
    await Deno.writeTextFile(path, "PEM");
    assertEquals(await readTlsFile("certificate", path), "PEM");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("readTlsFile: a missing file is a UserError naming the path", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "missing.pem");
    await assertRejects(
      () => readTlsFile("certificate", path),
      UserError,
      `TLS certificate file not found: ${path}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("readTlsFile: an unreadable path is a UserError naming the path", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await assertRejects(
      () => readTlsFile("private key", dir),
      UserError,
      `Failed to read TLS private key file ${dir}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("resolveServeStartupSettings: rejects --key-file without --cert-file", () => {
  assertThrows(
    () =>
      resolveServeStartupSettings(mergedServeOptions({ keyFile: "key.pem" })),
    UserError,
    "Both --cert-file and --key-file must be provided together for TLS",
  );
});

Deno.test("resolveServeStartupSettings: rejects an invalid --grant-reload value", () => {
  assertThrows(
    () =>
      resolveServeStartupSettings(
        mergedServeOptions({ grantReload: "sometimes" }),
      ),
    UserError,
    'Invalid --grant-reload value "sometimes"',
  );
});

Deno.test("resolveServeStartupSettings: refuses an off-loopback bind without TLS", () => {
  assertThrows(
    () =>
      resolveServeStartupSettings(
        mergedServeOptions({
          host: "0.0.0.0",
          authMode: "token",
          admins: "user:alice",
        }),
      ),
    UserError,
    "Off-loopback binding requires TLS",
  );
});

Deno.test("resolveServeStartupSettings: --address is normalized as the owner address, and one that is not a URL is refused (swamp-club#4063)", () => {
  assertEquals(
    resolveServeStartupSettings(mergedServeOptions()).ownerAddress,
    undefined,
  );
  assertEquals(
    resolveServeStartupSettings(
      mergedServeOptions({ address: "HTTPS://Swamp.Example.com:443/" }),
    ).ownerAddress,
    "https://swamp.example.com",
  );
  assertThrows(
    () =>
      resolveServeStartupSettings(
        mergedServeOptions({ address: "swamp.example.com" }),
      ),
    UserError,
    "not a valid",
  );
});

Deno.test("collectServeExtraArgs: forwards --address to the daemon (swamp-club#4063)", () => {
  assertEquals(
    collectServeExtraArgs({ address: "https://swamp.example.com" }),
    ["--address", "https://swamp.example.com"],
  );
});

Deno.test("serve check-config: a refused route file is named in the json report and fails the check", async () => {
  const dir = await Deno.makeTempDir();
  const previousExitCode = Deno.exitCode;
  const lines: string[] = [];
  const originalLog = console.log;
  try {
    await Deno.mkdir(join(dir, "webhook-routes"));
    await Deno.writeTextFile(
      join(dir, "webhook-routes", "push.yaml"),
      "route: /hooks/push\nworkflow: deploy\nsecret: plain\n",
    );
    await Deno.writeTextFile(
      join(dir, "webhook-routes", "deploy.yaml"),
      'route: /deploy\nworkflow: deploy\nsecret: "@vault=v:k"\n',
    );
    Deno.exitCode = 0;
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    const { serveCommand } = await import("./serve.ts");
    const { Command } = await import("@cliffy/command");
    await new Command()
      .globalOption("--json", "JSON output")
      .globalOption("--repo-dir <dir:string>", "Repository directory")
      .command("serve", serveCommand)
      .parse(["serve", "check-config", "--repo-dir", dir, "--json"]);
    console.log = originalLog;

    const report = JSON.parse(lines.join("\n"));
    assertEquals(report.passed, false);
    assertEquals(
      report.webhookRouteFileErrors.map((e: { file: string }) => e.file),
      ["deploy.yaml", "push.yaml"],
    );
    assertEquals(Deno.exitCode, 1);
  } finally {
    console.log = originalLog;
    Deno.exitCode = previousExitCode;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("resolveServeStartupSettings: reserved-worker-labels defaults to none and refuses key=value", () => {
  assertEquals(
    resolveServeStartupSettings(mergedServeOptions()).reservedWorkerLabels,
    [],
  );
  assertEquals(
    resolveServeStartupSettings(
      mergedServeOptions({ reservedWorkerLabels: " fleet , region ," }),
    ).reservedWorkerLabels,
    ["fleet", "region"],
  );
  assertThrows(
    () =>
      resolveServeStartupSettings(
        mergedServeOptions({ reservedWorkerLabels: "fleet=a" }),
      ),
    UserError,
    "reserved-worker-labels",
  );
});

Deno.test("resolveServeStartupSettings: parses group refresh and dispatch-env-allow, so reload refuses what startup refuses", () => {
  const defaults = resolveServeStartupSettings(mergedServeOptions());
  assertEquals(defaults.groupRefreshMs, 4 * 60 * 60 * 1000);
  assertEquals(defaults.dispatchEnvAllow, undefined);
  const set = resolveServeStartupSettings(
    mergedServeOptions({
      groupRefreshInterval: "0s",
      dispatchEnvAllow: "HOME,PATH",
    }),
  );
  assertEquals(set.groupRefreshMs, 0);
  assertEquals(set.dispatchEnvAllow, ["HOME", "PATH"]);
  assertEquals(
    resolveServeStartupSettings(
      mergedServeOptions({ groupRefreshInterval: "10m" }),
    ).groupRefreshMs,
    600_000,
  );
});

Deno.test("respondToBulkCancel: answers with the number of runs cancelled, and a refused body with none", async () => {
  const ctx = {} as unknown as Parameters<typeof respondToBulkCancel>[0];
  const caller = { principal: null, sourceIp: "127.0.0.1" };
  const deps = () => {
    const cancelRegistry = new RunCancelRegistry();
    cancelRegistry.register("workflow-run", "a", new AbortController());
    return {
      cancelRegistry,
      activeRunRegistry: new ActiveRunRegistry(),
      scheduledCancelAll: () => 2,
      webhookCancelAll: () => 0,
    };
  };
  const post = (body: string) =>
    new Request("http://serve.test/api/v1/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

  const done = await respondToBulkCancel(
    ctx,
    { req: post("{}"), caller },
    deps(),
  );
  assertEquals(done.cancelledCount, 3);
  assertEquals(await done.response.json(), {
    status: "cancellation_requested",
    count: 3,
  });

  const refused = await respondToBulkCancel(
    ctx,
    { req: post(JSON.stringify({ executionType: "other" })), caller },
    deps(),
  );
  assertEquals(refused.cancelledCount, undefined);
  assertEquals(refused.response.status, 400);
  await refused.response.body?.cancel();
});

Deno.test("forwardedPrefixOf: reads the declared prefix only behind a trusted proxy", () => {
  const req = new Request("http://serve/", {
    headers: { "x-forwarded-prefix": "/w/x" },
  });
  assertEquals(forwardedPrefixOf(req, true), "/w/x");
  assertEquals(forwardedPrefixOf(req, false), undefined);
});

Deno.test("forwardedPrefixOf: takes the first of several values and ignores an empty one", () => {
  assertEquals(
    forwardedPrefixOf(
      new Request("http://serve/", {
        headers: { "x-forwarded-prefix": "/w/x, /other" },
      }),
      true,
    ),
    "/w/x",
  );
  assertEquals(
    forwardedPrefixOf(
      new Request("http://serve/", { headers: { "x-forwarded-prefix": "" } }),
      true,
    ),
    undefined,
  );
  assertEquals(
    forwardedPrefixOf(new Request("http://serve/"), true),
    undefined,
  );
});

Deno.test("unclaimedHubWarning: only a hub on an unclaimed v3 datastore warns, and the warning names the claim", () => {
  const warning = unclaimedHubWarning("v3", true, false);
  assertStringIncludes(warning ?? "", "access:swamp/federation");
  assertStringIncludes(warning ?? "", "swamp datastore claim");
  assertEquals(unclaimedHubWarning("v3", true, true), undefined);
  assertEquals(unclaimedHubWarning("v3", false, false), undefined);
  assertEquals(unclaimedHubWarning("v2", true, false), undefined);
});

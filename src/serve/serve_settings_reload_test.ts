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

import { assertEquals, assertStringIncludes } from "@std/assert";
import type { ServeConfigFile } from "./serve_config.ts";
import {
  continuationSweepReloadReason,
  diffServeSettings,
  overlayAppliedSettings,
  SETTING_CATALOGUE,
  timedServiceReloadReasons,
} from "./serve_settings_reload.ts";

function diff(
  before: ServeConfigFile | null,
  after: ServeConfigFile | null,
  explicitFlags: string[] = [],
  env: Record<string, string> = {},
) {
  return diffServeSettings({
    before,
    after,
    explicitFlags: new Set(explicitFlags),
    envLookup: (name) => env[name],
  });
}

Deno.test("diffServeSettings: an unchanged file reports nothing", () => {
  const config: ServeConfigFile = { "max-concurrent-runs": 5, port: 9090 };
  assertEquals(diff(config, { ...config }), {
    applied: [],
    needsRestart: [],
    overridden: [],
  });
  assertEquals(diff(null, null).applied, []);
});

Deno.test("diffServeSettings: a reloadable setting is reported applied", () => {
  const report = diff({ "max-concurrent-runs": 5 }, {
    "max-concurrent-runs": 9,
    dashboard: true,
  });
  assertEquals([...report.applied].sort(), [
    "dashboard",
    "max-concurrent-runs",
  ]);
  assertEquals(report.needsRestart, []);
});

Deno.test("diffServeSettings: min-workers is applied without a restart", () => {
  const report = diff({ "min-workers": 1 }, { "min-workers": 2 });
  assertEquals(report.applied, ["min-workers"]);
  assertEquals(report.needsRestart, []);
});

Deno.test("diffServeSettings: a listener setting needs a new process, with the reason", () => {
  const report = diff({ port: 9090 }, { port: 9191 });
  assertEquals(report.applied, []);
  assertEquals(report.needsRestart.map((r) => r.setting), ["port"]);
  assertEquals(
    report.needsRestart[0].reason.includes("needs a new process"),
    true,
  );
});

Deno.test("diffServeSettings: allowed-users, the restrictions and admins apply on reload; serve decides which admin changes wait for a restart", () => {
  const report = diff(
    {
      auth: {
        mode: "oauth",
        admins: ["root"],
        "allowed-users": ["alice"],
        "restricted-commands": ["datastore.write"],
      },
    },
    {
      auth: {
        mode: "oauth",
        admins: ["root", "newadmin"],
        "allowed-users": ["alice", "bob"],
        "restricted-commands": [],
      },
    },
  );
  assertEquals(report.applied, [
    "auth.admins",
    "auth.allowed-users",
    "auth.restricted-commands",
  ]);
  assertEquals(report.needsRestart, []);
});

Deno.test("diffServeSettings: grant reload mode, grant sources and the explicit-grant rules apply on reload", () => {
  const report = diff(
    {},
    {
      "grant-reload": "auto",
      "grants-file": "grants.yaml",
      "grants-dir": "grants.d",
      auth: {
        "approve-requires-explicit-grant": true,
        "signal-requires-explicit-grant": true,
        "tag-requires-explicit-grant": true,
        "steps-require-explicit-grant": true,
      },
    } as unknown as ServeConfigFile,
  );
  assertEquals(report.needsRestart, []);
  assertEquals([...report.applied].sort(), [
    "auth.approve-requires-explicit-grant",
    "auth.signal-requires-explicit-grant",
    "auth.steps-require-explicit-grant",
    "auth.tag-requires-explicit-grant",
    "grant-reload",
    "grants-dir",
    "grants-file",
  ]);
});

Deno.test("diffServeSettings: a value pinned by a startup flag is overridden, naming the flag", () => {
  const report = diff(
    { "max-concurrent-runs": 5 },
    { "max-concurrent-runs": 9 },
    ["max-concurrent-runs"],
  );
  assertEquals(report.applied, []);
  assertEquals(report.overridden, [
    { setting: "max-concurrent-runs", by: "--max-concurrent-runs" },
  ]);
});

Deno.test("diffServeSettings: a value pinned by an environment variable is overridden, naming it", () => {
  const report = diff(
    { "queue-timeout": "30s" },
    { "queue-timeout": "60s" },
    [],
    { SWAMP_QUEUE_TIMEOUT: "10s" },
  );
  assertEquals(report.overridden, [
    { setting: "queue-timeout", by: "SWAMP_QUEUE_TIMEOUT" },
  ]);
});

Deno.test("diffServeSettings: a blank boolean or numeric variable does not pin its setting", () => {
  for (const blank of ["", "  "]) {
    const report = diff(
      { "auto-resume": false },
      { "auto-resume": true, "max-runs-per-principal": 3 },
      [],
      { SWAMP_AUTO_RESUME: blank, SWAMP_MAX_RUNS_PER_PRINCIPAL: blank },
    );
    assertEquals(report.overridden, []);
    assertEquals([...report.applied].sort(), [
      "auto-resume",
      "max-runs-per-principal",
    ]);
  }
});

Deno.test("diffServeSettings: a set boolean or numeric variable, and a blank string one, pin their settings", () => {
  const report = diff(
    {},
    {
      "auto-resume": true,
      "max-runs-per-principal": 3,
      "queue-timeout": "60s",
    },
    [],
    {
      SWAMP_AUTO_RESUME: "off",
      SWAMP_MAX_RUNS_PER_PRINCIPAL: "2",
      SWAMP_QUEUE_TIMEOUT: "",
    },
  );
  assertEquals(report.applied, []);
  assertEquals(report.overridden.map((entry) => entry.by).sort(), [
    "SWAMP_AUTO_RESUME",
    "SWAMP_MAX_RUNS_PER_PRINCIPAL",
    "SWAMP_QUEUE_TIMEOUT",
  ]);
});

Deno.test("diffServeSettings: --webhook flags override the file's webhooks list", () => {
  const route = { route: "/hooks/a", workflow: "a", secret: "s" };
  const report = diff({ webhooks: [] }, { webhooks: [route] }, ["webhook"]);
  assertEquals(report.overridden, [{ setting: "webhooks", by: "--webhook" }]);
});

Deno.test("diffServeSettings: an applied setting whose consumer is not running needs a restart, with that reason", () => {
  const report = diffServeSettings({
    before: { triggers: {} },
    after: { triggers: { nightly: { schedule: "0 3 * * *" } } },
    explicitFlags: new Set(),
    envLookup: () => undefined,
    notRunning: { triggerOverrides: "no scheduler runs on this serve" },
  });
  assertEquals(report.applied, []);
  assertEquals(report.needsRestart, [
    { setting: "triggers", reason: "no scheduler runs on this serve" },
  ]);
});

Deno.test("diffServeSettings: a startup-only setting is not reported", () => {
  const report = diff({ "hydration-timeout": "60s" }, {
    "hydration-timeout": "90s",
  });
  assertEquals(report, { applied: [], needsRestart: [], overridden: [] });
});

Deno.test("diffServeSettings: reserved-worker-labels needs a restart, so no worker keeps a key reserved after it enrolled", () => {
  const report = diff({ "reserved-worker-labels": [] }, {
    "reserved-worker-labels": ["fleet"],
  });
  assertEquals(report.applied, []);
  assertEquals(
    report.needsRestart.map((entry) => entry.setting),
    ["reserved-worker-labels"],
  );
});

Deno.test("SETTING_CATALOGUE: every restart setting says why", () => {
  for (const [key, entry] of Object.entries(SETTING_CATALOGUE)) {
    if (entry.reloadClass === "restart") {
      assertEquals(typeof entry.reason, "string", key);
    }
  }
});

Deno.test("overlayAppliedSettings: takes only the keys the reload applied from the reloaded file", () => {
  const current = {
    port: 9090,
    allowedUsers: ["alice", "bob"],
    dashboard: false,
    maxConcurrentRuns: 5,
  } as unknown as Parameters<typeof overlayAppliedSettings>[0];
  const next = {
    port: 9191,
    allowedUsers: ["alice"],
    dashboard: true,
    maxConcurrentRuns: 9,
  } as unknown as Parameters<typeof overlayAppliedSettings>[1];
  const live = overlayAppliedSettings(current, next, [
    "dashboard",
  ]) as unknown as Record<string, unknown>;
  assertEquals(live.port, 9090);
  assertEquals(live.allowedUsers, ["alice", "bob"]);
  assertEquals(live.dashboard, true);
  // applied class, but this reload did not apply it
  assertEquals(live.maxConcurrentRuns, 5);
});

Deno.test("diffServeSettings: stale-ttl and heartbeat-interval stay restart-only, since peers judge liveness by them; intervals apply", () => {
  const report = diff(
    {
      "stale-ttl": "60s",
      "heartbeat-interval": "10s",
      "token-gc-interval": "1h",
    },
    {
      "stale-ttl": "30s",
      "heartbeat-interval": "5s",
      "token-gc-interval": "2h",
    },
  );
  assertEquals(report.applied, ["token-gc-interval"]);
  assertEquals(
    report.needsRestart.map((entry) => entry.setting).sort(),
    ["heartbeat-interval", "stale-ttl"],
  );
  assertStringIncludes(report.needsRestart[0].reason, "liveness");
});

Deno.test("continuationSweepReloadReason: a reload starts or stops the sweep, except where this datastore cannot run it after boot", () => {
  type Decision = Parameters<
    typeof continuationSweepReloadReason
  >[0]["startDecision"];
  const reason = (
    running: boolean,
    bootPassOnly: boolean,
    staysOn: boolean,
    startDecision: Decision = "start",
  ) =>
    continuationSweepReloadReason({
      running,
      bootPassOnly,
      staysOn,
      startDecision,
    });
  assertEquals(reason(true, false, true), undefined);
  assertEquals(reason(false, false, true), undefined);
  assertEquals(reason(true, false, false), undefined);
  assertEquals(reason(false, false, false, "disabled"), undefined);
  assertEquals(reason(true, true, false), undefined);
  assertEquals(
    reason(true, true, true),
    "the continuation sweep runs only at boot on this datastore, so its interval has no effect here; a restart does not change this",
  );
  assertEquals(
    reason(false, true, true),
    "the continuation sweep runs only at boot on this datastore; restart serve to start it",
  );
  assertStringIncludes(
    reason(false, false, true, "no_shared_claims")!,
    "cannot run on this datastore",
  );
  assertStringIncludes(
    reason(false, false, true, "serve_starting")!,
    "serve is still starting",
  );
  assertStringIncludes(
    reason(false, false, true, "records_not_current")!,
    "restart serve to start the continuation sweep",
  );
});

Deno.test("timedServiceReloadReasons: scheduling, the scheduled-run limit and the timed services apply without a restart", () => {
  const base = {
    scheduling: { running: true, turnsOn: true },
    dataPollers: true,
    reconciliationLoop: true,
    sweep: {
      running: false,
      bootPassOnly: false,
      staysOn: true,
      startDecision: "start" as const,
    },
    groupRefresh: { running: false, staysOn: true, runnable: true },
  };
  assertEquals(timedServiceReloadReasons(base), {});
  assertEquals(
    Object.keys(timedServiceReloadReasons({
      ...base,
      scheduling: { running: false, turnsOn: true },
    })),
    [],
  );
  assertStringIncludes(
    timedServiceReloadReasons({
      ...base,
      scheduling: { running: false, turnsOn: false },
    }).triggerOverrides!,
    "a reload that turns schedule on applies them",
  );
  assertStringIncludes(
    timedServiceReloadReasons({
      ...base,
      groupRefresh: { running: false, staysOn: true, runnable: false },
    }).groupRefreshInterval!,
    "--auth-mode oauth",
  );
  assertEquals(
    Object.keys(timedServiceReloadReasons({
      ...base,
      dataPollers: false,
      reconciliationLoop: false,
    })).sort(),
    ["datastorePollInterval", "reconciliationInterval"],
  );

  const report = diff(
    { schedule: true, "max-concurrent-scheduled-runs": 1 },
    { schedule: false, "max-concurrent-scheduled-runs": 3 },
  );
  assertEquals([...report.applied].sort(), [
    "max-concurrent-scheduled-runs",
    "schedule",
  ]);
  assertEquals(report.needsRestart, []);
});

Deno.test("diffServeSettings: a federation change needs a restart", () => {
  const report = diff(
    { version: 2 },
    { version: 2, federation: { role: "hub" } },
  );
  assertEquals(report.applied, []);
  assertEquals(report.overridden, []);
  assertEquals(report.needsRestart.map((r) => r.setting), ["federation"]);
  assertStringIncludes(report.needsRestart[0].reason, "read once at startup");
});

Deno.test("diffServeSettings: federation in a version 1 file is not a setting", () => {
  const report = diff({}, { federation: { role: "hub" } });
  assertEquals(report.needsRestart, []);
});

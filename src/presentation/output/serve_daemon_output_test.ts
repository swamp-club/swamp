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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { assertFalse } from "@std/assert/false";
import { stripAnsiCode } from "@std/fmt/colors";
import type { ServiceStatus } from "../../domain/serve/service_scheduler.ts";
import {
  type HostDaemonEnabledData,
  renderDaemonDisabled,
  renderDaemonEnabled,
  renderDaemonStatus,
  renderHostDaemonEnabled,
  serviceModeLabel,
  userServiceStartLine,
} from "./serve_daemon_output.ts";

// a renderer prints the labels of the platform it runs on
const SYSTEM_LABEL = serviceModeLabel("system");
const USER_LABEL = serviceModeLabel("user");

// a renderer prints the start line of the platform it runs on
const START_AT_BOOT = Deno.build.os === "windows"
  ? "to start at boot, install swamp for all users"
  : "loginctl enable-linger";

function captureLogs(run: () => void): string {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    run();
  } finally {
    console.log = originalLog;
  }
  return logs.join("\n");
}

Deno.test("renderDaemonEnabled: json mode outputs enabled true with service mode", () => {
  const output = captureLogs(() => renderDaemonEnabled("json", "user"));
  const parsed = JSON.parse(output);
  assertEquals(parsed, { enabled: true, serviceMode: "user", warnings: [] });
});

Deno.test("renderDaemonEnabled: json mode system service", () => {
  const output = captureLogs(() => renderDaemonEnabled("json", "system"));
  const parsed = JSON.parse(output);
  assertEquals(parsed, { enabled: true, serviceMode: "system", warnings: [] });
});

Deno.test("renderDaemonEnabled: json mode carries warnings", () => {
  const output = captureLogs(() =>
    renderDaemonEnabled("json", "user", ["SWAMP_OAUTH_CLIENT_ID is set"])
  );
  assertEquals(JSON.parse(output).warnings, ["SWAMP_OAUTH_CLIENT_ID is set"]);
});

Deno.test("renderDaemonEnabled: log mode prints each warning after the enabled line", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderDaemonEnabled("log", "system", ["first warning", "second warning"])
    ),
  );
  const enabledAt = output.indexOf(`Daemon enabled as ${SYSTEM_LABEL}`);
  assert(enabledAt >= 0);
  assert(output.indexOf("⚠ first warning") > enabledAt);
  assert(output.indexOf("⚠ second warning") > output.indexOf("first warning"));
});

Deno.test("renderDaemonEnabled: log mode prints no warning line when there are none", () => {
  const output = captureLogs(() => renderDaemonEnabled("log", "system"));
  assertFalse(output.includes("⚠"));
});

Deno.test("renderDaemonEnabled: log mode user service says runs while logged in", () => {
  const output = captureLogs(() => renderDaemonEnabled("log", "user"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, `Daemon enabled as ${USER_LABEL}`);
  assertStringIncludes(stripped, "runs while you are logged in");
  assertFalse(stripped.includes("starts automatically at boot"));
});

Deno.test("renderDaemonEnabled: log mode user service shows boot hint", () => {
  const output = captureLogs(() => renderDaemonEnabled("log", "user"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, START_AT_BOOT);
});

Deno.test("renderDaemonEnabled: log mode system service says starts at boot", () => {
  const output = captureLogs(() => renderDaemonEnabled("log", "system"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, `Daemon enabled as ${SYSTEM_LABEL}`);
  assertStringIncludes(stripped, "starts automatically at boot");
  assertFalse(stripped.includes("runs while you are logged in"));
});

Deno.test("renderDaemonEnabled: log mode system service does not show boot hint", () => {
  const output = captureLogs(() => renderDaemonEnabled("log", "system"));
  const stripped = stripAnsiCode(output);
  assertFalse(stripped.includes("loginctl enable-linger"));
});

Deno.test("renderDaemonDisabled: json mode outputs enabled false with service mode", () => {
  const output = captureLogs(() => renderDaemonDisabled("json", "user"));
  const parsed = JSON.parse(output);
  assertEquals(parsed, { enabled: false, serviceMode: "user" });
});

Deno.test("renderDaemonDisabled: log mode mentions disabled", () => {
  const output = captureLogs(() => renderDaemonDisabled("log", "system"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, "Daemon disabled");
  assertStringIncludes(stripped, SYSTEM_LABEL);
});

Deno.test("renderDaemonStatus: json mode outputs full status with service mode", () => {
  const status: ServiceStatus = {
    enabled: true,
    running: true,
    pid: 1234,
    logPath: "/var/log/swamp",
  };
  const output = captureLogs(() => renderDaemonStatus(status, "json", "user"));
  const parsed = JSON.parse(output);
  assertEquals(parsed, { ...status, serviceMode: "user" });
});

Deno.test("renderDaemonStatus: log mode shows not configured when disabled", () => {
  const status: ServiceStatus = { enabled: false, running: false };
  const output = captureLogs(() => renderDaemonStatus(status, "log", "user"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, "not configured");
  assertStringIncludes(stripped, USER_LABEL);
});

Deno.test("renderDaemonStatus: log mode user service shows startup on login", () => {
  const status: ServiceStatus = { enabled: true, running: true, pid: 5678 };
  const output = captureLogs(() => renderDaemonStatus(status, "log", "user"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, "Startup: on login");
});

Deno.test("renderDaemonStatus: log mode system service shows startup at boot", () => {
  const status: ServiceStatus = { enabled: true, running: true, pid: 5678 };
  const output = captureLogs(() => renderDaemonStatus(status, "log", "system"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, "Startup: at boot");
});

Deno.test("renderDaemonStatus: log mode shows running when enabled and running", () => {
  const status: ServiceStatus = {
    enabled: true,
    running: true,
    pid: 5678,
  };
  const output = captureLogs(() => renderDaemonStatus(status, "log", "system"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, "running");
  assertStringIncludes(stripped, "5678");
  assertStringIncludes(stripped, SYSTEM_LABEL);
});

Deno.test("renderDaemonStatus: log mode shows stopped when enabled but not running", () => {
  const status: ServiceStatus = { enabled: true, running: false };
  const output = captureLogs(() => renderDaemonStatus(status, "log", "user"));
  const stripped = stripAnsiCode(output);
  assertStringIncludes(stripped, "stopped");
});

Deno.test("renderDaemonStatus: a service held without its definition is not reported as only not configured", () => {
  const leftover = { enabled: false, leftover: true };
  const draining = stripAnsiCode(
    captureLogs(() =>
      renderDaemonStatus({ ...leftover, running: true, pid: 7 }, "log", "user")
    ),
  );
  assertStringIncludes(draining, "still running as PID 7");
  assertStringIncludes(
    stripAnsiCode(
      captureLogs(() =>
        renderDaemonStatus({ ...leftover, running: false }, "log", "user")
      ),
    ),
    "the service manager still holds it",
  );
});

Deno.test("renderDaemonStatus: a stopped service tells how its last run ended", () => {
  const output = captureLogs(() =>
    renderDaemonStatus(
      { enabled: true, running: false, lastExitCode: 1 },
      "log",
      "user",
    )
  );
  assertStringIncludes(stripAnsiCode(output), "Exit:    1");
});

const hostEnabled: HostDaemonEnabledData = {
  serviceMode: "system",
  user: "root",
  configFile: "/root/.config/swamp/host.yaml",
  configCreated: true,
  configDir: "/root/.config/swamp",
  dataDir: "/root/.swamp",
  path: null,
  apiKeyFile: "/run/secrets/key",
  warnings: ["the root is in auth mode none"],
};

Deno.test("renderHostDaemonEnabled: json mode carries every field", () => {
  const output = captureLogs(() =>
    renderHostDaemonEnabled(hostEnabled, "json")
  );
  assertEquals(JSON.parse(output), { enabled: true, ...hostEnabled });
});

Deno.test("renderHostDaemonEnabled: log mode names whose workspaces a system-wide host serves", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderHostDaemonEnabled(hostEnabled, "log", "linux")),
  );
  assertStringIncludes(output, `Host daemon enabled as ${SYSTEM_LABEL}`);
  assertStringIncludes(output, "root's workspaces");
  assertStringIncludes(
    output,
    "/root/.config/swamp/host.yaml (created with the defaults)",
  );
  assertStringIncludes(output, "/root/.swamp");
  assertStringIncludes(output, "the service manager's default");
  assertStringIncludes(output, "API key:    /run/secrets/key");
  assertStringIncludes(output, "⚠ the root is in auth mode none");
});

Deno.test("renderHostDaemonEnabled: log mode user service prints the PATH it pinned and names no user", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderHostDaemonEnabled({
        ...hostEnabled,
        serviceMode: "user",
        user: null,
        configCreated: false,
        path: "/home/u/.local/bin:/usr/bin",
        apiKeyFile: null,
        warnings: [],
      }, "log")
    ),
  );
  assertStringIncludes(output, "/home/u/.local/bin:/usr/bin");
  assertFalse(output.includes("'s workspaces"));
  assertFalse(output.includes("API key:"));
  assertStringIncludes(output, START_AT_BOOT);
  assertFalse(output.includes("sudo"));
  assertFalse(output.includes("created with the defaults"));
  assertFalse(output.includes("⚠"));
});

Deno.test("renderDaemonStatus: log mode suggests the command it was given", () => {
  const output = stripAnsiCode(
    captureLogs(() =>
      renderDaemonStatus(
        { enabled: false, running: false },
        "log",
        "user",
        "swamp serve host daemon enable",
      )
    ),
  );
  assertStringIncludes(output, "Run swamp serve host daemon enable");
});

Deno.test("renderDaemonDisabled: log mode names the host daemon", () => {
  const output = stripAnsiCode(
    captureLogs(() => renderDaemonDisabled("log", "user", "Host daemon")),
  );
  assertStringIncludes(output, "Host daemon disabled");
});

Deno.test("userServiceStartLine: Windows says the daemon starts at sign-in and how to start it at boot", () => {
  const line = userServiceStartLine("loginctl enable-linger", "windows");
  assertStringIncludes(line, "Starts when you sign in to Windows");
  assertStringIncludes(line, "install swamp for all users");
  assertFalse(line.includes("loginctl"));
});

Deno.test("serviceModeLabel: names the Windows sign-in task and service", () => {
  assertEquals(serviceModeLabel("user", "windows"), "per-user sign-in task");
  assertEquals(
    serviceModeLabel("system", "windows"),
    "system-wide Windows service",
  );
  assertEquals(serviceModeLabel("system", "linux"), "system service");
});

Deno.test("renderDaemonStatus: names the other kind of the same daemon left installed", () => {
  const output = captureLogs(() =>
    renderDaemonStatus(
      { enabled: true, running: true, alsoInstalledAs: "user" },
      "log",
      "system",
    )
  );
  assertStringIncludes(
    output,
    "Also installed as a per-user sign-in task; remove it with swamp serve daemon disable --user",
  );
});

Deno.test("renderDaemonStatus: a host's enable --user still yields its status command", () => {
  const output = captureLogs(() =>
    renderDaemonStatus(
      { enabled: false, running: false, alsoInstalledAs: "system" },
      "log",
      "user",
      "swamp serve host daemon enable --user",
    )
  );
  assertStringIncludes(
    output,
    "remove it with swamp serve host daemon disable, run from an elevated shell with the swamp installed for all users",
  );
});

Deno.test("renderDaemonDisabled: json carries the other kind left installed", () => {
  const output = captureLogs(() =>
    renderDaemonDisabled("json", "system", "Daemon", {
      as: "user",
      command: "swamp serve daemon",
    })
  );
  assertEquals(JSON.parse(output), {
    enabled: false,
    serviceMode: "system",
    alsoInstalledAs: "user",
  });
});

Deno.test("userServiceStartLine: elsewhere it gives the boot hint", () => {
  for (const os of ["linux", "darwin"] as const) {
    assertEquals(
      userServiceStartLine("loginctl enable-linger", os),
      "  To start at boot: loginctl enable-linger",
    );
  }
});

Deno.test("renderHostDaemonEnabled: a Windows service names the account it runs as, not whose workspaces", () => {
  const data: HostDaemonEnabledData = {
    serviceMode: "system",
    user: "LocalSystem",
    configFile: "C:\\Users\\a\\.config\\swamp\\host.yaml",
    configCreated: false,
    configDir: "C:\\Users\\a\\.config\\swamp",
    dataDir: "C:\\Users\\a\\.swamp",
    path: null,
    apiKeyFile: null,
    warnings: [],
  };
  const windows = stripAnsiCode(
    captureLogs(() => renderHostDaemonEnabled(data, "log", "windows")),
  );
  assertStringIncludes(windows, "Runs as:    LocalSystem");
  assertFalse(windows.includes("LocalSystem's workspaces"));
  const linux = stripAnsiCode(
    captureLogs(() =>
      renderHostDaemonEnabled({ ...data, user: "root" }, "log", "linux")
    ),
  );
  assertStringIncludes(linux, "Serves:     root's workspaces");
});

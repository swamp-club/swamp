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
import { assertFalse } from "@std/assert/false";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { withMockedEnv } from "../persistence/path_test_helpers.ts";
import {
  buildHostService,
  buildServeService,
  HOST_UNIT,
  SERVE_UNIT,
  SystemdServiceScheduler,
} from "./systemd_service_scheduler.ts";
import type {
  HostServiceConfig,
  ServiceConfig,
} from "../../domain/serve/service_config.ts";

const baseConfig: ServiceConfig = {
  binaryPath: "/usr/local/bin/swamp",
  repoDir: "/home/user/myrepo",
  port: 9090,
  host: "127.0.0.1",
};

Deno.test("buildServeService: stops only serve, which confirms replication before its sidecar goes", () => {
  for (const mode of ["agent", "daemon"] as const) {
    const unit = buildServeService(baseConfig, mode);
    assertStringIncludes(unit, "\nKillMode=mixed\n");
  }
});

Deno.test("buildServeService: includes Restart=always", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, "Restart=always");
});

Deno.test("buildServeService: includes RestartSec", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, "RestartSec=10");
});

Deno.test("buildServeService: includes Type=simple", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, "Type=simple");
});

Deno.test("buildServeService: includes working directory", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, "WorkingDirectory=/home/user/myrepo");
});

Deno.test("buildServeService: includes ExecStart with serve args", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, "ExecStart=");
  assertStringIncludes(unit, "serve");
  assertStringIncludes(unit, "--port");
  assertStringIncludes(unit, "9090");
  assertStringIncludes(unit, "--host");
  assertStringIncludes(unit, "127.0.0.1");
});

Deno.test("buildServeService: includes repo-dir arg", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, "--repo-dir");
});

Deno.test("buildServeService: includes cert and key args when provided", () => {
  const config: ServiceConfig = {
    ...baseConfig,
    certFile: "/path/to/cert.pem",
    keyFile: "/path/to/key.pem",
  };
  const unit = buildServeService(config);
  assertStringIncludes(unit, "--cert-file");
  assertStringIncludes(unit, "--key-file");
});

Deno.test("buildServeService: omits cert/key args when not provided", () => {
  const unit = buildServeService(baseConfig);
  assertFalse(unit.includes("--cert-file"));
  assertFalse(unit.includes("--key-file"));
});

Deno.test("buildServeService: includes environment variables when provided", () => {
  const config: ServiceConfig = {
    ...baseConfig,
    env: { MY_VAR: "hello" },
  };
  const unit = buildServeService(config);
  assertStringIncludes(unit, 'Environment="MY_VAR=hello"');
});

Deno.test("buildServeService: omits env block when no env vars", () => {
  const unit = buildServeService(baseConfig);
  assertFalse(unit.includes("Environment="));
});

Deno.test("buildServeService: includes SWAMP_HOME when passed via env", () => {
  const config: ServiceConfig = {
    ...baseConfig,
    env: { SWAMP_HOME: "/opt/swamp" },
  };
  const unit = buildServeService(config);
  assertStringIncludes(unit, 'Environment="SWAMP_HOME=/opt/swamp"');
});

Deno.test("buildServeService: includes network ordering", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, "After=network-online.target");
  assertStringIncludes(unit, "Wants=network-online.target");
});

Deno.test("buildServeService: agent mode uses default.target", () => {
  const unit = buildServeService(baseConfig, "agent");
  assertStringIncludes(unit, "[Install]");
  assertStringIncludes(unit, "WantedBy=default.target");
});

Deno.test("buildServeService: daemon mode uses multi-user.target", () => {
  const unit = buildServeService(baseConfig, "daemon");
  assertStringIncludes(unit, "WantedBy=multi-user.target");
});

Deno.test("buildServeService: includes extraArgs when provided", () => {
  const config: ServiceConfig = {
    ...baseConfig,
    extraArgs: ["--auth-mode", "token", "--no-schedule"],
  };
  const unit = buildServeService(config);
  assertStringIncludes(unit, '"--auth-mode" "token" "--no-schedule"');
});

Deno.test("buildServeService: escapes percent specifiers in extraArgs", () => {
  const config: ServiceConfig = {
    ...baseConfig,
    extraArgs: ["--webhook", "/hooks/gh:wf:secret%nwith%%percents"],
  };
  const unit = buildServeService(config);
  assertStringIncludes(unit, "secret%%nwith%%%%percents");
});

Deno.test("buildServeService: escapes and quotes host", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, '"127.0.0.1"');
});

Deno.test("buildServeService: omits extraArgs when not provided", () => {
  const unit = buildServeService(baseConfig);
  assertFalse(unit.includes("--auth-mode"));
  assertFalse(unit.includes("--no-schedule"));
});

Deno.test("buildServeService: includes ExecReload for SIGHUP", () => {
  const unit = buildServeService(baseConfig);
  assertStringIncludes(unit, "ExecReload=/bin/kill -HUP $MAINPID");
});

Deno.test("buildServeService: does not include OnCalendar or timer config", () => {
  const unit = buildServeService(baseConfig);
  assertFalse(unit.includes("OnCalendar"));
  assertFalse(unit.includes("[Timer]"));
});

Deno.test("buildServeService: renders the whole unit an installed serve already has", () => {
  assertEquals(
    buildServeService({ ...baseConfig, env: { SWAMP_HOME: "/srv/home" } }),
    `[Unit]
Description=Swamp serve daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="/usr/local/bin/swamp" serve --repo-dir "/home/user/myrepo" --port 9090 --host "127.0.0.1"
ExecReload=/bin/kill -HUP $MAINPID
KillMode=mixed
WorkingDirectory=/home/user/myrepo
Restart=always
RestartSec=10
Environment="SWAMP_HOME=/srv/home"

[Install]
WantedBy=default.target
`,
  );
});

const hostConfig: HostServiceConfig = {
  binaryPath: "/usr/local/bin/swamp",
  configDir: "/home/user/.config/swamp",
  env: { SWAMP_HOME: "/home/user/.swamp", PATH: "/opt/100%/bin:/usr/bin" },
  stopTimeoutSeconds: 180,
};

Deno.test("buildHostService: runs serve host with no flags and stops it within its own timeout", () => {
  assertEquals(
    buildHostService(hostConfig),
    `[Unit]
Description=Swamp serve host daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="/usr/local/bin/swamp" serve host
ExecReload=/bin/kill -HUP $MAINPID
KillMode=mixed
TimeoutStopSec=180
WorkingDirectory=/home/user/.config/swamp
Restart=always
RestartSec=10
Environment="SWAMP_HOME=/home/user/.swamp"
Environment="PATH=/opt/100%%/bin:/usr/bin"

[Install]
WantedBy=default.target
`,
  );
});

Deno.test("buildHostService: a system-wide unit starts at boot", () => {
  assertStringIncludes(
    buildHostService(hostConfig, "daemon"),
    "WantedBy=multi-user.target",
  );
});

Deno.test("SystemdServiceScheduler: serve and the host are separate units", () => {
  assertEquals(SERVE_UNIT.name, "swamp-serve");
  assertEquals(HOST_UNIT.name, "swamp-serve-host");
});

Deno.test("SystemdServiceScheduler: the host enables, reports and disables only its own unit", async () => {
  const home = await Deno.makeTempDir();
  try {
    await withMockedEnv(
      { HOME: home, XDG_CONFIG_HOME: undefined },
      async () => {
        const scheduler = new SystemdServiceScheduler("agent", HOST_UNIT);
        const { calls } = await withMockedCommand((_command, args) => {
          if (args.includes("is-active")) {
            return { stdout: "active\n", code: 0 };
          }
          if (args.includes("show")) return { stdout: "MainPID=42\n", code: 0 };
          return { stdout: "", code: 0 };
        }, async () => {
          await scheduler.enable(hostConfig);
          const status = await scheduler.status();
          assertEquals(status, {
            enabled: true,
            running: true,
            pid: 42,
            logPath: "journalctl --user -u swamp-serve-host",
          });
          assertEquals(await scheduler.restart(), "restarted");
          await scheduler.disable();
          assertEquals((await scheduler.status()).enabled, false);
          assertEquals(await scheduler.restart(), "not_installed");
        });
        const named = calls.flatMap((call) => call.args).filter((arg) =>
          arg.endsWith(".service")
        );
        assertEquals([...new Set(named)], ["swamp-serve-host.service"]);
      },
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

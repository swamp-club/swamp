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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { assertFalse } from "@std/assert/false";
import { dirname, join } from "@std/path";
import { withMockedCommand } from "@swamp-club/swamp-testing";
import { UserError } from "../../domain/errors.ts";
import { systemdUnitDir } from "../update/systemd_scheduler.ts";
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

function shown(running: boolean) {
  return {
    stdout: running
      ? "ActiveState=active\nMainPID=42\nUnitFileState=enabled\n"
      : "ActiveState=inactive\nMainPID=0\nUnitFileState=\n",
    code: 0,
  };
}

Deno.test("SystemdServiceScheduler: the host enables, reports and disables only its own unit", async () => {
  const home = await Deno.makeTempDir();
  try {
    await withMockedEnv(
      { HOME: home, XDG_CONFIG_HOME: undefined },
      async () => {
        const scheduler = new SystemdServiceScheduler("agent", HOST_UNIT);
        let running = false;
        const { calls } = await withMockedCommand((_command, args) => {
          if (args.includes("is-active")) {
            return { stdout: running ? "active\n" : "inactive\n", code: 0 };
          }
          if (args.includes("show")) return shown(running);
          if (args.includes("enable")) running = true;
          if (args.includes("stop")) running = false;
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

type Reply = { stdout: string; stderr?: string; code: number };

/** the host's unit file installed, unless told otherwise, under a temp home */
async function withHostUnit(
  reply: (args: readonly string[]) => Reply,
  fn: (
    scheduler: SystemdServiceScheduler<HostServiceConfig>,
    unitFile: string,
  ) => Promise<void>,
  installed = true,
): Promise<string[]> {
  const home = await Deno.makeTempDir();
  try {
    return await withMockedEnv(
      { HOME: home, XDG_CONFIG_HOME: undefined },
      async () => {
        const unitFile = join(
          systemdUnitDir("agent"),
          "swamp-serve-host.service",
        );
        await Deno.mkdir(dirname(unitFile), { recursive: true });
        if (installed) await Deno.writeTextFile(unitFile, "[Unit]\n");
        const { calls } = await withMockedCommand(
          (_command, args) => reply(args),
          () => fn(new SystemdServiceScheduler("agent", HOST_UNIT), unitFile),
        );
        return calls.map((call) =>
          call.args.find((arg) => !arg.startsWith("--")) ?? ""
        );
      },
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

Deno.test("SystemdServiceScheduler: a stop or disable systemd refuses is an error, and the unit stays", async () => {
  for (const refused of ["stop", "disable"]) {
    await withHostUnit(
      (args) =>
        args.includes("show")
          ? shown(true)
          : args.includes(refused)
          ? { stdout: "", stderr: "Access denied", code: 4 }
          : { stdout: "", code: 0 },
      async (scheduler, unitFile) => {
        for (
          const call of [
            () => scheduler.disable(),
            () => scheduler.enable(hostConfig),
          ]
        ) {
          const error = await assertRejects(call, UserError);
          assertStringIncludes(error.message, `systemctl ${refused}`);
          assertStringIncludes(error.message, "Access denied");
          assertEquals(await Deno.readTextFile(unitFile), "[Unit]\n");
        }
      },
    );
  }
});

Deno.test("SystemdServiceScheduler: a systemd that cannot be reached is an error, and changes nothing", async () => {
  for (const installed of [true, false]) {
    const verbs = await withHostUnit(
      () => ({ stdout: "", stderr: "Failed to connect to bus", code: 1 }),
      async (scheduler, unitFile) => {
        for (
          const call of [
            () => scheduler.disable(),
            () => scheduler.enable(hostConfig),
          ]
        ) {
          const error = await assertRejects(call, UserError);
          assertStringIncludes(error.message, "Failed to connect to bus");
          assertStringIncludes(error.message, "XDG_RUNTIME_DIR");
          assertStringIncludes(error.message, "was not changed");
        }
        assertEquals(
          await Deno.stat(unitFile).then(() => true, () => false),
          installed,
        );
      },
      installed,
    );
    assertEquals(verbs, ["show", "show"]);
  }
});

Deno.test("SystemdServiceScheduler: without systemd, status is not configured with no unit, and an error with one", async () => {
  for (const unit of [SERVE_UNIT, HOST_UNIT]) {
    for (
      const reply of [
        { stdout: "", stderr: "Failed to connect to bus", code: 1 },
        { stdout: "", code: 0 },
      ]
    ) {
      await withHostUnit(() => reply, async () => {
        const scheduler = new SystemdServiceScheduler<never>("agent", unit);
        assertEquals(await scheduler.status(), {
          enabled: false,
          running: false,
        });
        await Deno.writeTextFile(
          join(systemdUnitDir("agent"), `${unit.name}.service`),
          "[Unit]\n",
        );
        const error = await assertRejects(() => scheduler.status(), UserError);
        assertStringIncludes(error.message, "is running is not known");
      }, false);
    }
  }
});

Deno.test("SystemdServiceScheduler: a start systemd refuses is told with its reason", async () => {
  await withHostUnit(
    (args) =>
      args.includes("show")
        ? shown(false)
        : args.includes("enable")
        ? { stdout: "", stderr: "Start request repeated too quickly", code: 1 }
        : { stdout: "", code: 0 },
    async (scheduler) => {
      const error = await assertRejects(
        () => scheduler.enable(hostConfig),
        UserError,
      );
      assertStringIncludes(error.message, "repeated too quickly");
    },
    false,
  );
});

Deno.test("SystemdServiceScheduler: a unit file that cannot be removed is an error", async () => {
  await withHostUnit(
    (args) => args.includes("show") ? shown(false) : { stdout: "", code: 0 },
    async (scheduler, unitFile) => {
      await Deno.remove(unitFile);
      await Deno.mkdir(join(unitFile, "in-the-way"), { recursive: true });
      const error = await assertRejects(() => scheduler.disable(), UserError);
      assertStringIncludes(error.message, "could not be removed");
    },
  );
});

Deno.test("SystemdServiceScheduler: a running host whose unit file is gone is reported, and disable stops it", async () => {
  let running = true;
  const verbs = await withHostUnit(
    (args) => {
      if (args.includes("show")) {
        return {
          stdout: running
            ? "ActiveState=active\nMainPID=42\nUnitFileState=\n"
            : "ActiveState=inactive\nMainPID=0\nUnitFileState=\n",
          code: 0,
        };
      }
      if (args.includes("stop")) running = false;
      return { stdout: "", code: 0 };
    },
    async (scheduler) => {
      const status = await scheduler.status();
      assertEquals(status.enabled, false);
      assertEquals(status.running, true);
      assertEquals(status.pid, 42);
      assertEquals(status.leftover, true);
      await scheduler.disable();
      assertEquals(await scheduler.status(), {
        enabled: false,
        running: false,
      });
    },
    false,
  );
  assertEquals(verbs, ["show", "show", "stop", "daemon-reload", "show"]);
});

Deno.test("SystemdServiceScheduler: a unit file removed by hand is not disabled on systemd's stale word", async () => {
  let reloaded = false;
  const verbs = await withHostUnit(
    (args) => {
      if (args.includes("daemon-reload")) reloaded = true;
      if (!args.includes("show")) return { stdout: "", code: 0 };
      return {
        stdout: `ActiveState=active\nMainPID=42\nUnitFileState=${
          reloaded ? "" : "enabled"
        }\n`,
        code: 0,
      };
    },
    (scheduler) => scheduler.disable(),
    false,
  );
  assertEquals(verbs, [
    "show",
    "daemon-reload",
    "show",
    "stop",
    "daemon-reload",
  ]);
});

Deno.test("SystemdServiceScheduler: a refused system-wide change points at sudo and --user", async () => {
  await withMockedCommand(
    (_command, args) =>
      args.includes("show")
        ? shown(true)
        : { stdout: "", stderr: "Access denied", code: 4 },
    async () => {
      const error = await assertRejects(
        () => new SystemdServiceScheduler("daemon", HOST_UNIT).disable(),
        UserError,
      );
      assertStringIncludes(error.message, "Run with sudo");
      assertStringIncludes(error.message, "--user");
    },
  );
});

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
} from "@std/assert";
import {
  DELIMITER,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "@std/path";
import { SERVE_VIA_HOST_GATE_VARIABLE } from "../../domain/serve/serve_via_host_gate.ts";
import type { HostServiceConfig } from "../../domain/serve/service_config.ts";
import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { HOST_STARTED_BY_VARIABLE } from "../../domain/serve/host_record.ts";
import {
  acquireHostStateLock,
  HOST_STATE_LOCK_FILE,
} from "../../infrastructure/persistence/host_state_lock.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../../infrastructure/persistence/path_test_helpers.ts";
import type {
  Lstat,
  PathStat,
} from "../../infrastructure/persistence/root_only_path.ts";
import {
  PREFERENCES_FILE_NAME,
  WorkspacePreferencesFileRepository,
} from "../../infrastructure/persistence/workspace_preferences_file_repository.ts";
import { WorkspaceRegistryFileRepository } from "../../infrastructure/persistence/workspace_registry_file_repository.ts";
import { DEFAULT_HOST_YAML } from "../../serve/host/default_host_yaml.ts";
import { ROOT_WORKSPACE_NAME } from "../../serve/host/root_workspace.ts";
import { DEFAULT_STOP_GRACE_MS } from "../../serve/host/supervisor.ts";
import {
  enableHostDaemon,
  type EnableHostDaemonInput,
  hostStopTimeoutSeconds,
  servicePath,
} from "./serve_host_daemon.ts";

await initializeLogging({});

class FakeScheduler {
  readonly events: string[] = [];
  enabled: HostServiceConfig | null = null;
  onDisable: () => void = () => {};

  enable(config: HostServiceConfig): Promise<void> {
    this.events.push("enable");
    this.enabled = config;
    return Promise.resolve();
  }

  disable(): Promise<void> {
    this.events.push("disable");
    this.onDisable();
    return Promise.resolve();
  }
}

/** the real files, as if root alone owned them, with the named exceptions */
function rootsOwn(
  except: Record<string, Partial<PathStat>> = {},
): Lstat {
  return async (path) => {
    const { isDirectory, isSymlink } = await Deno.lstat(path);
    return {
      isDirectory,
      isSymlink,
      uid: 0,
      gid: 0,
      mode: isDirectory ? 0o755 : 0o644,
      ...except[path],
    };
  };
}

interface Fixture {
  readonly dir: string;
  readonly home: string;
  readonly configDir: string;
  readonly hostYaml: string;
  readonly scheduler: FakeScheduler;
  enable(
    overrides?: Partial<EnableHostDaemonInput>,
  ): ReturnType<typeof enableHostDaemon>;
  /** a swamp repo under the fixture, its serve.yaml holding auth.mode when given */
  repo(name: string, authMode?: string): Promise<string>;
  writeHostYaml(text: string): Promise<void>;
}

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const dir = await Deno.realPath(await Deno.makeTempDir());
  const home = join(dir, "data");
  const configDir = join(dir, "config");
  const hostYaml = join(configDir, "host.yaml");
  const scheduler = new FakeScheduler();
  try {
    await withMockedEnv(
      { SWAMP_HOME: home, SWAMP_CONFIG_DIR: configDir },
      () =>
        fn({
          dir,
          home,
          configDir,
          hostYaml,
          scheduler,
          enable: (overrides) =>
            enableHostDaemon({
              mode: "agent",
              os: "linux",
              binaryPath: "/usr/local/bin/swamp",
              shellPath: undefined,
              clubApiKeyFile: undefined,
              scheduler,
              ...overrides,
            }),
          async repo(name, authMode) {
            const repo = join(dir, name);
            await Deno.mkdir(join(repo, ".swamp"), { recursive: true });
            await Deno.writeTextFile(
              join(repo, ".swamp.yaml"),
              "repoId: repo-1\n",
            );
            if (authMode !== undefined) {
              await Deno.writeTextFile(
                join(repo, ".swamp", "serve.yaml"),
                `auth:\n  mode: ${authMode}\n`,
              );
            }
            return repo;
          },
          async writeHostYaml(text) {
            await Deno.mkdir(configDir, { recursive: true });
            await Deno.writeTextFile(hostYaml, text);
          },
        }),
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function refused(f: Fixture, promise: Promise<unknown>): Promise<string> {
  const error = await assertRejects(() => promise, UserError);
  assertEquals(f.scheduler.enabled, null, "no service is installed");
  return error.message;
}

const yamlPath = (path: string) => JSON.stringify(path);

Deno.test("hostStopTimeoutSeconds: outlasts the children's grace under systemd, and is what launchd grants on macOS", () => {
  assert(hostStopTimeoutSeconds("linux") > DEFAULT_STOP_GRACE_MS / 1000);
  assertEquals(hostStopTimeoutSeconds("linux"), 180);
  assertEquals(hostStopTimeoutSeconds("darwin"), 60);
});

Deno.test("servicePath: keeps only absolute entries", () => {
  const bin = resolve("bin-a");
  const other = resolve("bin-b");
  assertEquals(
    servicePath([bin, "relative/bin", "", ".", other].join(DELIMITER)),
    [bin, other].join(DELIMITER),
  );
  assertEquals(
    servicePath([bin, `${other}\nExecStart=x`].join(DELIMITER)),
    bin,
  );
  assertEquals(servicePath(undefined), null);
  assertEquals(servicePath(["", "rel"].join(DELIMITER)), null);
});

Deno.test("enableHostDaemon: creates a missing host.yaml and says so, and leaves an existing one alone", async () => {
  await withFixture(async (f) => {
    const first = await f.enable();
    assertEquals(first.configCreated, true);
    assertEquals(first.configFile, f.hostYaml);
    assertEquals(await Deno.readTextFile(f.hostYaml), DEFAULT_HOST_YAML);

    const text = "address: http://127.0.0.1:8081\n";
    await f.writeHostYaml(text);
    assertEquals((await f.enable()).configCreated, false);
    assertEquals(await Deno.readTextFile(f.hostYaml), text);
  });
});

Deno.test("enableHostDaemon: a user service gets the swamp dirs and the shell's PATH, and nothing else", async () => {
  await withFixture(async (f) => {
    const bin = resolve("bin");
    const enabled = await f.enable({ shellPath: bin });
    assertEquals(f.scheduler.enabled, {
      binaryPath: "/usr/local/bin/swamp",
      configDir: resolve(f.configDir),
      env: {
        SWAMP_HOME: resolve(f.home),
        SWAMP_CONFIG_DIR: resolve(f.configDir),
        PATH: bin,
      },
      stopTimeoutSeconds: 180,
    });
    assertEquals(enabled.path, bin);
    assertEquals(enabled.user, null);
  });
});

Deno.test("enableHostDaemon: a system-wide service keeps the system's PATH and names the user it serves", async () => {
  await withFixture(async (f) => {
    const enabled = await f.enable({
      mode: "daemon",
      shellPath: resolve("bin"),
      lstat: rootsOwn(),
    });
    assertEquals(Object.keys(f.scheduler.enabled!.env).sort(), [
      "SWAMP_CONFIG_DIR",
      "SWAMP_HOME",
    ]);
    assertEquals(enabled.path, null);
    assertEquals(enabled.user, "root");
    assertEquals(enabled.serviceMode, "system");
    assertEquals(enabled.dataDir, resolve(f.home));
  });
});

Deno.test("enableHostDaemon: a system-wide service refuses another user's dirs before creating anything there", async () => {
  for (const foreign of ["data", "config"]) {
    await withFixture(async (f) => {
      await Deno.mkdir(join(f.dir, foreign));
      const message = await refused(
        f,
        f.enable({
          mode: "daemon",
          lstat: rootsOwn({ [join(f.dir, foreign)]: { uid: 1000 } }),
        }),
      );
      assertStringIncludes(message, "belongs to uid 1000");
      assertStringIncludes(message, "--user");
      assertEquals(f.scheduler.events, []);
      await assertRejects(() => Deno.stat(f.hostYaml), Deno.errors.NotFound);
    });
  }
});

Deno.test("enableHostDaemon: a system-wide service refuses a root repo or workspace folder another user owns", async () => {
  for (const named of ["root", "workspaces.dir"]) {
    await withFixture(async (f) => {
      const foreign = named === "root"
        ? await f.repo("theirs", "token")
        : join(f.dir, "theirs");
      await f.writeHostYaml(
        `address: http://127.0.0.1:8080\nroot: ${
          yamlPath(named === "root" ? foreign : await f.repo("own", "token"))
        }\n`,
      );
      if (named === "workspaces.dir") {
        await Deno.mkdir(foreign);
        await new WorkspacePreferencesFileRepository(
          join(f.configDir, PREFERENCES_FILE_NAME),
        ).write({ dir: foreign });
      }
      const message = await refused(
        f,
        f.enable({
          mode: "daemon",
          lstat: rootsOwn({ [foreign]: { uid: 1000 } }),
        }),
      );
      assertStringIncludes(message, foreign);
      assertEquals(f.scheduler.events, []);
    });
  }
});

Deno.test("enableHostDaemon: the auth mode none warning of a system-wide service names root", async () => {
  await withFixture(async (f) => {
    const { warnings } = await f.enable({
      mode: "daemon",
      lstat: rootsOwn(),
    });
    assertStringIncludes(warnings[0], "run code as root");
  });
});

Deno.test("enableHostDaemon: a Windows service judges the dirs by their permissions and names LocalSystem", async () => {
  await withFixture(async (f) => {
    const asked: string[] = [];
    const { user, warnings } = await f.enable({
      mode: "daemon",
      os: "windows",
      lstat: () => Promise.reject(new Error("mode bits mean nothing here")),
      adminOnlyPaths: {
        findShared: (path) => {
          asked.push(path);
          return Promise.resolve(null);
        },
        findSharedInside: (path) => {
          asked.push(path);
          return Promise.resolve(null);
        },
      },
    });
    assertEquals(user, "LocalSystem");
    assertStringIncludes(warnings[0], "run code as SYSTEM");
    assertStringIncludes(warnings[1], "elevated or not, can act as SYSTEM");
    assertEquals(asked.includes("/usr/local/bin/swamp"), true);
  });
});

Deno.test("enableHostDaemon: a Windows service refuses a dir another user can change, in Windows terms", async () => {
  await withFixture(async (f) => {
    const message = await refused(
      f,
      f.enable({
        mode: "daemon",
        os: "windows",
        adminOnlyPaths: {
          findShared: () => Promise.resolve(null),
          findSharedInside: (path) =>
            Promise.resolve(
              path === resolve(f.home)
                ? { path, reason: "can be changed by S-1-5-11" }
                : null,
            ),
        },
      }),
    );
    assertStringIncludes(message, "runs as LocalSystem");
    assertStringIncludes(message, "can be changed by S-1-5-11");
    assertStringIncludes(message, "per-user sign-in task");
    assertEquals(message.includes("sudo"), false);
    assertEquals(f.scheduler.events, []);
  });
});

Deno.test("enableHostDaemon: a refusal to run both kinds on Windows comes before anything is stopped or made", async () => {
  await withFixture(async (f) => {
    await assertRejects(
      () =>
        f.enable({
          scheduler: {
            ...f.scheduler,
            enable: (config) => f.scheduler.enable(config),
            disable: () => f.scheduler.disable(),
            assertCanEnable: () =>
              Promise.reject(new UserError("already a sign-in task")),
          },
        }),
      UserError,
      "already a sign-in task",
    );
    assertEquals(f.scheduler.events, []);
    await assertRejects(() => Deno.stat(f.hostYaml), Deno.errors.NotFound);
  });
});

Deno.test("enableHostDaemon: a user service never asks who owns the dirs", async () => {
  await withFixture(async (f) => {
    await f.enable({ lstat: () => Promise.reject(new Error("asked")) });
    assertEquals(f.scheduler.events, ["disable", "enable"]);
  });
});

async function register(
  f: Fixture,
  name: string,
  path: string,
): Promise<void> {
  await Deno.mkdir(f.configDir, { recursive: true });
  await new WorkspaceRegistryFileRepository(f.configDir).update((registry) =>
    registry.register({
      name,
      path,
      origin: "imported",
      createdAt: "2026-01-01T00:00:00.000Z",
    })
  );
}

Deno.test("enableHostDaemon: a system-wide service refuses a registered workspace another user can change", async () => {
  const cases: [string, (repo: string) => Record<string, Partial<PathStat>>][] =
    [
      ["belongs to uid 1000", (repo) => ({ [repo]: { uid: 1000 } })],
      ["belongs to uid 1000", (repo) => ({ [dirname(repo)]: { uid: 1000 } })],
      [
        "belongs to uid 1000",
        (repo) => ({ [join(repo, ".swamp", "serve.yaml")]: { uid: 1000 } }),
      ],
      ["writable by every user", (repo) => ({ [repo]: { mode: 0o777 } })],
      [
        "writable by group 50",
        (repo) => ({ [repo]: { mode: 0o775, gid: 50 } }),
      ],
    ];
  for (const [reason, except] of cases) {
    await withFixture(async (f) => {
      const repo = await f.repo(join("theirs", "repo"), "token");
      await register(f, "theirs", repo);
      const message = await refused(
        f,
        f.enable({ mode: "daemon", lstat: rootsOwn(except(repo)) }),
      );
      assertStringIncludes(message, "registered workspace theirs");
      assertStringIncludes(message, reason);
      assertStringIncludes(message, "swamp workspace remove theirs");
      assertEquals(
        f.scheduler.events,
        [],
        "the installed service is untouched",
      );

      await f.enable({ mode: "daemon", lstat: rootsOwn() });
      assertEquals(f.scheduler.events, ["disable", "enable"]);
    });
  }
});

Deno.test("enableHostDaemon: a system-wide service refuses a binary another user can replace", async () => {
  await withFixture(async (f) => {
    const bin = join(f.dir, "bin");
    await Deno.mkdir(bin);
    const binaryPath = join(bin, "swamp");
    await Deno.writeTextFile(binaryPath, "");
    const message = await refused(
      f,
      f.enable({
        mode: "daemon",
        binaryPath,
        lstat: rootsOwn({ [bin]: { uid: 1000 } }),
      }),
    );
    assertStringIncludes(message, `the swamp binary ${binaryPath}`);
    assertEquals(f.scheduler.events, []);
  });
});

Deno.test("enableHostDaemon: a system-wide service refuses a registry it cannot read, and a user service leaves it to the host", async () => {
  await withFixture(async (f) => {
    const own = await f.repo("own", "token");
    await f.writeHostYaml(
      `address: http://127.0.0.1:8080\nroot: ${yamlPath(own)}\n`,
    );
    await register(f, "own", own);
    for await (const entry of Deno.readDir(f.configDir)) {
      if (entry.name !== "host.yaml") {
        await Deno.writeTextFile(join(f.configDir, entry.name), "{ not json");
      }
    }
    const message = await refused(
      f,
      f.enable({ mode: "daemon", lstat: rootsOwn() }),
    );
    assertStringIncludes(message, "registry cannot be read");
    await f.enable();
    assertEquals(f.scheduler.events, ["disable", "enable"]);
  });
});

Deno.test("enableHostDaemon: refuses a missing or empty API key file before the installed service is touched", async () => {
  await withFixture(async (f) => {
    const missing = join(f.dir, "missing");
    assertStringIncludes(
      await refused(f, f.enable({ clubApiKeyFile: missing })),
      "file not found",
    );
    const empty = join(f.dir, "empty");
    await Deno.writeTextFile(empty, "\n");
    assertStringIncludes(
      await refused(f, f.enable({ clubApiKeyFile: empty })),
      "is empty",
    );
    assertEquals(f.scheduler.events, []);
  });
});

Deno.test("enableHostDaemon: the API key file reaches the service by absolute path", async () => {
  await withFixture(async (f) => {
    const key = join(f.dir, "key");
    await Deno.writeTextFile(key, "k\n");
    const enabled = await f.enable({
      clubApiKeyFile: relative(Deno.cwd(), key),
    });
    const path = f.scheduler.enabled!.env.SWAMP_API_KEY_FILE;
    assert(isAbsolute(path));
    assertPathEquals(path, key);
    assertEquals(enabled.apiKeyFile, path);
  });
});

Deno.test("enableHostDaemon: with the gate on, the service marks its host as started by the daemon; with it off, it does not", async () => {
  await withFixture(async (f) => {
    await f.enable({ hostRootOnly: true });
    assertEquals(
      f.scheduler.enabled!.env[HOST_STARTED_BY_VARIABLE],
      "daemon",
    );
    await f.enable();
    assertEquals(
      f.scheduler.enabled!.env[HOST_STARTED_BY_VARIABLE],
      undefined,
    );
  });
});

Deno.test("enableHostDaemon: refuses a host.yaml a start refuses, leaving the installed service alone", async () => {
  const cases: [string, string][] = [
    ["not: [valid", "not valid YAML"],
    ["listen:\n  port: 8080\n", "address"],
    [
      "address: https://a.example\nlisten:\n  cert-file: no.pem\n  key-file: no.key\n",
      "Cannot read listen.cert-file",
    ],
    ["address: http://127.0.0.1:8080\nroot: ./missing\n", "not a swamp repo"],
    [
      "address: http://127.0.0.1:8080\noauth-client:\n  id: c\n  secret-file: ./none\n",
      "oauth-client.secret-file",
    ],
  ];
  for (const [text, expected] of cases) {
    await withFixture(async (f) => {
      await f.writeHostYaml(text);
      assertStringIncludes(await refused(f, f.enable()), expected);
      assertEquals(f.scheduler.events, []);
    });
  }
});

Deno.test("enableHostDaemon: refuses a root workspace folder a start would not adopt", async () => {
  await withFixture(async (f) => {
    const folder = join(f.home, "workspaces", ROOT_WORKSPACE_NAME);
    await Deno.mkdir(folder, { recursive: true });
    assertStringIncludes(
      await refused(f, f.enable()),
      "a folder this host did not make",
    );
    assertEquals(f.scheduler.events, []);
  });
});

Deno.test("enableHostDaemon: warns about a root in auth mode none on loopback, without creating the root workspace", async () => {
  await withFixture(async (f) => {
    const { warnings } = await f.enable();
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0], "auth mode none");
    const folder = join(f.home, "workspaces", ROOT_WORKSPACE_NAME);
    assertStringIncludes(warnings[0], join(folder, ".swamp", "serve.yaml"));
    await assertRejects(() => Deno.stat(folder), Deno.errors.NotFound);
  });
});

Deno.test("enableHostDaemon: a root that signs callers in draws no warning", async () => {
  for (const authMode of ["token", "oauth"]) {
    await withFixture(async (f) => {
      const root = await f.repo("root", authMode);
      await f.writeHostYaml(
        `address: http://127.0.0.1:8080\nroot: ${yamlPath(root)}\n`,
      );
      assertEquals((await f.enable()).warnings, []);
    });
  }
});

Deno.test("enableHostDaemon: refuses a root in auth mode none behind a proxy, and admits one that signs callers in", async () => {
  await withFixture(async (f) => {
    const open = await f.repo("open");
    const behindProxy = (root: string) =>
      `address: https://a.example\ntrust-proxy: true\nroot: ${
        yamlPath(root)
      }\n`;
    await f.writeHostYaml(behindProxy(open));
    assertStringIncludes(await refused(f, f.enable()), "trust-proxy");
    assertEquals(f.scheduler.events, []);

    await f.writeHostYaml(behindProxy(await f.repo("closed", "token")));
    await f.enable();
    assertEquals(f.scheduler.events, ["disable", "enable"]);
  });
});

Deno.test("enableHostDaemon: refuses while a host run by hand holds the state lock", async () => {
  await withFixture(async (f) => {
    const lock = await acquireHostStateLock(join(f.home, "host"));
    try {
      assertStringIncludes(
        await refused(f, f.enable()),
        "Another swamp serve host is running",
      );
      assertStringIncludes(
        await refused(f, f.enable()),
        "No host service is installed now",
      );
      assertEquals(f.scheduler.events, ["disable", "disable"]);
    } finally {
      lock.release();
    }
  });
});

Deno.test("enableHostDaemon: a state folder that cannot be locked is refused before the installed service is touched", async () => {
  await withFixture(async (f) => {
    const stateDir = join(f.home, "host");
    await Deno.mkdir(join(stateDir, HOST_STATE_LOCK_FILE), { recursive: true });
    await assertRejects(() => f.enable());
    assertEquals(f.scheduler.events, []);
  });
});

Deno.test("enableHostDaemon: a state folder that can no longer be locked once the service is stopped says what is left", async () => {
  await withFixture(async (f) => {
    const lockFile = join(f.home, "host", HOST_STATE_LOCK_FILE);
    f.scheduler.onDisable = () => {
      Deno.removeSync(lockFile);
      Deno.mkdirSync(lockFile);
    };
    const message = await refused(f, f.enable());
    assertStringIncludes(message, "No host service is installed now");
    assertEquals(f.scheduler.events, ["disable"]);
  });
});

Deno.test("enableHostDaemon: a service that cannot be installed says the earlier one is stopped", async () => {
  for (
    const [mode, status] of [
      ["agent", "daemon status --user"],
      ["daemon", "daemon status."],
    ] as const
  ) {
    await withFixture(async (f) => {
      const cause = markErrorPaths(new UserError("disk full", "full"), [
        f.hostYaml,
      ]);
      f.scheduler.enable = () => Promise.reject(cause);
      const error = await assertRejects(
        () => f.enable({ mode, lstat: rootsOwn() }),
        UserError,
      );
      assertStringIncludes(error.message, "disk full");
      assertStringIncludes(
        error.message,
        "Any earlier host service was stopped",
      );
      assertStringIncludes(error.message, status);
      assertEquals(error.code, "full");
      assertEquals(error.cause, cause);
      assertEquals(errorPaths(error), [f.hostYaml]);
    });
  }
});

Deno.test("enableHostDaemon: the installed host's own lock does not count once it is stopped", async () => {
  await withFixture(async (f) => {
    const lock = await acquireHostStateLock(join(f.home, "host"));
    f.scheduler.onDisable = () => lock.release();
    await f.enable();
    assertEquals(f.scheduler.events, ["disable", "enable"]);
  });
});

Deno.test("enableHostDaemon: leaves the state lock free for the service it starts", async () => {
  await withFixture(async (f) => {
    await f.enable();
    (await acquireHostStateLock(join(f.home, "host"))).release();
  });
});

Deno.test("enableHostDaemon: on macOS says how long launchd lets a drain run", async () => {
  await withFixture(async (f) => {
    const { warnings } = await f.enable({ os: "darwin" });
    assertStringIncludes(warnings.at(-1)!, "launchd kills the host 60 s");
    assertEquals(f.scheduler.enabled!.stopTimeoutSeconds, 60);
  });
});

Deno.test("enableHostDaemon: with the gate on, refuses a host.yaml that sets root: with the import command and the new address", async () => {
  await withFixture(async (f) => {
    const root = await f.repo("infra");
    await f.writeHostYaml(
      `address: http://127.0.0.1:8080\nroot: ${yamlPath(root)}\n`,
    );
    const message = await refused(f, f.enable({ hostRootOnly: true }));
    assertStringIncludes(
      message,
      `swamp workspace import "${root}" --name infra`,
    );
    assertStringIncludes(message, "swamp serve workspace resume infra");
    assertStringIncludes(message, "http://127.0.0.1:8080/w/infra");
    assertEquals(f.scheduler.events, []);
  });
});

Deno.test("enableHostDaemon: with the gate on, the service carries the gate so the installed host refuses root: too", async () => {
  await withFixture(async (f) => {
    await f.enable({ hostRootOnly: true });
    assertEquals(f.scheduler.enabled?.env[SERVE_VIA_HOST_GATE_VARIABLE], "1");
  });
});

Deno.test("enableHostDaemon: with the gate off, root: is served and the service carries no gate", async () => {
  await withFixture(async (f) => {
    const root = await f.repo("infra", "token");
    await f.writeHostYaml(
      `address: http://127.0.0.1:8080\nroot: ${yamlPath(root)}\n`,
    );
    assertEquals((await f.enable()).warnings, []);
    assertEquals(
      f.scheduler.enabled?.env[SERVE_VIA_HOST_GATE_VARIABLE],
      undefined,
    );
  });
});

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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { extractCommandInfo } from "../src/cli/telemetry_integration.ts";
import {
  loadSelectedProfile,
  selectedProfile,
} from "../src/cli/active_profile.ts";
import {
  isThinClientCommand,
  resolveTelemetryEndpoint,
  runsLocallyWithServeUpstream,
  selectLogLevel,
} from "../src/cli/mod.ts";
import {
  implicitServeUrl,
  profileRoutesPastUpstream,
  requestServerResponse,
  resolveServerToken,
  upstreamServeUrl,
} from "../src/cli/remote_run.ts";
import {
  resolveServeUpstream,
  serveUpstreamAddress,
  setServeUpstreamCommandPath,
} from "../src/cli/serve_upstream.ts";
import { UserError } from "../src/domain/errors.ts";
import { resetWithheldTokenFiles } from "../src/domain/auth/server_login_hint.ts";
import type { RepoMarkerData } from "../src/infrastructure/persistence/repo_marker_repository.ts";
import {
  assertPathEquals,
  withMockedEnv,
} from "../src/infrastructure/persistence/path_test_helpers.ts";
import { ProfileFileRepository } from "../src/infrastructure/persistence/profile_file_repository.ts";
import { FileServerCredentialRepository } from "../src/infrastructure/persistence/server_credential_repository.ts";
import {
  getActiveProfile,
  setActiveProfile,
} from "../src/infrastructure/profile/active_profile_state.ts";
import { attachedEnvOf } from "../src/serve/host/attached_env_file.ts";
import { hostChildEnv } from "../src/serve/host/child_env.ts";
import { actionEnv } from "../src/serve/local/workspace_hub.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

await initializeLogging({});

const UNSET = {
  SWAMP_SERVE_URL: undefined,
  SWAMP_SERVER_URL: undefined,
  SWAMP_SERVER_TOKEN: undefined,
  SWAMP_SERVER_TOKEN_FILE: undefined,
  SWAMP_SERVE_EXTRA_HEADERS: undefined,
  SWAMP_SERVE_TIMEOUT_MS: undefined,
  SWAMP_CA_CERT: undefined,
  SWAMP_LOG_LEVEL: undefined,
  SWAMP_TELEMETRY_ENDPOINT: undefined,
  SWAMP_NO_TELEMETRY: undefined,
  SWAMP_PROFILE: undefined,
};

interface Setup {
  readonly dir: string;
  readonly profiles: ProfileFileRepository;
  readonly credentials: FileServerCredentialRepository;
  as<T>(
    args: string[],
    env: Record<string, string>,
    body: () => Promise<T>,
  ): Promise<T>;
}

async function withSetup(body: (setup: Setup) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await body({
      dir,
      profiles: new ProfileFileRepository(dir),
      credentials: new FileServerCredentialRepository({
        configDir: dir,
      }),
      as: (args, env, run) =>
        withMockedEnv({ ...UNSET, SWAMP_CONFIG_DIR: dir, ...env }, async () => {
          resetWithheldTokenFiles();
          try {
            const selected = selectedProfile(args);
            setActiveProfile(
              selected && await loadSelectedProfile(selected),
            );
            return await run();
          } finally {
            setActiveProfile(undefined);
          }
        }),
    });
  } finally {
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
}

interface Recorded {
  readonly url: string;
  readonly seen: Headers[];
}

async function withServers(
  body: (first: Recorded, second: Recorded) => Promise<void>,
): Promise<void> {
  const start = () => {
    const seen: Headers[] = [];
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (request) => {
        seen.push(new Headers(request.headers));
        return Response.json({ type: "x", payload: {} }, { status: 401 });
      },
    );
    return { server, seen, url: `http://127.0.0.1:${server.addr.port}` };
  };
  const first = start();
  const second = start();
  try {
    await body(first, second);
  } finally {
    await first.server.shutdown();
    await second.server.shutdown();
  }
}

async function call(server: string, setup: Setup): Promise<void> {
  const token = await resolveServerToken(
    server,
    undefined,
    setup.credentials,
    server,
  );
  await requestServerResponse(
    { server, token, remoteIndicator: false, restartRetryBudgetMs: 0 },
    { type: "server.version" },
  ).catch(() => {});
}

function secretsIn(recorded: Recorded): string {
  return recorded.seen.map((headers) => JSON.stringify([...headers])).join(
    "\n",
  );
}

Deno.test("profile credentials: a profile's token and headers reach its own server and never another", async () => {
  await withServers(async (own, other) => {
    await withSetup(async (setup) => {
      await Deno.writeTextFile(join(setup.dir, "token"), "me.profilesecret\n");
      await Deno.writeTextFile(
        join(setup.dir, "headers"),
        "X-Tunnel: tunnelsecret\n",
      );
      await setup.profiles.update("own", {
        server: own.url,
        tokenFile: "token",
        extraHeadersFile: "headers",
      });
      for (
        const [args, env] of [
          [["--profile", "own"], {}],
          [[], { SWAMP_PROFILE: "own" }],
        ] as [string[], Record<string, string>][]
      ) {
        own.seen.length = 0;
        other.seen.length = 0;
        await setup.as(args, env, async () => {
          await call(own.url, setup);
          await call(other.url, setup);
        });
        assert(secretsIn(own).includes("me.profilesecret"));
        assert(secretsIn(own).includes("tunnelsecret"));
        assert(other.seen.length > 0, "the other server was never asked");
        assert(!secretsIn(other).includes("secret"));
      }
    });
  });
});

Deno.test("profile credentials: --profile never sends its server a token or header left in the shell", async () => {
  await withServers(async (own) => {
    await withSetup(async (setup) => {
      await setup.profiles.update("own", { server: own.url });
      const file = join(setup.dir, "shell-token");
      await Deno.writeTextFile(file, "me.filesecret\n");
      const shell = {
        SWAMP_SERVER_TOKEN: "me.shellsecret",
        SWAMP_SERVE_EXTRA_HEADERS: "X-Tunnel: shellsecret",
      };
      for (
        const env of [
          shell,
          { ...shell, SWAMP_SERVER_URL: own.url },
          { SWAMP_SERVER_TOKEN_FILE: file, SWAMP_SERVE_URL: own.url },
        ] as Record<string, string>[]
      ) {
        own.seen.length = 0;
        await setup.as(["--profile", "own"], env, () => call(own.url, setup));
        assert(own.seen.length > 0, "the server was never asked");
        assert(!secretsIn(own).includes("secret"), JSON.stringify(env));
      }
      await setup.as([], { ...shell, SWAMP_PROFILE: "own" }, async () => {
        assertEquals(
          await resolveServerToken(own.url, undefined, setup.credentials),
          "me.shellsecret",
        );
      });
    });
  });
});

Deno.test("profile credentials: --token, then the order, then the stored sign-in", async () => {
  await withSetup(async (setup) => {
    const server = "http://prod.example:9090";
    await setup.credentials.save({
      serverUrl: server,
      tokenName: "me",
      token: "me.stored",
      principalId: "",
      obtainedAt: "",
    });
    await setup.profiles.update("bare", { server });
    await setup.profiles.update("filed", { server, tokenFile: "token" });
    await Deno.writeTextFile(join(setup.dir, "token"), "me.file");
    const variable = { SWAMP_SERVER_TOKEN: "me.variable" };
    const token = (
      args: string[],
      env: Record<string, string>,
      flag?: string,
    ) =>
      setup.as(
        args,
        env,
        () => resolveServerToken(server, flag, setup.credentials),
      );

    assertEquals(
      await token(["--profile=filed"], variable, "me.flag"),
      "me.flag",
    );
    assertEquals(await token(["--profile=filed"], variable), "me.file");
    assertEquals(await token(["--profile=bare"], variable), "me.stored");
    const chosen = { SWAMP_PROFILE: "filed" };
    assertEquals(await token([], { ...chosen, ...variable }), "me.variable");
    assertEquals(await token([], chosen), "me.file");
    assertEquals(await token([], { SWAMP_PROFILE: "bare" }), "me.stored");
  });
});

Deno.test("profile selection: an unknown or invalid profile fails and lists the names", async () => {
  await withSetup(async (setup) => {
    await setup.profiles.update("prod", { server: "wss://prod.example" });
    const never = () => Promise.reject(new Error("the command ran"));
    await assertRejects(
      () => setup.as(["--profile", "prd"], {}, never),
      UserError,
      "Profiles: prod",
    );
    await assertRejects(
      () => setup.as([], { SWAMP_PROFILE: "prd" }, never),
      UserError,
      "SWAMP_PROFILE",
    );
  });
});

Deno.test("profile selection: the flag wins, reads only before a double dash, and an empty variable is unset", () => {
  withMockedEnv({ SWAMP_PROFILE: "env" }, () => {
    assertEquals(selectedProfile(["--profile", "flag", "data"])?.name, "flag");
    assertEquals(selectedProfile(["data", "--profile=flag"])?.name, "flag");
    assertEquals(
      selectedProfile(["data", "--", "--profile", "x"])?.name,
      "env",
    );
  });
  withMockedEnv({ SWAMP_PROFILE: "" }, () => {
    assertEquals(selectedProfile(["data"]), undefined);
  });
  for (
    const args of [["--profile", "p", "data", "get"], [
      "--profile=p",
      "data",
      "get",
    ]]
  ) {
    const info = extractCommandInfo(args);
    assertEquals([info.command, info.subcommand], ["data", "get"]);
    assertEquals(info.globalOptions, ["--profile"]);
    assertEquals(JSON.stringify(info).includes('"p"'), false);
  }
});

Deno.test("format 3 checkout: a profile moves commands to its server and never moves the datastore's writes", async () => {
  await withSetup(async (setup) => {
    const team = "wss://team.example:9090";
    await setup.profiles.update("prod", { server: "wss://prod.example:9090" });
    await setup.profiles.update("team", {
      server: "https://team.example:9090/",
    });
    const command = { optionKeys: [] };
    const v3 = (serverAddress?: string) =>
      ({
        datastore: { type: "filesystem", format: 3 },
        ...(serverAddress ? { serverAddress } : {}),
      }) as unknown as RepoMarkerData;
    const upstream = (marker: RepoMarkerData) =>
      serveUpstreamAddress({
        engine: "v3",
        commandPath: ["data", "get"],
        markerServerAddress: marker.serverAddress,
      })?.serverUrl;
    setServeUpstreamCommandPath(["data", "get"]);
    try {
      for (
        const [args, env] of [
          [["--profile", "prod"], {}],
          [[], { SWAMP_PROFILE: "prod" }],
        ] as [string[], Record<string, string>][]
      ) {
        await setup.as(args, env, () => {
          assertEquals(upstream(v3()), undefined);
          assertEquals(upstream(v3(team)), "https://team.example:9090");
          assertEquals(upstreamServeUrl(team), team);
          assertEquals(implicitServeUrl(team), "wss://prod.example:9090");
          assertEquals(runsLocallyWithServeUpstream(v3(), command), false);
          assertEquals(runsLocallyWithServeUpstream(v3(team), command), false);
          return Promise.resolve();
        });
      }
      await setup.as([], { SWAMP_PROFILE: "team" }, async () => {
        assertEquals(profileRoutesPastUpstream(team), false);
        assertEquals(runsLocallyWithServeUpstream(v3(team), command), true);
        const target = await resolveServeUpstream({
          engine: "v3",
          commandPath: ["data", "get"],
          markerServerAddress: team,
          credentialRepository: setup.credentials,
        });
        assertEquals(target?.serverUrl, "https://team.example:9090");
      });
    } finally {
      setServeUpstreamCommandPath([]);
    }
  });
});

Deno.test("thin client: a profile's server makes one, and serve itself never is", async () => {
  await withSetup(async (setup) => {
    await setup.profiles.update("prod", { server: "wss://prod.example" });
    await setup.as([], { SWAMP_PROFILE: "prod" }, () => {
      assert(isThinClientCommand({ command: "data", optionKeys: [] }));
      assert(!isThinClientCommand({ command: "serve", optionKeys: [] }));
      return Promise.resolve();
    });
  });
});

Deno.test("log level and telemetry endpoint: follow the same order", async () => {
  await withSetup(async (setup) => {
    await setup.profiles.update("p", {
      logLevel: "debug",
      telemetryEndpoint: "https://profile.example",
    });
    const variables = {
      SWAMP_LOG_LEVEL: "error",
      SWAMP_TELEMETRY_ENDPOINT: "https://variable.example",
    };
    const marker = { logLevel: "fatal" } as RepoMarkerData;
    const read = (args: string[], env: Record<string, string>, flag?: string) =>
      setup.as(args, env, () =>
        Promise.resolve([
          selectLogLevel(flag ? { logLevel: flag } : {}, marker, false),
          resolveTelemetryEndpoint(
            "https://marker.example",
            null,
            Deno.env.get("SWAMP_TELEMETRY_ENDPOINT"),
          ),
        ]));
    const chosen = { SWAMP_PROFILE: "p" };
    assertEquals((await read(["--profile=p"], variables, "info"))[0], "info");
    assertEquals(await read(["--profile=p"], variables), [
      "debug",
      "https://profile.example",
    ]);
    assertEquals(await read([], { ...chosen, ...variables }), [
      "error",
      "https://variable.example",
    ]);
    assertEquals(await read([], chosen), ["debug", "https://profile.example"]);
    assertEquals(await read([], {}), ["fatal", "https://marker.example"]);
  });
});

Deno.test("local dashboard: its children lose the profile and keep its telemetry opt-out", async () => {
  await withSetup(async (setup) => {
    await setup.profiles.update("quiet", { telemetry: "disabled" });
    await setup.profiles.update("loud", { telemetry: "enabled" });
    await setup.as([], { SWAMP_PROFILE: "quiet" }, () => {
      const env = actionEnv();
      assertEquals(env.SWAMP_PROFILE, undefined);
      assertEquals(env.SWAMP_NO_TELEMETRY, "1");
      return Promise.resolve();
    });
    const loud = { SWAMP_PROFILE: "loud", SWAMP_NO_TELEMETRY: "1" };
    await setup.as([], loud, () => {
      assertEquals(actionEnv().SWAMP_NO_TELEMETRY, "1");
      return Promise.resolve();
    });
  });
});

Deno.test("serve host and attached serve: their children lose the profile and keep an opt-out", () => {
  const shell = { SWAMP_PROFILE: "quiet", KEPT: "1" };
  const pinned = { swampHome: "/h", configDir: "/c", cwd: "/" };
  const child = hostChildEnv({ ...shell, SWAMP_NO_TELEMETRY: "1" }, pinned);
  assertEquals(
    [child.SWAMP_PROFILE, child.SWAMP_NO_TELEMETRY, child.KEPT],
    [undefined, "1", "1"],
  );
  const attached = attachedEnvOf(shell, "/", { telemetryOff: true });
  assertEquals(
    [attached.SWAMP_PROFILE, attached.SWAMP_NO_TELEMETRY, attached.KEPT],
    [undefined, "1", "1"],
  );
});

Deno.test("explicitOnly: SWAMP_PROFILE is refused and --profile is not", async () => {
  await withSetup(async (setup) => {
    await setup.profiles.update("prod", {
      server: "wss://prod.example",
      explicitOnly: true,
    });
    const address = () => Promise.resolve(implicitServeUrl());
    const error = await assertRejects(
      () => setup.as([], { SWAMP_PROFILE: "prod" }, address),
      UserError,
    );
    assertEquals(error.code, "profile_needs_flag");
    assertEquals(
      await setup.as(["--profile", "prod"], { SWAMP_PROFILE: "prod" }, address),
      "wss://prod.example",
    );
  });
});

Deno.test("profile paths: a leading ~ is home, and a relative path starts at the config folder", async () => {
  await withSetup(async (setup) => {
    await setup.profiles.update("p", {
      tokenFile: "~/token",
      caCert: "certs/ca.pem",
      extraHeadersFile: "~other/headers",
    });
    const home = join(setup.dir, "home");
    const paths = await setup.as(
      ["--profile", "p"],
      { HOME: home },
      () => Promise.resolve(getActiveProfile()?.paths),
    );
    assertPathEquals(paths?.tokenFile ?? "", join(home, "token"));
    assertPathEquals(paths?.caCert ?? "", join(setup.dir, "certs", "ca.pem"));
    assertPathEquals(
      paths?.extraHeadersFile ?? "",
      join(setup.dir, "~other", "headers"),
    );
  });
});

Deno.test("profile credentials: a profile SWAMP_SERVE_URL outranks does not widen where the token variables go", async () => {
  await withSetup(async (setup) => {
    const prod = "http://prod.example:9090";
    const file = join(setup.dir, "shell-token");
    await Deno.writeTextFile(file, "me.filesecret");
    await setup.profiles.update("prod", { server: prod });
    const outranked = {
      SWAMP_PROFILE: "prod",
      SWAMP_SERVE_URL: "http://staging.example:9090",
    };
    for (
      const token of [
        { SWAMP_SERVER_TOKEN: "me.shellsecret" },
        { SWAMP_SERVER_TOKEN_FILE: file },
      ] as Record<string, string>[]
    ) {
      await setup.as([], { ...outranked, ...token }, async () => {
        assertEquals(
          await resolveServerToken(prod, undefined, setup.credentials),
          undefined,
        );
        assertEquals(await setup.credentials.get(prod), null);
        const upstream = await resolveServeUpstream({
          engine: "v3",
          commandPath: ["workspace", "promote"],
          markerServerAddress: prod,
          credentialRepository: setup.credentials,
        });
        assertEquals(upstream?.serverUrl, prod);
        assertEquals(upstream?.token, undefined);
      });
    }
  });
});

Deno.test("profile credentials: in every combination a shell token goes only to a server its user pointed it at", async () => {
  await withSetup(async (setup) => {
    const servers = {
      A: "http://a.example:1",
      B: "http://b.example:1",
      C: "http://c.example:1",
    };
    type Name = keyof typeof servers;
    const names = Object.keys(servers) as Name[];
    const some = [undefined, "A", "B"] as const;
    const file = join(setup.dir, "shell-token");
    await Deno.writeTextFile(file, "me.shell");
    await Deno.writeTextFile(join(setup.dir, "own-token"), "me.own");
    for (const name of ["A", "B"] as const) {
      await setup.profiles.update(name, { server: servers[name] });
      await setup.profiles.update(`${name}-own`, {
        server: servers[name],
        tokenFile: "own-token",
      });
    }
    let sent = 0;
    let checked = 0;
    for (const variable of ["SWAMP_SERVER_TOKEN", "SWAMP_SERVER_TOKEN_FILE"]) {
      for (const flag of some) {
        for (const serve of some) {
          for (const paired of some) {
            for (const profile of some) {
              for (const how of ["flag", "environment"] as const) {
                for (const own of ["", "-own"]) {
                  for (const target of names) {
                    const env: Record<string, string> = {
                      [variable]: variable.endsWith("FILE") ? file : "me.shell",
                    };
                    if (serve) env.SWAMP_SERVE_URL = servers[serve];
                    if (paired) env.SWAMP_SERVER_URL = servers[paired];
                    const args = profile && how === "flag"
                      ? ["--profile", profile + own]
                      : [];
                    if (profile && how === "environment") {
                      env.SWAMP_PROFILE = profile + own;
                    }
                    const token = await setup.as(
                      args,
                      env,
                      () =>
                        resolveServerToken(
                          servers[target],
                          undefined,
                          setup.credentials,
                          flag && servers[flag],
                        ),
                    );

                    const profileChose = profile !== undefined &&
                      (how === "flag" || (!serve && !paired));
                    const pointedAt = target === flag || target === serve ||
                      (profileChose && target === profile);
                    const allowed = !(how === "flag" && target === profile) &&
                      (variable === "SWAMP_SERVER_TOKEN" && paired
                        ? target === paired
                        : pointedAt || target === paired);
                    const label = JSON.stringify({
                      variable,
                      flag,
                      serve,
                      paired,
                      profile: profile && profile + own,
                      how,
                      target,
                    });
                    assertEquals(token === "me.shell", allowed, label);
                    if (token === "me.own") {
                      assertEquals(
                        own !== "" && target === profile,
                        true,
                        label,
                      );
                    }
                    if (allowed) sent++;
                    checked++;
                  }
                }
              }
            }
          }
        }
      }
    }
    assertEquals(checked, 2 * 3 * 3 * 3 * 3 * 2 * 2 * 3);
    assert(sent > 0 && sent < checked);
  });
});

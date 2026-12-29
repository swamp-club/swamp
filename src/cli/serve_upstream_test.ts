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
import { join } from "@std/path";
import {
  resolveServeUpstream,
  serveUpstreamAddress,
  serveUpstreamAppliesTo,
  serveUpstreamRunsLocally,
} from "./serve_upstream.ts";
import { resetMarkerServerAddress } from "./remote_run.ts";
import { hostSignInDigest } from "./workspace_sign_in.ts";
import { withMockedEnv } from "../infrastructure/persistence/path_test_helpers.ts";
import { FileServerCredentialRepository } from "../infrastructure/persistence/server_credential_repository.ts";
import { UserError } from "../domain/errors.ts";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { resetWithheldTokenFiles } from "../domain/auth/server_login_hint.ts";
import { ServeAuthFailedError } from "../infrastructure/datastore_v3/serve_upstream_errors.ts";
import { ProcessRuntime } from "../infrastructure/runtime/process_runtime.ts";

const UNSET_ENV: Record<string, string | undefined> = {
  SWAMP_SERVE_URL: undefined,
  SWAMP_SERVER_URL: undefined,
  SWAMP_SERVER_TOKEN: undefined,
  SWAMP_SERVER_TOKEN_FILE: undefined,
  SWAMP_SERVE_EXTRA_HEADERS: undefined,
};

const noCaCerts = () => undefined;

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-serve-upstream-" });
  try {
    return await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((e) => {
      if (Deno.build.os !== "windows") throw e;
    });
  }
}

async function storedCredential(
  dir: string,
  serverUrl: string,
  token: string,
): Promise<FileServerCredentialRepository> {
  const repo = new FileServerCredentialRepository({ configDir: dir });
  await repo.save({
    serverUrl,
    tokenName: "alice",
    token,
    principalId: "p-1",
    obtainedAt: "2026-10-27T00:00:00Z",
  });
  return repo;
}

async function writeTokenFile(dir: string, token: string): Promise<string> {
  const path = join(dir, "token");
  await Deno.writeTextFile(path, `${token}\n`);
  return path;
}

Deno.test("serveUpstreamAddress: decides from the engine, the command and the address, the environment first", async () => {
  await withTemp(async (dir) => {
    const env = {
      ...UNSET_ENV,
      SWAMP_SERVER_TOKEN_FILE: join(dir, "absent-token"),
      SWAMP_CONFIG_DIR: join(dir, "absent-config"),
    };
    await withMockedEnv(env, () => {
      const marker = "http://marker.test:9090";
      assertEquals(
        serveUpstreamAddress({
          engine: "v2",
          commandPath: ["extension", "pull"],
          markerServerAddress: marker,
        }),
        undefined,
      );
      assertEquals(
        serveUpstreamAddress({
          engine: "v3",
          commandPath: ["serve"],
          markerServerAddress: marker,
        }),
        undefined,
      );
      assertEquals(
        serveUpstreamAddress({
          engine: "v3",
          commandPath: ["extension", "pull"],
          markerServerAddress: marker,
        })?.serverUrl,
        marker,
      );
      return Promise.resolve();
    });
    await withMockedEnv(
      { ...env, SWAMP_SERVE_URL: "http://env.test:9090" },
      () => {
        assertEquals(
          serveUpstreamAddress({
            engine: "v3",
            commandPath: ["extension", "pull"],
            markerServerAddress: "http://marker.test:9090",
          })?.serverUrl,
          "http://env.test:9090",
        );
        return Promise.resolve();
      },
    );
  });
});

Deno.test("serveUpstreamAddress: a marker-only command ignores the environment's serve", async () => {
  await withMockedEnv(
    { ...UNSET_ENV, SWAMP_SERVE_URL: "http://env.test:9090" },
    () => {
      const commandPath = ["workspace", "promote"];
      assertEquals(
        serveUpstreamAddress({ engine: "v3", commandPath }),
        undefined,
      );
      assertEquals(
        serveUpstreamAddress({
          engine: "v3",
          commandPath,
          markerServerAddress: "http://marker.test:9090",
        })?.serverUrl,
        "http://marker.test:9090",
      );
      return Promise.resolve();
    },
  );
});

Deno.test("serveUpstreamAddress: an invalid address is refused without echoing it", () => {
  resetMarkerServerAddress();
  return withMockedEnv(UNSET_ENV, () => {
    let caught: unknown;
    try {
      serveUpstreamAddress({
        engine: "v3",
        commandPath: ["workspace", "promote"],
        markerServerAddress: "ftp://secret-host.test",
      });
    } catch (error) {
      caught = error;
    }
    assert(caught instanceof Error);
    assert(!caught.message.includes("secret-host"), caught.message);
    return Promise.resolve();
  });
});

Deno.test("resolveServeUpstream: no serve address gives no upstream", async () => {
  resetMarkerServerAddress();
  await withMockedEnv(UNSET_ENV, async () => {
    const target = await resolveServeUpstream({
      engine: "v3",
      commandPath: ["data", "get"],
      getCaCerts: noCaCerts,
    });
    assertEquals(target, undefined);
  });
});

Deno.test("resolveServeUpstream: a v2 datastore never uses serve as upstream", async () => {
  await withMockedEnv(
    { ...UNSET_ENV, SWAMP_SERVE_URL: "http://serve.test:9090" },
    async () => {
      const target = await resolveServeUpstream({
        engine: "v2",
        commandPath: ["data", "get"],
        getCaCerts: noCaCerts,
      });
      assertEquals(target, undefined);
    },
  );
});

Deno.test("resolveServeUpstream: an excluded command never uses serve as upstream", async () => {
  await withMockedEnv(
    { ...UNSET_ENV, SWAMP_SERVE_URL: "http://serve.test:9090" },
    async () => {
      for (
        const path of [["serve"], ["worker", "connect"], ["datastore", "setup"]]
      ) {
        const target = await resolveServeUpstream({
          engine: "v3",
          commandPath: path,
          getCaCerts: noCaCerts,
        });
        assertEquals(target, undefined, path.join(" "));
      }
    },
  );
});

Deno.test("resolveServeUpstream: env address takes the stored servers.json credential", async () => {
  await withTemp(async (dir) => {
    const repo = await storedCredential(
      dir,
      "https://serve.test:9443",
      "alice.secret",
    );
    await withMockedEnv(
      { ...UNSET_ENV, SWAMP_SERVE_URL: "wss://SERVE.test:9443/" },
      async () => {
        const target = await resolveServeUpstream({
          engine: "v3",
          commandPath: ["model", "method"],
          credentialRepository: repo,
          getCaCerts: () => ["-----BEGIN CERTIFICATE-----\nx\n"],
        });
        assert(target !== undefined);
        assertEquals(target.serverUrl, "https://serve.test:9443");
        assertEquals(target.token, "alice.secret");
        assertEquals(target.caCerts, ["-----BEGIN CERTIFICATE-----\nx\n"]);
        assertEquals(target.extraHeaders, {});
      },
    );
  });
});

Deno.test("resolveServeUpstream: marker address takes the stored credential and extra headers", async () => {
  await withTemp(async (dir) => {
    const repo = await storedCredential(
      dir,
      "http://serve.test:9090",
      "alice.secret",
    );
    await withMockedEnv(
      { ...UNSET_ENV, SWAMP_SERVE_EXTRA_HEADERS: "X-Tunnel: abc" },
      async () => {
        const target = await resolveServeUpstream({
          engine: "v3",
          commandPath: ["data", "get"],
          markerServerAddress: "ws://serve.test:9090",
          credentialRepository: repo,
          getCaCerts: noCaCerts,
        });
        assert(target !== undefined);
        assertEquals(target.token, "alice.secret");
        assertEquals(target.extraHeaders, { "X-Tunnel": "abc" });
        assertEquals(target.caCerts, undefined);
      },
    );
  });
});

Deno.test("resolveServeUpstream: a marker-only address never reads SWAMP_SERVER_TOKEN_FILE", async () => {
  await withTemp(async (dir) => {
    const tokenFile = await writeTokenFile(dir, "leaked.secret");
    const repo = new FileServerCredentialRepository({ configDir: dir });
    await withMockedEnv(
      { ...UNSET_ENV, SWAMP_SERVER_TOKEN_FILE: tokenFile },
      async () => {
        const target = await resolveServeUpstream({
          engine: "v3",
          commandPath: ["data", "get"],
          markerServerAddress: "http://elsewhere.test:9090",
          credentialRepository: repo,
          getCaCerts: noCaCerts,
        });
        assert(target !== undefined);
        assertEquals(target.serverUrl, "http://elsewhere.test:9090");
        assertEquals(target.token, undefined);
        assertEquals(target.hasToken, false);
      },
    );
  });
});

Deno.test("resolveServeUpstream: a marker-only address warns once that the token file was not sent, and its 401 says why", async () => {
  await withTemp(async (dir) => {
    const tokenFile = await writeTokenFile(dir, "leaked.secret");
    const repo = new FileServerCredentialRepository({ configDir: dir });
    const captured: LogRecord[] = [];
    resetWithheldTokenFiles();
    await configure({
      sinks: { capture: (record: LogRecord) => captured.push(record) },
      loggers: [
        {
          category: ["swamp", "cli", "remote-run"],
          lowestLevel: "warning",
          sinks: ["capture"],
        },
        { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
      ],
      reset: true,
    });
    try {
      await withMockedEnv(
        { ...UNSET_ENV, SWAMP_SERVER_TOKEN_FILE: tokenFile },
        async () => {
          for (let i = 0; i < 2; i++) {
            await resolveServeUpstream({
              engine: "v3",
              commandPath: ["data", "get"],
              markerServerAddress: "http://elsewhere.test:9090",
              credentialRepository: repo,
              getCaCerts: noCaCerts,
            });
          }
        },
      );
      const warnings = captured.map((r) =>
        r.message.map((p) => String(p)).join("")
      );
      assertEquals(warnings.length, 1);
      assertStringIncludes(warnings[0], "SWAMP_SERVER_TOKEN_FILE was not sent");
      assertStringIncludes(warnings[0], "http://elsewhere.test:9090");
      assertStringIncludes(warnings[0], "SWAMP_SERVE_URL");
      // --server would run the command on serve, not bind its datastore.
      assertEquals(warnings[0].includes("--server"), false);
      assertEquals(warnings[0].includes(tokenFile), false);
      assertEquals(warnings[0].includes("leaked.secret"), false);
      const auth = new ServeAuthFailedError(
        "http://elsewhere.test:9090",
        "Unauthorized",
      );
      assertStringIncludes(
        auth.message,
        "SWAMP_SERVER_TOKEN_FILE was not sent",
      );
      assertStringIncludes(auth.message, "swamp auth server-login");
    } finally {
      await reset();
      resetWithheldTokenFiles();
    }
  });
});

Deno.test("resolveServeUpstream: SWAMP_SERVER_TOKEN without a matching SWAMP_SERVER_URL is not sent", async () => {
  await withTemp(async (dir) => {
    const repo = new FileServerCredentialRepository({ configDir: dir });
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_SERVE_URL: "http://serve.test:9090",
        SWAMP_SERVER_URL: "http://other.test:9090",
        SWAMP_SERVER_TOKEN: "other.secret",
      },
      async () => {
        const target = await resolveServeUpstream({
          engine: "v3",
          commandPath: ["data", "get"],
          credentialRepository: repo,
          getCaCerts: noCaCerts,
        });
        assert(target !== undefined);
        assertEquals(target.serverUrl, "http://serve.test:9090");
        assertEquals(target.token, undefined);
      },
    );
  });
});

Deno.test("resolveServeUpstream: SWAMP_SERVE_URL alone binds SWAMP_SERVER_TOKEN", async () => {
  await withTemp(async (dir) => {
    const repo = new FileServerCredentialRepository({ configDir: dir });
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_SERVE_URL: "http://serve.test:9090",
        SWAMP_SERVER_TOKEN: "serve.secret",
      },
      async () => {
        const target = await resolveServeUpstream({
          engine: "v3",
          commandPath: ["data", "get"],
          credentialRepository: repo,
          getCaCerts: noCaCerts,
        });
        assertEquals(target?.token, "serve.secret");
      },
    );
  });
});

Deno.test("resolveServeUpstream: a withheld SWAMP_SERVER_TOKEN warns once and its 401 says why, naming the variable and never the token", async () => {
  for (
    const [label, env, reason] of [
      ["marker only", {}, "only .swamp.yaml names that address"],
      [
        "paired elsewhere",
        {
          SWAMP_SERVE_URL: "http://elsewhere.test:9090",
          SWAMP_SERVER_URL: "http://other.test:9090",
        },
        "SWAMP_SERVER_URL pairs it with another server",
      ],
    ] as const
  ) {
    await withTemp(async (dir) => {
      const repo = new FileServerCredentialRepository({ configDir: dir });
      const captured: LogRecord[] = [];
      resetWithheldTokenFiles();
      await configure({
        sinks: { capture: (record: LogRecord) => captured.push(record) },
        loggers: [
          {
            category: ["swamp", "cli", "remote-run"],
            lowestLevel: "warning",
            sinks: ["capture"],
          },
          { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
        ],
        reset: true,
      });
      try {
        await withMockedEnv(
          { ...UNSET_ENV, ...env, SWAMP_SERVER_TOKEN: "leaked.secret" },
          async () => {
            for (let i = 0; i < 2; i++) {
              const target = await resolveServeUpstream({
                engine: "v3",
                commandPath: ["data", "get"],
                markerServerAddress: "http://elsewhere.test:9090",
                credentialRepository: repo,
                getCaCerts: noCaCerts,
              });
              assertEquals(target?.token, undefined, label);
            }
          },
        );
        const warnings = captured.map((r) =>
          r.message.map((p) => String(p)).join("")
        );
        assertEquals(warnings.length, 1, label);
        assertStringIncludes(warnings[0], "SWAMP_SERVER_TOKEN was not sent");
        assertStringIncludes(warnings[0], reason);
        assertEquals(warnings[0].includes("leaked.secret"), false, label);
        const auth = new ServeAuthFailedError(
          "http://elsewhere.test:9090",
          "Unauthorized",
        );
        assertStringIncludes(auth.message, reason);
      } finally {
        await reset();
        resetWithheldTokenFiles();
      }
    });
  }
});

Deno.test("resolveServeUpstream: a matching env address uses SWAMP_SERVER_TOKEN_FILE over servers.json", async () => {
  await withTemp(async (dir) => {
    const tokenFile = await writeTokenFile(dir, "file.secret");
    const repo = await storedCredential(
      dir,
      "http://serve.test:9090",
      "stored.secret",
    );
    for (
      const envName of ["SWAMP_SERVE_URL", "SWAMP_SERVER_URL"] as const
    ) {
      await withMockedEnv(
        {
          ...UNSET_ENV,
          [envName]: "ws://serve.test:9090/",
          SWAMP_SERVER_TOKEN_FILE: tokenFile,
        },
        async () => {
          const target = await resolveServeUpstream({
            engine: "v3",
            commandPath: ["workflow", "run"],
            credentialRepository: repo,
            getCaCerts: noCaCerts,
          });
          assert(target !== undefined);
          assertEquals(target.token, "file.secret", envName);
        },
      );
    }
  });
});

Deno.test("resolveServeUpstream: an invalid address fails without echoing it", async () => {
  await withMockedEnv(
    { ...UNSET_ENV, SWAMP_SERVE_URL: "ftp://user:hunter2@serve.test" },
    async () => {
      const error = await assertRejects(
        () =>
          resolveServeUpstream({
            engine: "v3",
            commandPath: ["data", "get"],
            getCaCerts: noCaCerts,
          }),
        UserError,
      );
      assert(!error.message.includes("hunter2"));
    },
  );
});

Deno.test("serveUpstreamAppliesTo: excludes serve, worker and the storage-binding datastore commands", () => {
  assertEquals(serveUpstreamAppliesTo(["serve"]), false);
  assertEquals(serveUpstreamAppliesTo(["serve", "reload"]), false);
  assertEquals(serveUpstreamAppliesTo(["worker"]), false);
  assertEquals(serveUpstreamAppliesTo(["worker", "connect"]), false);
  assertEquals(serveUpstreamAppliesTo(["datastore"]), false);
  assertEquals(serveUpstreamAppliesTo(["datastore", "setup"]), false);
  assertEquals(serveUpstreamAppliesTo(["datastore", "gc"]), false);
  assertEquals(serveUpstreamAppliesTo(["doctor", "datastores"]), false);
  assertEquals(serveUpstreamAppliesTo(["repo", "upgrade"]), false);
});

Deno.test("serveUpstreamAppliesTo: applies to ordinary repository commands", () => {
  assertEquals(serveUpstreamAppliesTo(["data", "get"]), true);
  assertEquals(serveUpstreamAppliesTo(["model", "method", "run"]), true);
  assertEquals(serveUpstreamAppliesTo(["behaviour", "method"]), true);
  assertEquals(serveUpstreamAppliesTo(["workflow", "run"]), true);
  assertEquals(serveUpstreamAppliesTo(["datastore", "type", "search"]), true);
  assertEquals(serveUpstreamAppliesTo(["datastore", "sync"]), true);
  assertEquals(serveUpstreamAppliesTo(["doctor", "workflows"]), true);
});

Deno.test("serveUpstreamRunsLocally: datastore status runs in a serve-mode checkout, so it can show what the checkout saved offline; --server still sends it to serve (swamp-club#4195)", () => {
  assertEquals(serveUpstreamRunsLocally(["datastore", "status"]), true);
  assertEquals(serveUpstreamRunsLocally(["datastore", "setup"]), false);
  assertEquals(serveUpstreamRunsLocally(["datastore"]), false);
});

Deno.test("serveUpstreamRunsLocally: run history runs in a serve-mode checkout, so it lists the member's own runs; run doctor still goes to serve (swamp-club#4338)", () => {
  assertEquals(serveUpstreamRunsLocally(["run", "history"]), true);
  assertEquals(serveUpstreamRunsLocally(["run", "doctor"]), false);
  assertEquals(serveUpstreamRunsLocally(["run"]), false);
});

Deno.test("serveUpstreamAppliesTo: datastore lock, status and quarantine reach the serve a checkout writes through (swamp-club#4195)", () => {
  assertEquals(serveUpstreamAppliesTo(["datastore", "lock"]), true);
  assertEquals(serveUpstreamAppliesTo(["datastore", "status"]), true);
  assertEquals(serveUpstreamAppliesTo(["datastore", "quarantine"]), true);
});

Deno.test("serveUpstreamAppliesTo: an empty path or unknown word keeps the direct binding", () => {
  assertEquals(serveUpstreamAppliesTo([]), false);
  assertEquals(serveUpstreamAppliesTo(["no-such-command"]), false);
  assertEquals(serveUpstreamAppliesTo(["constructor"]), false);
});

Deno.test("serveUpstreamRunsLocally: the data plane runs locally with serve as its upstream; the control plane and excluded commands do not (swamp-club#3985)", () => {
  for (
    const path of [
      ["model", "method"],
      ["behavior", "create"],
      ["data", "get"],
      ["workflow", "run"],
      ["vault", "get"],
      ["report", "search"],
      ["summarise"],
      ["extension", "pull"],
      ["extension", "install"],
    ]
  ) {
    assertEquals(serveUpstreamRunsLocally(path), true, path.join(" "));
  }
  for (
    const path of [
      ["access", "grant"],
      ["audit", "log"],
      ["doctor", "datastores"],
      ["datastore", "lock"],
      ["datastore", "quarantine"],
      ["serve"],
      ["worker", "start"],
      [],
    ]
  ) {
    assertEquals(serveUpstreamRunsLocally(path), false, path.join(" "));
  }
});

Deno.test("serveUpstreamAppliesTo: a decision on a run goes to serve; the rest of workflow runs locally (swamp-club#4245)", () => {
  for (const decides of ["approve", "reject", "signal"]) {
    assertEquals(serveUpstreamAppliesTo(["workflow", decides]), false);
    assertEquals(serveUpstreamRunsLocally(["workflow", decides]), false);
  }
  for (const local of ["run", "resume", "cancel", "history"]) {
    assertEquals(serveUpstreamAppliesTo(["workflow", local]), true);
    assertEquals(serveUpstreamRunsLocally(["workflow", local]), true);
  }
});

Deno.test("serveUpstreamAppliesTo: workflow waits goes to serve, whose waits are the ones a checkout can signal (swamp-club#4245)", () => {
  assertEquals(serveUpstreamAppliesTo(["workflow", "waits"]), false);
  assertEquals(serveUpstreamRunsLocally(["workflow", "waits"]), false);
});

for (
  const [label, hostPair] of [
    ["", {}],
    [", even with a SWAMP_SERVER_TOKEN pair naming the host", {
      SWAMP_SERVER_URL: "http://host.test:9090",
      SWAMP_SERVER_TOKEN: "env.token",
    }],
  ] as const
) {
  Deno.test(`resolveServeUpstream: a workspace's valid exchanged token is used without signing in again${label}`, async () => {
    await withTemp(async (dir) => {
      const address = "http://host.test:9090/w/team";
      const repo = new FileServerCredentialRepository({ configDir: dir });
      const host = {
        serverUrl: "http://host.test:9090",
        tokenName: "alice",
        token: "host.token",
        principalId: "p-1",
        obtainedAt: new Date(Date.now() - 120_000).toISOString(),
      };
      await repo.save(host);
      await repo.save({
        serverUrl: address,
        tokenName: "alice",
        token: "ws.token",
        principalId: "p-1",
        obtainedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        hostSignInDigest: await hostSignInDigest(host),
      });
      await withMockedEnv(
        { ...UNSET_ENV, SWAMP_SERVE_URL: address, ...hostPair },
        async () => {
          const target = await new ProcessRuntime(crypto.randomUUID()).run(() =>
            resolveServeUpstream({
              engine: "v3",
              commandPath: ["data", "get"],
              credentialRepository: repo,
              getCaCerts: noCaCerts,
            })
          );
          assertEquals(target?.token, "ws.token");
        },
      );
    });
  });
}

Deno.test("resolveServeUpstream: a SWAMP_SERVER_TOKEN pair naming a workspace is sent as it is", async () => {
  await withTemp(async (dir) => {
    const address = "http://host.test:9090/w/team";
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_SERVE_URL: address,
        SWAMP_SERVER_URL: address,
        SWAMP_SERVER_TOKEN: "env.token",
      },
      async () => {
        const target = await new ProcessRuntime(crypto.randomUUID()).run(() =>
          resolveServeUpstream({
            engine: "v3",
            commandPath: ["data", "get"],
            credentialRepository: new FileServerCredentialRepository({
              configDir: dir,
            }),
            getCaCerts: noCaCerts,
          })
        );
        assertEquals(target?.token, "env.token");
      },
    );
  });
});

Deno.test("resolveServeUpstream: workspace promote takes the serve its marker names and none the environment names", async () => {
  const promote = (markerServerAddress?: string) =>
    resolveServeUpstream({
      engine: "v3",
      commandPath: ["workspace", "promote"],
      getCaCerts: noCaCerts,
      ...(markerServerAddress === undefined ? {} : { markerServerAddress }),
    });
  resetMarkerServerAddress();
  await withTemp(async (dir) => {
    for (const name of ["SWAMP_SERVE_URL", "SWAMP_SERVER_URL"]) {
      await withMockedEnv(
        {
          ...UNSET_ENV,
          SWAMP_CONFIG_DIR: dir,
          [name]: "http://unrelated.test:9090",
        },
        async () => {
          assertEquals(await promote(), undefined);
          assertEquals(
            (await promote("http://own.test:9090"))?.serverUrl,
            "http://own.test:9090",
          );
        },
      );
    }
  });
});

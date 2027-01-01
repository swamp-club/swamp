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
import { hostSignIns } from "../src/cli/host_sign_ins.ts";
import { ensureRootSignIn } from "../src/cli/local_root_sign_in.ts";
import { createLocalUpDeps } from "../src/cli/local_serve_deps.ts";
import {
  createLocalServeRoutingDeps,
  localServeAddress,
} from "../src/cli/local_serve_routing.ts";
import { createLocalDownDeps } from "../src/cli/local_serve_state.ts";
import {
  implicitServeUrl,
  resetMarkerServerAddress,
  resolveServeUrl,
  setLocalServeAddress,
  setMarkerServerAddress,
  upstreamServeUrl,
} from "../src/cli/remote_run.ts";
import { HostedWorkspace } from "../src/domain/serve/hosted_workspace.ts";
import { serveIdKey } from "../src/domain/serve/managed_serve.ts";
import {
  getSwampLogger,
  initializeLogging,
} from "../src/infrastructure/logging/logger.ts";
import { HostedWorkspaceFileRepository } from "../src/infrastructure/persistence/hosted_workspace_file_repository.ts";
import { LocalServeMarkFileRepository } from "../src/infrastructure/persistence/local_serve_mark_file.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { FileServerCredentialRepository } from "../src/infrastructure/persistence/server_credential_repository.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { HostConfig } from "../src/serve/host/host_config.ts";
import { runLocalDown } from "../src/serve/host/local_down_runner.ts";
import type { RootTokens } from "../src/serve/host/local_sign_in.ts";
import {
  type LocalUpDeps,
  type LocalUpEvent,
  runLocalUp,
} from "../src/serve/host/local_up_runner.ts";
import { ROOT_WORKSPACE_NAME } from "../src/serve/host/root_workspace.ts";
import {
  type ServeHost,
  startServeHost,
} from "../src/serve/host/serve_host.ts";
import type {
  ServeChild,
  ServeChildExit,
  ServeChildSpec,
} from "../src/serve/host/serve_process.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
} from "../src/serve/host/workspace_registration.ts";

await initializeLogging({});

const ADDRESS = "http://127.0.0.1:8080";
const logger = getSwampLogger(["test", "serve", "local"]);
const SERVE_YAML = "# mine\nauth:\n  mode: token\n  admins: [user:tester]\n";
const DAY = 24 * 60 * 60 * 1000;

/** a serve stand-in that is ready at once and stops when told */
function standIn(spec: ServeChildSpec): ServeChild {
  const exit = Promise.withResolvers<ServeChildExit>();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response(serveIdKey(spec.id)),
  );
  const stop = () => {
    const done = () => exit.resolve({ code: 0, stderrTail: [] });
    server.shutdown().then(done, done);
  };
  return {
    spec,
    listening: Promise.resolve({ port: server.addr.port, authMode: "token" }),
    ready: Promise.resolve(),
    exited: exit.promise,
    terminate: stop,
    kill: stop,
    reload() {},
    release: () => exit.promise.then(() => {}),
  } as ServeChild;
}

/** the real files, registry, host and lookup; only swamp's child processes and HTTP are played */
class World implements AsyncDisposable {
  readonly stateDir: string;
  readonly configDir: string;
  readonly dataDir: string;
  host: ServeHost | undefined;

  private constructor(readonly dir: string) {
    this.configDir = join(dir, "config");
    this.dataDir = join(dir, "data");
    this.stateDir = join(this.dataDir, "host");
  }

  static async open(): Promise<World> {
    const world = new World(
      await Deno.realPath(
        await Deno.makeTempDir({ prefix: "swamp-local-serve-" }),
      ),
    );
    await Deno.mkdir(world.configDir);
    await Deno.mkdir(world.stateDir, { recursive: true });
    return world;
  }

  in<T>(fn: () => Promise<T>): Promise<T> {
    return withMockedEnv({
      SWAMP_HOME: this.dataDir,
      SWAMP_CONFIG_DIR: this.configDir,
      SWAMP_DATASTORE: undefined,
    }, fn);
  }

  async repo(name: string): Promise<string> {
    const folder = join(this.dir, "projects", name);
    await Deno.mkdir(join(folder, ".swamp"), { recursive: true });
    await Deno.writeTextFile(join(folder, ".swamp.yaml"), "repoId: r\n");
    await Deno.writeTextFile(join(folder, ".swamp", "serve.yaml"), SERVE_YAML);
    return folder;
  }

  async register(name: string, folder: string): Promise<void> {
    await new WorkspaceRegistryFileRepository(this.configDir).update(
      (registry) =>
        registry.register({
          name,
          path: folder,
          origin: "imported",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
    );
  }

  async startHost(): Promise<ServeHost> {
    const dirs = { dataDir: this.dataDir, configDir: this.configDir };
    this.host = await startServeHost({
      config: HostConfig.fromValue(
        { address: ADDRESS, listen: { port: 0 } },
        { source: "the test's host settings", stateDir: this.stateDir },
      ),
      processPort: { spawn: standIn },
      childEnv: { PATH: "/usr/bin" },
      workspaceStore: hostWorkspaceStore(dirs),
      configuredParent: hostConfiguredParent(this.configDir),
      rescanMs: 50,
    });
    return this.host;
  }

  async stopHost(): Promise<void> {
    await this.host?.shutdown();
    this.host = undefined;
  }

  /** as the host's own resume and suspend requests save it */
  async want(name: string, folder: string, on: boolean): Promise<void> {
    const files = new HostedWorkspaceFileRepository(this.stateDir);
    const active = HostedWorkspace.active(name).withFolder(folder);
    await files.save(on ? active : active.suspend(new Date()));
  }

  up(repoDir: string): Promise<LocalUpEvent[]> {
    return this.in(async () => {
      const real = createLocalUpDeps({
        repoDir,
        problems: () => Promise.resolve([]),
        undo: () => Promise.reject(new Error("no start fails here")),
        swampHome: this.dataDir,
        configDir: this.configDir,
        noService: true,
        telemetryOff: true,
        signal: new AbortController().signal,
        logger,
      });
      const signIn = () =>
        Promise.resolve(
          { kind: "current", createdAt: "", expiresAt: "2099-01-01" } as const,
        );
      const deps: LocalUpDeps = {
        ...real,
        repo: async () => ({
          folder: await Deno.realPath(repoDir),
          registeredName:
            (await new WorkspaceRegistryFileRepository(this.configDir).load())
              ?.getByPath(repoDir)?.name ?? null,
          serverAddress: null,
          datastore: null,
          lifecycles: ["order"],
        }),
        username: () => Promise.resolve("tester"),
        prepareRoot: signIn,
        renewSignIn: signIn,
        findHost: async function* () {
          yield* [];
          return ADDRESS;
        },
        rootAnswers: () => Promise.resolve(true),
        resume: (_address, name) => this.want(name, repoDir, true),
        checkHealth: () => Promise.resolve(),
      };
      return await Array.fromAsync(runLocalUp(deps));
    });
  }

  down(repoDir: string) {
    return this.in(() =>
      Array.fromAsync(runLocalDown({
        ...createLocalDownDeps(repoDir),
        running: () => Promise.resolve(false),
        runs: () => Promise.resolve([]),
        outcomes: () => Promise.resolve(new Map()),
        interrupted: () => Promise.resolve([]),
        suspend: (_address, name) => this.want(name, repoDir, false),
      }, { force: false }))
    );
  }

  route(repoDir: string, rule: "serve" | "refuse" = "serve") {
    return this.in(() =>
      localServeAddress(repoDir, rule, createLocalServeRoutingDeps())
    );
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stopHost();
    await Deno.remove(this.dir, { recursive: true });
  }
}

Deno.test("local serve: up routes the repo's commands to its workspace, down ends that, and neither touches what the user set", async () => {
  await using world = await World.open();
  const folder = await world.repo("shop");
  await world.register("my-own-name", folder);
  await world.startHost();
  assertEquals(await world.route(folder), undefined);

  const last = (await world.up(folder)).at(-1);
  assert(last?.kind === "up");
  assertEquals([last.name, last.alreadyRunning], ["my-own-name", false]);
  assertEquals(await world.route(folder), `${ADDRESS}/w/my-own-name`);
  await assertRejects(
    () => world.route(folder, "refuse"),
    Error,
    "swamp serve local down",
  );
  const again = (await world.up(folder)).at(-1);
  assert(again?.kind === "up" && again.alreadyRunning);

  assertEquals((await world.down(folder)).at(-1)?.kind, "down");
  assertEquals(await world.route(folder), undefined);
  assertEquals(await world.route(folder, "refuse"), undefined);
  assertEquals(
    await Deno.readTextFile(join(folder, ".swamp", "serve.yaml")),
    SERVE_YAML,
  );
});

Deno.test("local serve: only the repo up served is routed, not a resumed workspace nor a copy of the repo", async () => {
  await using world = await World.open();
  const [served, resumed, copy] = await Promise.all(
    ["served", "resumed", "copy"].map((name) => world.repo(name)),
  );
  await world.startHost();
  await world.up(served);
  await world.register("resumed", resumed);
  await world.want("resumed", resumed, true);
  // a copy that is even registered, wanted and marked, but with the first repo's mark
  await world.register("copy", copy);
  await world.want("copy", copy, true);
  await new LocalServeMarkFileRepository(world.stateDir).save({
    name: "copy",
    folder: served,
    installedService: false,
  });
  assertEquals(await world.route(served), `${ADDRESS}/w/served`);
  assertEquals(await world.route(resumed), undefined);
  assertEquals(await world.route(copy), undefined);
});

Deno.test("local serve: with its host gone a command is refused, never run beside the data, until the host is back or down is run", async () => {
  await using world = await World.open();
  const folder = await world.repo("shop");
  await world.startHost();
  await world.up(folder);
  await world.stopHost();
  await assertRejects(
    () => world.route(folder),
    Error,
    "its serve host is not running",
  );
  await world.startHost();
  assertEquals(await world.route(folder), `${ADDRESS}/w/shop`);

  await world.stopHost();
  assertEquals((await world.down(folder)).at(-1)?.kind, "down");
  assertEquals(await world.route(folder), undefined);
  const wanted = await new HostedWorkspaceFileRepository(world.stateDir)
    .findByName("shop");
  assert(wanted.kind === "found");
  assertEquals(wanted.workspace.wanted, "suspended");
});

Deno.test("local serve: every address the user names comes before the local serve, which is never an upstream", async () => {
  const local = `${ADDRESS}/w/shop`;
  const unset = {
    SWAMP_SERVE_URL: undefined,
    SWAMP_SERVER_URL: undefined,
    SWAMP_PROFILE: undefined,
  };
  try {
    setLocalServeAddress(local);
    await withMockedEnv(unset, () => {
      assertEquals(implicitServeUrl(), local);
      assertEquals(upstreamServeUrl(), undefined);
      assertEquals(resolveServeUrl("http://flag"), "http://flag");
      setMarkerServerAddress("http://marker");
      assertEquals(implicitServeUrl(), "http://marker");
      return Promise.resolve();
    });
    for (const name of ["SWAMP_SERVE_URL", "SWAMP_SERVER_URL"]) {
      await withMockedEnv({ ...unset, [name]: "http://env" }, () => {
        assertEquals(implicitServeUrl(), "http://env");
        return Promise.resolve();
      });
    }
  } finally {
    setLocalServeAddress(undefined);
    resetMarkerServerAddress();
  }
});

/** the root's token records; through the running root only a live token is answered */
class Root {
  readonly tokens = new Map<
    string,
    { principalId: string; createdAt: string; expiresAt: string; state: string }
  >();
  mints = 0;
  constructor(readonly lifetimeMs = 30 * DAY) {}

  commands(accepts: () => Promise<boolean>): RootTokens {
    const check = async () => {
      if (!await accepts()) throw new Error("unauthorized");
    };
    return {
      list: async () => {
        await check();
        return [...this.tokens].map(([name, token]) => ({ name, ...token }));
      },
      mint: async (name, principalId) => {
        await check();
        this.mints++;
        const now = Date.now();
        this.tokens.set(name, {
          principalId,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + this.lifetimeMs).toISOString(),
          state: "active",
        });
      },
      reveal: async (name) => {
        await check();
        return `${name}.secret`;
      },
      revoke: async (name) => {
        await check();
        const token = this.tokens.get(name);
        if (token) this.tokens.set(name, { ...token, state: "revoked" });
      },
    };
  }

  live(): string[] {
    return [...this.tokens].filter(([, t]) =>
      t.state === "active" && Date.parse(t.expiresAt) > Date.now()
    ).map(([name]) => name);
  }
}

function rootSignIn(world: World, root: Root) {
  const credentials = new FileServerCredentialRepository({ fileOnly: true });
  const signedIn = async () => {
    const token = (await credentials.get(ADDRESS))?.token;
    return root.live().some((name) => token === `${name}.secret`);
  };
  const options = {
    stateDir: world.stateDir,
    rootFolder: join(world.dir, "projects", "root"),
    address: ADDRESS,
    childEnv: {},
    cwd: world.dir,
    logger,
    tokens: (target: { kind: "folder" | "server" }) =>
      root.commands(
        target.kind === "server" ? signedIn : () => Promise.resolve(true),
      ),
  };
  return { options, signedIn };
}

Deno.test("local serve: sign-ins at the same time leave one token, stored and accepted", async () => {
  await using world = await World.open();
  await world.repo("root");
  const root = new Root();
  await world.in(async () => {
    const { options, signedIn } = rootSignIn(world, root);
    await Promise.all(
      Array.from({ length: 4 }, () =>
        ensureRootSignIn("tester", {
          ...options,
          target: { kind: "folder", folder: options.rootFolder },
        })),
    );
    assertEquals([root.mints, root.live().length], [1, 1]);
    assert(await signedIn());
  });
});

Deno.test("local serve: a host off past the sign-in's end makes a new one at its start, and only for a root up made", async () => {
  await using world = await World.open();
  await world.repo("root");
  const root = new Root(1);
  await world.in(async () => {
    const { options, signedIn } = rootSignIn(world, root);
    const host = hostSignIns({
      ...options,
      config: { stateDir: world.stateDir, address: ADDRESS },
    });
    await host.repair(options.rootFolder);
    assertEquals(root.mints, 0);

    const target = { kind: "folder", folder: options.rootFolder } as const;
    await ensureRootSignIn("tester", { ...options, target });
    while (root.live().length > 0) await Promise.resolve();
    assertEquals(await signedIn(), false);
    const longer = new Root();
    for (const [name, token] of root.tokens) longer.tokens.set(name, token);
    const restarted = rootSignIn(world, longer);
    await hostSignIns({
      ...restarted.options,
      config: { stateDir: world.stateDir, address: ADDRESS },
    }).repair(options.rootFolder);
    assertEquals(longer.mints, 1);
    assert(await restarted.signedIn());
    const mark = await new LocalServeMarkFileRepository(world.stateDir).find(
      ROOT_WORKSPACE_NAME,
    );
    assert(mark.kind === "found");
    assertEquals(
      mark.mark.signIn?.expiresAt,
      longer.tokens.get(longer.live()[0])?.expiresAt,
    );
  });
});

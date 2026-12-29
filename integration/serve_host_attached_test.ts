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
import { parse as parseYaml } from "@std/yaml";
import { waitFor } from "@swamp-club/swamp-testing";
import { UserError } from "../src/domain/errors.ts";
import { serveIdKey } from "../src/domain/serve/managed_serve.ts";
import {
  tryWorkspaceOwnerLock,
  type WorkspaceOwnerLock,
} from "../src/infrastructure/persistence/workspace_owner_lock.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import type { SecurityCheckResult } from "../src/infrastructure/security/file_security_check.ts";
import { attachedEnvFile } from "../src/serve/host/attached_env_file.ts";
import { HostConfig } from "../src/serve/host/host_config.ts";
import {
  type ServeHost,
  startServeHost,
} from "../src/serve/host/serve_host.ts";
import type {
  ServeChild,
  ServeChildExit,
  ServeChildSpec,
  ServeProcessPort,
} from "../src/serve/host/serve_process.ts";
import type { ListenedServe } from "../src/serve/listening_line.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
} from "../src/serve/host/workspace_registration.ts";
import { startProcessHost } from "./process_host.ts";

/** a child that is ready at once and exits when asked, unless told to drain slowly */
class Child implements ServeChild {
  readonly #exit = Promise.withResolvers<ServeChildExit>();
  readonly listening: Promise<ListenedServe> = Promise.resolve({
    port: 40_000,
    authMode: "token",
  });
  readonly ready = Promise.resolve();
  readonly exited = this.#exit.promise;
  draining = false;
  terminated = false;
  constructor(readonly spec: ServeChildSpec) {}
  terminate() {
    this.terminated = true;
    if (!this.draining) this.exit();
  }
  exit() {
    this.#exit.resolve({ code: 0, stderrTail: [] });
  }
  reload() {}
  kill() {
    this.exit();
  }
  release(): Promise<void> {
    return Promise.resolve();
  }
}

class Port implements ServeProcessPort {
  readonly children: Child[] = [];
  drainSlowly = false;
  spawn(spec: ServeChildSpec): ServeChild {
    const child = new Child(spec);
    child.draining = this.drainSlowly;
    this.children.push(child);
    return child;
  }
  of(name: string): Child[] {
    return this.children.filter((c) =>
      serveIdKey(c.spec.id) === `workspace:${name}`
    );
  }
}

type OwnerRequest =
  | { readonly lock: string }
  | { readonly release: string };
type OwnerMessage = { readonly locked: string } | { readonly released: string };

/** a terminal that owns attached workspaces, as another process: it holds each owner lock until told to let go */
function owner(stateDir: string) {
  const messages: OwnerMessage[] = [];
  const handle = startProcessHost<OwnerRequest, OwnerMessage>(
    "workspace-owner",
    (post, stopped) => {
      const held = new Map<string, WorkspaceOwnerLock>();
      // an owner retries while the host holds the lock for a moment
      const take = async (name: string) => {
        while (!stopped.aborted) {
          const lock = await tryWorkspaceOwnerLock(stateDir, name);
          if (lock !== null) return lock;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("the owner stopped before it took the lock");
      };
      return (request) => {
        if ("lock" in request) {
          take(request.lock).then((lock) => {
            held.set(request.lock, lock);
            post({ locked: request.lock });
          }, () => {});
        } else {
          held.get(request.release)?.release();
          held.delete(request.release);
          post({ released: request.release });
        }
      };
    },
    (message) => messages.push(message),
  );
  const seen = (message: OwnerMessage) =>
    messages.some((m) => JSON.stringify(m) === JSON.stringify(message));
  const held = new Set<string>();
  return {
    async lock(name: string) {
      messages.length = 0;
      handle.postMessage({ lock: name });
      await waitFor(
        () => seen({ locked: name }),
        `the owner's lock of ${name}`,
      );
      held.add(name);
    },
    async release(name: string) {
      messages.length = 0;
      handle.postMessage({ release: name });
      await waitFor(() => seen({ released: name }), `the release of ${name}`);
      held.delete(name);
    },
    async [Symbol.asyncDispose]() {
      for (const name of [...held]) await this.release(name);
      handle.terminate();
    },
  };
}

interface Fixture {
  readonly dir: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly pinned: { swampHome: string; configDir: string; cwd: string };
  /** registers it in the registry */
  repo(name: string): Promise<string>;
  attach(name: string, folder: string, changedAt: string): Promise<void>;
  writeEnv(name: string, env: Record<string, string>): Promise<void>;
  start(options?: {
    root?: string;
    port?: Port;
    listenPort?: number;
    checkPrivate?: (path: string) => Promise<SecurityCheckResult>;
  }): Promise<{ host: ServeHost; port: Port }>;
  status(name: string): Promise<{ state: string; reason: string | null }>;
}

async function fixture(): Promise<Fixture & AsyncDisposable> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-attached-" }),
  );
  const configDir = join(dir, "config");
  const dataDir = join(dir, "data");
  const stateDir = join(dataDir, "host");
  await Deno.mkdir(configDir);
  await Deno.mkdir(stateDir, { recursive: true });
  const registry = new WorkspaceRegistryFileRepository(configDir);
  const hosts: ServeHost[] = [];
  const pinned = { swampHome: dataDir, configDir, cwd: dir };
  return {
    dir,
    configDir,
    dataDir,
    stateDir,
    pinned,
    async repo(name) {
      const folder = join(dir, "projects", name);
      await Deno.mkdir(join(folder, ".swamp"), { recursive: true });
      await Deno.writeTextFile(join(folder, ".swamp.yaml"), "repoId: r\n");
      await registry.update((r) => {
        r.register({
          name,
          path: folder,
          createdAt: "2026-12-01T10:00:00.000Z",
        });
      });
      return folder;
    },
    async attach(name, folder, changedAt) {
      await Deno.writeTextFile(
        join(stateDir, `${name}.wanted.yaml`),
        `wanted: active\nfolder: ${folder}\nstart: attached\nchangedAt: ${changedAt}\n`,
      );
    },
    async writeEnv(name, env) {
      const path = attachedEnvFile(stateDir, name);
      await Deno.writeTextFile(path, JSON.stringify(env), { mode: 0o600 });
    },
    async start(options = {}) {
      const port = options.port ?? new Port();
      const host = await startServeHost({
        config: HostConfig.fromValue(
          {
            address: "http://127.0.0.1:8080",
            listen: { port: options.listenPort ?? 0 },
            ...(options.root === undefined ? {} : { root: options.root }),
          },
          { source: "the test's host settings", stateDir },
        ),
        processPort: port,
        childEnv: { PATH: "/usr/bin", HOST_ONLY: "host" },
        workspaceStore: hostWorkspaceStore({ dataDir, configDir }),
        configuredParent: hostConfiguredParent(configDir),
        rescanMs: 50,
        pinnedDirs: pinned,
        checkEnvFilePrivate: options.checkPrivate ??
          (() => Promise.resolve({ ok: true } as const)),
      });
      hosts.push(host);
      return { host, port };
    },
    async status(name) {
      const text = await Deno.readTextFile(
        join(stateDir, `${name}.status.yaml`),
      ).catch(() => "state: none\nreason: null\n");
      return parseYaml(text) as { state: string; reason: string | null };
    },
    async [Symbol.asyncDispose]() {
      for (const host of hosts) await host.shutdown();
      if (Deno.build.os === "windows") {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(dir, { recursive: true });
      }
    },
  };
}

async function exists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, () => false);
}

/** an environment file with no owner and no workspace, gone once a rescan that began after it was written has run */
async function rescanned(f: Fixture): Promise<void> {
  const sentinel = `sentinel-${crypto.randomUUID().slice(0, 8)}`;
  await f.writeEnv(sentinel, {});
  await waitFor(
    async () => !(await exists(attachedEnvFile(f.stateDir, sentinel))),
    "a rescan after the write",
  );
}

Deno.test("attached workspace: it runs with its owner's environment through hostChildEnv under serve.env, and releasing the owner lock stops it and removes the file", async () => {
  await using f = await fixture();
  await using terminal = owner(f.stateDir);
  const folder = await f.repo("edge");
  await Deno.writeTextFile(join(folder, ".swamp", "serve.env"), "TEAM=repo\n");
  await terminal.lock("edge");
  await f.writeEnv("edge", {
    PATH: "/opt/bin",
    AWS_PROFILE: "ops",
    TEAM: "shell",
    SWAMP_REPO_DIR: "/elsewhere",
    SWAMP_DATASTORE: "s3:other",
    SWAMP_HOME: "/not/pinned",
    SWAMP_CONFIG_DIR: "/not/pinned/config",
    SWAMP_SERVE_CERT_FILE: "/tls/cert.pem",
  });
  await f.attach("edge", folder, "2026-12-01T00:00:00Z");
  const { port } = await f.start();
  await waitFor(() => port.of("edge").length === 1, "edge started");
  const env = port.of("edge")[0].spec.env;
  assertEquals(env.PATH, "/opt/bin");
  assertEquals(env.AWS_PROFILE, "ops");
  assertEquals(env.TEAM, "repo");
  assertEquals(env.SWAMP_HOME, f.pinned.swampHome);
  assertEquals(env.SWAMP_CONFIG_DIR, f.pinned.configDir);
  assertEquals(env.SWAMP_SERVE_CERT_FILE, "");
  assertEquals("SWAMP_REPO_DIR" in env, false);
  assertEquals("SWAMP_DATASTORE" in env, false);
  assertEquals("HOST_ONLY" in env, false, "the host's own environment is not");

  await terminal.release("edge");
  await waitFor(async () => {
    const status = await f.status("edge");
    return status.state === "stopped" && status.reason === "no owner";
  }, "stopped for want of an owner");
  assert(port.of("edge")[0].terminated);
  await waitFor(
    async () => !(await exists(attachedEnvFile(f.stateDir, "edge"))),
    "its environment file removed",
  );
  await rescanned(f);
  assertEquals(port.of("edge").length, 1, "kept stopped");
});

Deno.test("attached workspace: a later owner's record keeps it running, and an owner attaching while the old serve drains keeps its file and is started once it has", async () => {
  await using f = await fixture();
  await using terminal = owner(f.stateDir);
  const folder = await f.repo("edge");
  await terminal.lock("edge");
  await f.writeEnv("edge", { TEAM: "first" });
  await f.attach("edge", folder, "2026-12-01T00:00:00Z");
  const port = new Port();
  port.drainSlowly = true;
  await f.start({ port });
  await waitFor(() => port.of("edge").length === 1, "edge started");

  // a later owner, while the lock stays held: its record never stops or restarts the serve
  await f.writeEnv("edge", { TEAM: "second" });
  await f.attach("edge", folder, "2026-12-02T00:00:00Z");
  await rescanned(f);
  assertEquals(port.of("edge").length, 1);
  assertEquals(port.of("edge")[0].terminated, false);

  await terminal.release("edge");
  await waitFor(
    () => port.of("edge")[0].terminated,
    "the old serve told to stop",
  );
  await waitFor(
    async () => !(await exists(attachedEnvFile(f.stateDir, "edge"))),
    "the lost owner's file removed",
  );

  await terminal.lock("edge");
  await f.writeEnv("edge", { TEAM: "third" });
  await f.attach("edge", folder, "2026-12-03T00:00:00Z");
  await rescanned(f);
  assert(await exists(attachedEnvFile(f.stateDir, "edge")), "kept");
  assertEquals(port.of("edge").length, 1, "not before the old serve drains");

  port.drainSlowly = false;
  port.of("edge")[0].exit();
  await waitFor(() => port.of("edge").length === 2, "started again");
  assertEquals(port.of("edge")[1].spec.env.TEAM, "third");
  assert(await exists(attachedEnvFile(f.stateDir, "edge")));
});

Deno.test("attached workspace: a rescan between the owner's environment-file write and its wanted-file write keeps the file, on a first attach and over a workspace resumed without an owner", async () => {
  await using f = await fixture();
  await using terminal = owner(f.stateDir);
  const fresh = await f.repo("fresh");
  const resumed = await f.repo("resumed");
  await Deno.writeTextFile(
    join(f.stateDir, "resumed.wanted.yaml"),
    `wanted: active\nfolder: ${resumed}\n`,
  );
  const { port } = await f.start();
  await waitFor(() => port.of("resumed").length === 1, "resumed started");

  await terminal.lock("fresh");
  await terminal.lock("resumed");
  await f.writeEnv("fresh", { TEAM: "fresh" });
  await f.writeEnv("resumed", { TEAM: "resumed" });
  await rescanned(f);
  assert(await exists(attachedEnvFile(f.stateDir, "fresh")));
  assert(await exists(attachedEnvFile(f.stateDir, "resumed")));
  assertEquals(port.of("resumed")[0].terminated, false);

  await f.attach("fresh", fresh, "2026-12-01T00:00:00Z");
  await waitFor(() => port.of("fresh").length === 1, "fresh started");
  assertEquals(port.of("fresh")[0].spec.env.TEAM, "fresh");
});

Deno.test("attached workspace: a link, an oversize file and one others can read are refused, with the cause in its status and never a value", async () => {
  await using f = await fixture();
  await using terminal = owner(f.stateDir);
  const names = [
    "big",
    "readable",
    ...(Deno.build.os === "windows" ? [] : ["linked"]),
  ];
  for (const name of names) {
    await f.attach(name, await f.repo(name), "2026-12-01T00:00:00Z");
    await terminal.lock(name);
  }
  await f.writeEnv("big", { V: "x".repeat(256 * 1024) });
  await f.writeEnv("readable", { TOKEN: "readable-secret" });
  if (names.includes("linked")) {
    const elsewhere = join(f.dir, "elsewhere.json");
    await Deno.writeTextFile(elsewhere, '{"TOKEN":"linked-secret"}');
    await Deno.symlink(elsewhere, attachedEnvFile(f.stateDir, "linked"), {
      type: "file",
    });
  }
  const { port } = await f.start({
    checkPrivate: (path) =>
      Promise.resolve(
        path.endsWith("readable.env.json")
          ? { ok: false, reason: `'${path}' has insecure permissions (0o644).` }
          : { ok: true },
      ),
  });
  const expected: Record<string, string> = {
    big: "larger than 262144 bytes",
    readable: "insecure permissions",
    linked: "symbolic link",
  };
  for (const name of names) {
    await waitFor(
      async () =>
        (await f.status(name)).reason?.includes(expected[name]) === true,
      `${name} refused`,
    );
    const reason = (await f.status(name)).reason ?? "";
    assert(reason.includes(attachedEnvFile(f.stateDir, name)), reason);
    assertEquals(reason.includes("secret"), false, reason);
    assertEquals(port.of(name).length, 0);
  }
});

Deno.test("attached workspace: a restarted host runs an owned workspace again and keeps stopped one whose lock it can take, removing its file", async () => {
  await using f = await fixture();
  await using terminal = owner(f.stateDir);
  const kept = await f.repo("kept");
  const gone = await f.repo("gone");
  await terminal.lock("kept");
  await f.writeEnv("kept", { TEAM: "kept" });
  await f.attach("kept", kept, "2026-12-01T00:00:00Z");
  await f.writeEnv("gone", { TEAM: "gone" });
  await f.attach("gone", gone, "2026-12-01T00:00:00Z");

  const first = await f.start();
  await waitFor(() => first.port.of("kept").length === 1, "kept started");
  assertEquals(first.port.of("gone").length, 0);
  assertEquals(await exists(attachedEnvFile(f.stateDir, "gone")), false);
  await waitFor(
    async () => (await f.status("gone")).reason === "no owner",
    "gone held for want of an owner",
  );
  await first.host.shutdown();

  const second = await f.start();
  await waitFor(() => second.port.of("kept").length === 1, "kept again");
  await rescanned(f);
  assertEquals(second.port.of("gone").length, 0);
  await waitFor(
    async () => (await f.status("gone")).reason === "no owner",
    "gone still held after the restart",
  );
});

Deno.test("attached workspace: a start that cannot listen releases the owner locks it took", async () => {
  await using f = await fixture();
  const folder = await f.repo("edge");
  await f.writeEnv("edge", { TEAM: "edge" });
  await f.attach("edge", folder, "2026-12-01T00:00:00Z");
  using taken = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  await assertRejects(
    () => f.start({ listenPort: (taken.addr as Deno.NetAddr).port }),
    UserError,
  );
  const lock = await tryWorkspaceOwnerLock(f.stateDir, "edge");
  assert(lock !== null, "released");
  lock.release();
  assert(await exists(attachedEnvFile(f.stateDir, "edge")), "never acted on");
});

Deno.test("attached workspace: on a host that sets root: an attached record is held, and its environment file goes once its terminal is gone, not before", async () => {
  await using f = await fixture();
  const folder = await f.repo("edge");
  await f.writeEnv("edge", { TEAM: "edge" });
  await f.writeEnv("gone", { TOKEN: "secret" });
  await f.attach("edge", folder, "2026-12-01T00:00:00Z");
  await using terminal = owner(f.stateDir);
  await terminal.lock("edge");
  const root = join(f.dir, "root-repo");
  await Deno.mkdir(root);
  await Deno.writeTextFile(join(root, ".swamp.yaml"), "repoId: root\n");
  const { port } = await f.start({ root });
  await waitFor(
    async () =>
      (await f.status("edge")).reason?.includes("start: attached") === true,
    "held",
  );
  assertEquals(await exists(attachedEnvFile(f.stateDir, "gone")), false);
  assert(await exists(attachedEnvFile(f.stateDir, "edge")));
  await terminal.release("edge");
  await waitFor(
    async () => !(await exists(attachedEnvFile(f.stateDir, "edge"))),
    "the environment file to go with its terminal",
  );
  assertEquals(port.of("edge").length, 0);
});

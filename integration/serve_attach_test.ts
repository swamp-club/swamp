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
import { waitFor } from "@swamp-club/swamp-testing";
import { UserError } from "../src/domain/errors.ts";
import type { HostRecordView } from "../src/domain/serve/attached_start.ts";
import { serveIdKey } from "../src/domain/serve/managed_serve.ts";
import {
  getSwampLogger,
  initializeLogging,
} from "../src/infrastructure/logging/logger.ts";
import { HostedWorkspaceFileRepository } from "../src/infrastructure/persistence/hosted_workspace_file_repository.ts";
import { readHostedWorkspaceStatus } from "../src/infrastructure/persistence/hosted_workspace_status_file.ts";
import { HostedWorkspace } from "../src/domain/serve/hosted_workspace.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  takeWorkspaceOwnerLock,
  tryWorkspaceOwnerLock,
} from "../src/infrastructure/persistence/workspace_owner_lock.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import {
  readHostRecord,
  writeHostRecord,
} from "../src/infrastructure/persistence/host_record_file.ts";
import { HostRecord } from "../src/domain/serve/host_record.ts";
import { createAttachDeps } from "../src/cli/commands/serve_attach.ts";
import { attachedEnvFile } from "../src/serve/host/attached_env_file.ts";
import {
  type AttachedStartDeps,
  type AttachedStartEvent,
  runAttachedStart,
} from "../src/serve/host/attached_start_runner.ts";
import { HostConfig } from "../src/serve/host/host_config.ts";
import {
  type ServeHost,
  type ServeHostOptions,
  startServeHost,
} from "../src/serve/host/serve_host.ts";
import {
  type LaunchedHost,
  readLogTail,
  startDetachedHost,
} from "../src/serve/host/detached_host_launcher.ts";
import {
  hostLaunchEnvFile,
  hostLogFile,
} from "../src/serve/host/host_layout.ts";
import { serveUntilStopped } from "../src/cli/commands/serve_host.ts";
import { readHostLaunchEnv } from "../src/serve/host/host_launch_env_file.ts";
import { readHostStatusRecord } from "../src/serve/host/host_status.ts";
import { stopHostAndWait } from "../src/serve/host/host_stop.ts";
import { restartDetachedHost } from "../src/serve/host/detached_host_restart.ts";
import { writeHostStopRequest } from "../src/infrastructure/persistence/host_stop_request_file.ts";
import { probeHostProcess } from "../src/infrastructure/persistence/host_record_file.ts";
import { detachedHostEnv } from "../src/serve/host/detached_host_env.ts";
import { hostChildEnv } from "../src/serve/host/child_env.ts";
import { createAuthGateDeps } from "../src/cli/auth_gate.ts";
import { startProcessHost } from "./process_host.ts";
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

await initializeLogging({});

const SETTLE_MS = 30_000;

/** a serve stand-in on a real port, answering with its workspace's name */
class Child implements ServeChild {
  readonly #exit = Promise.withResolvers<ServeChildExit>();
  readonly #server: Deno.HttpServer<Deno.NetAddr>;
  readonly listening: Promise<ListenedServe>;
  readonly ready = Promise.resolve();
  readonly exited = this.#exit.promise;
  terminated = false;
  constructor(readonly spec: ServeChildSpec) {
    const name = serveIdKey(spec.id);
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () => new Response(`served by ${name}`),
    );
    this.listening = Promise.resolve({
      port: this.#server.addr.port,
      authMode: "none",
    });
  }
  terminate() {
    this.terminated = true;
    this.kill();
  }
  kill() {
    this.#server.shutdown().then(
      () => this.#exit.resolve({ code: 0, stderrTail: [] }),
      () => this.#exit.resolve({ code: 0, stderrTail: [] }),
    );
  }
  reload() {}
  release(): Promise<void> {
    return this.#exit.promise.then(() => {});
  }
}

class Port implements ServeProcessPort {
  readonly children: Child[] = [];
  spawn(spec: ServeChildSpec): ServeChild {
    const child = new Child(spec);
    this.children.push(child);
    return child;
  }
  of(name: string): Child[] {
    return this.children.filter((c) =>
      serveIdKey(c.spec.id) === `workspace:${name}`
    );
  }
}

interface Fixture extends AsyncDisposable {
  readonly dir: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  repo(folderName: string): Promise<string>;
  startHost(
    extra?: Partial<ServeHostOptions>,
  ): Promise<{ host: ServeHost; port: Port }>;
  /** a detached start's host, played by a process of its own */
  launchHost(): LaunchedHostProcess;
  /** runs one attached start in this process, as swamp serve would */
  attach(
    repoDir: string,
    over?: (deps: AttachedStartDeps, abort: AbortController) => Partial<
      AttachedStartDeps
    >,
  ): Attach;
}

interface Attach {
  readonly events: AttachedStartEvent[];
  readonly abort: AbortController;
  readonly done: Promise<void>;
  seen(kind: AttachedStartEvent["kind"]): boolean;
}

async function fixture(): Promise<Fixture> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-serve-attach-" }),
  );
  const configDir = join(dir, "config");
  const dataDir = join(dir, "data");
  const stateDir = join(dataDir, "host");
  await Deno.mkdir(configDir);
  await Deno.mkdir(stateDir, { recursive: true });
  const hosts: ServeHost[] = [];
  const launched: LaunchedHostProcess[] = [];
  const attaches: Attach[] = [];
  const env = { SWAMP_HOME: dataDir, SWAMP_CONFIG_DIR: configDir };
  return {
    dir,
    configDir,
    dataDir,
    stateDir,
    async repo(folderName) {
      const folder = join(dir, "projects", folderName);
      await Deno.mkdir(join(folder, ".swamp"), { recursive: true });
      await Deno.writeTextFile(join(folder, ".swamp.yaml"), "repoId: r\n");
      return folder;
    },
    async startHost(extra = {}) {
      const port = new Port();
      const host = await startServeHost({
        config: HostConfig.fromValue(
          { address: "http://127.0.0.1:8080", listen: { port: 0 } },
          { source: "the test's host settings", stateDir },
        ),
        processPort: port,
        childEnv: { PATH: "/usr/bin" },
        workspaceStore: hostWorkspaceStore({ dataDir, configDir }),
        configuredParent: hostConfiguredParent(configDir),
        rescanMs: 50,
        pinnedDirs: { swampHome: dataDir, configDir, cwd: dir },
        checkEnvFilePrivate: () => Promise.resolve({ ok: true } as const),
        ...extra,
      });
      hosts.push(host);
      return { host, port };
    },
    launchHost() {
      const process = launchHostProcess({
        config: HostConfig.fromValue(
          { address: "http://127.0.0.1:8080", listen: { port: 0 } },
          { source: "the test's host settings", stateDir },
        ),
        processPort: new Port(),
        childEnv: { PATH: "/usr/bin" },
        workspaceStore: hostWorkspaceStore({ dataDir, configDir }),
        configuredParent: hostConfiguredParent(configDir),
        rescanMs: 50,
        startedBy: "detached",
        pinnedDirs: { swampHome: dataDir, configDir, cwd: dir },
        checkEnvFilePrivate: () => Promise.resolve({ ok: true } as const),
      });
      launched.push(process);
      return process;
    },
    attach(repoDir, over) {
      const abort = new AbortController();
      const events: AttachedStartEvent[] = [];
      const done = withMockedEnv(env, async () => {
        const base = createAttachDeps({
          stateDir,
          swampHome: dataDir,
          configDir,
          shellEnv: { PATH: "/usr/bin", FROM_SHELL: "yes" },
          cwd: dir,
          signal: abort.signal,
          logger: getSwampLogger(["test", "serve", "attach"]),
        });
        const deps = { ...base, ...over?.(base, abort) };
        for await (const event of runAttachedStart(repoDir, deps)) {
          events.push(event);
        }
      });
      const attach = {
        events,
        abort,
        done,
        seen: (kind: AttachedStartEvent["kind"]) =>
          events.some((e) => e.kind === kind),
      };
      attaches.push(attach);
      return attach;
    },
    async [Symbol.asyncDispose]() {
      for (const attach of attaches) {
        attach.abort.abort();
        // one that does not end is let go by its host's shutdown below
        await settled(attach.done, "an attach to end").catch(() => {});
      }
      for (const host of hosts) {
        await settled(host.shutdown(), "a host to shut down");
      }
      for (const process of launched) await process.stop();
      if (Deno.build.os === "windows") {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      } else {
        await Deno.remove(dir, { recursive: true });
      }
    },
  };
}

interface LaunchedHostProcess extends LaunchedHost {
  readonly exitedWith: () => unknown;
  stop(): Promise<void>;
}

type HostRequest = "stop";
type HostMessage =
  | { readonly kind: "listening" }
  | { readonly kind: "exited"; readonly error: unknown }
  | { readonly kind: "stopped" };

/** runs startServeHost as another swamp process would, as a launcher's relay starts swamp serve host */
function launchHostProcess(options: ServeHostOptions): LaunchedHostProcess {
  let exited = false;
  let error: unknown = undefined;
  let stopped = false;
  const handle = startProcessHost<HostRequest, HostMessage>(
    "detached-host",
    (post) => {
      const starting = startServeHost(options);
      starting.then(
        () => post({ kind: "listening" }),
        (cause) => post({ kind: "exited", error: cause }),
      );
      return () => {
        // a shutdown that fails still ends the wait, so the test reports it rather than timing out
        starting.then(
          (host) => host.shutdown(),
          () => {},
        ).then(
          () => post({ kind: "stopped" }),
          (cause) => {
            post({ kind: "exited", error: cause });
            post({ kind: "stopped" });
          },
        );
      };
    },
    (message) => {
      if (message.kind === "exited") {
        exited = true;
        error = message.error;
      } else if (message.kind === "stopped") {
        exited = true;
        stopped = true;
      }
    },
  );
  return {
    pid: 0,
    exited: () => exited,
    exitedWith: () => error,
    async stop() {
      if (!exited) {
        handle.postMessage("stop");
        await waitFor(() => stopped, "the launched host to stop");
      }
      handle.terminate();
    },
  };
}

/** a wait on a promise that never settles fails the test, not the whole run */
async function settled<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out after ${SETTLE_MS}ms: ${what}`)),
      SETTLE_MS,
    );
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function exists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, () => false);
}

/** an environment file with no owner and no workspace, gone once a rescan that began after it was written has run */
async function rescanned(stateDir: string): Promise<void> {
  const sentinel = `sentinel-${crypto.randomUUID().slice(0, 8)}`;
  const path = attachedEnvFile(stateDir, sentinel);
  await Deno.writeTextFile(path, "{}", { mode: 0o600 });
  await waitFor(async () => !(await exists(path)), "a rescan after the write");
}

async function statusOf(stateDir: string, name: string): Promise<string> {
  const read = await readHostedWorkspaceStatus(stateDir, name);
  return read.kind === "found" ? read.status.state : read.kind;
}

async function wanted(stateDir: string, name: string) {
  const read = await new HostedWorkspaceFileRepository(stateDir).findByName(
    name,
  );
  assert(read.kind === "found");
  return read.workspace;
}

Deno.test("serve attach: an attach registers by the import rule, writes start attached and answers at /w/<name>; Ctrl-C stops it, removes its file and keeps its registration", async () => {
  await using f = await fixture();
  const { host, port } = await f.startHost();
  const folder = await f.repo("Edge DNS");
  const attach = f.attach(folder);
  await waitFor(() => attach.seen("ready"), "the workspace to be ready");
  const ready = attach.events.find((e) => e.kind === "ready");
  assertEquals(ready, {
    kind: "ready",
    name: "edge-dns",
    address: "http://127.0.0.1:8080/w/edge-dns",
  });
  const record = await wanted(f.stateDir, "edge-dns");
  assertEquals(record.start, "attached");
  assertEquals(record.wanted, "active");
  assertEquals(record.folder, folder);
  assert(await exists(attachedEnvFile(f.stateDir, "edge-dns")));
  const response = await fetch(
    `http://127.0.0.1:${host.port}/w/edge-dns/health`,
  );
  assertEquals(await response.text(), "served by workspace:edge-dns");

  attach.abort.abort();
  await settled(attach.done, "the attach to end");
  assertEquals(attach.events.at(-1), {
    kind: "stopped",
    name: "edge-dns",
    why: "stopped",
  });
  assert(port.of("edge-dns").every((c) => c.terminated));
  assertEquals(await exists(attachedEnvFile(f.stateDir, "edge-dns")), false);
  assertEquals((await wanted(f.stateDir, "edge-dns")).wanted, "suspended");
  const registry = new WorkspaceRegistryFileRepository(f.configDir);
  assertEquals((await registry.load())?.get("edge-dns")?.path, folder);
});

Deno.test("serve attach: a host whose record has no attached-start is refused, and nothing is registered", async () => {
  await using f = await fixture();
  await writeHostRecord(
    f.stateDir,
    HostRecord.starting({
      pid: Deno.pid,
      version: "0.0.1",
      capabilities: [],
      address: "http://127.0.0.1:8080",
      startedBy: "foreground",
    }).listening(),
  );
  const folder = await f.repo("old-host");
  const attach = f.attach(folder);
  await assertRejects(
    () => settled(attach.done, "the attach to end"),
    UserError,
    "cannot attach a repo",
  );
  assertEquals(attach.events, []);
});

Deno.test("serve attach: with root: in host.yaml an attach is refused with the way off it, whether that host runs or not, and nothing is registered or started", async () => {
  await using f = await fixture();
  const root = await f.repo("infra");
  const folder = await f.repo("edge-dns");
  await Deno.writeTextFile(
    join(f.configDir, "host.yaml"),
    `address: http://127.0.0.1:8080\nroot: ${JSON.stringify(root)}\n`,
  );
  let launches = 0;
  const refused = async () => {
    const attach = f.attach(folder, () => ({
      startDetachedHost: () => {
        launches++;
        return Promise.reject(new Error("no host is to be started"));
      },
    }));
    const error = await assertRejects(
      () => settled(attach.done, "the attach to end"),
      UserError,
    );
    assertStringIncludes(error.message, `sets root: ${root}`);
    assertStringIncludes(
      error.message,
      `swamp workspace import "${root}" --name infra`,
    );
    assertEquals(attach.events, []);
    assertEquals(await exists(join(f.stateDir, "edge-dns.wanted.yaml")), false);
    const registry = new WorkspaceRegistryFileRepository(f.configDir);
    assertEquals((await registry.load())?.get("edge-dns"), undefined);
  };

  await refused();
  await f.startHost({
    config: HostConfig.fromValue(
      { address: "http://127.0.0.1:8080", listen: { port: 0 }, root },
      { source: "the test's host settings", stateDir: f.stateDir },
    ),
  });
  await refused();
  assertEquals(launches, 0);
  const record = await readHostRecord(f.stateDir);
  assert(record.kind === "found");
  assertEquals(record.record.state, "listening");
});

Deno.test("serve attach: a second attach beside a live owner reports and exits 0, changing nothing", async () => {
  await using f = await fixture();
  const { port } = await f.startHost();
  const folder = await f.repo("edge-dns");
  const first = f.attach(folder);
  await waitFor(() => first.seen("ready"), "the first owner to be ready");
  const before = await wanted(f.stateDir, "edge-dns");
  const second = f.attach(folder, (_deps) => ({
    takeOwnerLock: (name, signal) =>
      takeWorkspaceOwnerLock(f.stateDir, name, { withinMs: 300, signal }),
  }));
  await settled(second.done, "the second attach to end");
  assertEquals(second.events.at(-1), {
    kind: "reported",
    name: "edge-dns",
    address: "http://127.0.0.1:8080/w/edge-dns",
    state: "ready",
    owned: true,
  });
  assert((await wanted(f.stateDir, "edge-dns")).equals(before));
  assertEquals(port.of("edge-dns").length, 1);
  assert(!first.seen("replaced"));
});

Deno.test("serve attach: an attach while the lock is held for a moment, as the host acting on an ownerless workspace holds it, waits and owns the workspace", async () => {
  await using f = await fixture();
  await f.startHost();
  const folder = await f.repo("edge-dns");
  const moment = await tryWorkspaceOwnerLock(f.stateDir, "edge-dns");
  assert(moment !== null);
  const attach = f.attach(folder);
  await waitFor(() => attach.seen("registered"), "the registration");
  moment.release();
  await waitFor(() => attach.seen("ready"), "the workspace to be ready");
  assert(attach.seen("owning"));
});

Deno.test("serve attach: a takeover of a workspace whose owner is gone writes its own file and record, does not restart it, and its Ctrl-C suspends it", async () => {
  await using f = await fixture();
  const { port } = await f.startHost();
  const folder = await f.repo("edge-dns");
  const registry = new WorkspaceRegistryFileRepository(f.configDir);
  await registry.update((r) => {
    r.register({
      name: "edge-dns",
      path: folder,
      createdAt: "2026-12-01T10:00:00.000Z",
    });
  });
  // a terminal that attached and was then killed: its lock goes as the kernel would let it go
  const lostLock = await tryWorkspaceOwnerLock(f.stateDir, "edge-dns");
  assert(lostLock !== null);
  await Deno.writeTextFile(
    attachedEnvFile(f.stateDir, "edge-dns"),
    JSON.stringify({ PATH: "/usr/bin", FROM: "lost" }),
    { mode: 0o600 },
  );
  const repository = new HostedWorkspaceFileRepository(f.stateDir);
  const lostRecord = HostedWorkspace.active("edge-dns").attach(
    folder,
    new Date(Date.now() - 1000),
  );
  await repository.save(lostRecord);
  await waitFor(
    async () => (await statusOf(f.stateDir, "edge-dns")) === "ready",
    "the lost owner's workspace to be ready",
  );
  const takeover = f.attach(folder, () => ({
    // handed over held: a rescan between a release and a take would stop the workspace
    takeOwnerLock: () => Promise.resolve(lostLock),
  }));
  await waitFor(() => takeover.seen("ready"), "the takeover's ready");
  assert(takeover.events.some((e) => e.kind === "owning" && e.takeover));
  const record = await wanted(f.stateDir, "edge-dns");
  assert(record.changedAt !== lostRecord.changedAt);
  assertEquals(record.start, "attached");
  const env = JSON.parse(
    await Deno.readTextFile(attachedEnvFile(f.stateDir, "edge-dns")),
  );
  assertEquals(env.FROM_SHELL, "yes");
  assertEquals(env.FROM, undefined);
  assertEquals(port.of("edge-dns").length, 1);
  assert(!port.of("edge-dns")[0].terminated);
  takeover.abort.abort();
  await settled(takeover.done, "the takeover attach to end");
  assertEquals((await wanted(f.stateDir, "edge-dns")).wanted, "suspended");
  assert(port.of("edge-dns").every((c) => c.terminated));
});

Deno.test("serve attach: a root admin's resume makes the owner exit without writing, and the workspace keeps running", async () => {
  await using f = await fixture();
  const { port } = await f.startHost();
  const folder = await f.repo("edge-dns");
  const attach = f.attach(folder);
  await waitFor(() => attach.seen("ready"), "the workspace to be ready");
  const repository = new HostedWorkspaceFileRepository(f.stateDir);
  const resumed = (await wanted(f.stateDir, "edge-dns")).resume(new Date());
  await repository.save(resumed);
  await settled(attach.done, "the attach to end");
  assertEquals(attach.events.at(-1), {
    kind: "replaced",
    name: "edge-dns",
    wanted: "active",
  });
  assert((await wanted(f.stateDir, "edge-dns")).equals(resumed));
  assertEquals(await exists(attachedEnvFile(f.stateDir, "edge-dns")), false);
  await rescanned(f.stateDir);
  assert(port.of("edge-dns").some((c) => !c.terminated));
});

Deno.test("serve attach: an attach stopped after its environment file but before its record leaves no file", async () => {
  await using f = await fixture();
  await f.startHost();
  const folder = await f.repo("edge-dns");
  const attach = f.attach(folder, (deps, abort) => ({
    writeEnvFile: async (name) => {
      await deps.writeEnvFile(name);
      abort.abort();
    },
    withNameLock: (name, fn) => {
      abort.signal.throwIfAborted();
      return deps.withNameLock(name, fn);
    },
  }));
  await settled(attach.done, "the attach to end");
  assertEquals(await exists(attachedEnvFile(f.stateDir, "edge-dns")), false);
  const read = await new HostedWorkspaceFileRepository(f.stateDir).findByName(
    "edge-dns",
  );
  assertEquals(read.kind, "absent");
});

Deno.test("serve attach: a host stopped while the owner waits after Ctrl-C ends the wait", async () => {
  await using f = await fixture();
  const { host } = await f.startHost();
  const folder = await f.repo("edge-dns");
  const attach = f.attach(folder, (deps) => ({
    // the host stops before it reports the suspend
    readStatus: async (name) => {
      const status = await deps.readStatus(name);
      return status?.wanted === "suspended" ? null : status;
    },
  }));
  await waitFor(() => attach.seen("ready"), "the workspace to be ready");
  attach.abort.abort();
  await waitFor(() => attach.seen("stopping"), "the owner to wait on the stop");
  await host.shutdown();
  await settled(attach.done, "the attach to end");
  assertEquals(attach.events.at(-1), {
    kind: "stopped",
    name: "edge-dns",
    why: "host-gone",
  });
});

/** the real detached start over this fixture's state folder, with each launched host played by its own process */
function detachedStart(
  f: Fixture,
  launch: () => LaunchedHost = () => f.launchHost(),
) {
  return (deps: AttachedStartDeps, abort: AbortController) => ({
    startDetachedHost: () =>
      startDetachedHost({
        version: deps.version,
        readHostRecord: deps.readHostRecord,
        probeHostLock: deps.probeHostLock,
        launch,
        readLogTail: () => readLogTail(hostLogFile(f.stateDir)),
        sleep: deps.sleep,
        now: deps.now,
        signal: abort.signal,
      }),
  });
}

Deno.test("serve attach: with no host running, an attach starts one detached and attaches to it", async () => {
  await using f = await fixture();
  const folder = await f.repo("edge-dns");
  const attach = f.attach(folder, detachedStart(f));
  await waitFor(() => attach.seen("ready"), "the workspace to be ready");
  assertEquals(
    attach.events.slice(0, 2).map((e) => e.kind),
    ["starting-host", "host-started"],
  );
  const record = await readHostRecord(f.stateDir);
  assert(record.kind === "found");
  assertEquals(record.record.fields.startedBy, "detached");
  assertEquals(record.record.state, "listening");
});

Deno.test("serve attach: two attaches starting hosts at once leave one host record, the loser's lock refusal fails neither, and both attach", async () => {
  await using f = await fixture();
  const edge = await f.repo("edge-dns");
  const billing = await f.repo("billing");
  // neither host starts until both attaches have decided to start one
  const both = Promise.withResolvers<void>();
  let asked = 0;
  const launches: LaunchedHostProcess[] = [];
  const starts: Promise<void>[] = [];
  const launch = (): LaunchedHost => {
    asked++;
    if (asked === 2) both.resolve();
    let host: LaunchedHostProcess | null = null;
    starts.push(both.promise.then(() => {
      host = f.launchHost();
      launches.push(host);
    }));
    return { pid: 0, exited: () => host?.exited() ?? false };
  };
  const first = f.attach(edge, detachedStart(f, launch));
  const second = f.attach(billing, detachedStart(f, launch));
  await waitFor(
    () => first.seen("ready") && second.seen("ready"),
    "both workspaces to be ready",
  );
  await Promise.all(starts);
  assertEquals(asked, 2);
  assert(first.seen("starting-host") && second.seen("starting-host"));
  // the losing host retries .host-lock before it gives up
  await waitFor(
    () => launches.some((host) => host.exited()),
    "the losing host to exit",
  );
  const losers = launches.filter((host) => host.exited());
  assertEquals(losers.length, 1);
  const refusal = losers[0].exitedWith();
  assert(refusal instanceof UserError);
  assertEquals(refusal.code, "host_state_locked");
  const record = await readHostRecord(f.stateDir);
  assert(record.kind === "found");
  assertEquals(record.record.state, "listening");
});

Deno.test("serve attach: a launched host that exits before listening fails the attach with the end of logs/host.log, registering nothing", async () => {
  await using f = await fixture();
  const folder = await f.repo("edge-dns");
  const logPath = hostLogFile(f.stateDir);
  await Deno.mkdir(join(f.stateDir, "logs"), { recursive: true });
  await Deno.writeTextFile(
    logPath,
    "Cannot listen on 127.0.0.1:8080: address in use\n",
  );
  const attach = f.attach(
    folder,
    detachedStart(f, () => ({ pid: 0, exited: () => true })),
  );
  const error = await assertRejects(
    () => settled(attach.done, "the attach to end"),
    UserError,
  );
  assert(error.message.includes("exited before it listened"));
  assert(error.message.includes("address in use"));
  assertEquals(attach.events.map((e) => e.kind), ["starting-host"]);
});

Deno.test("serve attach: an attach with --no-telemetry writes the opt-out into the workspace's environment file", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-attach-telemetry-" });
  try {
    for (const telemetryOff of [true, false]) {
      const deps = createAttachDeps({
        stateDir: dir,
        swampHome: dir,
        configDir: dir,
        shellEnv: { PATH: "/usr/bin" },
        cwd: dir,
        telemetryOff,
        signal: new AbortController().signal,
        logger: getSwampLogger(["test", "serve", "attach"]),
      });
      await deps.writeEnvFile("edge-dns");
      const env = JSON.parse(
        await Deno.readTextFile(attachedEnvFile(dir, "edge-dns")),
      );
      assertEquals(env.SWAMP_NO_TELEMETRY, telemetryOff ? "1" : undefined);
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(
      Deno.build.os === "windows" ? () => {} : undefined,
    );
  }
});

/** the credential the account gate would read in a process with exactly this env's key variables */
function gateCredential(env: Record<string, string>) {
  return withMockedEnv(
    {
      SWAMP_API_KEY: env.SWAMP_API_KEY,
      SWAMP_API_KEY_FILE: env.SWAMP_API_KEY_FILE,
      SWAMP_CONFIG_DIR: env.SWAMP_CONFIG_DIR,
    },
    () =>
      createAuthGateDeps({ liveChecks: false, canWrite: false })
        .loadCredential(),
  );
}

Deno.test("serve attach: a missing folder and one that is no swamp repo are refused by name, and no host is started", async () => {
  await using f = await fixture();
  const plain = join(f.dir, "plain");
  await Deno.mkdir(plain);
  let launches = 0;
  for (
    const [folder, message] of [
      [join(f.dir, "missing"), "There's no folder at"],
      [plain, "isn't a swamp folder"],
    ]
  ) {
    const attach = f.attach(folder, () => ({
      startDetachedHost: () => {
        launches++;
        return Promise.reject(new Error("a host was started"));
      },
    }));
    await assertRejects(() => attach.done, UserError, message);
    assertEquals(attach.events, []);
  }
  assertEquals(launches, 0);
});

Deno.test("serve attach: a detached host started from a shell with only a key file signs in with it, and so does host-root, while a bare key never reaches it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-attach-key-" });
  try {
    const owner = join(dir, "owner");
    const swampHome = join(dir, "home");
    // empty, so a host that is not given the key finds no auth.json to fall back on
    const configDir = join(dir, "config");
    await Deno.mkdir(join(owner, "secrets"), { recursive: true });
    await Deno.mkdir(swampHome);
    await Deno.mkdir(configDir);
    await Deno.writeTextFile(join(owner, "secrets", "key"), "swamp_k1\n");
    const dirs = { os: Deno.build.os, swampHome, configDir, cwd: owner };

    const hostEnv = detachedHostEnv(
      { PATH: "/usr/bin", SWAMP_API_KEY_FILE: join("secrets", "key") },
      dirs,
    );
    assertEquals((await gateCredential(hostEnv))?.apiKey, "swamp_k1");
    const rootEnv = hostChildEnv(hostEnv, {
      swampHome,
      configDir,
      cwd: swampHome,
    });
    assertEquals((await gateCredential(rootEnv))?.apiKey, "swamp_k1");

    const bareEnv = detachedHostEnv(
      { PATH: "/usr/bin", SWAMP_API_KEY: "swamp_k2" },
      dirs,
    );
    assertEquals(await gateCredential(bareEnv), null);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(
      Deno.build.os === "windows" ? () => {} : undefined,
    );
  }
});

Deno.test("serve attach: with no host, a bare key and an empty or missing key file are refused before a host is launched", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-attach-key-refused-" });
  try {
    await Deno.writeTextFile(join(dir, "empty-key"), "\n");
    await Deno.writeTextFile(join(dir, ".swamp.yaml"), "repoId: r\n");
    const cases: [Record<string, string>, string][] = [
      [{ SWAMP_API_KEY: "swamp_k" }, "SWAMP_API_KEY_FILE to it"],
      [{ SWAMP_API_KEY_FILE: "empty-key" }, "file is empty"],
      [{ SWAMP_API_KEY_FILE: "missing-key" }, "file not found"],
    ];
    for (const [shellEnv, message] of cases) {
      const stateDir = await Deno.makeTempDir({ dir, prefix: "state-" });
      let launches = 0;
      const deps = {
        ...createAttachDeps({
          stateDir,
          swampHome: dir,
          configDir: dir,
          shellEnv: { PATH: "/usr/bin", ...shellEnv },
          cwd: dir,
          signal: new AbortController().signal,
          logger: getSwampLogger(["test", "serve", "attach"]),
        }),
        startDetachedHost: () => {
          launches++;
          return Promise.resolve({ kind: "listening" as const });
        },
      };
      const events: AttachedStartEvent[] = [];
      const error = await assertRejects(async () => {
        for await (const event of runAttachedStart(dir, deps)) {
          events.push(event);
        }
      }, UserError);
      assert(error.message.includes(message), error.message);
      assertEquals(launches, 0);
      assertEquals(events, []);
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(
      Deno.build.os === "windows" ? () => {} : undefined,
    );
  }
});

const NO_SIGNALS = { onStop: () => () => {}, onReload: () => () => {} };

function stopHost(f: Fixture) {
  const readRecord = () => readHostStatusRecord(f.stateDir, probeHostProcess);
  return (reason: "stop" | "restart", expectPid?: number) =>
    stopHostAndWait(reason, 10_000, {
      readRecord,
      requestStop: (why) => writeHostStopRequest(f.stateDir, why),
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      now: () => Date.now(),
    }, expectPid);
}

const readyCount = (attach: Attach) =>
  attach.events.filter((e) => e.kind === "ready").length;

Deno.test("serve attach: the update target restarts a detached host from its kept environment, and an owner following it keeps its lock and file and runs again on the new host", async () => {
  await using f = await fixture();
  const launchEnv = { PATH: "/opt/tools/bin:/usr/bin", LD_PRELOAD: "/x.so" };
  const first = await f.startHost({ startedBy: "detached", launchEnv });
  const serving = serveUntilStopped(first.host, NO_SIGNALS);
  const folder = await f.repo("edge-dns");
  const owner = f.attach(folder);
  await waitFor(() => readyCount(owner) === 1, "the workspace to be ready");
  const mine = (await wanted(f.stateDir, "edge-dns")).changedAt;

  let second: { host: ServeHost; port: Port } | null = null;
  const startedWith: Record<string, string>[] = [];
  // the in-process host reports this build's version, which is not ordered
  const readHost = async (): Promise<HostRecordView> => {
    const read = await readHostStatusRecord(f.stateDir, probeHostProcess);
    return read.kind === "found"
      ? { ...read, record: { ...read.record, version: OLD_HOST } }
      : read;
  };
  const outcome = await restartDetachedHost({
    os: Deno.build.os,
    version: THIS_SWAMP,
    insideUpdateUnit: () => Promise.resolve(false),
    swampHome: f.dataDir,
    configDir: f.configDir,
    launchEnvPath: hostLaunchEnvFile(f.stateDir),
    readHostRecord: readHost,
    readLaunchEnv: () =>
      readHostLaunchEnv(f.stateDir, {
        checkPrivate: () => Promise.resolve({ ok: true } as const),
      }),
    execPathPresent: () => Promise.resolve(true),
    stopHost: stopHost(f),
    startHost: async (env) => {
      startedWith.push(env);
      await settled(serving, "the first host to stop");
      second = await f.startHost({ startedBy: "detached" });
      return { kind: "listening" };
    },
  });
  assertEquals(outcome, "restarted");
  assertEquals(startedWith[0].PATH, "/opt/tools/bin:/usr/bin");
  assertEquals("LD_PRELOAD" in startedWith[0], false);
  await waitFor(() => readyCount(owner) === 2, "the workspace on the new host");
  assert(owner.seen("host-lost") && owner.seen("host-back"));
  const next = second as { host: ServeHost; port: Port } | null;
  assertEquals(next!.port.of("edge-dns").length, 1);
  assert(await exists(attachedEnvFile(f.stateDir, "edge-dns")));
  assertEquals((await wanted(f.stateDir, "edge-dns")).changedAt, mine);
  owner.abort.abort();
  await settled(owner.done, "the owner attach to end");
  assertEquals(await exists(attachedEnvFile(f.stateDir, "edge-dns")), false);
});

Deno.test("serve attach: an attach while the host stops for a restart waits for the next host, neither refused nor starting one", async () => {
  await using f = await fixture();
  const first = await f.startHost();
  const serving = serveUntilStopped(first.host, NO_SIGNALS);
  const outcome = await stopHost(f)("restart");
  await settled(serving, "the first host to stop");
  assertEquals(outcome.kind, "stopped");
  const folder = await f.repo("edge-dns");
  let launches = 0;
  const attach = f.attach(folder, () => ({
    startDetachedHost: () => {
      launches++;
      return Promise.resolve({ kind: "listening" as const });
    },
  }));
  await waitFor(() => attach.seen("waiting-host"), "the attach to wait");
  await f.startHost();
  await waitFor(() => attach.seen("ready"), "the workspace to be ready");
  assertEquals(attach.events[0], { kind: "waiting-host", why: "restarting" });
  assertEquals(launches, 0);
});

const OLD_HOST = "20000101.000000.0-sha.0ld";
// newer than any host, and not a dev build as this source's VERSION is
const THIS_SWAMP = "99991231.000000.0-sha.1e4";

/** a host record read as an older detached host's until the restart stops it */
function olderHost(f: Fixture) {
  let stopped = false;
  return (deps: AttachedStartDeps, abort: AbortController) => ({
    ...detachedStart(f)(deps, abort),
    version: THIS_SWAMP,
    readHostRecord: async () => {
      const read = await deps.readHostRecord();
      return read.kind === "found" && !stopped
        ? {
          ...read,
          record: { ...read.record, version: OLD_HOST, startedBy: "detached" },
        }
        : read;
    },
    stopHost: (reason: "stop" | "restart", expectPid: number) => {
      stopped = true;
      return deps.stopHost(reason, expectPid);
    },
  } as Partial<AttachedStartDeps>);
}

Deno.test("serve attach: an older idle detached host is restarted with a restart request before the attach, also beside a workspace whose owner is gone, and one serving another workspace is not", async () => {
  await using f = await fixture();
  const first = await f.startHost();
  const serving = serveUntilStopped(first.host, NO_SIGNALS);
  const billing = f.attach(await f.repo("billing"));
  await waitFor(() => billing.seen("ready"), "billing to be ready");

  const busy = f.attach(await f.repo("edge-dns"), olderHost(f));
  await waitFor(() => busy.seen("ready"), "edge-dns beside billing");
  assert(busy.seen("host-version"));
  assertEquals(busy.seen("restarting-host"), false);
  busy.abort.abort();
  await settled(busy.done, "the busy attach to end");
  billing.abort.abort();
  await settled(billing.done, "the billing attach to end");
  // an owner that exited on a lost host leaves its workspace wanted, with no owner to run it
  await new HostedWorkspaceFileRepository(f.stateDir).save(
    HostedWorkspace.active("left-behind").attach(
      await f.repo("left-behind"),
      new Date(),
    ),
  );

  const idle = f.attach(await f.repo("dns-two"), (deps, abort) => ({
    ...olderHost(f)(deps, abort),
    activeWorkspacesBesideRoot: async () => {
      // the host's rescan holds left-behind's lock for a moment, which reads as a live owner
      let active: readonly string[] = [];
      await waitFor(async () => {
        active = await deps.activeWorkspacesBesideRoot();
        return !active.includes("left-behind");
      }, "left-behind to read as ownerless");
      return active;
    },
  }));
  await waitFor(() => idle.seen("ready"), "the attach on the new host");
  assert(idle.seen("restarting-host"), "the first host was not restarted");
  await settled(serving, "the first host to stop");
  const read = await readHostRecord(f.stateDir);
  assert(read.kind === "found");
  assertEquals(read.record.state, "listening");
  assertEquals(
    idle.events.slice(0, 3).map((e) => e.kind),
    ["restarting-host", "starting-host", "host-started"],
  );
  // the new host runs this source's dev version, which is attached to, never restarted again
  assertEquals(
    idle.events.filter((e) => e.kind === "restarting-host").length,
    1,
  );
});

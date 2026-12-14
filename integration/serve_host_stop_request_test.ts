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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import type { HostStopReason } from "../src/domain/serve/host_record.ts";
import { serveUntilStopped } from "../src/cli/commands/serve_host.ts";
import { readHostRecord } from "../src/infrastructure/persistence/host_record_file.ts";
import {
  hostStopRequestPath,
  MAX_STOP_REQUEST_BYTES,
  writeHostStopRequest,
} from "../src/infrastructure/persistence/host_stop_request_file.ts";
import { readHostedWorkspaceStatus } from "../src/infrastructure/persistence/hosted_workspace_status_file.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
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

/** a child that never listens and exits when asked */
class Silent implements ServeChild {
  readonly #exit = Promise.withResolvers<ServeChildExit>();
  readonly #listening = Promise.withResolvers<ListenedServe>();
  readonly #ready = Promise.withResolvers<void>();
  readonly listening = this.#listening.promise;
  readonly ready = this.#ready.promise;
  readonly exited = this.#exit.promise;
  terminated = false;
  constructor() {
    this.listening.catch(() => {});
    this.ready.catch(() => {});
  }
  terminate() {
    this.terminated = true;
    this.#listening.reject(new Error("serve exited before listening"));
    this.#ready.reject(new Error("serve stopped before it was ready"));
    this.#exit.resolve({ code: 0, stderrTail: [] });
  }
  reload() {}
  kill() {
    this.terminate();
  }
  release(): Promise<void> {
    return Promise.resolve();
  }
}

class RecordingPort implements ServeProcessPort {
  readonly children = new Map<string, Silent>();
  spawn(spec: ServeChildSpec): ServeChild {
    const child = new Silent();
    const key = spec.id.kind === "root" ? "root" : spec.id.name;
    this.children.set(key, child);
    return child;
  }
}

const NO_SIGNALS = {
  onStop: () => () => {},
  onReload: () => () => {},
};

interface StopHost {
  readonly dir: string;
  readonly stateDir: string;
  readonly registry: WorkspaceRegistryFileRepository;
  readonly port: RecordingPort;
  readonly host: ServeHost;
}

async function addWorkspace(
  dir: string,
  stateDir: string,
  registry: WorkspaceRegistryFileRepository,
  name: string,
): Promise<void> {
  const folder = join(dir, "projects", name);
  await Deno.mkdir(folder, { recursive: true });
  await Deno.writeTextFile(join(folder, ".swamp.yaml"), "repoId: test-repo\n");
  await registry.update((r) => {
    r.register({ name, path: folder, createdAt: "2026-12-11T10:00:00.000Z" });
  });
  await Deno.mkdir(stateDir, { recursive: true });
  await Deno.writeTextFile(
    join(stateDir, `${name}.wanted.yaml`),
    `wanted: active\nfolder: ${folder}\n`,
  );
}

/** a host with a root and the workspaces alpha and beta */
async function withStopHost(
  serveViaHost: boolean,
  fn: (h: StopHost) => Promise<void>,
  before: (stateDir: string) => Promise<void> = () => Promise.resolve(),
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-host-stop-" }),
  );
  try {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const stateDir = join(dataDir, "host");
    await Deno.mkdir(configDir);
    const root = join(dir, "root-repo");
    await Deno.mkdir(root, { recursive: true });
    await Deno.writeTextFile(join(root, ".swamp.yaml"), "repoId: test-repo\n");
    const registry = new WorkspaceRegistryFileRepository(configDir);
    for (const name of ["alpha", "beta"]) {
      await addWorkspace(dir, stateDir, registry, name);
    }
    await before(stateDir);
    const port = new RecordingPort();
    const host = await startServeHost({
      config: HostConfig.fromValue(
        { address: "http://127.0.0.1:8080", listen: { port: 0 }, root },
        { source: "the test's host settings", stateDir },
      ),
      processPort: port,
      childEnv: { PATH: "/usr/bin" },
      workspaceStore: hostWorkspaceStore({ dataDir, configDir }),
      configuredParent: hostConfiguredParent(configDir),
      rescanMs: 50,
      serveViaHost,
    });
    let stopped = false;
    try {
      await fn({ dir, stateDir, registry, port, host });
      stopped = true;
    } finally {
      if (!stopped) await host.shutdown();
    }
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function exists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, () => false);
}

async function assertStoppedWith(
  stateDir: string,
  reason: HostStopReason,
): Promise<void> {
  const read = await readHostRecord(stateDir);
  assert(read.kind === "found", JSON.stringify(read));
  assertEquals(read.record.state, "stopped");
  assertEquals(read.record.stopReason, reason);
}

Deno.test("host stop request: drains every child and leaves the record stopped with reason stop", async () => {
  await withStopHost(true, async ({ stateDir, port, host }) => {
    await waitFor(
      () => ["root", "alpha", "beta"].every((n) => port.children.has(n)),
      "the root and both workspaces to start",
    );
    const serving = serveUntilStopped(host, NO_SIGNALS);
    await writeHostStopRequest(stateDir, "stop");
    await serving;
    for (const [name, child] of port.children) {
      assert(child.terminated, `${name} was not stopped`);
    }
    await assertStoppedWith(stateDir, "stop");
    assertEquals(await exists(hostStopRequestPath(stateDir)), false);
    for (const name of ["alpha", "beta"]) {
      const status = await readHostedWorkspaceStatus(stateDir, name);
      assert(status.kind === "found", `${name}: ${JSON.stringify(status)}`);
      assertEquals(status.status.state, "stopped");
    }
  });
});

Deno.test("host stop request: a restart reason is recorded as restart", async () => {
  await withStopHost(true, async ({ stateDir, host }) => {
    const serving = serveUntilStopped(host, NO_SIGNALS);
    await writeHostStopRequest(stateDir, "restart");
    await serving;
    await assertStoppedWith(stateDir, "restart");
  });
});

Deno.test("host stop request: an oversize request is a stop, and is removed", async () => {
  await withStopHost(true, async ({ stateDir, host }) => {
    const serving = serveUntilStopped(host, NO_SIGNALS);
    await Deno.writeTextFile(
      hostStopRequestPath(stateDir),
      "restart".padEnd(MAX_STOP_REQUEST_BYTES + 1, " "),
    );
    await serving;
    await assertStoppedWith(stateDir, "stop");
    assertEquals(await exists(hostStopRequestPath(stateDir)), false);
  });
});

Deno.test("host stop request: one left from an earlier host is swept at start and stops nothing", async () => {
  await withStopHost(
    true,
    async ({ stateDir, host }) => {
      assertEquals(await exists(hostStopRequestPath(stateDir)), false);
      const read = await readHostRecord(stateDir);
      assert(read.kind === "found");
      assertEquals(read.record.state, "listening");
      // had the leftover stop been acted on, it would resolve first
      await writeHostStopRequest(stateDir, "restart");
      assertEquals(await host.stopRequested, "restart");
      await host.shutdown("restart");
    },
    (stateDir) => writeHostStopRequest(stateDir, "stop"),
  );
});

Deno.test("host stop request: a rescan that takes a stop starts no newly wanted workspace", async () => {
  await withStopHost(true, async ({ dir, stateDir, registry, port, host }) => {
    await waitFor(
      () => port.children.has("alpha") && port.children.has("beta"),
      "both workspaces to start",
    );
    // the request is written first, so any rescan that sees gamma sees the stop
    await writeHostStopRequest(stateDir, "stop");
    await addWorkspace(dir, stateDir, registry, "gamma");
    assertEquals(await host.stopRequested, "stop");
    await host.shutdown("stop");
    assertEquals(port.children.has("gamma"), false);
  });
});

Deno.test("host stop request: a host without the gate ignores the file", async () => {
  await withStopHost(
    false,
    async ({ dir, stateDir, registry, port, host }) => {
      await writeHostStopRequest(stateDir, "stop");
      // a workspace added after the request starts, so a rescan ran past it
      await addWorkspace(dir, stateDir, registry, "gamma");
      await waitFor(() => port.children.has("gamma"), "gamma to start");
      assertEquals(await exists(hostStopRequestPath(stateDir)), true);
      assertEquals((await readHostRecord(stateDir)).kind, "absent");
      await host.shutdown();
    },
  );
});

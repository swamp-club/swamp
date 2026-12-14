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
import { serveIdKey } from "../src/domain/serve/managed_serve.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { HostConfig } from "../src/serve/host/host_config.ts";
import {
  workspaceLogFile,
  workspaceLogOwnerFile,
} from "../src/serve/host/host_layout.ts";
import {
  type ServeHost,
  startServeHost,
} from "../src/serve/host/serve_host.ts";
import type {
  ChildOutputSink,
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

/** a child that never listens and exits when asked; as a real one, listening and ready reject on exit */
class Silent implements ServeChild {
  readonly #exit = Promise.withResolvers<ServeChildExit>();
  readonly #listening = Promise.withResolvers<ListenedServe>();
  readonly #ready = Promise.withResolvers<void>();
  readonly listening = this.#listening.promise;
  readonly ready = this.#ready.promise;
  readonly exited = this.#exit.promise;
  constructor() {
    this.listening.catch(() => {});
    this.ready.catch(() => {});
  }
  terminate() {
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

/** as the process adapter does: opens each spawn's output and writes one line to it */
class OutputPort implements ServeProcessPort {
  readonly specs: ServeChildSpec[] = [];
  readonly outputs = new Map<string, ChildOutputSink>();
  spawn(spec: ServeChildSpec): ServeChild {
    this.specs.push(spec);
    const output = spec.openOutput?.();
    if (output !== undefined) {
      this.outputs.set(serveIdKey(spec.id), output);
      output({ source: "stderr", level: "info", message: "hello from child" });
    }
    return new Silent();
  }
}

async function exists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, () => false);
}

interface EdgeHost {
  readonly stateDir: string;
  readonly registry: WorkspaceRegistryFileRepository;
  readonly port: OutputPort;
  readonly host: ServeHost;
}

/** a host with a root and one registered workspace, edge, whose child prints one line */
async function withEdgeHost(
  serveViaHost: boolean,
  fn: (edge: EdgeHost) => Promise<void>,
  before: (stateDir: string) => Promise<void> = () => Promise.resolve(),
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-workspace-log-" }),
  );
  try {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const stateDir = join(dataDir, "host");
    await Deno.mkdir(configDir);
    const root = join(dir, "root-repo");
    const folder = join(dir, "projects", "edge");
    for (const repo of [root, folder]) {
      await Deno.mkdir(repo, { recursive: true });
      await Deno.writeTextFile(
        join(repo, ".swamp.yaml"),
        "repoId: test-repo\n",
      );
    }
    const registry = new WorkspaceRegistryFileRepository(configDir);
    await registry.update((r) => {
      r.register({
        name: "edge",
        path: folder,
        createdAt: "2026-11-20T10:00:00.000Z",
      });
    });
    await Deno.mkdir(stateDir, { recursive: true });
    await Deno.writeTextFile(
      join(stateDir, "edge.wanted.yaml"),
      `wanted: active\nfolder: ${folder}\n`,
    );

    await before(stateDir);
    const port = new OutputPort();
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
    await fn({ stateDir, registry, port, host });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("workspace log: a workspace's output lands in logs/workspaces/<name>.log, private, the root's never does, and the log goes when the workspace leaves the registry", async () => {
  await withEdgeHost(true, async ({ stateDir, registry, port, host }) => {
    const log = workspaceLogFile(stateDir, "edge");
    try {
      await waitFor(
        async () =>
          (await exists(log)) &&
          (await Deno.readTextFile(log)).includes("hello from child"),
        "the workspace's line in its log",
      );
      const [line] = (await Deno.readTextFile(log)).trim().split("\n");
      const parsed = JSON.parse(line);
      assertEquals(
        [parsed.source, parsed.level, parsed.message],
        ["stderr", "info", "hello from child"],
      );
      if (Deno.build.os !== "windows") {
        assertEquals((await Deno.stat(log)).mode! & 0o777, 0o600);
      }
      const rootSpec = port.specs.find((spec) => spec.id.kind === "root");
      assert(rootSpec !== undefined, "the root was started");
      assertEquals(rootSpec.openOutput, undefined);
      assertEquals(
        (await Array.fromAsync(
          Deno.readDir(join(stateDir, "logs", "workspaces")),
        ))
          .map((e) => e.name)
          .sort(),
        ["edge.log", "edge.owner"],
      );

      const late = port.outputs.get("workspace:edge")!;
      await registry.update((r) => r.remove("edge"));
      await waitFor(async () => !(await exists(log)), "the log to be removed");
      late({ source: "stderr", level: "info", message: "after removal" });
    } finally {
      await host.shutdown();
    }
    assertEquals(await exists(log), false);
  });
});

Deno.test("workspace log: without the serve-via-host gate no workspace gets a log", async () => {
  await withEdgeHost(false, async ({ stateDir, port, host }) => {
    try {
      await waitFor(
        () => port.specs.some((spec) => spec.id.kind === "workspace"),
        "the workspace's serve to start",
      );
      for (const spec of port.specs) assertEquals(spec.openOutput, undefined);
    } finally {
      await host.shutdown();
    }
    assertEquals(await exists(join(stateDir, "logs")), false);
  });
});

Deno.test("workspace log: a host start removes the log a removal left behind, so a later workspace of that name never reads it", async () => {
  let stale = "";
  let owner = "";
  await withEdgeHost(
    true,
    async ({ host }) => {
      try {
        for (const path of [stale, `${stale}.1`, owner]) {
          assertEquals(await exists(path), false, path);
        }
      } finally {
        await host.shutdown();
      }
    },
    async (stateDir) => {
      stale = workspaceLogFile(stateDir, "gone");
      owner = workspaceLogOwnerFile(stateDir, "gone");
      await Deno.mkdir(join(stateDir, "logs", "workspaces"), {
        recursive: true,
      });
      await Deno.writeTextFile(stale, "the removed workspace's output\n");
      await Deno.writeTextFile(`${stale}.1`, "older\n");
      await Deno.writeTextFile(owner, join(stateDir, "elsewhere"));
    },
  );
});

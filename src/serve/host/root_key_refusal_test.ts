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
import { UserError } from "../../domain/errors.ts";
import {
  WorkspaceRegistry,
  type WorkspaceRegistryRepository,
} from "../../domain/workspace/workspace_registry.ts";
import { HostConfig } from "./host_config.ts";
import { hostLayout } from "./host_layout.ts";
import {
  refuseRootKey,
  refuseRootKeyIn,
  ROOT_KEY_SET,
} from "./root_key_refusal.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(await Deno.realPath(tempDir));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

class MemoryRegistry implements WorkspaceRegistryRepository {
  registry = WorkspaceRegistry.empty();
  unreadable: string | null = null;

  load(): Promise<WorkspaceRegistry | null> {
    if (this.unreadable !== null) {
      return Promise.reject(new Error(this.unreadable));
    }
    return Promise.resolve(this.registry);
  }

  update<T>(change: (registry: WorkspaceRegistry) => T): Promise<T> {
    return Promise.resolve(change(this.registry));
  }

  add(name: string, path: string): void {
    this.registry.register({
      name,
      path,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  }
}

const ADDRESS = "http://127.0.0.1:8080";

function assertInOrder(message: string, parts: readonly string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = message.indexOf(part, from);
    assert(at >= 0, `expected ${part} after position ${from} in: ${message}`);
    from = at + part.length;
  }
}

function config(
  dir: string,
  root: string | undefined,
  trustProxy = false,
): HostConfig {
  return HostConfig.fromValue(
    {
      address: ADDRESS,
      ...(root === undefined ? {} : { root }),
      ...(trustProxy ? { "trust-proxy": true } : {}),
    },
    { source: "host.yaml", stateDir: join(dir, "state") },
  );
}

async function refusal(
  cfg: HostConfig,
  registry: MemoryRegistry,
): Promise<string> {
  const error = await assertRejects(
    () => refuseRootKey(cfg, { registry }),
    UserError,
  );
  assertEquals(error.code, ROOT_KEY_SET);
  return error.message;
}

Deno.test("refuseRootKey: does nothing when host.yaml sets no root", async () => {
  await withTempDir(async (dir) => {
    await refuseRootKey(config(dir, undefined), {
      registry: new MemoryRegistry(),
    });
  });
});

Deno.test("refuseRootKey: an unregistered repo gets the import command and its address", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "repo");
    await Deno.mkdir(root);
    const message = await refusal(config(dir, root), new MemoryRegistry());
    assertStringIncludes(message, `host.yaml sets root: ${root}`);
    assertStringIncludes(
      message,
      "root: is supported, but a host that sets it can't take attached repos",
    );
    assertStringIncludes(
      message,
      `swamp workspace import "${root}" --name repo`,
    );
    assertStringIncludes(
      message,
      `swamp serve workspace resume repo --server ${ADDRESS}`,
    );
    assertInOrder(message, [
      "1. Register it: swamp workspace import",
      "2. Remove root: from host.yaml",
      "3. Start the host, or restart it if it is running",
      `4. Set auth.mode in that file to what ${
        join(root, ".swamp", "serve.yaml")
      } sets, then restart the host`,
      "5. Resume the workspace: swamp serve workspace resume repo",
      `6. Point its clients at ${ADDRESS}/w/repo`,
      `A client still set to ${ADDRESS} reaches host-root, not this repo`,
      "7. Run swamp serve --via-host again.",
    ]);
    assert(!message.includes("does not exist"));
    assert(!message.includes("answers 503"));
  });
});

Deno.test("refuseRootKey: a taken name gets the name import would choose", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "repo");
    await Deno.mkdir(root);
    const registry = new MemoryRegistry();
    registry.add("repo", join(dir, "other"));
    const message = await refusal(config(dir, root), registry);
    assertStringIncludes(message, "--name repo-2");
    assertStringIncludes(message, `${ADDRESS}/w/repo-2`);
  });
});

Deno.test("refuseRootKey: a registered repo is named and resumed, not imported", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "repo");
    await Deno.mkdir(root);
    const registry = new MemoryRegistry();
    registry.add("infra", root);
    const message = await refusal(config(dir, root), registry);
    assertStringIncludes(
      message,
      `swamp serve workspace resume infra --server ${ADDRESS}`,
    );
    assertInOrder(message, [
      "1. It is already registered as the workspace infra.",
      "2. Remove root: from host.yaml",
      "3. Start the host, or restart it if it is running",
      "4. Set auth.mode",
      "5. Resume the workspace",
    ]);
    assertStringIncludes(message, `${ADDRESS}/w/infra`);
    assert(!message.includes("swamp workspace import"));
  });
});

Deno.test({
  name: "refuseRootKey: a repo registered through a symlink is found",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withTempDir(async (dir) => {
      const root = join(dir, "repo");
      await Deno.mkdir(root);
      const link = join(dir, "link");
      await Deno.symlink(root, link, { type: "dir" });
      const registry = new MemoryRegistry();
      registry.add("infra", link);
      const message = await refusal(config(dir, root), registry);
      assertStringIncludes(message, "swamp serve workspace resume infra");
      assert(!message.includes("swamp workspace import"));
    });
  },
});

Deno.test("refuseRootKey: host-root's own folder is told to drop root:, with no /w/ address", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "host-root");
    await Deno.mkdir(root);
    const registry = new MemoryRegistry();
    registry.add("host-root", root);
    const message = await refusal(config(dir, root), registry);
    assertStringIncludes(message, "host-root's own folder");
    assertStringIncludes(message, "remove root: from host.yaml");
    assert(!message.includes("/w/"));
    assert(!message.includes("resume"));
  });
});

Deno.test("refuseRootKey: an unreadable registry still refuses, with the import command", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "repo");
    await Deno.mkdir(root);
    const registry = new MemoryRegistry();
    registry.unreadable = "workspaces.json is not JSON";
    const message = await refusal(config(dir, root), registry);
    assertStringIncludes(
      message,
      `swamp workspace import "${root}" --name repo`,
    );
    assertStringIncludes(
      message,
      "could not be read (workspaces.json is not JSON)",
    );
  });
});

Deno.test("refuseRootKey: a missing folder still refuses, and says it is missing", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "gone");
    const message = await refusal(config(dir, root), new MemoryRegistry());
    assertStringIncludes(
      message,
      `swamp workspace import "${root}" --name gone`,
    );
    assertInOrder(message, [
      `${root} does not exist`,
      "swamp workspace import",
    ]);
  });
});

Deno.test("refuseRootKey: behind a proxy, says the host refuses host-root until its auth is set", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "repo");
    await Deno.mkdir(root);
    const message = await refusal(
      config(dir, root, true),
      new MemoryRegistry(),
    );
    assertInOrder(message, [
      "4. Set auth.mode",
      "Until then this host refuses to run host-root, and every request through it answers 503.",
      "5. Resume the workspace",
    ]);
  });
});

Deno.test("refuseRootKeyIn: reads host.yaml, creates none, and leaves a missing or invalid one to the host", async () => {
  await withTempDir(async (dir) => {
    const layout = hostLayout({
      configDir: join(dir, "config"),
      dataDir: join(dir, "data"),
    });
    await Deno.mkdir(layout.baseDir);
    const store = { registry: new MemoryRegistry() };
    await refuseRootKeyIn(layout, store);
    assertEquals(await Array.fromAsync(Deno.readDir(layout.baseDir)), []);

    for (
      const text of ["not: [valid", "root: repo\n", `address: ${ADDRESS}\n`]
    ) {
      await Deno.writeTextFile(layout.configFile, text);
      await refuseRootKeyIn(layout, store);
    }

    await Deno.writeTextFile(
      layout.configFile,
      `address: ${ADDRESS}\nroot: repo\n`,
    );
    const error = await assertRejects(
      () => refuseRootKeyIn(layout, store),
      UserError,
    );
    assertEquals(error.code, ROOT_KEY_SET);
    assertStringIncludes(error.message, join(layout.baseDir, "repo"));
  });
});

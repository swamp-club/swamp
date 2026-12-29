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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { walk } from "@std/fs";
import { dirname, join, normalize, relative } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import {
  createInMemoryRemote,
  type InMemoryRemote,
} from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { createContext } from "../src/cli/context.ts";
import { setStartupRepo } from "../src/cli/startup_repo.ts";
import { workspaceFolder } from "../src/cli/workspace_folder.ts";
import { runWorkspacePromote } from "../src/cli/workspace_promote_run.ts";
import type { DatastoreSyncService } from "../src/domain/datastore/datastore_sync_service.ts";
import { UserError } from "../src/domain/errors.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { resetManagedConfigRegistry } from "../src/infrastructure/persistence/paths.ts";
import { registerTestDatastoreType } from "../src/infrastructure/testing/test_datastore_type.ts";
import type { WorkspacePromoteData } from "../src/libswamp/workspace/promote.ts";
import { withServeRepo } from "./serve_request_harness.ts";
import { endCommand, withScratch } from "./serve_upstream_fixtures.ts";
import { UNSET_ENV } from "./usecase_sync_fixtures.ts";
import {
  READ_REQUESTS,
  startPromoteHost,
} from "./workspace_promote_fixture.ts";

await initializeLogging({});

interface Fixture {
  readonly dir: string;
  readonly edge: string;
  readonly config: string;
  marker(datastore?: Record<string, unknown>): Promise<void>;
  /** a dry run unless told to send */
  promote(options?: { send?: boolean }): Promise<
    {
      data?: WorkspacePromoteData;
      error?: unknown;
      asked: number;
      writes: readonly string[];
    }
  >;
}

async function withEdge(fn: (f: Fixture) => Promise<void>): Promise<void> {
  await withScratch(async ({ dir, configDir }) => {
    const edge = join(dir, "edge");
    await Deno.mkdir(edge);
    const marker: Fixture["marker"] = (datastore) =>
      Deno.writeTextFile(
        join(edge, ".swamp.yaml"),
        stringifyYaml({
          swampVersion: "0.1.0",
          initializedAt: "2026-01-01T00:00:00.000Z",
          repoId: crypto.randomUUID(),
          tools: [],
          ...(datastore === undefined ? {} : { datastore }),
        }),
      );
    await marker();
    await Deno.writeTextFile(
      join(configDir, "workspaces.json"),
      JSON.stringify({
        schemaVersion: 1,
        workspaces: [{
          name: "edge",
          path: edge,
          createdAt: "2026-01-01T00:00:00.000Z",
        }],
      }),
    );
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_HOME: join(dir, "home"),
        SWAMP_CONFIG_DIR: configDir,
      },
      () =>
        withServeRepo(async (repo) => {
          const promote: Fixture["promote"] = async ({ send = false } = {}) => {
            await using host = startPromoteHost({
              name: "edge",
              repo,
              hosted: { state: "ready", wanted: "active" },
            });
            resetManagedConfigRegistry();
            setStartupRepo({ kind: "workspace", name: "edge", repoDir: edge });
            const logs: string[] = [];
            const original = console.log;
            console.log = (line: string) => logs.push(line);
            try {
              await runWorkspacePromote(createContext({ json: true }), {
                workspace: "edge",
                server: host.address,
                existing: true,
                dryRun: !send,
                yes: send,
                send: [],
                dropPauses: [],
                confirm: () => Promise.reject(new Error("a dry run asks")),
              });
              const writes = host.requests.filter((type) =>
                !READ_REQUESTS.has(type)
              );
              return {
                data: JSON.parse(logs.join("\n")),
                asked: host.requests.length,
                writes,
              };
            } catch (error) {
              return { error, asked: host.requests.length, writes: [] };
            } finally {
              console.log = original;
              setStartupRepo(undefined);
              await endCommand();
              resetManagedConfigRegistry();
            }
          };
          await fn({ dir, edge, config: configDir, marker, promote });
        }),
    );
  });
}

function refused(outcome: { error?: unknown; asked: number }, code: string) {
  assert(outcome.error instanceof UserError, String(outcome.error));
  assertEquals(outcome.error.code, code);
  assertEquals(outcome.asked, 0);
  return outcome.error.message;
}

Deno.test("workspace promote: a managed datastore that is not there stops, and never reads as nothing to do", async () => {
  await withEdge(async (f) => {
    const unmounted = join(f.dir, "unmounted");
    await Deno.mkdir(unmounted);
    for (const path of [join(f.dir, "nowhere"), unmounted]) {
      await f.marker({ type: "filesystem", path, managedConfig: true });
      assertStringIncludes(
        refused(await f.promote(), "config_tier_missing"),
        "reachable",
      );
    }
  });
});

interface Managed {
  readonly f: Fixture;
  /** the workspace's local copy of its datastore */
  readonly cache: string;
  readonly remote: InMemoryRemote;
  /** undefined is a provider with no such method */
  answer(fetchContent: DatastoreSyncService["fetchContent"]): void;
  mark(datastore: Record<string, unknown>): Promise<void>;
}

const WORKFLOW_ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";

function workflow(description: string): string {
  return stringifyYaml({
    id: WORKFLOW_ID,
    name: "nightly",
    description,
    version: 1,
    jobs: [{
      name: "main",
      steps: [{
        name: "run",
        task: {
          type: "model_method",
          modelIdOrName: "dns",
          methodName: "run",
        },
      }],
    }],
  });
}

const WORKFLOW_PATH = `config/workflows/workflow-${WORKFLOW_ID}.yaml`;

async function write(path: string, text: string): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function tree(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for await (const { path } of walk(dir, { includeDirs: false })) {
    files.set(relative(dir, path), await Deno.readTextFile(path));
  }
  return files;
}

async function withManagedRemote(
  fn: (m: Managed) => Promise<void>,
): Promise<void> {
  const remote = createInMemoryRemote();
  let replaced:
    | { fetchContent: DatastoreSyncService["fetchContent"] }
    | undefined;
  const type = registerTestDatastoreType({
    connect: (cache) => ({
      ...remote.connect(cache, { instance: "A" }),
      ...replaced,
    }),
  });
  try {
    await withEdge(async (f) => {
      const mark: Managed["mark"] = (datastore) =>
        f.marker({
          type: type.typeName,
          config: { bucket: "b" },
          managedConfig: true,
          ...datastore,
        });
      await mark({});
      await fn({
        f,
        mark,
        cache: join(f.edge, ".test-cache"),
        remote,
        answer: (fetchContent) => {
          replaced = { fetchContent };
        },
      });
    });
  } finally {
    type.dispose();
  }
}

Deno.test("workspace promote: an edit that was not published is kept when the remote has a newer one", async () => {
  await withManagedRemote(async ({ f, cache, remote }) => {
    const here = remote.connect(cache, { instance: "A" });
    const there = remote.connect(join(f.dir, "there"), { instance: "B" });
    await write(join(cache, WORKFLOW_PATH), workflow("published"));
    await here.markDirty({ relPath: WORKFLOW_PATH });
    await here.pushChanged();
    await there.pullChanged();
    await write(join(f.dir, "there", WORKFLOW_PATH), workflow("theirs"));
    await there.markDirty({ relPath: WORKFLOW_PATH });
    await there.pushChanged();
    await write(join(cache, WORKFLOW_PATH), workflow("mine, unpublished"));
    await here.markDirty({ relPath: WORKFLOW_PATH });

    const before = await tree(cache);
    const ops = remote.ops().length;
    const { data, error } = await f.promote();
    assert(data, String(error));
    assertEquals(data.items.map(({ key }) => key), ["workflow:nightly"]);
    assertEquals(data.localCopy, {
      status: "compared",
      directory: join(cache, "config"),
      differing: [`workflows/workflow-${WORKFLOW_ID}.yaml`],
      missing: [],
    });
    assertEquals(await tree(cache), before);
    assertStringIncludes(
      // tree keys use the platform separator
      before.get(normalize(WORKFLOW_PATH))!,
      "mine, unpublished",
    );
    assertEquals(
      remote.ops().slice(ops).filter(({ op }) => op !== "fetch"),
      [],
      "the remote is only asked for files",
    );
  });
});

Deno.test("workspace promote: a managed remote that cannot be reached stops, whatever the local copy holds", async () => {
  await withManagedRemote(async ({ f, cache, answer }) => {
    await write(join(cache, WORKFLOW_PATH), workflow("here"));
    assert((await f.promote()).data);
    answer(() => Promise.reject(new Error("remote down")));
    const before = await tree(cache);
    assertStringIncludes(
      refused(await f.promote(), "datastore_unreachable"),
      "remote down",
    );
    assertEquals(await tree(cache), before);
  });
});

Deno.test("workspace promote: a provider that cannot be asked is compared as its local copy has it", async () => {
  await withManagedRemote(async ({ f, cache, answer }) => {
    await write(join(cache, WORKFLOW_PATH), workflow("here"));
    answer(undefined);
    const { data, error } = await f.promote();
    assert(data, String(error));
    assertEquals(data.localCopy.status, "unchecked");
    assertEquals(data.items.map(({ key }) => key), ["workflow:nightly"]);
  });
});

Deno.test("workspace promote: a copy the same as its datastore has nothing to report, and a file it lacks is named, under a namespace too", async () => {
  for (const namespace of [undefined, "team"]) {
    await withManagedRemote(async ({ f, cache, remote, mark }) => {
      await mark(namespace === undefined ? {} : { namespace });
      const at = join(cache, namespace ?? "", WORKFLOW_PATH);
      const relPath = namespace === undefined
        ? WORKFLOW_PATH
        : `${namespace}/${WORKFLOW_PATH}`;
      const here = remote.connect(cache, { instance: "A" });
      await write(at, workflow("published"));
      const report = async () => {
        const { data, error } = await f.promote();
        assert(data, String(error));
        return data.localCopy;
      };
      assertEquals(await report(), {
        status: "compared",
        directory: join(cache, namespace ?? "", "config"),
        differing: [],
        missing: [`workflows/workflow-${WORKFLOW_ID}.yaml`],
      });
      const options = namespace === undefined ? {} : { namespace };
      await here.markDirty({ relPath });
      await here.pushChanged(options);
      assertEquals(await report(), {
        status: "compared",
        directory: join(cache, namespace ?? "", "config"),
        differing: [],
        missing: [],
      });
    });
  }
});

Deno.test("workspace promote: the files compared are the ones the items are read from", async () => {
  await withManagedRemote(async ({ f, cache, answer }) => {
    const config = (path: string) => join(cache, "config", path);
    const behavior = (name: string) =>
      stringifyYaml({
        id: crypto.randomUUID(),
        name,
        version: 1,
        tags: {},
        globalArguments: {},
      });
    const vault = (name: string) =>
      stringifyYaml({
        id: crypto.randomUUID(),
        name,
        type: "local_encryption",
        config: {},
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    const named = (name: string) =>
      workflow("w").replace(WORKFLOW_ID, crypto.randomUUID())
        .replace("nightly", name);
    for (
      const [path, text] of [
        ["models/test/deep/a.yaml", behavior("read")],
        ["models/test/deep/b.yml", behavior("left-out")],
        ["vaults/local_encryption/a.yaml", vault("read")],
        ["vaults/local_encryption/b.yml", vault("left-out")],
        ["workflows/workflow-a.yaml", named("read")],
        ["workflows/other.yaml", named("left-out")],
        ["workflows/nested/workflow-b.yaml", named("left-out-too")],
      ]
    ) await write(config(path), text);
    const asked: string[] = [];
    answer((path) => {
      asked.push(path);
      return Promise.resolve(null);
    });
    const { data, error } = await f.promote();
    assert(data, String(error));
    assertEquals(
      data.items.map(({ key }) => key).toSorted(),
      ["behavior:read", "vault:read", "workflow:read"],
    );
    assertEquals(data.localCopy.missing, [
      "models/test/deep/a.yaml",
      "vaults/local_encryption/a.yaml",
      "workflows/workflow-a.yaml",
    ]);
    // the first is the reach probe
    assertEquals(
      asked.slice(1).toSorted(),
      data.localCopy.missing.map((path) => `config/${path}`),
    );
  });
});

Deno.test("workspace promote: a read of the datastore that fails after the first stops before the host is asked", async () => {
  await withManagedRemote(async ({ f, cache, answer }) => {
    await write(join(cache, WORKFLOW_PATH), workflow("here"));
    answer((path) =>
      path === WORKFLOW_PATH
        ? Promise.reject(new Error("remote went away"))
        : Promise.resolve(null)
    );
    assertStringIncludes(
      refused(await f.promote(), "datastore_unreachable"),
      "remote went away",
    );
  });
});

Deno.test("workspace promote: config kept out of the datastore has nothing to compare", async () => {
  await withManagedRemote(async ({ f, mark }) => {
    await mark({ directories: ["data"] });
    await write(join(f.edge, ".swamp", WORKFLOW_PATH), workflow("here"));
    const { data, error } = await f.promote();
    assert(data, String(error));
    assertEquals(data.localCopy.status, "not_applicable");
  });
});

Deno.test("workspace promote: a managed remote with no local copy yet stops, and never reads as nothing to do", async () => {
  await withManagedRemote(async ({ f }) => {
    refused(await f.promote(), "config_tier_missing");
  });
});

Deno.test("workspace promote: a file it cannot read is a plain error that quotes nothing of it", async () => {
  const broken = "a: [hunter2\n\tb: {";
  for (
    const [name, code, at] of [
      [".swamp.yaml", "marker_unreadable", "edge"],
      [".swamp-sources.yaml", "sources_unreadable", "edge"],
      ["workspaces.json", "registry_unreadable", "config"],
      ["promotions.json", "promotions_unreadable", "config"],
    ] as const
  ) {
    await withEdge(async (f) => {
      await Deno.writeTextFile(join(f[at], name), broken);
      const message = refused(await f.promote(), code);
      assertEquals(message.includes("hunter2"), false);
    });
  }
});

Deno.test("workspace promote: a registry or promotions file that cannot be opened is a plain error", async () => {
  for (
    const [name, code] of [
      ["workspaces.json", "registry_unreadable"],
      ["promotions.json", "promotions_unreadable"],
    ] as const
  ) {
    await withEdge(async (f) => {
      const path = join(f.config, name);
      await Deno.remove(path).catch(() => {});
      await Deno.mkdir(path);
      refused(await f.promote(), code);
    });
  }
});

Deno.test("workspaceFolder: gives the folder of a workspace that reads whole", async () => {
  await withEdge(async (f) => {
    assertEquals(await workspaceFolder("edge"), f.edge);
  });
});

Deno.test("workspace promote: a send from a copy that differs from its datastore is refused before any request, and one that agrees is sent without a pull", async () => {
  await withManagedRemote(async ({ f, cache, remote }) => {
    const here = remote.connect(cache, { instance: "A" });
    await write(join(cache, WORKFLOW_PATH), workflow("published"));
    await here.markDirty({ relPath: WORKFLOW_PATH });
    await here.pushChanged();
    await write(join(cache, WORKFLOW_PATH), workflow("mine, unpublished"));

    const before = await tree(cache);
    const ops = remote.ops().length;
    const message = refused(
      await f.promote({ send: true }),
      "local_copy_differs",
    );
    assertStringIncludes(message, `workflows/workflow-${WORKFLOW_ID}.yaml`);
    assertEquals(await tree(cache), before);

    await write(join(cache, WORKFLOW_PATH), workflow("published"));
    const sent = await f.promote({ send: true });
    assert(sent.data && !sent.data.dryRun, String(sent.error));
    assertEquals(sent.data.sent.map(({ key }) => key), ["workflow:nightly"]);
    assertEquals(sent.writes, ["workflow.create", "workflow.edit"]);
    assertEquals(
      remote.ops().slice(ops).filter(({ op }) => op !== "fetch"),
      [],
      "the remote is only asked for files",
    );
  });
});

Deno.test("workspace promote: a link to itself in the config cache is a plain error that names it", async () => {
  await withManagedRemote(async ({ f, cache }) => {
    await write(join(cache, WORKFLOW_PATH), workflow("here"));
    const loop = join(cache, "config", "models", "test", "loop.yaml");
    await Deno.mkdir(dirname(loop), { recursive: true });
    await Deno.symlink(loop, loop, { type: "file" });
    const message = refused(await f.promote(), "local_copy_unreadable");
    assertStringIncludes(message, "loop.yaml");
  });
});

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
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { createInMemoryRemote } from "@swamp-club/swamp-testing";
import "../src/domain/models/models.ts";
import { createContext } from "../src/cli/context.ts";
import { setStartupRepo } from "../src/cli/startup_repo.ts";
import { workspaceFolder } from "../src/cli/workspace_folder.ts";
import { runWorkspacePromote } from "../src/cli/workspace_promote_run.ts";
import { UserError } from "../src/domain/errors.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { resetManagedConfigRegistry } from "../src/infrastructure/persistence/paths.ts";
import { registerTestDatastoreType } from "../src/infrastructure/testing/test_datastore_type.ts";
import type { WorkspacePromoteData } from "../src/libswamp/workspace/promote.ts";
import { withServeRepo } from "./serve_request_harness.ts";
import { endCommand, withScratch } from "./serve_upstream_fixtures.ts";
import { UNSET_ENV } from "./usecase_sync_fixtures.ts";
import { startPromoteHost } from "./workspace_promote_fixture.ts";

await initializeLogging({});

interface Fixture {
  readonly dir: string;
  readonly edge: string;
  readonly config: string;
  marker(datastore?: Record<string, unknown>): Promise<void>;
  promote(): Promise<
    { data?: WorkspacePromoteData; error?: unknown; asked: number }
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
          const promote: Fixture["promote"] = async () => {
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
              });
              return {
                data: JSON.parse(logs.join("\n")),
                asked: host.requests.length,
              };
            } catch (error) {
              return { error, asked: host.requests.length };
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

Deno.test("workspace promote: a managed remote that cannot be reached stops, whatever the local copy holds", async () => {
  const remote = createInMemoryRemote();
  let down = false;
  const type = registerTestDatastoreType({
    connect: (cache) => {
      const service = remote.connect(cache, { instance: "A" });
      return {
        ...service,
        pullChanged: (options) =>
          down
            ? Promise.reject(new Error("remote down"))
            : service.pullChanged(options),
      };
    },
  });
  try {
    await withEdge(async (f) => {
      await f.marker({
        type: type.typeName,
        config: { bucket: "b" },
        managedConfig: true,
      });
      const id = crypto.randomUUID();
      const path = join(
        f.edge,
        ".test-cache",
        "config",
        "workflows",
        `workflow-${id}.yaml`,
      );
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(
        path,
        stringifyYaml({
          id,
          name: "nightly",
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
        }),
      );
      const { data, error } = await f.promote();
      assert(data, String(error));
      assertEquals(data.items.map(({ key }) => key), ["workflow:nightly"]);

      down = true;
      const outcome = await f.promote();
      assert(outcome.error instanceof UserError, String(outcome.error));
      assertStringIncludes(outcome.error.message, "remote down");
      assertEquals(outcome.asked, 0);
    });
  } finally {
    type.dispose();
  }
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

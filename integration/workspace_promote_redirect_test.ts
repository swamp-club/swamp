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
import { ensureDir, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { runCli } from "../src/cli/mod.ts";
import { UserError } from "../src/domain/errors.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { resetManagedConfigRegistry } from "../src/infrastructure/persistence/paths.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import type { WorkspacePromoteData } from "../src/libswamp/workspace/promote.ts";
import { writeGateCredential } from "./auth_gate_fixture.ts";
import { withServeRepo } from "./serve_request_harness.ts";
import {
  endCommand,
  type Scratch,
  withScratch,
} from "./serve_upstream_fixtures.ts";
import { UNSET_ENV } from "./usecase_sync_fixtures.ts";
import { startPromoteHost } from "./workspace_promote_fixture.ts";

interface Fixture {
  readonly scratch: Scratch;
  /** the workspace, whose definitions are in its own v3 config tier */
  readonly edge: string;
  readonly upgrades: () => readonly string[];
  swamp(args: readonly string[]): Promise<string>;
  promote(): Promise<string>;
}

async function tree(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for await (const { path } of walk(dir, { includeDirs: false })) {
    files.set(relative(dir, path), await Deno.readTextFile(path));
  }
  return files;
}

function definitionsOf(edge: string): Promise<Map<string, string>> {
  return tree(join(edge, ".swamp", "config"));
}

function keys(output: string): string[] {
  const data: WorkspacePromoteData = JSON.parse(output);
  return data.items.map(({ key }) => key);
}

async function withEdge(fn: (f: Fixture) => Promise<void>): Promise<void> {
  await withScratch(async (scratch) => {
    const edge = join(scratch.dir, "edge");
    const datastore = join(scratch.dir, "edge-datastore");
    await initializeV3Datastore(datastore, "test");
    await ensureDir(edge);
    await Deno.writeTextFile(
      join(edge, ".swamp.yaml"),
      stringifyYaml({
        swampVersion: "0.1.0",
        initializedAt: "2026-01-01T00:00:00.000Z",
        repoId: crypto.randomUUID(),
        tools: [],
        datastore: {
          type: "filesystem",
          path: datastore,
          format: 3,
          managedConfig: true,
        },
      }),
    );
    await Deno.writeTextFile(
      join(scratch.configDir, "workspaces.json"),
      JSON.stringify({
        schemaVersion: 1,
        workspaces: [{
          name: "edge",
          path: edge,
          createdAt: "2026-01-01T00:00:00.000Z",
        }],
      }),
    );
    await using _credential = await writeGateCredential(scratch.configDir);
    const swamp = async (args: readonly string[]) => {
      const logs: string[] = [];
      const original = console.log;
      console.log = (line: string) => logs.push(line);
      resetManagedConfigRegistry();
      try {
        await runCli([...args]);
      } finally {
        console.log = original;
        await endCommand();
        resetManagedConfigRegistry();
      }
      return logs.join("\n");
    };
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_HOME: join(scratch.dir, "home"),
        SWAMP_CONFIG_DIR: scratch.configDir,
        SWAMP_API_KEY: undefined,
        SWAMP_API_KEY_FILE: undefined,
        SWAMP_SIGNIN_TOKEN: undefined,
        SWAMP_CLUB_URL: "http://127.0.0.1:1",
        SWAMP_NO_TELEMETRY: "1",
        SWAMP_EXPERIMENTAL_PROMOTION: "1",
      },
      () =>
        withServeRepo(async (repo) => {
          await using host = startPromoteHost({
            name: "edge",
            repo,
            hosted: { state: "ready", wanted: "active" },
          });
          await swamp([
            "workflow",
            "create",
            "mine",
            "--repo-dir",
            edge,
            "--json",
          ]);
          await fn({
            scratch,
            edge,
            upgrades: () => host.upgrades,
            swamp,
            promote: () =>
              swamp([
                "workspace",
                "promote",
                "edge",
                "--server",
                host.address,
                "--existing",
                "--dry-run",
                "--json",
              ]),
          });
        }),
    );
  });
}

Deno.test("workspace promote: a serve named by the environment is not where the workspace's items come from", async () => {
  await withEdge(async (f) => {
    const unrelated = await f.scratch.serve();
    assertEquals(keys(await f.promote()), ["workflow:mine"]);
    const before = await definitionsOf(f.edge);
    assert(before.size > 0, "the workspace's definitions are on disk");
    for (
      const env of [
        { SWAMP_SERVER_URL: unrelated.origin },
        { SWAMP_SERVE_URL: unrelated.origin },
      ]
    ) {
      const output = await withMockedEnv(env, () => f.promote());
      assertEquals(keys(output), ["workflow:mine"]);
      assertEquals(await definitionsOf(f.edge), before);
    }
    assertEquals(await unrelated.log(), []);
  });
});

for (
  const name of [
    "SWAMP_DATASTORE",
    "SWAMP_DATASTORES_DIR",
    "SWAMP_MODELS_DIR",
    "SWAMP_BEHAVIORS_DIR",
    "SWAMP_VAULTS_DIR",
    "SWAMP_REPORTS_DIR",
    "SWAMP_WEBHOOKS_DIR",
    "SWAMP_WORKFLOWS_DIR",
    "SWAMP_EXTENSIONS_DIR",
  ]
) {
  Deno.test(`workspace promote: ${name}, which would read another place as the workspace, is refused before anything is opened`, async () => {
    await withEdge(async (f) => {
      const other = join(f.scratch.dir, "other");
      await ensureDir(other);
      const before = await tree(f.edge);
      const error = await withMockedEnv({
        [name]: name === "SWAMP_DATASTORE" ? `filesystem:${other}` : other,
      }, () =>
        f.promote().then(
          (output) => new Error(`expected a refusal, got ${output}`),
          (error) => error,
        ));
      assert(error instanceof UserError, String(error));
      assertEquals(error.code, "redirected_by_environment");
      assertStringIncludes(error.message, name);
      assertEquals(error.message.includes(dirname(other)), false);
      assertEquals(await tree(f.edge), before);
      assertEquals([...Deno.readDirSync(other)], []);
      assertEquals(f.upgrades(), []);
    });
  });
}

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

import "../src/domain/models/models.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { repoUpgradeCommand } from "../src/cli/commands/repo_init.ts";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import {
  type RowRepos,
  runCli,
  runCliRejecting,
  runServe,
  serveCtx,
  UNSET_ENV,
} from "./usecase_sync_fixtures.ts";
import { linkSharedSwampDenoCache } from "./test_helpers.ts";
import {
  buildExtensionArchive,
  registryHandler,
} from "./extension_registry_fixture.ts";
import { datastoreRecords, withV3RowRepos } from "./usecase_v3_fixtures.ts";
import { grant, sendRequest } from "./serve_request_harness.ts";
import { openV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";

await initializeLogging({});

const EXTENSION = "@test/lockpub-v3";
const V1 = "2026.01.01.1";
const V2 = "2026.02.01.1";
const REGISTRY = "https://registry.test";
const ARCHIVE_HOST = "https://archives.test";

const buildArchive = (version: string) =>
  buildExtensionArchive(EXTENSION, version);

const registry = (
  archives: Map<string, Uint8Array>,
  latest: { version: string },
) =>
  registryHandler({
    name: EXTENSION,
    archives,
    latest,
    registry: REGISTRY,
    archiveHost: ARCHIVE_HOST,
  });

async function withV3Registry(
  latest: { version: string },
  fn: (repos: RowRepos, datastorePath: string) => Promise<void>,
  v1Archive?: Uint8Array,
): Promise<void> {
  const archives = new Map([
    [V1, v1Archive ?? await buildArchive(V1)],
    [V2, await buildArchive(V2)],
  ]);
  const home = await Deno.makeTempDir({ prefix: "swamp_3279_home_" });
  try {
    await linkSharedSwampDenoCache(home);
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_CLUB_URL: REGISTRY,
        HOME: home,
        SWAMP_HOME: home,
        SWAMP_CONFIG_DIR: join(home, ".config", "swamp"),
      },
      () =>
        withMockedFetch(
          registry(archives, latest),
          () => withV3RowRepos({ managedConfig: true }, fn),
        ),
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(home, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(home, { recursive: true });
    }
  }
}

function cli(repos: RowRepos, ...args: string[]): string[] {
  return [...args, "--repo-dir", repos.repoA, "--json"];
}

async function lockfileEntries(repoDir: string): Promise<string[]> {
  const text = await Deno.readTextFile(
    swampPath(repoDir, "config", "upstream_extensions.json"),
  );
  const entries = JSON.parse(text) as Record<string, { version: string }>;
  return Object.entries(entries).map(([name, entry]) =>
    `${name}@${entry.version}`
  ).sort();
}

/**
 * pulled extension sources (config/pulled-extensions/) are each checkout's own,
 * so they are left out of the comparison
 */
async function assertLockfileShared(
  repos: RowRepos,
  datastorePath: string,
  label: string,
  expected: string,
): Promise<void> {
  const b = openV3Datastore({ repoDir: repos.repoB, datastorePath });
  try {
    await b.catchUp();
  } finally {
    await b.close();
  }
  const shared = async (repoDir: string) =>
    new Map(
      [...await datastoreRecords(repoDir)].filter(([rel]) =>
        !rel.startsWith("config/pulled-extensions/")
      ),
    );
  const writer = await shared(repos.repoA);
  assert(writer.size > 0, `${label}: the writer committed nothing`);
  assertEquals(await shared(repos.repoB), writer, label);
  assertEquals(await lockfileEntries(repos.repoB), [expected]);
}

Deno.test({
  name: "v3 extension lockfile: CLI extension pull commits the new entry",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withV3Registry({ version: V1 }, async (repos, datastorePath) => {
      await runCli({
        args: cli(repos, "extension", "pull", `${EXTENSION}@${V1}`),
      });
      await assertLockfileShared(
        repos,
        datastorePath,
        "cli pull",
        `${EXTENSION}@${V1}`,
      );
    });
  },
});

Deno.test({
  name: "v3 extension lockfile: serve extension.pull commits the new entry",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withV3Registry({ version: V1 }, async (repos, datastorePath) => {
      await runServe(serveCtx(repos), {
        type: "extension.pull",
        payload: { extensionName: `${EXTENSION}@${V1}` },
      });
      await assertLockfileShared(
        repos,
        datastorePath,
        "serve pull",
        `${EXTENSION}@${V1}`,
      );
    });
  },
});

Deno.test({
  name:
    "v3 extension lockfile: CLI and serve extension update commit the upgraded entry",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    for (const composition of ["cli", "serve"] as const) {
      const latest = { version: V1 };
      await withV3Registry(latest, async (repos, datastorePath) => {
        await runCli({
          args: cli(repos, "extension", "pull", `${EXTENSION}@${V1}`),
        });
        latest.version = V2;
        if (composition === "cli") {
          await runCli({ args: cli(repos, "extension", "update", EXTENSION) });
        } else {
          await runServe(serveCtx(repos), {
            type: "extension.update",
            payload: { extensionName: EXTENSION },
          });
        }
        await assertLockfileShared(
          repos,
          datastorePath,
          `${composition} update`,
          `${EXTENSION}@${V2}`,
        );
      });
    }
  },
});

Deno.test({
  name:
    "v3 extension lockfile: doctor extensions --repair applies on v3 and the lockfile stays committed",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withV3Registry({ version: V1 }, async (repos, datastorePath) => {
      await runCli({
        args: cli(repos, "extension", "pull", `${EXTENSION}@${V1}`),
      });
      // The pulled sources are the checkout's own; remove them so the
      // repair has something to fix.
      await Deno.remove(swampPath(repos.repoA, "pulled-extensions"), {
        recursive: true,
      }).catch(() => {});
      await Deno.remove(
        swampPath(repos.repoA, "config", "pulled-extensions"),
        { recursive: true },
      ).catch(() => {});
      // doctor reports the missing source it found, so it exits 1 even
      // when its repair re-pulled the extension.
      const output: string[] = [];
      await runCliRejecting(
        { args: cli(repos, "doctor", "extensions", "--repair") },
        output,
      );
      const report = JSON.parse(output.join("\n"));
      assertEquals(report.repairReport.mode, "applied");
      assertStringIncludes(output.join("\n"), EXTENSION);
      await assertLockfileShared(
        repos,
        datastorePath,
        "doctor repair",
        `${EXTENSION}@${V1}`,
      );
    });
  },
});

const DEPENDENCY = "@test/lockpub-v3-dep";

const UPDATE_ONLY = grant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "swamp/extension-update" },
});

const MODEL_ADMIN = grant({
  actions: ["admin"],
  resource: { kind: "model", pattern: "*" },
});

/** V2 of the extension declares a dependency the lockfile does not list */
async function withDependencyRegistry(
  fn: (repos: RowRepos) => Promise<void>,
): Promise<void> {
  const latest = { version: V1 };
  const extension = registryHandler({
    name: EXTENSION,
    archives: new Map([
      [V1, await buildArchive(V1)],
      [V2, await buildExtensionArchive(EXTENSION, V2, [DEPENDENCY])],
    ]),
    latest,
    registry: REGISTRY,
    archiveHost: ARCHIVE_HOST,
  });
  const dependency = registryHandler({
    name: DEPENDENCY,
    archives: new Map([[V1, await buildExtensionArchive(DEPENDENCY, V1)]]),
    latest: { version: V1 },
    registry: REGISTRY,
    archiveHost: ARCHIVE_HOST,
  });
  const home = await Deno.makeTempDir({ prefix: "swamp_5330_home_" });
  try {
    await linkSharedSwampDenoCache(home);
    await withMockedEnv(
      {
        ...UNSET_ENV,
        SWAMP_CLUB_URL: REGISTRY,
        HOME: home,
        SWAMP_HOME: home,
        SWAMP_CONFIG_DIR: join(home, ".config", "swamp"),
      },
      () =>
        withMockedFetch(
          (request) => {
            const path = decodeURIComponent(new URL(request.url).pathname);
            return path.includes(DEPENDENCY)
              ? dependency(request)
              : extension(request);
          },
          () =>
            withV3RowRepos({ managedConfig: true }, async (repos) => {
              await runCli({
                args: cli(repos, "extension", "pull", `${EXTENSION}@${V1}`),
              });
              latest.version = V2;
              await fn(repos);
            }),
        ),
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(home, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(home, { recursive: true });
    }
  }
}

async function updateAs(repos: RowRepos, grants: ReturnType<typeof grant>[]) {
  return await sendRequest(serveCtx(repos, { grants }), {
    type: "extension.update",
    id: crypto.randomUUID(),
    payload: { extensionName: EXTENSION },
  });
}

Deno.test({
  name:
    "extension update grant: serve refuses an update that would add a dependency, and keeps the old version",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withDependencyRegistry(async (repos) => {
      const frames = await updateAs(repos, [UPDATE_ONLY]);
      assertStringIncludes(JSON.stringify(frames), "may not add an extension");
      assertEquals(await lockfileEntries(repos.repoA), [`${EXTENSION}@${V1}`]);
    });
  },
});

Deno.test({
  name:
    "extension update grant: a model-kind admin's update installs the new dependency",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withDependencyRegistry(async (repos) => {
      await updateAs(repos, [MODEL_ADMIN]);
      assertEquals(await lockfileEntries(repos.repoA), [
        `${DEPENDENCY}@${V1}`,
        `${EXTENSION}@${V2}`,
      ]);
    });
  },
});

Deno.test({
  name:
    "v3 extension lockfile: repo upgrade restores into this checkout's own tool dir and leaves the shared entry as it is (swamp-club#6291)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const skill = "lockpub-skill";
    const archive = await buildExtensionArchive(
      EXTENSION,
      V1,
      [],
      undefined,
      skill,
    );
    await withV3Registry({ version: V1 }, async (repos) => {
      const marker = join(repos.repoA, ".swamp.yaml");
      const setTool = async (tool: string) =>
        await Deno.writeTextFile(
          marker,
          (await Deno.readTextFile(marker)).replace(
            /^tools:.*\n(?: +- .*\n)*/m,
            `tools:\n  - ${tool}\n`,
          ),
        );
      await setTool("claude");
      await runCli({
        args: cli(repos, "extension", "pull", `${EXTENSION}@${V1}`),
      });
      const lockfile = swampPath(
        repos.repoA,
        "config",
        "upstream_extensions.json",
      );
      const shared = await Deno.readTextFile(lockfile);
      assertStringIncludes(shared, `.claude/skills/${skill}`);

      await setTool("kiro");
      await Deno.remove(join(repos.repoA, ".claude"), { recursive: true });
      const upgrade = new Command()
        .globalOption("--json", "JSON output")
        .command("cmd", repoUpgradeCommand);
      const log = console.log;
      console.log = () => {};
      try {
        await upgrade.parse(["cmd", repos.repoA, "--json"]);
      } finally {
        console.log = log;
      }

      await Deno.stat(join(repos.repoA, ".kiro", "skills", skill, "SKILL.md"));
      assertEquals(await Deno.readTextFile(lockfile), shared);
    }, archive);
  },
});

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

import "../src/domain/models/models.ts";
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { openV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { plantV3WriterLease } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import {
  createPinnedExtensionInstaller,
  restoreAbsentPinnedExtensions,
} from "../src/cli/managed_config_sync.ts";
import { enumeratePulledExtensionDirs } from "../src/libswamp/extensions/enumerate_pulled.ts";
import { type RowRepos, runCli, UNSET_ENV } from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";
import { linkSharedSwampDenoCache } from "./test_helpers.ts";
import {
  buildExtensionArchive,
  registryHandler,
} from "./extension_registry_fixture.ts";

await initializeLogging({});

const EXTENSION = "@test/boot-restore";
const V1 = "2026.01.01.1";
const REGISTRY = "https://registry.test";
const ARCHIVE_HOST = "https://archives.test";
const WORKFLOW = stringifyYaml({
  id: crypto.randomUUID(),
  name: "boot-restore-heartbeat",
  version: 1,
  jobs: [{
    name: "beat",
    steps: [{
      name: "run",
      task: { type: "model_method", modelIdOrName: "thing", methodName: "run" },
    }],
  }],
});

const buildArchive = (marker = "") =>
  buildExtensionArchive(EXTENSION, V1, [], WORKFLOW + marker);

async function withPulledExtension(
  archives: Map<string, Uint8Array>,
  fn: (repos: RowRepos, datastorePath: string) => Promise<void>,
): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "swamp_5674_home_" });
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
          registryHandler({
            name: EXTENSION,
            archives,
            latest: { version: V1 },
            registry: REGISTRY,
            archiveHost: ARCHIVE_HOST,
          }),
          () =>
            withV3RowRepos({ managedConfig: true }, async (repos, path) => {
              await runCli({
                args: [
                  "extension",
                  "pull",
                  `${EXTENSION}@${V1}`,
                  "--repo-dir",
                  repos.repoA,
                  "--json",
                ],
              });
              await fn(repos, path);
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

/** the empty second checkout as a serve boots it: open, catch up, restore */
async function bootSecondCheckout(
  repos: RowRepos,
  datastorePath: string,
): Promise<{ lockfilePath: string; restore: () => Promise<string[]> }> {
  await requireInitializedRepoUnlocked({
    repoDir: repos.repoB,
    outputMode: "json",
  });
  const b = openV3Datastore({ repoDir: repos.repoB, datastorePath });
  try {
    await b.catchUp();
  } finally {
    await b.close();
  }
  const lockfilePath = swampPath(
    repos.repoB,
    "config",
    "upstream_extensions.json",
  );
  return {
    lockfilePath,
    restore: () =>
      restoreAbsentPinnedExtensions({
        repoDir: repos.repoB,
        lockfilePath,
        localLockfilePath: undefined,
        install: createPinnedExtensionInstaller(repos.repoB, lockfilePath),
      }),
  };
}

async function commitCount(datastorePath: string, repoDir: string) {
  const handle = openV3Datastore({ repoDir, datastorePath });
  try {
    await handle.catchUp();
    return (await handle.commitStore.changesSince(0, 100_000)).length;
  } finally {
    await handle.close();
  }
}

async function markServerUrl(lockfilePath: string): Promise<string> {
  const entries = JSON.parse(await Deno.readTextFile(lockfilePath));
  entries[EXTENSION].serverUrl = "https://pinned.example.invalid";
  const text = JSON.stringify(entries, null, 2) + "\n";
  await Deno.writeTextFile(lockfilePath, text);
  return text;
}

const extensionRoot = (repoDir: string) =>
  swampPath(repoDir, "config", "pulled-extensions", "@test", "boot-restore");

Deno.test({
  name:
    "serve boot restore: an empty checkout restores a pinned extension while another process holds the writer lease, and changes nothing shared",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const archives = new Map([[V1, await buildArchive()]]);
    await withPulledExtension(archives, async (repos, datastorePath) => {
      const { lockfilePath, restore } = await bootSecondCheckout(
        repos,
        datastorePath,
      );
      // a rewrite would replace serverUrl with this process's registry URL
      const published = await markServerUrl(lockfilePath);
      const commitsBefore = await commitCount(datastorePath, repos.repoB);
      const taker = await plantV3WriterLease(datastorePath, { pid: Deno.pid });
      try {
        assertEquals(await restore(), [EXTENSION]);
      } finally {
        await taker.release();
      }

      const root = extensionRoot(repos.repoB);
      assertEquals(
        await Deno.readTextFile(join(root, "workflows", "w.yaml")),
        WORKFLOW,
      );
      assert(
        (await enumeratePulledExtensionDirs(
          lockfilePath,
          repos.repoB,
          "workflows",
        )).some((dir) => dir.startsWith(root)),
        "the restored extension's workflow dir is enumerated",
      );
      assertEquals(await Deno.readTextFile(lockfilePath), published);
      assertEquals(
        await commitCount(datastorePath, repos.repoB),
        commitsBefore,
      );
    });
  },
});

Deno.test({
  name:
    "serve boot restore: an archive that does not match the pinned checksum is refused and the extension stays absent",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const archives = new Map([[V1, await buildArchive()]]);
    await withPulledExtension(archives, async (repos, datastorePath) => {
      const { lockfilePath, restore } = await bootSecondCheckout(
        repos,
        datastorePath,
      );
      const published = await markServerUrl(lockfilePath);
      archives.set(V1, await buildArchive("# tampered\n"));

      assertEquals(await restore(), [EXTENSION]);

      assertEquals(
        await Deno.stat(extensionRoot(repos.repoB)).then(
          () => true,
          () => false,
        ),
        false,
      );
      assertEquals(await Deno.readTextFile(lockfilePath), published);
    });
  },
});

Deno.test({
  name:
    "serve boot restore: an extension already on disk with a local edit is left as it is",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const archives = new Map([[V1, await buildArchive()]]);
    await withPulledExtension(archives, async (repos, datastorePath) => {
      const { restore } = await bootSecondCheckout(repos, datastorePath);
      assertEquals(await restore(), [EXTENSION]);
      const model = join(extensionRoot(repos.repoB), "models", "m.ts");
      await Deno.writeTextFile(model, "// edited on this host\n");

      assertEquals(await restore(), []);

      assertEquals(await Deno.readTextFile(model), "// edited on this host\n");
    });
  },
});

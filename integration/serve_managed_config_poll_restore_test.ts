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
import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { openV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  refreshExtensionWorkflowDirs,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import {
  createPinnedExtensionInstaller,
  POLLER_RESTORE_REMEDY,
  restorePinnedExtensions,
} from "../src/cli/managed_config_sync.ts";
import { ExtensionWorkflowRepository } from "../src/infrastructure/persistence/extension_workflow_repository.ts";
import { createManagedConfigExtensionReloader } from "../src/serve/managed_config_extension_reloader.ts";
import type { ExtensionReloadResult } from "../src/serve/extension_reload.ts";
import { type RowRepos, runCli, UNSET_ENV } from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";
import { linkSharedSwampDenoCache } from "./test_helpers.ts";
import {
  buildExtensionArchive,
  registryHandler,
} from "./extension_registry_fixture.ts";

await initializeLogging({});

const EXTENSION = "@test/poll-restore";
const V1 = "2026.01.01.1";
const V2 = "2026.02.01.1";
const REGISTRY = "https://registry.test";
const ARCHIVE_HOST = "https://archives.test";
const WORKFLOW_NAME = "poll-restore-heartbeat";

const workflow = (version: string) =>
  stringifyYaml({
    id: crypto.randomUUID(),
    name: WORKFLOW_NAME,
    description: `shipped in ${version}`,
    version: 1,
    jobs: [{
      name: "beat",
      steps: [{
        name: "run",
        task: {
          type: "model_method",
          modelIdOrName: "thing",
          methodName: "run",
        },
      }],
    }],
  });

const archiveFor = (version: string, marker = "") =>
  buildExtensionArchive(EXTENSION, version, [], workflow(version) + marker);

// the registry's latest moves with each pull, as a publish would move it
const latest = { version: V1 };

async function withTeam(
  archives: Map<string, Uint8Array>,
  fn: (repos: RowRepos, datastorePath: string) => Promise<void>,
): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "swamp_5958_home_" });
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
            latest,
            registry: REGISTRY,
            archiveHost: ARCHIVE_HOST,
          }),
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

async function pullOnLeader(repos: RowRepos, version: string): Promise<void> {
  latest.version = version;
  await runCli({
    args: [
      "extension",
      "pull",
      `${EXTENSION}@${version}`,
      "--repo-dir",
      repos.repoA,
      "--json",
    ],
  });
}

async function updateOnLeader(repos: RowRepos, version: string): Promise<void> {
  latest.version = version;
  await runCli({
    args: [
      "extension",
      "update",
      EXTENSION,
      "--repo-dir",
      repos.repoA,
      "--json",
    ],
  });
}

// what a follower's commit feed does: the tier lockfile arrives, sources do not
async function catchUpFollower(
  repos: RowRepos,
  datastorePath: string,
): Promise<void> {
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
}

function followerReloader(repos: RowRepos) {
  const lockfilePath = swampPath(
    repos.repoB,
    "config",
    "upstream_extensions.json",
  );
  const workflows = new ExtensionWorkflowRepository(
    join(repos.repoB, "workflows"),
    [],
  );
  const reload = createManagedConfigExtensionReloader({
    restore: (signal) =>
      restorePinnedExtensions({
        repoDir: repos.repoB,
        lockfilePath,
        localLockfilePath: undefined,
        install: createPinnedExtensionInstaller(repos.repoB, lockfilePath),
        signal,
        logFailures: false,
        remedy: POLLER_RESTORE_REMEDY,
      }),
    reload: async (): Promise<ExtensionReloadResult> => {
      await refreshExtensionWorkflowDirs(workflows, repos.repoB, lockfilePath);
      return { status: "ok", errors: [] };
    },
  });
  return {
    reload: () => reload(new AbortController().signal),
    workflowDescription: async () =>
      (await workflows.findAll()).find((w) => w.name === WORKFLOW_NAME)
        ?.description,
  };
}

const manifestPath = (repoDir: string) =>
  swampPath(
    repoDir,
    "config",
    "pulled-extensions",
    "@test",
    "poll-restore",
    "manifest.yaml",
  );

Deno.test({
  name:
    "config poller reload: a follower fetches an extension another node pulled, and its workflows load without a restart",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const archives = new Map([[V1, await archiveFor(V1)]]);
    await withTeam(archives, async (repos, datastorePath) => {
      const follower = followerReloader(repos);
      await catchUpFollower(repos, datastorePath);
      assertEquals(await follower.reload(), { status: "ok", errors: [] });
      assertEquals(await follower.workflowDescription(), undefined);

      await pullOnLeader(repos, V1);
      await catchUpFollower(repos, datastorePath);

      assertEquals(await follower.reload(), { status: "ok", errors: [] });
      assertEquals(await follower.workflowDescription(), `shipped in ${V1}`);
    });
  },
});

Deno.test({
  name:
    "config poller reload: a follower holding an older version moves to the version another node pinned",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const archives = new Map([
      [V1, await archiveFor(V1)],
      [V2, await archiveFor(V2)],
    ]);
    await withTeam(archives, async (repos, datastorePath) => {
      const follower = followerReloader(repos);
      await pullOnLeader(repos, V1);
      await catchUpFollower(repos, datastorePath);
      assertEquals(await follower.reload(), { status: "ok", errors: [] });
      assertEquals(await follower.workflowDescription(), `shipped in ${V1}`);

      await updateOnLeader(repos, V2);
      await catchUpFollower(repos, datastorePath);

      assertEquals(await follower.reload(), { status: "ok", errors: [] });
      assertStringIncludes(
        await Deno.readTextFile(manifestPath(repos.repoB)),
        V2,
      );
      assertEquals(await follower.workflowDescription(), `shipped in ${V2}`);
    });
  },
});

Deno.test({
  name:
    "config poller reload: a newer version that fails to fetch fails the reload and leaves the older version loaded",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const archives = new Map([
      [V1, await archiveFor(V1)],
      [V2, await archiveFor(V2)],
    ]);
    await withTeam(archives, async (repos, datastorePath) => {
      const follower = followerReloader(repos);
      await pullOnLeader(repos, V1);
      await catchUpFollower(repos, datastorePath);
      await follower.reload();
      await updateOnLeader(repos, V2);
      await catchUpFollower(repos, datastorePath);
      archives.set(V2, await archiveFor(V2, "# tampered\n"));

      const result = await follower.reload();

      assertEquals(result.status, "failed");
      assertStringIncludes(result.errors.join("\n"), `${EXTENSION}@${V2}`);
      assertStringIncludes(result.errors.join("\n"), POLLER_RESTORE_REMEDY);
      assertStringIncludes(
        await Deno.readTextFile(manifestPath(repos.repoB)),
        V1,
      );
      assertEquals(await follower.workflowDescription(), `shipped in ${V1}`);
    });
  },
});

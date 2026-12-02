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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  clearAfterPull,
  findLocalEditsBeforePull,
} from "./clear_superseded_local_entries.ts";
import type { InstallResult } from "./pull.ts";
import { registerManagedConfig } from "../../infrastructure/persistence/paths.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { readInstalledExtensionDigest } from "../../infrastructure/persistence/installed_extension_digest_reader.ts";
import type { RepoMarkerData } from "../../infrastructure/persistence/repo_marker_repository.ts";

const marker = {
  swampVersion: "test",
  initializedAt: "2026-01-01T00:00:00.000Z",
  repoId: "test",
  datastore: { type: "@acme/s3-datastore", managedConfig: true },
} as unknown as RepoMarkerData;

interface Repo {
  repoDir: string;
  sharedPath: string;
  inRepoPath: string;
  pulledRoot: string;
}

async function withManagedRepo(
  fn: (repo: Repo) => Promise<void>,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp_clear_local_" });
  try {
    const base = join(repoDir, "base");
    await Deno.mkdir(base, { recursive: true });
    registerManagedConfig(repoDir, true, base);
    const inRepoPath = join(
      repoDir,
      ".swamp",
      "config",
      "upstream_extensions.json",
    );
    await Deno.mkdir(join(repoDir, ".swamp", "config"), { recursive: true });
    await withMockedEnv({ SWAMP_DATASTORE: undefined }, () =>
      fn({
        repoDir,
        sharedPath: join(base, "upstream_extensions.json"),
        inRepoPath,
        pulledRoot: join(repoDir, ".swamp", "config", "pulled-extensions"),
      }));
  } finally {
    await Deno.remove(repoDir, { recursive: true }).catch(() => {});
  }
}

function entry(version: string, files: string[], filesChecksum?: string) {
  return {
    version,
    pulledAt: "2026-01-01T00:00:00.000Z",
    files,
    ...(filesChecksum ? { filesChecksum } : {}),
  };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await Deno.writeTextFile(path, JSON.stringify(value, null, 2));
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await Deno.readTextFile(path));
}

async function installTree(
  pulledRoot: string,
  name: string,
  manifest: string,
  extra: Record<string, string> = {},
): Promise<void> {
  const root = join(pulledRoot, name);
  await Deno.mkdir(join(root, "datastores"), { recursive: true });
  await Deno.writeTextFile(join(root, "manifest.yaml"), manifest);
  for (const [rel, content] of Object.entries(extra)) {
    await Deno.mkdir(join(root, rel, ".."), { recursive: true });
    await Deno.writeTextFile(join(root, rel), content);
  }
}

function result(name: string, version: string, deps: InstallResult[] = []) {
  return { name, version, dependencyResults: deps } as unknown as InstallResult;
}

const SKILL = ".swamp/pulled-extensions/skills/widget";

Deno.test("clearAfterPull: removes a shared name from this checkout's lockfile and its replaced skills dir", async () => {
  await withManagedRepo(
    async ({ repoDir, sharedPath, inRepoPath, pulledRoot }) => {
      await installTree(pulledRoot, "@acme/widget", "name: '@acme/widget'\n", {
        "models/widget.ts": "export {}",
      });
      await Deno.mkdir(join(repoDir, SKILL), { recursive: true });
      await Deno.writeTextFile(join(repoDir, SKILL, "SKILL.md"), "old");
      const own =
        ".swamp/config/pulled-extensions/@acme/widget/models/widget.ts";
      await writeJson(inRepoPath, { "@acme/widget": entry("1", [own, SKILL]) });
      await writeJson(sharedPath, { "@acme/widget": entry("2", [own]) });

      const out = await clearAfterPull({
        repoDir,
        marker,
        result: result("@acme/widget", "2"),
        lockfileWrite: { lockfilePath: sharedPath, publish: true },
      });

      assertEquals(out.cleared, ["@acme/widget"]);
      assertEquals(out.swept, [SKILL]);
      assertEquals(out.versionChanges, [
        { name: "@acme/widget", localVersion: "1", sharedVersion: "2" },
      ]);
      assertEquals(await readJson(inRepoPath), {});
      assertEquals(
        await Deno.readTextFile(
          join(pulledRoot, "@acme/widget/models/widget.ts"),
        ),
        "export {}",
      );
      assertEquals(
        await Deno.stat(join(repoDir, SKILL)).then(() => true, () => false),
        false,
      );
    },
  );
});

Deno.test("clearAfterPull: clears nothing when the pull was cancelled, unpublished or wrote one shared file", async () => {
  await withManagedRepo(async ({ repoDir, sharedPath, inRepoPath }) => {
    await writeJson(inRepoPath, { "@acme/widget": entry("1", []) });
    await writeJson(sharedPath, { "@acme/widget": entry("1", []) });
    for (
      const input of [
        {
          result: undefined,
          lockfileWrite: { lockfilePath: sharedPath, publish: true },
        },
        {
          result: result("@acme/widget", "1"),
          lockfileWrite: { lockfilePath: sharedPath, publish: false },
        },
        {
          result: result("@acme/widget", "1"),
          lockfileWrite: { lockfilePath: inRepoPath, publish: true },
        },
      ]
    ) {
      const out = await clearAfterPull({ repoDir, marker, ...input });
      assertEquals(out.cleared, []);
    }
    assertEquals(Object.keys(await readJson(inRepoPath)), ["@acme/widget"]);
  });
});

Deno.test("clearAfterPull: keeps a name the shared lockfile does not hold", async () => {
  await withManagedRepo(async ({ repoDir, sharedPath, inRepoPath }) => {
    await writeJson(inRepoPath, { "@acme/widget": entry("1", []) });
    await writeJson(sharedPath, {});
    const out = await clearAfterPull({
      repoDir,
      marker,
      result: result("@acme/widget", "1"),
      lockfileWrite: { lockfilePath: sharedPath, publish: true },
    });
    assertEquals(out.cleared, []);
  });
});

Deno.test("clearAfterPull: a skills dir a remaining entry claims survives, and one shared by two cleared entries is swept", async () => {
  await withManagedRepo(
    async ({ repoDir, sharedPath, inRepoPath, pulledRoot }) => {
      await installTree(
        pulledRoot,
        "@acme/widget",
        "name: '@acme/widget'\ndependencies: ['@acme/lib']\n",
      );
      await installTree(pulledRoot, "@acme/lib", "name: '@acme/lib'\n");
      const shared = ".swamp/pulled-extensions/skills/common";
      const keptDir = ".swamp/pulled-extensions/skills/kept";
      for (const dir of [shared, keptDir]) {
        await Deno.mkdir(join(repoDir, dir), { recursive: true });
      }
      await writeJson(inRepoPath, {
        "@acme/widget": entry("1", [shared, keptDir]),
        "@acme/lib": entry("1", [shared]),
        "@acme/other": entry("1", [keptDir]),
      });
      await writeJson(sharedPath, {
        "@acme/widget": entry("1", []),
        "@acme/lib": entry("1", []),
      });

      const out = await clearAfterPull({
        repoDir,
        marker,
        result: result("@acme/widget", "1", [result("@acme/lib", "1")]),
        lockfileWrite: { lockfilePath: sharedPath, publish: true },
      });

      assertEquals(out.cleared.sort(), ["@acme/lib", "@acme/widget"]);
      assertEquals(out.swept, [shared]);
      assertEquals(
        await Deno.stat(join(repoDir, keptDir)).then(() => true),
        true,
      );
      assertEquals(Object.keys(await readJson(inRepoPath)), ["@acme/other"]);
    },
  );
});

Deno.test("clearAfterPull: never follows a link on the swept path", async () => {
  await withManagedRepo(
    async ({ repoDir, sharedPath, inRepoPath, pulledRoot }) => {
      await installTree(pulledRoot, "@acme/widget", "name: '@acme/widget'\n");
      const target = join(repoDir, ".claude", "skills");
      await Deno.mkdir(join(target, "widget"), { recursive: true });
      await Deno.writeTextFile(join(target, "widget", "SKILL.md"), "mine");
      await Deno.mkdir(join(repoDir, ".swamp", "pulled-extensions"), {
        recursive: true,
      });
      await Deno.symlink(
        target,
        join(repoDir, ".swamp", "pulled-extensions", "skills"),
        {
          type: "dir",
        },
      );
      await writeJson(inRepoPath, { "@acme/widget": entry("1", [SKILL]) });
      await writeJson(sharedPath, { "@acme/widget": entry("1", []) });

      const out = await clearAfterPull({
        repoDir,
        marker,
        result: result("@acme/widget", "1"),
        lockfileWrite: { lockfilePath: sharedPath, publish: true },
      });

      assertEquals(out.swept, []);
      assertEquals(out.warnings.length, 1);
      assertEquals(
        await Deno.readTextFile(join(target, "widget", "SKILL.md")),
        "mine",
      );
    },
  );
});

Deno.test("clearAfterPull: keeps an extension shipping datastore code and its dependencies, clears one with an empty datastores dir", async () => {
  await withManagedRepo(
    async ({ repoDir, sharedPath, inRepoPath, pulledRoot }) => {
      await installTree(
        pulledRoot,
        "@acme/store",
        "name: '@acme/store'\nversion: '1'\ndependencies: ['@acme/store-lib@^1']\n",
        { "datastores/store.ts": "export {}" },
      );
      await installTree(
        pulledRoot,
        "@acme/store-lib",
        "name: '@acme/store-lib'\n",
      );
      await installTree(pulledRoot, "@acme/widget", "name: '@acme/widget'\n");
      await writeJson(inRepoPath, {
        "@acme/store": entry("1", []),
        "@acme/store-lib": entry("1", []),
        "@acme/widget": entry("1", []),
      });
      await writeJson(sharedPath, {
        "@acme/store": entry("1", []),
        "@acme/store-lib": entry("1", []),
        "@acme/widget": entry("1", []),
      });

      const out = await clearAfterPull({
        repoDir,
        marker,
        result: result("@acme/widget", "1", [
          result("@acme/store", "1"),
          result("@acme/store-lib", "1"),
        ]),
        lockfileWrite: { lockfilePath: sharedPath, publish: true },
      });

      assertEquals(out.cleared, ["@acme/widget"]);
      assertEquals(
        Object.keys(await readJson(inRepoPath)).sort(),
        ["@acme/store", "@acme/store-lib"],
      );
    },
  );
});

Deno.test("clearAfterPull: keeps everything when a kept extension's manifest cannot be read", async () => {
  await withManagedRepo(
    async ({ repoDir, sharedPath, inRepoPath, pulledRoot }) => {
      await installTree(
        pulledRoot,
        "@acme/store",
        "name: '@acme/store'\nversion: '1'\ndependencies: not-a-list\n",
        {
          "datastores/store.ts": "export {}",
        },
      );
      await installTree(pulledRoot, "@acme/widget", "name: '@acme/widget'\n");
      await writeJson(inRepoPath, { "@acme/widget": entry("1", []) });
      await writeJson(sharedPath, { "@acme/widget": entry("1", []) });

      const out = await clearAfterPull({
        repoDir,
        marker,
        result: result("@acme/widget", "1"),
        lockfileWrite: { lockfilePath: sharedPath, publish: true },
      });

      assertEquals(out.cleared, []);
      assertEquals(out.warnings.length, 1);
    },
  );
});

Deno.test("findLocalEditsBeforePull: names an in-repo-only extension whose files were edited", async () => {
  await withManagedRepo(
    async ({ repoDir, sharedPath, inRepoPath, pulledRoot }) => {
      await installTree(pulledRoot, "@acme/widget", "name: '@acme/widget'\n", {
        "models/widget.ts": "export {}",
      });
      const checksum = await readInstalledExtensionDigest(
        join(pulledRoot, "@acme/widget"),
      );
      await writeJson(inRepoPath, {
        "@acme/widget": entry("1", [], checksum ?? undefined),
      });
      await writeJson(sharedPath, {});
      const input = {
        repoDir,
        marker,
        target: "@acme/widget",
        lockfileWrite: { lockfilePath: sharedPath, publish: true },
      };

      assertEquals(await findLocalEditsBeforePull(input), []);
      await Deno.writeTextFile(
        join(pulledRoot, "@acme/widget/models/widget.ts"),
        "edited",
      );
      assertEquals(await findLocalEditsBeforePull(input), ["@acme/widget"]);
    },
  );
});

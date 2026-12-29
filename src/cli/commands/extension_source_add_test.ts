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
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoService } from "../../domain/repo/repo_service.ts";
import {
  EXTENSION_KINDS,
  type ExtensionKind,
} from "../../domain/repo/swamp_sources.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

async function withRepo(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-source-add-" });
  try {
    const homeDir = join(dir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(dir), { tools: [] });
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/**
 * `~` resolves to a home directory under `dir`, so the glob never walks the
 * real home, where another process can remove a directory mid-walk
 */
async function addWithOnly(dir: string, only: string): Promise<string> {
  const { extensionSourceAddCommand } = await import(
    "./extension_source_add.ts"
  );
  const home = join(dir, "test-home");
  await Deno.mkdir(home, { recursive: true });
  const originalLog = console.log;
  console.log = () => {};
  try {
    await withMockedEnv({ HOME: home, USERPROFILE: home }, () =>
      new Command()
        .globalOption("--json", "JSON output")
        .command("add", extensionSourceAddCommand)
        .parse([
          "add",
          "~/swamp-source-add-test-*",
          "--only",
          only,
          "--repo-dir",
          dir,
          "--json",
        ]));
  } finally {
    console.log = originalLog;
  }
  return await Deno.readTextFile(join(dir, ".swamp-sources.yaml"));
}

Deno.test("extension source add --only: behaviors is persisted as models (swamp-club#3410)", async () => {
  for (
    const [behaviorForm, modelForm] of [
      ["behaviors", "models"],
      ["behaviors,vaults", "models,vaults"],
      ["behaviors,models", "models"],
      ["vaults, behaviors", "vaults,models"],
    ]
  ) {
    let expected = "";
    await withRepo(async (dir) => {
      expected = await addWithOnly(dir, modelForm);
    });
    await withRepo(async (dir) => {
      assertEquals(
        await addWithOnly(dir, behaviorForm),
        expected,
        behaviorForm,
      );
    });
  }
});

Deno.test("extension source add --only: a model-spelled list is persisted as typed", async () => {
  await withRepo(async (dir) => {
    const written = await addWithOnly(dir, "models,models,vaults");
    assertStringIncludes(written, "- models\n      - models\n      - vaults");
  });
});

Deno.test("extension source add --only: behaviours is not a synonym and fails naming the value", async () => {
  await withRepo(async (dir) => {
    await assertRejects(
      () => addWithOnly(dir, "behaviours"),
      Error,
      "Unknown extension kind 'behaviours'",
    );
  });
});

const KIND_DIR_ENV = {
  SWAMP_MODELS_DIR: undefined,
  SWAMP_BEHAVIORS_DIR: undefined,
  SWAMP_VAULTS_DIR: undefined,
  SWAMP_DATASTORES_DIR: undefined,
  SWAMP_REPORTS_DIR: undefined,
  SWAMP_WEBHOOKS_DIR: undefined,
  SWAMP_AUDIT_SINKS_DIR: undefined,
  SWAMP_EVENT_SOURCES_DIR: undefined,
  SWAMP_WORKFLOWS_DIR: undefined,
};

const KIND_FILES: Record<ExtensionKind, readonly [string, string]> = {
  models: ["x.ts", "export const model = {};"],
  vaults: ["x.ts", "export const vault = {};"],
  datastores: ["x.ts", "export const datastore = {};"],
  reports: ["x.ts", "export const report = {};"],
  webhooks: ["x.ts", "export const webhook = {};"],
  auditSinks: ["x.ts", "export const auditSink = {};"],
  eventSources: ["x.ts", "export const eventSource = {};"],
  workflows: ["x.yaml", "name: x\njobs: []\n"],
};

Deno.test("extension source add --only: the help names every kind", async () => {
  const { extensionSourceAddCommand } = await import(
    "./extension_source_add.ts"
  );
  const description = extensionSourceAddCommand.getOption("only")?.description;
  for (const kind of ["behaviors", ...EXTENSION_KINDS]) {
    assertMatch(description ?? "", new RegExp(`\\b${kind}\\b`));
  }
});

Deno.test("extension source add: every default kind directory is refused", async () => {
  const { extensionSourceAddCommand } = await import(
    "./extension_source_add.ts"
  );
  await withRepo(async (dir) => {
    await Deno.mkdir(join(dir, "extensions"), { recursive: true });
    await Deno.symlink(join(dir, "extensions"), join(dir, "linked"), {
      type: "dir",
    });
    for (
      const [folder, [name, content]] of [
        ...Object.entries(KIND_FILES),
        ["behaviors", ["x.ts", "export const behavior = {};"]] as const,
      ]
    ) {
      const kindDir = join(dir, "extensions", folder);
      await Deno.mkdir(kindDir, { recursive: true });
      await Deno.writeTextFile(join(kindDir, name), content);
      for (
        const path of [
          `extensions/${folder}`,
          `extensions/${folder}/`,
          kindDir,
          `~/extensions/${folder}`,
          `linked/${folder}`,
        ]
      ) {
        await withMockedEnv(
          { ...KIND_DIR_ENV, HOME: dir, USERPROFILE: dir },
          () =>
            assertRejects(
              () =>
                new Command()
                  .globalOption("--json", "JSON output")
                  .command("add", extensionSourceAddCommand)
                  .parse(["add", path, "--repo-dir", dir, "--json"]),
              Error,
              "already scanned as a default extension directory",
              path,
            ),
        );
      }
    }
    await assertRejects(
      () => Deno.stat(join(dir, ".swamp-sources.yaml")),
      Deno.errors.NotFound,
    );
  });
});

Deno.test("extension source add: a dollar sign in a configured kind directory is not expanded", async () => {
  const { extensionSourceAddCommand } = await import(
    "./extension_source_add.ts"
  );
  await withRepo(async (dir) => {
    const vaults = join(dir, "other", "extensions", "vaults");
    await Deno.mkdir(vaults, { recursive: true });
    await Deno.writeTextFile(join(vaults, "x.ts"), "export const vault = {};");
    const originalLog = console.log;
    console.log = () => {};
    try {
      await withMockedEnv(
        {
          ...KIND_DIR_ENV,
          SWAMP_VAULTS_DIR: "ext/$SWAMP_TEST_UNSET",
          SWAMP_TEST_UNSET: undefined,
        },
        () =>
          new Command()
            .globalOption("--json", "JSON output")
            .command("add", extensionSourceAddCommand)
            .parse(["add", "other", "--repo-dir", dir, "--json"]),
      );
    } finally {
      console.log = originalLog;
    }
    assertStringIncludes(
      await Deno.readTextFile(join(dir, ".swamp-sources.yaml")),
      "- path: other",
    );
  });
});

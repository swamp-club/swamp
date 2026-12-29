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

import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { UserError } from "../../domain/errors.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoService } from "../../domain/repo/repo_service.ts";
import {
  type RepoMarkerData,
  RepoMarkerRepository,
} from "../../infrastructure/persistence/repo_marker_repository.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

interface InstallReport {
  entries: { name: string; status: string }[];
  failed: number;
}

async function runInstall(
  args: string[],
): Promise<{ report: InstallReport; exitCode: number }> {
  const { extensionInstallCommand } = await import("./extension_install.ts");
  const root = new Command()
    .globalOption("--json", "JSON output")
    .command("install", extensionInstallCommand);
  const printed: string[] = [];
  const originalLog = console.log;
  const previousExitCode = Deno.exitCode;
  console.log = (...data: unknown[]) => printed.push(data.join(" "));
  Deno.exitCode = 0;
  try {
    await root.parse(["install", ...args, "--json"]);
    const report = printed
      .map((line) => JSON.parse(line) as Partial<InstallReport>)
      .find((value) => typeof value.failed === "number") as InstallReport;
    return { report, exitCode: Deno.exitCode };
  } finally {
    console.log = originalLog;
    Deno.exitCode = previousExitCode;
  }
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-extension-install-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function runLocalInstall(
  lockfile: Record<string, unknown>,
  datastore?: (
    repoDir: string,
  ) => Promise<NonNullable<RepoMarkerData["datastore"]>>,
): Promise<{ report: InstallReport; exitCode: number }> {
  let result: { report: InstallReport; exitCode: number } | undefined;
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "test-home");
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir);
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    await Deno.mkdir(join(repoDir, "extensions", "models"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(repoDir, "extensions", "models", "upstream_extensions.json"),
      JSON.stringify(lockfile),
    );
    if (datastore !== undefined) {
      const markers = new RepoMarkerRepository();
      const path = RepoPath.create(repoDir);
      await markers.write(path, {
        ...(await markers.read(path))!,
        datastore: await datastore(repoDir),
      });
    }
    await withMockedEnv(
      {
        SWAMP_CLUB_URL: "https://swamp-club.invalid",
        SWAMP_HOME: homeDir,
        SWAMP_CONFIG_DIR: join(homeDir, ".config", "swamp"),
        XDG_CONFIG_HOME: join(homeDir, ".config"),
        XDG_DATA_HOME: join(homeDir, ".local", "share"),
        XDG_CACHE_HOME: join(homeDir, ".cache"),
        SWAMP_API_KEY: undefined,
        SWAMP_API_KEY_FILE: undefined,
        SWAMP_REPO_DIR: undefined,
      },
      () =>
        withMockedFetch(
          () => Promise.resolve(new Response("not found", { status: 404 })),
          async () => {
            result = await runInstall(["--repo-dir", repoDir]);
          },
        ),
    );
  });
  return result!;
}

Deno.test("extensionInstallCommand: sets exit code 1 after the report when a pinned extension is not in the registry", async () => {
  const { report, exitCode } = await runLocalInstall({
    "@acme/does-not-exist": {
      version: "2026.01.01.1",
      pulledAt: "2026-01-01T00:00:00.000Z",
      files: [".swamp/pulled-extensions/@acme/does-not-exist/manifest.yaml"],
    },
  });
  assertEquals(exitCode, 1);
  assertEquals(report.failed, 1);
  assertEquals(report.entries[0].name, "@acme/does-not-exist");
  assertEquals(report.entries[0].status, "failed");
});

Deno.test("extensionInstallCommand: leaves exit code 0 for an empty lockfile", async () => {
  const { report, exitCode } = await runLocalInstall({});
  assertEquals(exitCode, 0);
  assertEquals(report.failed, 0);
});

// a datastore path that is a file fails the moment the datastore is opened
const unopenable = (managedConfig: boolean) => async (repoDir: string) => {
  const path = join(repoDir, "not-a-directory");
  await Deno.writeTextFile(path, "");
  return { type: "filesystem", path, managedConfig };
};

Deno.test("extensionInstallCommand: opens no datastore when the lockfile is the checkout's own (swamp-club#6449)", async () => {
  const { exitCode } = await runLocalInstall({}, unopenable(false));
  assertEquals(exitCode, 0);
});

Deno.test("extensionInstallCommand: opens the datastore when managed config keeps the lockfile there (swamp-club#6449)", async () => {
  await assertRejects(
    () => runLocalInstall({}, unopenable(true)),
    UserError,
    "Datastore path is not a directory",
  );
});

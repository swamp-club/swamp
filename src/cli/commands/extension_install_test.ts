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
import { Command } from "@cliffy/command";
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoService } from "../../domain/repo/repo_service.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

interface InstallReport {
  entries: { name: string; status: string }[];
  failed: number;
}

function installServer(
  failed: number,
): { url: string; shutdown: () => Promise<void> } {
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (event) => {
        const request = JSON.parse(event.data as string) as {
          type: string;
          id: string;
        };
        socket.send(JSON.stringify({
          type: request.type,
          id: request.id,
          payload: {
            data: {
              entries: failed > 0
                ? [{
                  name: "@acme/missing",
                  status: "failed",
                  error: "not found",
                }]
                : [],
              installed: 0,
              migrated: 0,
              upToDate: 0,
              failed,
            },
          },
        }));
      };
      return response;
    },
  );
  return {
    url: `ws://127.0.0.1:${server.addr.port}`,
    shutdown: () => server.shutdown(),
  };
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

Deno.test("extensionInstallCommand: --server sets exit code 1 after the report when an extension failed", async () => {
  const server = installServer(1);
  try {
    const { report, exitCode } = await runInstall([
      "--server",
      server.url,
      "--token",
      "test.token",
    ]);
    assertEquals(exitCode, 1);
    assertEquals(report.failed, 1);
    assertEquals(report.entries[0].status, "failed");
  } finally {
    await server.shutdown();
  }
});

Deno.test("extensionInstallCommand: --server leaves exit code 0 when nothing failed", async () => {
  const server = installServer(0);
  try {
    const { report, exitCode } = await runInstall([
      "--server",
      server.url,
      "--token",
      "test.token",
    ]);
    assertEquals(exitCode, 0);
    assertEquals(report.failed, 0);
  } finally {
    await server.shutdown();
  }
});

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

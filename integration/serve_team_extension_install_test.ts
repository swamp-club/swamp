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
import { withMockedFetch } from "@swamp-club/swamp-testing";
import { registerCompletionTypes } from "../src/cli/completion_types.ts";
import { extensionInstallCommand } from "../src/cli/commands/extension_install.ts";
import { extensionPullCommand } from "../src/cli/commands/extension_pull.ts";
import {
  resetImplicitServeRouting,
  setImplicitServeRouting,
} from "../src/cli/remote_run.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  buildExtensionArchive,
  registryHandler,
} from "./extension_registry_fixture.ts";
import {
  type Client,
  endCommand,
  MEMBER,
  type Scratch,
  type Serve,
  serveEnv,
  withClientEnv,
  withScratch,
} from "./serve_upstream_fixtures.ts";
import {
  type CapturedLog,
  captureLogs,
} from "./remote_secrets_baseline_harness.ts";
import { linkSharedSwampDenoCache } from "./test_helpers.ts";

await initializeLogging({});

const EXTENSION = "@test/team-skill";
const V1 = "2026.01.01.1";
const V2 = "2026.02.01.1";
const SKILL = "team-skill";
const REGISTRY = "https://registry.test";
const ARCHIVE_HOST = "https://archives.test";
const PENDING = "managed-config-lockfile-unpublished";

interface Team {
  readonly serve: Serve;
  readonly admin: Client;
  readonly member: Client;
  run(
    who: "admin" | "member",
    command: "install" | "pull",
    args?: readonly string[],
    client?: Client,
  ): Promise<{ data?: Record<string, unknown>; error?: Error }>;
  /** commit requests sent to serve since the last call */
  commitRequests(): number;
}

async function useTool(client: Client, tool: string): Promise<void> {
  const path = join(client.repoDir, ".swamp.yaml");
  const marker = await Deno.readTextFile(path);
  assertStringIncludes(marker, "tools: []");
  await Deno.writeTextFile(
    path,
    marker.replace("tools: []", `tools:\n  - ${tool}`),
  );
}

async function runCommand(
  scratch: Scratch,
  serve: Serve,
  client: Client,
  home: string,
  token: string,
  command: "install" | "pull",
  args: readonly string[],
): Promise<{ data?: Record<string, unknown>; error?: Error }> {
  const env = {
    ...serveEnv(serve, token),
    SWAMP_CLUB_URL: REGISTRY,
    HOME: home,
    SWAMP_HOME: home,
  };
  const stdout: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => stdout.push(parts.join(" "));
  try {
    return await withClientEnv(
      scratch,
      env,
      ["extension", command],
      async () => {
        const root = registerCompletionTypes(new Command())
          .globalOption("--json", "JSON output");
        if (command === "install") root.command("cmd", extensionInstallCommand);
        else root.command("cmd", extensionPullCommand);
        setImplicitServeRouting(false);
        try {
          await root.parse([
            "cmd",
            ...args,
            "--json",
            "--repo-dir",
            client.repoDir,
          ]);
          // a pull prints more than one document, and no test reads them
          return command === "install"
            ? { data: JSON.parse(stdout.join("\n")) }
            : {};
        } catch (error) {
          return { error: error as Error };
        } finally {
          resetImplicitServeRouting();
          await endCommand();
        }
      },
    );
  } finally {
    console.log = log;
  }
}

async function withTeam(fn: (team: Team) => Promise<void>): Promise<void> {
  await withScratch(async (scratch) => {
    const home = join(scratch.dir, "home");
    await Deno.mkdir(home);
    await linkSharedSwampDenoCache(home);
    const serve = await scratch.serve({
      managedConfig: true,
      grants: [
        ...MEMBER.map((spec) => ({ ...spec, user: "alice" })),
        { user: "carol", actions: ["admin"], kind: "access", pattern: "*" },
      ],
    });
    const bucket = scratch.bucket();
    const admin = await scratch.client("admin", {
      bucket,
      managedConfig: true,
    });
    const member = await scratch.client("member", {
      bucket,
      managedConfig: true,
    });
    await useTool(admin, "claude");
    await useTool(member, "kiro");
    const archive = (version: string) =>
      buildExtensionArchive(EXTENSION, version, [], undefined, SKILL);
    const registry = registryHandler({
      name: EXTENSION,
      archives: new Map([[V1, await archive(V1)], [V2, await archive(V2)]]),
      latest: { version: V1 },
      registry: REGISTRY,
      archiveHost: ARCHIVE_HOST,
    });
    const realFetch = globalThis.fetch;
    let commits = 0;
    await withMockedFetch((request) => {
      const url = new URL(request.url);
      if (url.origin !== serve.origin) return registry(request);
      if (request.method === "POST" && url.pathname.endsWith("/commits")) {
        commits++;
      }
      return realFetch(request);
    }, () =>
      fn({
        serve,
        admin,
        member,
        run: (who, command, args = [], client) =>
          runCommand(
            scratch,
            serve,
            client ?? (who === "admin" ? admin : member),
            home,
            who === "admin" ? "carol-token" : "alice-token",
            command,
            args,
          ),
        commitRequests: () => {
          const count = commits;
          commits = 0;
          return count;
        },
      }));
  });
}

async function lockfileCommits(serve: Serve): Promise<number> {
  return (await serve.log()).filter((c) =>
    c.keys.some((key) => key.endsWith("upstream_extensions.json"))
  ).length;
}

async function exists(client: Client, ...path: string[]): Promise<boolean> {
  try {
    await Deno.stat(join(client.repoDir, ...path));
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function entryOf(
  client: Client,
): Promise<{ version: string; pulledAt: string; files: string[] }> {
  const text = await Deno.readTextFile(
    join(client.repoDir, ".swamp", "config", "upstream_extensions.json"),
  );
  return JSON.parse(text)[EXTENSION];
}

function warningsNaming(logs: CapturedLog[], text: string): number {
  return logs.filter((log) =>
    log.level === "warning" && log.text.includes(text) &&
    log.text.includes(EXTENSION)
  ).length;
}

function counts(data: Record<string, unknown> | undefined) {
  return {
    installed: data?.installed,
    upToDate: data?.upToDate,
    failed: data?.failed,
  };
}

Deno.test({
  name:
    "team extension install: a member without admin, using another tool, restores the pinned extension and changes no lockfile (swamp-club#6291)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTeam(async (team) => {
      const pulled = await team.run("admin", "pull", [`${EXTENSION}@${V1}`]);
      assertEquals(pulled.error, undefined);
      const before = await lockfileCommits(team.serve);
      assert(before > 0, "the admin's pull committed no lockfile");
      team.commitRequests();

      const first = await team.run("member", "install");
      assertEquals(first.error, undefined);
      assertEquals(counts(first.data), {
        installed: 1,
        upToDate: 0,
        failed: 0,
      });
      assert(await exists(team.member, ".kiro", "skills", SKILL, "SKILL.md"));
      assertEquals(await exists(team.member, ".swamp", PENDING), false);

      const second = await team.run("member", "install");
      assertEquals(second.error, undefined);
      assertEquals(counts(second.data), {
        installed: 0,
        upToDate: 1,
        failed: 0,
      });
      assertEquals(team.commitRequests(), 0);
      assertEquals(await lockfileCommits(team.serve), before);
    });
  },
});

Deno.test({
  name:
    "team extension install: a pull refused for lack of admin is sent once, leaves nothing pending and does not block the next install (swamp-club#6291)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTeam(async (team) => {
      assertEquals(
        (await team.run("admin", "pull", [`${EXTENSION}@${V1}`])).error,
        undefined,
      );
      team.commitRequests();

      const refused = await team.run("member", "pull", [
        `${EXTENSION}@${V2}`,
        "--force",
      ]);
      assertStringIncludes(refused.error?.message ?? "", "Only an admin");
      assertStringIncludes(refused.error?.message ?? "", EXTENSION);
      assertEquals(team.commitRequests(), 1);
      assertEquals(await exists(team.member, ".swamp", PENDING), false);

      const install = await team.run("member", "install");
      assertEquals(install.error, undefined);
      assertEquals(counts(install.data).failed, 0);
      assertEquals((await entryOf(team.member)).version, V1);
    });
  },
});

Deno.test({
  name:
    "team extension install: a refused change an older swamp left pending is dropped, and the same install restores (swamp-club#6291)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTeam(async (team) => {
      await team.run("admin", "pull", [`${EXTENSION}@${V1}`]);
      const entry = await entryOf(team.admin);
      await Deno.mkdir(join(team.member.repoDir, ".swamp"), {
        recursive: true,
      });
      await Deno.writeTextFile(
        join(team.member.repoDir, ".swamp", PENDING),
        JSON.stringify({
          version: 1,
          upserts: {
            [EXTENSION]: { ...entry, files: [`.kiro/skills/${SKILL}`] },
          },
          removals: [],
        }),
      );

      const logs = await captureLogs(async () => {
        const install = await team.run("member", "install");
        assertEquals(install.error, undefined);
        assertEquals(counts(install.data).installed, 1);
      });
      assertEquals(warningsNaming(logs, "Only an admin can change it"), 1);
      assertEquals(await exists(team.member, ".swamp", PENDING), false);
    });
  },
});

Deno.test({
  name:
    "team extension install: a change left pending before the pin moved does not put the old version back, even with admin (swamp-club#6291)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTeam(async (team) => {
      await team.run("admin", "pull", [`${EXTENSION}@${V2}`]);
      const stale = await entryOf(team.admin);
      await Deno.mkdir(join(team.member.repoDir, ".swamp"), {
        recursive: true,
      });
      await Deno.writeTextFile(
        join(team.member.repoDir, ".swamp", PENDING),
        JSON.stringify({
          version: 1,
          upserts: {
            [EXTENSION]: { ...stale, pulledAt: "2026-01-01T00:00:00.000Z" },
          },
          removals: [],
        }),
      );
      const repin = await team.run("admin", "pull", [
        `${EXTENSION}@${V1}`,
        "--force",
      ]);
      assertEquals(repin.error, undefined);
      const before = await lockfileCommits(team.serve);

      const logs = await captureLogs(async () => {
        const install = await team.run("admin", "install", [], team.member);
        assertEquals(install.error, undefined);
      });
      assertEquals(warningsNaming(logs, "has since pinned"), 1);
      assertEquals((await entryOf(team.member)).version, V1);
      assertEquals(await lockfileCommits(team.serve), before);
      assertEquals(await exists(team.member, ".swamp", PENDING), false);
    });
  },
});

Deno.test({
  name:
    "team extension install: a checkout left on a version serve refused goes back to the team's pin in one install (swamp-club#6291)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTeam(async (team) => {
      await team.run("admin", "pull", [`${EXTENSION}@${V1}`]);
      const refused = await team.run("member", "pull", [
        `${EXTENSION}@${V2}`,
        "--force",
      ]);
      assertStringIncludes(refused.error?.message ?? "", "Only an admin");
      const manifest = [
        ".swamp",
        "config",
        "pulled-extensions",
        EXTENSION,
        "manifest.yaml",
      ];
      const onDisk = () =>
        Deno.readTextFile(join(team.member.repoDir, ...manifest));
      assertStringIncludes(await onDisk(), V2);
      await Deno.writeTextFile(
        join(team.member.repoDir, ".swamp", PENDING),
        JSON.stringify({
          version: 1,
          upserts: {
            [EXTENSION]: {
              ...await entryOf(team.member),
              version: V2,
              checksum: undefined,
              pulledAt: new Date(Date.now() + 60_000).toISOString(),
            },
          },
          removals: [],
        }),
      );

      const install = await team.run("member", "install");
      assertEquals(install.error, undefined);
      assertEquals(counts(install.data).installed, 1);
      assertStringIncludes(await onDisk(), V1);
      assertEquals((await entryOf(team.member)).version, V1);
      assertEquals(await exists(team.member, ".swamp", PENDING), false);
    });
  },
});

Deno.test({
  name:
    "team extension install: a member restores an extension the team recorded before it shared the lockfile (swamp-club#6291)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withTeam(async (team) => {
      await team.run("admin", "pull", [`${EXTENSION}@${V1}`]);
      const entry = await entryOf(team.admin);
      const files = entry.files.map((file) =>
        file.replace(".swamp/config/", ".swamp/")
      );
      assert(files.join() !== entry.files.join());
      // the admin's own change, so it publishes
      await Deno.writeTextFile(
        join(team.admin.repoDir, ".swamp", PENDING),
        JSON.stringify({
          version: 1,
          upserts: { [EXTENSION]: { ...entry, files } },
          removals: [],
        }),
      );
      assertEquals((await team.run("admin", "install")).error, undefined);
      const before = await lockfileCommits(team.serve);
      team.commitRequests();

      const first = await team.run("member", "install");
      assertEquals(first.error, undefined);
      assertEquals(counts(first.data).installed, 1);
      assertEquals((await entryOf(team.member)).files, files);
      const second = await team.run("member", "install");
      assertEquals(second.error, undefined);
      assertEquals(counts(second.data), {
        installed: 0,
        upToDate: 1,
        failed: 0,
      });
      assertEquals(team.commitRequests(), 0);
      assertEquals(await lockfileCommits(team.serve), before);
    });
  },
});

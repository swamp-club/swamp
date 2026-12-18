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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { Command } from "@cliffy/command";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";
import { RepoPath } from "../../domain/repo/repo_path.ts";
import { RepoService } from "../../domain/repo/repo_service.ts";
import { UserError } from "../../domain/errors.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { RepoMarkerRepository } from "../../infrastructure/persistence/repo_marker_repository.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { initializeV3Datastore } from "../../infrastructure/datastore_v3/v3_datastore.ts";
import { SqliteCommitStore } from "../../infrastructure/datastore_v3/sqlite_commit_store.ts";
import { leaseOp } from "../../domain/datastore_v3/op.ts";
import { modelCommit } from "../../domain/datastore_v3/v3_test_helpers.ts";

import "../../domain/models/models.ts";

await initializeLogging({});

interface Repo {
  readonly dir: string;
  readonly datastorePath: string;
}

async function withRepo(
  v3: { commits: number; serverAddress?: string } | undefined,
  fn: (repo: Repo) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-datastore-log-" });
  try {
    const homeDir = join(dir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(dir), { tools: [] });
    const datastorePath = join(dir, "ds");
    if (v3 !== undefined) {
      await initializeV3Datastore(datastorePath, "test");
      const store = SqliteCommitStore.open(join(datastorePath, "commits.db"));
      try {
        for (let seq = 1; seq <= v3.commits; seq++) {
          await store.append(
            modelCommit(seq, [leaseOp({ holder: "serve", fence: 1 })], {
              fence: 1,
              principal: "user:alice",
            }),
          );
        }
      } finally {
        await store.close();
      }
      const markers = new RepoMarkerRepository();
      const marker = await markers.read(RepoPath.create(dir));
      await markers.write(RepoPath.create(dir), {
        ...marker!,
        datastore: { type: "filesystem", path: datastorePath, format: 3 },
        ...(v3.serverAddress !== undefined
          ? { serverAddress: v3.serverAddress }
          : {}),
      });
    }
    await withMockedEnv(
      {
        SWAMP_DATASTORE: undefined,
        SWAMP_SERVE_URL: undefined,
        SWAMP_SERVER_URL: undefined,
      },
      () => fn({ dir, datastorePath }),
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function log(dir: string, args: string[]): Promise<{
  source: string;
  headCursor: number;
  since?: number;
  nextCursor?: number;
  entries: { cursor: number; principal?: string; kind: string }[];
}> {
  const { datastoreLogCommand } = await import("./datastore_log.ts");
  const printed: string[] = [];
  const originalLog = console.log;
  console.log = (...parts: unknown[]) => printed.push(parts.join(" "));
  try {
    await new Command()
      .globalOption("--json", "JSON output")
      .command("log", datastoreLogCommand)
      .parse(["log", "--repo-dir", dir, ...args, "--json"]);
  } finally {
    console.log = originalLog;
  }
  return JSON.parse(printed.join("\n"));
}

Deno.test({
  name:
    "datastore log: lists a filesystem v3 datastore's commits after a cursor, with the head and the store it read",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo({ commits: 5 }, async ({ dir, datastorePath }) => {
      const page = await log(dir, ["--since", "2", "--limit", "2"]);
      assertEquals(page.source, datastorePath);
      assertEquals(page.headCursor, 5);
      assertEquals(page.entries.map((e) => e.cursor), [3, 4]);
      assertEquals(page.entries[0].principal, "user:alice");
      assertEquals(page.entries[0].kind, "model");
      assertEquals(page.nextCursor, 4);
      const newest = await log(dir, ["--limit", "2"]);
      assertEquals(newest.entries.map((e) => e.cursor), [4, 5]);
    });
  },
});

Deno.test({
  name:
    "datastore log: a serve address in .swamp.yaml, as serve's own checkout carries, still reads the storage it names",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(
      { commits: 3, serverAddress: "http://127.0.0.1:1" },
      async ({ dir, datastorePath }) => {
        const page = await log(dir, ["--since", "0"]);
        assertEquals(page.source, datastorePath);
        assertEquals(page.entries.map((e) => e.cursor), [1, 2, 3]);
      },
    );
  },
});

Deno.test({
  name: "datastore log: a v2 datastore is refused, it keeps no commit log",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo(undefined, async ({ dir }) => {
      await assertRejects(
        () => log(dir, []),
        UserError,
        "swamp datastore migrate-v3",
      );
    });
  },
});

Deno.test({
  name:
    "datastore log: a datastore that is not on this machine, as from a member's checkout, is refused and nothing is created there",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo({ commits: 1 }, async ({ dir, datastorePath }) => {
      await Deno.remove(datastorePath, { recursive: true });
      const error = await assertRejects(() => log(dir, []));
      assertStringIncludes((error as Error).message, "Nothing was changed");
      assertEquals(
        await Deno.stat(datastorePath).then(() => true, () => false),
        false,
      );
    });
  },
});

Deno.test({
  name:
    "datastore log: --token, --token-file and --ca-cert without --server are refused before anything is read",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo({ commits: 1 }, async ({ dir }) => {
      for (
        const flags of [
          ["--token", "secret"],
          ["--token-file", "/nonexistent/token"],
          ["--ca-cert", "/nonexistent/ca.pem"],
        ]
      ) {
        await assertRejects(
          () => log(dir, flags),
          UserError,
          "apply only with --server",
        );
      }
    });
  },
});

Deno.test("datastoreLogThroughServe: sends the bounds as a datastore.log request, renders the reply, and keeps --server in the hints", async () => {
  const { datastoreLogThroughServe } = await import("./datastore_log.ts");
  const sent: unknown[] = [];
  const printed: string[] = [];
  const originalLog = console.log;
  console.log = (...parts: unknown[]) => printed.push(parts.join(" "));
  try {
    await datastoreLogThroughServe(
      { server: "https://user:pw@serve.example", token: "t.secret" },
      { since: 2, limit: 1 },
      "json",
      (_target, request) => {
        sent.push(request);
        return Promise.resolve({
          data: {
            source: "/srv/repo/.swamp",
            since: 2,
            headCursor: 5,
            compactedThrough: 0,
            entries: [],
            nextCursor: 3,
          },
        } as never);
      },
    );
  } finally {
    console.log = originalLog;
  }
  assertEquals(sent, [{
    type: "datastore.log",
    payload: { since: 2, limit: 1 },
  }]);
  assertEquals(JSON.parse(printed.join("\n")).nextCursor, 3);
});

Deno.test("datastoreLogThroughServe: a limit out of range is refused before serve is asked", async () => {
  const { datastoreLogThroughServe } = await import("./datastore_log.ts");
  let asked = false;
  await assertRejects(
    () =>
      datastoreLogThroughServe(
        { server: "https://serve.example", token: "t.secret" },
        { limit: 1001 },
        "json",
        () => {
          asked = true;
          return Promise.reject(new Error("unreachable"));
        },
      ),
    UserError,
    "--limit must be a whole number from 1 to 1000",
  );
  assertEquals(asked, false);
});

Deno.test({
  name:
    "datastore log: --repo-dir with --server is refused, serve lists its own datastore",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withRepo({ commits: 1 }, async ({ dir }) => {
      await assertRejects(
        () => log(dir, ["--server", "http://127.0.0.1:1"]),
        UserError,
        "--repo-dir does not apply with --server",
      );
    });
  },
});

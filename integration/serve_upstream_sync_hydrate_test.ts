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
import { assert, assertEquals } from "@std/assert";
import { Command } from "@cliffy/command";
import { datastoreSyncCommand } from "../src/cli/commands/datastore_sync.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  type Client,
  endCommand,
  type Scratch,
  serveEnv,
  withClientEnv,
  withScratch,
} from "./serve_upstream_fixtures.ts";

await initializeLogging({});

async function syncHydrate(
  scratch: Scratch,
  client: Client,
  env: Record<string, string | undefined>,
): Promise<{ mode: string; filesHydrated: number }> {
  const printed: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => printed.push(args.join(" "));
  try {
    await withClientEnv(scratch, env, ["datastore", "sync"], async () => {
      try {
        await new Command()
          .globalOption("--json", "JSON output")
          .command("sync", datastoreSyncCommand)
          .parse([
            "sync",
            "--hydrate",
            "--repo-dir",
            client.repoDir,
            "--json",
          ]);
      } finally {
        await endCommand();
      }
    });
  } finally {
    console.log = originalLog;
  }
  return JSON.parse(printed.join("\n"));
}

Deno.test({
  name:
    "serve upstream: datastore sync --hydrate writes the files a member's checkout owes (swamp-club#6439)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withScratch(async (scratch) => {
      const serve = await scratch.serve();
      const client = await scratch.client("a", {
        serverAddress: serve.origin,
      });
      const env = serveEnv(serve, "alice-token");
      const wrote = await serve.write("report", crypto.randomUUID(), 3);
      assertEquals(wrote.errors, []);

      const first = await syncHydrate(scratch, client, env);
      assertEquals(first.mode, "hydrate");
      assert(first.filesHydrated > 0, JSON.stringify(first));
      const again = await syncHydrate(scratch, client, env);
      assertEquals(again.filesHydrated, 0);
    });
  },
});

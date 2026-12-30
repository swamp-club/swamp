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
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  cacheOfUnresolvedDatastore,
  outgoingBucket,
  parseSetupFormat,
} from "./datastore_setup.ts";
import { claimCacheDirectory } from "../../infrastructure/persistence/cache_directory.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import { UserError } from "../../domain/errors.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

await initializeLogging({});

Deno.test("datastoreSetupCommand module loads", async () => {
  const { datastoreSetupCommand } = await import("./datastore_setup.ts");
  assertEquals(typeof datastoreSetupCommand.getName(), "string");
});

Deno.test("datastoreSetupCommand has filesystem subcommand", async () => {
  const { datastoreSetupCommand } = await import("./datastore_setup.ts");
  const fsCmd = datastoreSetupCommand.getCommand("filesystem");
  assertEquals(fsCmd !== undefined, true, "filesystem subcommand should exist");
  assertEquals(fsCmd?.getDescription(), "Set up a filesystem datastore");
});

Deno.test("datastoreSetupCommand has extension subcommand", async () => {
  const { datastoreSetupCommand } = await import("./datastore_setup.ts");
  const extCmd = datastoreSetupCommand.getCommand("extension");
  assertEquals(extCmd !== undefined, true, "extension subcommand should exist");
  assertEquals(
    extCmd?.getDescription(),
    "Set up an extension-provided datastore (e.g., @swamp/s3-datastore)",
  );
});

Deno.test("datastoreSetupCommand has s3 deprecated subcommand", async () => {
  const { datastoreSetupCommand } = await import("./datastore_setup.ts");
  const s3Cmd = datastoreSetupCommand.getCommand("s3");
  assertEquals(s3Cmd !== undefined, true, "s3 subcommand should exist");
});

Deno.test("datastoreSetupCommand has parent action for interactive mode", async () => {
  const { datastoreSetupCommand } = await import("./datastore_setup.ts");
  assertEquals(
    datastoreSetupCommand.getDescription(),
    "Configure a datastore for this repository",
  );
  const commands = datastoreSetupCommand.getCommands();
  const names = commands.map((c) => c.getName()).sort();
  assertEquals(names, ["extension", "filesystem", "s3"]);
});

Deno.test("datastoreSetupExtensionCommand has --timeout option", async () => {
  const { datastoreSetupCommand } = await import("./datastore_setup.ts");
  const extCmd = datastoreSetupCommand.getCommand("extension");
  assertEquals(extCmd !== undefined, true);
  const opt = extCmd?.getOption("timeout");
  assertEquals(opt !== undefined, true, "--timeout option should exist");
  assertStringIncludes(
    opt?.description ?? "",
    "sync timeout",
    "--timeout description should mention sync timeout",
  );
});

Deno.test("parseSetupFormat: an explicit --format is kept for every datastore type, so --format 2 is never read as no format", () => {
  for (const type of ["filesystem", "@swamp/s3-datastore"]) {
    assertEquals(parseSetupFormat(2, type), 2, type);
    assertEquals(parseSetupFormat(3, type), 3, type);
    assertEquals(parseSetupFormat(undefined, type), undefined, type);
  }
  assertThrows(() => parseSetupFormat(4, "filesystem"), UserError);
});

Deno.test("outgoingBucket: only an extension datastore has a cache and a namespace to move from", () => {
  const bucket = {
    type: "@swamp/s3-datastore",
    config: { bucket: "b" },
    datastorePath: "/remote",
    cachePath: "/cache/r",
    namespace: "infra",
  };
  assertEquals(outgoingBucket(bucket), {
    outgoingCachePath: "/cache/r",
    outgoingNamespace: "infra",
  });
  assertEquals(outgoingBucket({ ...bucket, cachePath: undefined }), {});
  assertEquals(
    outgoingBucket({ type: "filesystem", path: "/repo/.swamp" }),
    {},
  );
});

Deno.test("datastore setup extension: --format 3 through --server refuses before contacting the server, pointing at migrate-v3 where the repository is (swamp-club#5707)", async () => {
  await initializeLogging({});
  const { datastoreSetupCommand } = await import("./datastore_setup.ts");
  const { assertRejects } = await import("@std/assert");
  const { SERVED_DATASTORE_MOVE_CODE } = await import(
    "../../domain/datastore/served_datastore_move.ts"
  );
  const extension = datastoreSetupCommand.getCommand("extension")!;
  const error = await assertRejects(
    () =>
      extension.parse([
        "@swamp/s3-datastore",
        "--format",
        "3",
        "--config",
        '{"bucket":"b"}',
        // nothing listens here: a request would fail with a connection error
        "--server",
        "http://127.0.0.1:9",
      ]),
    UserError,
  );
  assertEquals(error.code, SERVED_DATASTORE_MOVE_CODE);
  assertStringIncludes(error.message, "swamp datastore migrate-v3");
});

Deno.test("cacheOfUnresolvedDatastore: with two caches it refuses to guess, unless nothing is migrated", async () => {
  const home = await Deno.makeTempDir({ prefix: "swamp-unresolved-cache-" });
  try {
    await withMockedEnv({ SWAMP_HOME: home }, async () => {
      const one = (await claimCacheDirectory("repo", "1".repeat(16))).path;
      await Deno.writeTextFile(join(one, "record"), "1");
      assertEquals(await cacheOfUnresolvedDatastore("repo", false), one);
      const two = (await claimCacheDirectory("repo", "2".repeat(16))).path;
      assertEquals(await cacheOfUnresolvedDatastore("repo", false), one);
      await Deno.writeTextFile(join(two, "record"), "1");
      const error = await assertRejects(
        () => cacheOfUnresolvedDatastore("repo", false),
        UserError,
        "Nothing was changed",
      );
      assertStringIncludes(error.message, `${one}, ${two}`);
      assertEquals(await cacheOfUnresolvedDatastore("repo", true), one);
    });
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

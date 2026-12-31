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
import { relative } from "@std/path";
import {
  productionSourceFiles,
  ROOT,
  SRC_DIR,
  toPosixPath,
} from "./arch_fitness_helpers.ts";

const PROFILED_VARIABLES =
  /env\.get\(\s*"(SWAMP_(?:SERVE_URL|SERVER_URL|SERVER_TOKEN|SERVER_TOKEN_FILE|SERVE_EXTRA_HEADERS|SERVE_TIMEOUT_MS|CA_CERT|LOG_LEVEL|PROFILE))"/g;

/** each ranks the variable against a profile, or serves a connection no profile configures */
const READERS: Readonly<Record<string, readonly string[]>> = {
  "src/infrastructure/profile/serve_settings.ts": [
    "SWAMP_SERVER_URL",
    "SWAMP_SERVE_TIMEOUT_MS",
    "SWAMP_SERVE_URL",
  ],
  "src/cli/remote_run.ts": [
    "SWAMP_CA_CERT",
    "SWAMP_SERVER_TOKEN",
    "SWAMP_SERVER_TOKEN_FILE",
    "SWAMP_SERVER_URL",
  ],
  "src/cli/serve_upstream.ts": [
    "SWAMP_SERVER_TOKEN",
    "SWAMP_SERVER_TOKEN_FILE",
    "SWAMP_SERVER_URL",
  ],
  "src/cli/last_evaluated_trust.ts": [
    "SWAMP_SERVER_TOKEN_FILE",
    "SWAMP_SERVER_URL",
  ],
  "src/cli/effective_settings.ts": [
    "SWAMP_SERVER_TOKEN",
    "SWAMP_SERVER_TOKEN_FILE",
    "SWAMP_SERVER_URL",
  ],
  "src/cli/mod.ts": ["SWAMP_LOG_LEVEL", "SWAMP_SERVE_URL"],
  "src/cli/commands/worker_connect.ts": [
    "SWAMP_SERVER_TOKEN",
    "SWAMP_SERVER_TOKEN_FILE",
  ],
  "src/cli/commands/worker_daemon.ts": ["SWAMP_SERVE_EXTRA_HEADERS"],
  "src/domain/auth/extra_headers.ts": ["SWAMP_SERVE_EXTRA_HEADERS"],
  "src/infrastructure/persistence/server_credential_repository.ts": [
    "SWAMP_SERVER_TOKEN",
    "SWAMP_SERVER_URL",
    "SWAMP_SERVE_URL",
  ],
};

Deno.test("profile env: only the listed files read a variable a profile is ranked against", async () => {
  const found: Record<string, string[]> = {};
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const names = new Set(
      [...(await Deno.readTextFile(path)).matchAll(PROFILED_VARIABLES)]
        .map((match) => match[1]),
    );
    if (names.size > 0) {
      found[toPosixPath(relative(ROOT, path))] = [...names].sort();
    }
  }
  const expected = Object.fromEntries(
    Object.entries(READERS).map(([file, names]) => [file, [...names].sort()]),
  );
  assertEquals(
    found,
    expected,
    "Read the setting through src/infrastructure/profile/serve_settings.ts, " +
      "so a profile keeps its place in the order.",
  );
});

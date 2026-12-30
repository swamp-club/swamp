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
import { join, relative } from "@std/path";
import { CREDENTIAL_ENV_NAMES } from "../src/domain/auth/credential_env.ts";
import { NESTED_GATE_PASS_ENV } from "../src/domain/auth/nested_gate_pass.ts";
import { NESTED_SWAMP_ENV_VARS } from "../src/domain/remote/environment_snapshot.ts";
import {
  productionSourceFiles,
  ROOT,
  SRC_DIR,
  toPosixPath,
} from "./arch_fitness_helpers.ts";

const SECRET_LOOKING =
  /["'`](SWAMP_[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASS|CREDENTIAL|HEADERS)[A-Z0-9_]*)["'`]/g;

/** names that look like a secret's and hold none: paths, durations, lock ids */
const HOLDS_NO_SECRET: readonly string[] = [
  "SWAMP_API_KEY_FILE",
  "SWAMP_LOCK_HOLDER_TOKENS",
  "SWAMP_OAUTH_CLIENT_SECRET_FILE",
  "SWAMP_SERVER_TOKEN_FILE",
  "SWAMP_SERVE_KEY_FILE",
  "SWAMP_TOKEN_GC_GRACE_PERIOD",
  "SWAMP_TOKEN_GC_INTERVAL",
  "SWAMP_WORKER_TOKEN_FILE",
];

Deno.test("credential env: every secret-looking SWAMP_* variable is classified", async () => {
  const named = new Set<string>();
  for await (const path of productionSourceFiles(SRC_DIR)) {
    for (
      const match of (await Deno.readTextFile(path)).matchAll(SECRET_LOOKING)
    ) {
      named.add(match[1]);
    }
  }
  assertEquals(
    [...named].sort(),
    [...CREDENTIAL_ENV_NAMES, ...HOLDS_NO_SECRET].sort(),
    "Add a variable whose value is a secret to CREDENTIAL_ENV_NAMES in " +
      "src/domain/auth/credential_env.ts, which hides it from env.* " +
      "expressions, or to HOLDS_NO_SECRET here when its value is none.",
  );
});

Deno.test("credential env: a nested swamp is handed no credential but the gate pass", () => {
  assertEquals(
    NESTED_SWAMP_ENV_VARS.filter((name) => CREDENTIAL_ENV_NAMES.has(name)),
    [NESTED_GATE_PASS_ENV],
  );
});

Deno.test("credential env: both dispatch runner entries drop the club credentials before running step code", async () => {
  const entries: string[] = [];
  for await (const path of productionSourceFiles(join(SRC_DIR, "cli"))) {
    const source = await Deno.readTextFile(path);
    const runs = source.indexOf("await runDispatchRunner(");
    if (runs < 0) continue;
    const drops = source.indexOf("dropClubCredentials();");
    const sources = source.indexOf("await runSourceRunner(");
    if (drops >= 0 && drops < runs && (sources < 0 || drops < sources)) {
      entries.push(toPosixPath(relative(ROOT, path)));
    } else {
      entries.push(`${toPosixPath(relative(ROOT, path))}: not dropped`);
    }
  }
  assertEquals(entries.sort(), [
    "src/cli/commands/worker_exec_dispatch.ts",
    "src/cli/commands/worker_exec_dispatch_entry.ts",
  ]);
});

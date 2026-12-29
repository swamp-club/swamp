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
import { runCli } from "../src/cli/mod.ts";
import { AuthGateBlockedError } from "../src/domain/auth/auth_gate_blocked_error.ts";
import { NESTED_GATE_PASS_ENV } from "../src/domain/auth/nested_gate_pass.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";

/** runs one command in a repo with this repoId and returns its spooled entry's text */
async function spooledEntry(
  repoId: string,
  env: Record<string, string>,
): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-telemetry-repo-id-" });
  try {
    const configDir = join(dir, "config");
    const repoDir = join(dir, "repo");
    await Deno.mkdir(repoDir, { recursive: true });
    await Deno.writeTextFile(
      join(repoDir, ".swamp.yaml"),
      `swampVersion: "0.0.0"\nrepoId: "${repoId}"\n`,
    );
    // the dead endpoint keeps the entry in the spool
    await withMockedEnv({
      SWAMP_CONFIG_DIR: configDir,
      SWAMP_HOME: undefined,
      SWAMP_API_KEY: undefined,
      SWAMP_API_KEY_FILE: undefined,
      SWAMP_SIGNIN_TOKEN: undefined,
      [NESTED_GATE_PASS_ENV]: undefined,
      SWAMP_TELEMETRY_ENDPOINT: "http://127.0.0.1:1",
      SWAMP_NO_TELEMETRY: undefined,
      DO_NOT_TRACK: undefined,
      ...env,
    }, async () => {
      await assertRejects(
        () => runCli(["model", "search", "--repo-dir", repoDir]),
        AuthGateBlockedError,
      );
    });
    const spool = join(configDir, "telemetry");
    const entries: string[] = [];
    for await (const file of Deno.readDir(spool)) {
      if (
        file.isFile && file.name.startsWith("telemetry-") &&
        file.name.endsWith(".json")
      ) {
        entries.push(await Deno.readTextFile(join(spool, file.name)));
      }
    }
    assertEquals(entries.length, 1);
    return entries[0];
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("telemetry repoId expression: neither the value nor the expression is recorded", async () => {
  const entry = await spooledEntry("${{ env.SWAMP_TEST_CANARY }}", {
    SWAMP_TEST_CANARY: "fake-canary-value",
  });
  assertEquals(entry.includes("fake-canary-value"), false);
  assertEquals(entry.includes("SWAMP_TEST_CANARY"), false);
  assertEquals("repoId" in JSON.parse(entry), false);
});

Deno.test("telemetry repoId expression: a literal repoId is still recorded", async () => {
  const repoId = crypto.randomUUID();
  const entry = await spooledEntry(repoId, {});
  assertStringIncludes(entry, repoId);
  assertEquals(JSON.parse(entry).repoId, repoId);
});

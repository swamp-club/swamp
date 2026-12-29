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

import { assert, assertEquals } from "@std/assert";
import { join, relative } from "@std/path";
import { walk } from "@std/fs";

const ROOT = join(import.meta.dirname!, "..");

// a documented OAuth-style reply whose reason is the integration's contract
const DOCUMENTED_REASON_REPLIES = new Set(["src/serve/delegation_routes.ts"]);

async function servingSources(): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  for await (
    const entry of walk(join(ROOT, "src"), {
      exts: [".ts"],
      includeDirs: false,
    })
  ) {
    const path = relative(ROOT, entry.path).replaceAll("\\", "/");
    if (path.endsWith("_test.ts")) continue;
    sources.set(path, await Deno.readTextFile(entry.path));
  }
  return sources;
}

Deno.test("token refusal rules: no 401 names why a token was refused", async () => {
  const offenders: string[] = [];
  for (const [path, source] of await servingSources()) {
    if (source.includes("Unauthorized: ${")) offenders.push(path);
    if (DOCUMENTED_REASON_REPLIES.has(path)) continue;
    for (const match of source.matchAll(/status: 401|httpFailure\(\s*401/g)) {
      const before = source.slice(Math.max(0, match.index - 300), match.index);
      if (/\$\{[^}]*\.reason\}/.test(before)) offenders.push(path);
    }
  }
  assertEquals(offenders, []);
});

Deno.test("token refusal rules: every site that refuses a token sends the shared refusal", async () => {
  const sources = await servingSources();
  const uses = (path: string, helper: string) =>
    (sources.get(path) ?? "").split(`${helper}()`).length - 1;
  assertEquals(uses("src/cli/commands/serve.ts", "tokenRefusedResponse"), 4);
  assertEquals(uses("src/serve/admin_auth.ts", "tokenRefusedResponse"), 2);
  assertEquals(uses("src/serve/signal_http.ts", "tokenRefusedResponse"), 1);
  assertEquals(uses("src/serve/http_caller_auth.ts", "tokenRefusedFailure"), 2);
  assert(
    (sources.get("src/serve/token_auth.ts") ?? "").includes(
      'export const TOKEN_REFUSED_MESSAGE = "Unauthorized: invalid token";',
    ),
  );
});

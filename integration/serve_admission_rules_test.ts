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

import { assert, assertMatch } from "@std/assert";
import { join } from "@std/path";

const SERVE = join(
  import.meta.dirname!,
  "..",
  "src",
  "cli",
  "commands",
  "serve.ts",
);

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert(from >= 0, `${start} was not found`);
  const to = source.indexOf(end, from);
  assert(to > from, `${end} was not found after ${start}`);
  return source.slice(from, to);
}

Deno.test("serve admission rules: the not_ready gate comes before every credential check in serveHandler", async () => {
  const handler = between(
    await Deno.readTextFile(SERVE),
    "const serveHandler: Deno.ServeHandler",
    "const listen = () => Deno.serve(",
  );
  const gate = handler.indexOf("refusedUnauthorizable(");
  assert(gate > 0, "serveHandler does not call refusedUnauthorizable");
  for (
    const check of [
      "withoutTeamPeerHeader(",
      "extractWebSocketToken(",
      "authenticateServerToken(",
      "authenticateDashboardSession(",
      "authenticateAdmin(",
      "limitFailedAttempts(",
      "checkIpBurst(",
    ]
  ) {
    const at = handler.indexOf(check);
    assert(at > 0, `serveHandler no longer calls ${check}`);
    assert(gate < at, `${check} runs before the not_ready gate`);
  }
  assertMatch(
    handler,
    /if \(authConfig\.mode !== "none" && !admission\.authorizes\(\)\) \{\s*const notReady = refusedUnauthorizable\(req, \{\s*forwardsToLeader: forwardsToLeaderUnchecked\(req\),/,
  );
});

Deno.test("serve admission rules: a follower holds authorization before serve first listens, and opens before /ready turns 200", async () => {
  const source = await Deno.readTextFile(SERVE);
  const follows = source.indexOf("const v3Follows = ");
  const hold = source.indexOf(
    "if (v3Follows) admission.holdAuthorization();",
  );
  const firstListen = source.search(/[^.\w]listen\(\);/);
  assert(follows > 0, "v3Follows was not found");
  assert(hold > follows, "the hold is not keyed on v3Follows");
  assert(firstListen > 0, "the first listen() call was not found");
  assert(hold < firstListen, "serve can listen before a follower holds");

  const open = source.indexOf("admission.open();");
  const ready = source.indexOf("isReady = true;", open);
  assert(open > 0, "admission.open() was not found");
  assert(ready > open, "isReady = true does not follow admission.open()");
});

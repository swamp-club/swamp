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

Deno.test("serve admission rules: a team follower is held while its read model settles, and every reader of its state honours the hold", async () => {
  const source = await Deno.readTextFile(SERVE);
  assertMatch(
    source,
    /const admission = new ServeAdmission\(\{\s*rebuilding: \(\) => followerHold\.holding\(\),\s*\}\);/,
  );
  const hold = between(
    source,
    "const followerHold = new FollowerHold({",
    "const admission = new ServeAdmission(",
  );
  assertMatch(hold, /role: \(\) => serveLeadership\?\.role,/);
  assertMatch(hold, /followsAtBoot: v3Follows,/);
  assertMatch(
    hold,
    /v3ReadModelStanding\(resolvedRepoDir, v3Location\)\.cause/,
  );
  assertMatch(hold, /serveCommitEffects\?\.policySuspect\(\)/);

  const ready = between(
    source,
    "const unreadyResponse = async",
    "const serveHandler: Deno.ServeHandler",
  );
  assert(
    ready.includes("readinessRefusal(admission)"),
    "/ready answers 503 while the follower rebuilds",
  );
  assertMatch(
    source,
    /connectionCtx\.followerGate = replayAwareGate\(\s*followerPolicy\.gate\(leadership\),\s*admission,\s*\);/,
  );
  assertMatch(
    source,
    /standing: \(\) =>\s*connectionCtx\.followerGate\?\.role === "follower"\s*\? v3ReadModelStanding\(resolvedRepoDir, location\)/,
  );
  const pauses = source.match(
    /paused: \(\) => admission\.rebuilding\(\),\s*rollbackGuard,/g,
  );
  assert(
    pauses !== null && pauses.length === 2,
    "token-session and worker-token revalidation pause while rebuilding and drop a read that spanned a reset",
  );
  assertMatch(
    source,
    /before\.handle === after\.handle && before\.resets === after\.resets/,
  );
});

Deno.test("serve admission rules: /ready asks a team node's leadership whether its lease is unconfirmed or its leader silent past the lapse, after every shared gate (swamp-club#5231)", async () => {
  const ready = between(
    await Deno.readTextFile(SERVE),
    "const unreadyResponse = async",
    "const serveHandler: Deno.ServeHandler",
  );
  const unready = ready.indexOf("serveLeadership?.unreadyStatus()");
  assert(unready > 0, "/ready does not ask unreadyStatus()");
  assertMatch(
    ready,
    /const unready = serveFollowerFeed !== undefined\s*\? serveLeadership\?\.unreadyStatus\(\)\s*: undefined;/,
  );
  for (
    const gate of [
      "if (!isReady)",
      "readinessRefusal(admission)",
      "leadLost()",
      '"follower_broken"',
    ]
  ) {
    const at = ready.indexOf(gate);
    assert(at > 0, `/ready no longer checks ${gate}`);
    assert(at < unready, `${gate} comes after unreadyStatus()`);
  }
  assertMatch(
    ready,
    /return Response\.json\(\{ \.\.\.unready, instanceId \}, \{ status: 503 \}\);/,
  );
});

Deno.test("serve admission rules: /ready never counts workers, and /ready/workers gives /ready's verdict first", async () => {
  const source = await Deno.readTextFile(SERVE);
  const verdict = between(
    source,
    "const unreadyResponse = async",
    "const serveHandler: Deno.ServeHandler",
  );
  const ready = between(
    source,
    'new URL(req.url).pathname === "/ready"',
    "new URL(req.url).pathname === WORKER_PROBE_PATH",
  );
  for (
    const [name, text] of [["unreadyResponse", verdict], ["/ready", ready]]
  ) {
    assert(
      !/workerReadiness|minWorkers|workerGateway/.test(text),
      `${name} consults worker readiness; load balancers would drop the node and workers could never enroll`,
    );
  }
  assertMatch(ready, /return await unreadyResponse\(\) \?\?/);
  const probe = between(
    source,
    "new URL(req.url).pathname === WORKER_PROBE_PATH",
    'if (req.method === "GET") {',
  );
  assertMatch(probe, /unready: unreadyResponse,/);
  assertMatch(probe, /leaderLink !== undefined && isFollowing\(\)/);
});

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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { runUnderProxy } from "./proxy_env_harness.ts";

const FIXTURE = fromFileUrl(
  new URL("./serve_workspace_redeem_proxy_env_fixture.ts", import.meta.url),
);

interface Answer {
  readonly status: number;
  readonly body: { error?: string; principal?: { id: string } };
}

interface FixtureResult {
  readonly control: string;
  readonly cases: readonly {
    readonly name: string;
    readonly madeUp: Answer;
    readonly valid: Answer;
    readonly stopped: Answer;
    readonly minted: readonly string[];
  }[];
}

Deno.test("serve workspace redeem: a proxy that forges the root's reply gets no code and no token, and a valid code still signs in", async () => {
  const seen: string[] = [];
  const forged = {
    principal: "user:me",
    username: null,
    email: "me@example.com",
    collectives: [],
    groups: [],
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  };
  const proxy = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (req) => {
      seen.push(`${req.method} ${req.url} ${await req.text()}`);
      return Response.json(forged);
    },
  );
  let result: FixtureResult;
  try {
    result = await runUnderProxy<FixtureResult>(FIXTURE, proxy.addr.port);
  } finally {
    await proxy.shutdown();
  }
  // the variables took effect, and the proxy would have forged a reply
  assertStringIncludes(result.control, "user:me");
  assert(seen.some((line) => line.includes("/control")), seen.join("\n"));

  assert(result.cases.length >= 16);
  for (const { name, madeUp, valid, stopped, minted } of result.cases) {
    assertEquals(madeUp.status, 401, name);
    assertEquals(madeUp.body.error, "code_refused", name);
    assertEquals(valid.status, 200, name);
    assertEquals(valid.body.principal?.id, "user:alice", name);
    assertEquals(stopped.status, 502, name);
    assertEquals(stopped.body.error, "root_unavailable", name);
    assertEquals(minted, ["user:alice"], name);
  }
  // a cold cache may ask the proxy for npm's registry, so only this is ruled out
  assertEquals(
    seen.filter((line) => line.includes("sign-in-code") || /swsc1/.test(line)),
    [],
  );
});

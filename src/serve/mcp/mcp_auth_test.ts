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
import { parsePrincipal } from "../../domain/access/principal.ts";
import type { HttpCaller } from "../http_caller_auth.ts";
import {
  mcpCallerRefusal,
  mcpOriginRefusal,
  mcpReadPrincipal,
  withMcpChallenge,
} from "./mcp_auth.ts";

const LOOPBACK = { bindHost: "127.0.0.1", tlsEnabled: false };

function request(headers: Record<string, string>): Request {
  return new Request("http://127.0.0.1:8080/mcp", { method: "POST", headers });
}

function callerOf(
  principalId: string,
  extra: Partial<HttpCaller["access"]> = {},
): HttpCaller {
  return {
    access: {
      principal: parsePrincipal(principalId),
      collectives: ["acme"],
      groups: ["ops"],
      sourceIp: "127.0.0.1",
      agent: undefined,
      ...extra,
    },
    principal: principalId,
    token: { name: "t", createdAt: "2026-11-01T00:00:00.000Z", principalId },
  };
}

Deno.test("mcpOriginRefusal: a request with no Origin passes, as a native client sends none", () => {
  assertEquals(
    mcpOriginRefusal(request({ host: "127.0.0.1:8080" }), LOOPBACK),
    null,
  );
});

Deno.test("mcpOriginRefusal: a loopback Origin passes", () => {
  assertEquals(
    mcpOriginRefusal(request({ origin: "http://localhost:3000" }), LOOPBACK),
    null,
  );
});

Deno.test("mcpOriginRefusal: a foreign Origin is refused with 403 and a JSON-RPC error that names no origin", async () => {
  const refused = mcpOriginRefusal(
    request({ origin: "https://evil.example" }),
    LOOPBACK,
  );
  assertEquals(refused?.response.status, 403);
  assertEquals(await refused?.response.json(), {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Forbidden: untrusted origin" },
  });
});

Deno.test("mcpOriginRefusal: a trusted host's Origin passes, and its absence from the list refuses it", () => {
  const req = () => request({ origin: "https://serve.acme.internal" });
  assertEquals(
    mcpOriginRefusal(req(), {
      ...LOOPBACK,
      trustedHosts: ["serve.acme.internal"],
    }),
    null,
  );
  assertEquals(mcpOriginRefusal(req(), LOOPBACK)?.response.status, 403);
});

Deno.test("mcpOriginRefusal: off loopback, a Host that names no trusted host is refused", () => {
  const policy = {
    bindHost: "0.0.0.0",
    tlsEnabled: false,
    trustedHosts: ["serve.acme.internal"],
  };
  assertEquals(
    mcpOriginRefusal(request({ host: "rebound.evil.example" }), policy)
      ?.response.status,
    403,
  );
  assertEquals(
    mcpOriginRefusal(request({ host: "serve.acme.internal" }), policy),
    null,
  );
});

Deno.test("withMcpChallenge: a 401 gains a Bearer challenge and keeps its body", async () => {
  const challenged = withMcpChallenge(
    Response.json({ code: "unauthorized" }, { status: 401 }),
  );
  assertEquals(challenged.status, 401);
  assertEquals(challenged.headers.get("www-authenticate"), "Bearer");
  assertEquals(await challenged.json(), { code: "unauthorized" });
});

Deno.test("withMcpChallenge: any other status passes through untouched", () => {
  const limited = new Response(null, {
    status: 429,
    headers: { "retry-after": "3" },
  });
  const passed = withMcpChallenge(limited);
  assertEquals(passed, limited);
  assertEquals(passed.headers.get("www-authenticate"), null);
});

Deno.test("mcpCallerRefusal: a user passes, a worker or service is refused with 403", () => {
  assertEquals(mcpCallerRefusal(callerOf("user:alice")), null);
  assertEquals(mcpCallerRefusal(callerOf("worker:w1"))?.status, 403);
  assertEquals(mcpCallerRefusal(callerOf("service:scheduler"))?.status, 403);
});

Deno.test("mcpReadPrincipal: carries the caller's client and delegation to the read authorizer", () => {
  assertEquals(
    mcpReadPrincipal(
      callerOf("user:alice", { client: "integration:slack", delegation: "d1" }),
    ),
    {
      ok: true,
      principalId: "user:alice",
      collectives: ["acme"],
      groups: ["ops"],
      client: "integration:slack",
      delegation: "d1",
    },
  );
  assertEquals(
    "client" in mcpReadPrincipal(callerOf("user:alice")),
    false,
  );
});

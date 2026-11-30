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
import { McpOAuthClientPolicy } from "../../../domain/access/mcp_oauth_client_policy.ts";
import type { DelegationRouteDeps } from "../../delegation_routes.ts";
import { createMcpOAuthRoute } from "./oauth_route.ts";

function route(enabled: boolean) {
  return createMcpOAuthRoute({
    enabled: () => enabled,
    policy: () => McpOAuthClientPolicy.builtIn(),
    baseUrl: () => ({
      trustProxy: false,
      tlsEnabled: false,
      bindHost: "0.0.0.0",
      trustedHosts: ["serve.test"],
    }),
    links: {} as DelegationRouteDeps,
    integrationStore: {
      read: () => Promise.resolve(null),
      createIfAbsent: () => Promise.reject(new Error("unused")),
    },
  });
}

const req = (path: string) =>
  new Request(`http://serve.test${path}`, { headers: { host: "serve.test" } });

Deno.test("createMcpOAuthRoute: off, OAuth paths answer 404 and /mcp gets no base", async () => {
  const off = route(false);
  assertEquals(off.base(req("/mcp")), null);
  assertEquals(
    (await off.handle(
      req("/.well-known/oauth-authorization-server"),
      "1.2.3.4",
    ))?.status,
    404,
  );
});

Deno.test("createMcpOAuthRoute: on, it answers its own paths and leaves others alone", async () => {
  const on = route(true);
  assertEquals(on.base(req("/mcp"))?.resource, "http://serve.test/mcp");
  assertEquals(
    (await on.handle(req("/.well-known/oauth-authorization-server"), "1.2.3.4"))
      ?.status,
    200,
  );
  assertEquals(await on.handle(req("/api/v1/health"), "1.2.3.4"), null);
});

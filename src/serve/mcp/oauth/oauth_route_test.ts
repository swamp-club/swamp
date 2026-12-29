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
import type { AuditEvent } from "../../../domain/serve_audit/audit_event.ts";
import { McpOAuthClientPolicy } from "../../../domain/access/mcp_oauth_client_policy.ts";
import type { DelegationRouteDeps } from "../../delegation_routes.ts";
import { createMcpOAuthRoute } from "./oauth_route.ts";

function route(enabled: boolean, audit: AuditEvent[] = []) {
  return createMcpOAuthRoute({
    enabled: () => enabled,
    policy: () =>
      McpOAuthClientPolicy.parse({
        clients: [{ builtin: "claude" }, { builtin: "local" }],
      }),
    baseUrl: () => ({
      trustProxy: false,
      tlsEnabled: false,
      bindHost: "0.0.0.0",
      trustedHosts: ["serve.test", "other.test"],
    }),
    links: {} as DelegationRouteDeps,
    integrationStore: {
      read: () => Promise.resolve(null),
      createIfAbsent: () => Promise.reject(new Error("unused")),
      narrowMcpCeiling: () => Promise.resolve({ kind: "absent" as const }),
    },
    audit: { emitter: { emit: (event) => audit.push(event) } },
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

Deno.test("createMcpOAuthRoute: each host gets its own metadata documents, private and varying on the host", async () => {
  const on = route(true);
  const documents = [
    ["/.well-known/oauth-authorization-server", "issuer"],
    ["/.well-known/oauth-protected-resource/mcp", "resource"],
  ] as const;
  for (const host of ["serve.test", "other.test"]) {
    for (const [path, field] of documents) {
      const response = await on.handle(
        new Request(`http://${host}${path}`, { headers: { host } }),
        "1.2.3.4",
      );
      assertEquals(response?.status, 200, path);
      assertEquals(
        response?.headers.get("cache-control"),
        "private, max-age=300",
        path,
      );
      assertEquals(
        response?.headers.get("vary")?.split(", ").includes("host"),
        true,
        path,
      );
      const body = await response?.json();
      assertEquals(
        body[field],
        field === "issuer" ? `http://${host}` : `http://${host}/mcp`,
        path,
      );
    }
  }
});

Deno.test("createMcpOAuthRoute: a refused authorize encodes caller text, so it can't add pairs to the audit detail", async () => {
  const audit: AuditEvent[] = [];
  const on = route(true, audit);
  const hostile = "x reason=allowed client_id=claude";
  const response = await on.handle(
    req(
      `/oauth/authorize?client_id=${
        encodeURIComponent("nobody client_id=claude")
      }&redirect_uri=${encodeURIComponent(hostile)}`,
    ),
    "198.51.100.9",
  );
  await response?.body?.cancel();
  const event = audit.find((e) => e.action === "mcp_oauth.authorize_refused");
  const pairs = (event?.detail ?? "").split(" ").map((pair) => pair.split("="));
  assertEquals(pairs.map(([key]) => key), [
    "reason",
    "client_id",
    "redirect_uri",
  ]);
  assertEquals(
    pairs.map(([, value]) => decodeURIComponent(value ?? "")).slice(1),
    ["nobody client_id=claude", hostile],
  );
});

Deno.test("createMcpOAuthRoute: a lone surrogate in caller text still writes the refusal event", async () => {
  const audit: AuditEvent[] = [];
  const on = route(true, audit);
  const response = await on.handle(
    new Request("http://serve.test/oauth/register", {
      method: "POST",
      headers: { host: "serve.test", "content-type": "application/json" },
      body: '{"redirect_uris":["https://evil.example/\\ud800"]}',
    }),
    "198.51.100.10",
  );
  await response?.body?.cancel();
  const event = audit.find((e) => e.action === "mcp_oauth.register_refused");
  assertEquals(
    event?.detail?.endsWith(
      `redirect_uri=${encodeURIComponent("https://evil.example/\uFFFD")}`,
    ),
    true,
    event?.detail,
  );
});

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
import {
  authorizationServerMetadata,
  metadataResponse,
  protectedResourceMetadata,
  resourceMetadataChallenge,
  serveBaseOf,
} from "./oauth_metadata.ts";

function req(
  headers: Record<string, string>,
  url = "http://127.0.0.1:8080/mcp",
) {
  return new Request(url, { headers });
}

Deno.test("serveBaseOf: names the serve after its Host, and forwarded headers only behind a trusted proxy", () => {
  const direct = {
    trustProxy: false,
    tlsEnabled: false,
    bindHost: "0.0.0.0",
    trustedHosts: ["serve.test", "a.test"],
  };
  assertEquals(serveBaseOf(req({ host: "serve.test:8080" }), direct), {
    issuer: "http://serve.test:8080",
    resource: "http://serve.test:8080/mcp",
  });
  assertEquals(
    serveBaseOf(
      req({ host: "serve.test", "x-forwarded-host": "evil.test" }),
      direct,
    )
      ?.issuer,
    "http://serve.test",
  );
  assertEquals(
    serveBaseOf(req({ host: "Serve.Test" }), {
      trustProxy: false,
      tlsEnabled: true,
      bindHost: "0.0.0.0",
      trustedHosts: ["serve.test"],
    })
      ?.issuer,
    "https://serve.test",
  );
  const proxied = {
    trustProxy: true,
    tlsEnabled: false,
    bindHost: "0.0.0.0",
    trustedHosts: ["mcp.example.com", "a.test"],
  };
  assertEquals(
    serveBaseOf(
      req({
        host: "127.0.0.1:8080",
        "x-forwarded-host": "mcp.example.com",
        "x-forwarded-proto": "https",
      }),
      proxied,
    )?.resource,
    "https://mcp.example.com/mcp",
  );
});

Deno.test("serveBaseOf: refuses a path prefix, a bad protocol and a malformed authority", () => {
  const proxied = {
    trustProxy: true,
    tlsEnabled: false,
    bindHost: "0.0.0.0",
    trustedHosts: ["mcp.example.com", "a.test"],
  };
  assertEquals(
    serveBaseOf(
      req({ host: "a.test", "x-forwarded-prefix": "/w/ops" }),
      proxied,
    ),
    null,
  );
  assertEquals(
    serveBaseOf(req({ host: "a.test", "x-forwarded-proto": "ftp" }), proxied),
    null,
  );
  for (const host of ["a.test/evil", "u@a.test", "a.test?x", "a.test#x"]) {
    assertEquals(
      serveBaseOf(req({ host }), {
        trustProxy: false,
        tlsEnabled: false,
        bindHost: "0.0.0.0",
        trustedHosts: ["a.test"],
      }),
      null,
      host,
    );
  }
});

Deno.test("serveBaseOf: a caller's Host never picks the issuer unless serve trusts it", () => {
  const policy = {
    trustProxy: true,
    tlsEnabled: false,
    bindHost: "0.0.0.0",
    trustedHosts: ["mcp.example.com"],
  };
  assertEquals(serveBaseOf(req({ host: "evil.example" }), policy), null);
  assertEquals(
    serveBaseOf(req({ host: "a", "x-forwarded-host": "evil.example" }), policy),
    null,
  );
  assertEquals(serveBaseOf(req({ host: "localhost:8080" }), policy), null);
  assertEquals(
    serveBaseOf(req({ host: "localhost:8080" }), {
      ...policy,
      bindHost: "127.0.0.1",
    })?.issuer,
    "http://localhost:8080",
  );
  assertEquals(
    serveBaseOf(req({ host: "mcp.example.com" }), policy)?.issuer,
    "http://mcp.example.com",
  );
});

Deno.test("metadata: the issuer, the resource's server and the challenge name one string", () => {
  const base = { issuer: "https://s.test", resource: "https://s.test/mcp" };
  const as = authorizationServerMetadata(base);
  const prm = protectedResourceMetadata(base);
  assertEquals(prm.authorization_servers, [as.issuer]);
  assertEquals(as.code_challenge_methods_supported, ["S256"]);
  assertEquals(as.token_endpoint_auth_methods_supported.includes("none"), true);
  assertEquals(as.registration_endpoint, "https://s.test/oauth/register");
  assertEquals(
    resourceMetadataChallenge(base),
    'Bearer resource_metadata="https://s.test/.well-known/oauth-protected-resource/mcp", scope="mcp"',
  );
});

// ChatGPT and Codex use their fixed redirect and document only for a server
// that identifies its issuer; the allowlist refuses their callback-ID forms
Deno.test("metadata: the server says it sends iss on every authorization response", () => {
  const as = authorizationServerMetadata({
    issuer: "https://s.test",
    resource: "https://s.test/mcp",
  });
  assertEquals(as.authorization_response_iss_parameter_supported, true);
  assertEquals(as.issuer, "https://s.test");
});

Deno.test("metadataResponse: private to one client, and varies on every header the issuer comes from", () => {
  const response = metadataResponse({});
  assertEquals(response.headers.get("cache-control"), "private, max-age=300");
  assertEquals(
    response.headers.get("vary")?.split(",").map((name) => name.trim()),
    [
      "host",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-forwarded-prefix",
      "x-swamp-oauth-issuer",
    ],
  );
});

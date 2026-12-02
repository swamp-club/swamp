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

import { assertEquals, assertThrows } from "@std/assert";
import {
  BUILT_IN_MCP_OAUTH_CLIENT_NAMES,
  McpOAuthClientPolicy,
  mcpOAuthIntegrationId,
  redirectMatchesRegistered,
  urlMatchesPattern,
} from "./mcp_oauth_client_policy.ts";

Deno.test("urlMatchesPattern: * is one non-empty segment", () => {
  const p = "https://chatgpt.com/connector/oauth/*";
  assertEquals(
    urlMatchesPattern(p, "https://chatgpt.com/connector/oauth/abc"),
    true,
  );
  assertEquals(
    urlMatchesPattern(p, "https://chatgpt.com/connector/oauth/"),
    false,
  );
  assertEquals(
    urlMatchesPattern(p, "https://chatgpt.com/connector/oauth/a/b"),
    false,
  );
  assertEquals(
    urlMatchesPattern(p, "https://evil.com/connector/oauth/abc"),
    false,
  );
  assertEquals(
    urlMatchesPattern(p, "http://chatgpt.com/connector/oauth/abc"),
    false,
  );
});

Deno.test("urlMatchesPattern: an encoded slash or backslash never matches a segment", () => {
  const p = "https://chatgpt.com/connector/oauth/*";
  for (
    const value of [
      "https://chatgpt.com/connector/oauth/a%2F..%2Fx",
      "https://chatgpt.com/connector/oauth/a%2f..%2fx",
      "https://chatgpt.com/connector/oauth/a%5C..%5Cx",
    ]
  ) {
    assertEquals(urlMatchesPattern(p, value), false, value);
  }
  assertEquals(
    urlMatchesPattern(
      "http://localhost/**",
      "http://localhost:3000/cb%2F..%2Fother",
    ),
    false,
  );
});

Deno.test("urlMatchesPattern: a loopback pattern ignores the port, ** takes any path", () => {
  const p = "http://127.0.0.1/**";
  assertEquals(
    urlMatchesPattern(p, "http://127.0.0.1:6274/oauth/callback"),
    true,
  );
  assertEquals(urlMatchesPattern(p, "http://127.0.0.1:33418/callback"), true);
  assertEquals(urlMatchesPattern(p, "http://127.0.0.1:33418/"), false);
  assertEquals(
    urlMatchesPattern(p, "http://127.0.0.2.evil.com/callback"),
    false,
  );
  assertEquals(urlMatchesPattern(p, "https://127.0.0.1/callback"), false);
});

Deno.test("urlMatchesPattern: a non-loopback port must match and so must the query", () => {
  assertEquals(
    urlMatchesPattern("https://a.com/cb", "https://a.com:8443/cb"),
    false,
  );
  assertEquals(
    urlMatchesPattern("https://a.com/cb", "https://a.com/cb?x=1"),
    false,
  );
  assertEquals(urlMatchesPattern("https://a.com/cb", "https://A.COM/cb"), true);
  assertEquals(
    urlMatchesPattern("https://a.com/cb", "https://a.com/cb#frag"),
    false,
  );
  assertEquals(
    urlMatchesPattern("https://a.com/cb", "https://u:p@a.com/cb"),
    false,
  );
});

Deno.test("redirectMatchesRegistered: exact, except a loopback port", () => {
  assertEquals(
    redirectMatchesRegistered(
      "http://localhost/callback",
      "http://localhost:5555/callback",
    ),
    true,
  );
  assertEquals(
    redirectMatchesRegistered(
      "http://localhost/callback",
      "http://localhost:5555/other",
    ),
    false,
  );
  assertEquals(
    redirectMatchesRegistered("https://a.com/cb", "https://a.com:444/cb"),
    false,
  );
});

Deno.test("McpOAuthClientPolicy.builtIn: lists the hosted apps and local clients", () => {
  const policy = McpOAuthClientPolicy.builtIn();
  assertEquals(
    policy.entries.map((e) => e.name),
    BUILT_IN_MCP_OAUTH_CLIENT_NAMES,
  );
  assertEquals(
    policy.entryForRedirects(["https://claude.ai/api/mcp/auth_callback"])?.name,
    "claude",
  );
  assertEquals(
    policy.entryForRedirects(["http://127.0.0.1:6274/oauth/callback"])?.name,
    "local",
  );
  assertEquals(
    policy.entryForRedirects([
      "https://claude.ai/api/mcp/auth_callback",
      "https://evil.example/cb",
    ]),
    undefined,
  );
  assertEquals(policy.entryForRedirects([]), undefined);
});

Deno.test("McpOAuthClientPolicy.entryForMetadataDocument: an exact URL outranks a pattern", () => {
  const policy = McpOAuthClientPolicy.builtIn();
  assertEquals(
    policy.entryForMetadataDocument(
      "https://chatgpt.com/oauth/codex/client.json",
    )?.name,
    "codex",
  );
  assertEquals(
    policy.entryForMetadataDocument("https://chatgpt.com/oauth/abc/client.json")
      ?.name,
    "chatgpt",
  );
  assertEquals(
    policy.entryForMetadataDocument(
      "https://claude.ai/oauth/claude-code-client-metadata",
    )?.name,
    "claude-code",
  );
  assertEquals(
    policy.entryForMetadataDocument(
      "https://claude.ai/oauth/mcp-oauth-client-metadata",
    )?.name,
    "claude",
  );
  assertEquals(
    policy.entryForMetadataDocument("https://evil.example/client.json"),
    undefined,
  );
});

Deno.test("McpOAuthClientPolicy: the default ceiling is every workflow action", () => {
  assertEquals(McpOAuthClientPolicy.builtIn().defaultCeiling.toDocument(), {
    version: 1,
    ceiling: [{
      actions: ["approve", "read", "run", "signal"],
      resource: "workflow:*",
    }],
  });
});

Deno.test("McpOAuthClientPolicy.parse: clients replace the built-ins, builtin keeps one", () => {
  const policy = McpOAuthClientPolicy.parse({
    clients: [
      { builtin: "claude" },
      {
        name: "gemini-enterprise",
        "display-name": "Gemini Enterprise",
        "redirect-uris": [
          "https://vertexaisearch.cloud.google.com/oauth-redirect",
        ],
        "client-id": "ge-123",
        "client-secret-hash": `sha256:${"a".repeat(64)}`,
        ceiling: {
          version: 1,
          ceiling: [{ resource: "workflow:@acme/*", actions: ["read"] }],
        },
      },
    ],
  });
  assertEquals(policy.entries.map((e) => e.name), [
    "claude",
    "gemini-enterprise",
  ]);
  const ge = policy.entryForPreRegistered("ge-123")!;
  assertEquals(ge.displayName, "Gemini Enterprise");
  assertEquals(ge.preRegistered?.secretHash, `sha256:${"a".repeat(64)}`);
  assertEquals(
    policy.ceilingOf(ge).toDocument().ceiling[0]!.resource,
    "workflow:@acme/*",
  );
  assertEquals(
    policy.allowsRedirect(
      ge,
      "https://vertexaisearch.cloud.google.com/oauth-redirect",
    ),
    true,
  );
  assertEquals(policy.entryNamed("chatgpt"), undefined);
  assertEquals(
    mcpOAuthIntegrationId("gemini-enterprise"),
    "mcp-gemini-enterprise",
  );
});

Deno.test("McpOAuthClientPolicy.parse: refuses what it cannot honour", () => {
  const cases: [unknown, string][] = [
    ["x", "expected a mapping"],
    [{ other: 1 }, 'unknown key "other"'],
    [{ clients: {} }, "expected a list"],
    [{ clients: [{ builtin: "nope" }] }, "builtin must be one of"],
    [
      { clients: [{ builtin: "claude", name: "x" }] },
      "builtin takes no other keys",
    ],
    [
      {
        clients: [{ name: "Bad Name", "redirect-uris": ["https://a.com/cb"] }],
      },
      ".name",
    ],
    [{ clients: [{ name: "a" }] }, "needs redirect-uris or client-ids"],
    [
      { clients: [{ name: "a", "redirect-uris": ["http://a.com/cb"] }] },
      "must be https",
    ],
    [
      { clients: [{ name: "a", "redirect-uris": ["https://*.a.com/cb"] }] },
      "wildcard in its host",
    ],
    [
      { clients: [{ name: "a", "redirect-uris": ["https://a.com/**/cb"] }] },
      "only as its last segment",
    ],
    [
      { clients: [{ name: "a", "client-ids": ["http://a.com/doc"] }] },
      "must be an https URL",
    ],
    [
      { clients: [{ name: "a", "client-id": "x" }] },
      "client-id needs redirect-uris",
    ],
    [{
      clients: [{
        name: "a",
        "redirect-uris": ["https://a.com/cb"],
        "client-secret-hash": `sha256:${"a".repeat(64)}`,
      }],
    }, "needs client-id"],
    [{
      clients: [{
        name: "a",
        "redirect-uris": ["https://a.com/cb"],
        "client-id": "x",
        "client-secret-hash": "plain",
      }],
    }, "client-secret-hash"],
    [
      { clients: [{ builtin: "claude" }, { builtin: "claude" }] },
      "listed twice",
    ],
    [{
      "default-ceiling": {
        version: 1,
        ceiling: [{ resource: "workspace:ops", actions: ["read"] }],
      },
    }, "only workflow: entries"],
    [{
      "default-ceiling": {
        version: 1,
        ceiling: [{ resource: "workflow:*", actions: ["write"] }],
      },
    }, "not allowed"],
  ];
  for (const [raw, message] of cases) {
    assertThrows(() => McpOAuthClientPolicy.parse(raw), Error, message);
  }
});

Deno.test("McpOAuthClientPolicy.holdsIntegration: names only the integrations of entries it lists", () => {
  const policy = McpOAuthClientPolicy.parse({
    clients: [{ builtin: "claude" }],
  });
  assertEquals(policy.holdsIntegration("mcp-claude"), true);
  assertEquals(policy.holdsIntegration("mcp-codex"), false);
  assertEquals(policy.holdsIntegration("claude"), false);
});

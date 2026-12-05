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

const EVERY_BUILT_IN = {
  clients: BUILT_IN_MCP_OAUTH_CLIENT_NAMES.map((name) =>
    name === "gemini"
      ? {
        builtin: name,
        "redirect-uris": ["https://oauth-redirect.googleusercontent.com/r/own"],
      }
      : { builtin: name }
  ),
};

Deno.test("McpOAuthClientPolicy.parse: no clients list allows no app", () => {
  for (const raw of [undefined, null, {}, { clients: [] }]) {
    const policy = McpOAuthClientPolicy.parse(raw);
    assertEquals(policy.entries, []);
    assertEquals(
      policy.entryForRedirects(["http://127.0.0.1:6274/oauth/callback"]),
      undefined,
    );
    assertEquals(
      policy.entryForMetadataDocument(
        "https://chatgpt.com/oauth/codex/client.json",
      ),
      undefined,
    );
  }
});

Deno.test("McpOAuthClientPolicy.parse: every built-in, by name", () => {
  const policy = McpOAuthClientPolicy.parse(EVERY_BUILT_IN);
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

Deno.test("McpOAuthClientPolicy.parse: no built-in trusts every tenant of its platform", () => {
  const policy = McpOAuthClientPolicy.parse(EVERY_BUILT_IN);
  for (
    const redirect of [
      "https://chatgpt.com/connector/oauth/attacker-connector-id",
      "https://oauth-redirect.googleusercontent.com/r/attacker-project-123",
      "https://oauth-redirect.googleusercontent.com/a/attacker-project-123",
    ]
  ) {
    assertEquals(policy.entryForRedirects([redirect]), undefined, redirect);
  }
  for (
    const doc of [
      "https://chatgpt.com/oauth/attacker-connector-id/client.json",
      "https://chatgpt.com/oauth/codex/attacker/client.json",
    ]
  ) {
    assertEquals(policy.entryForMetadataDocument(doc), undefined, doc);
  }
  assertEquals(policy.wildcardPatterns(), []);
  assertEquals(
    policy.entryForRedirects([
      "https://chatgpt.com/connector_platform_oauth_redirect",
    ])?.name,
    "chatgpt",
  );
  assertEquals(
    policy.entryForMetadataDocument("https://chatgpt.com/oauth/client.json")
      ?.name,
    "chatgpt",
  );
  assertEquals(
    policy.entryForMetadataDocument(
      "https://chatgpt.com/oauth/codex/client.json",
    )?.name,
    "codex",
  );
  assertEquals(
    policy.entryForMetadataDocument(
      "https://claude.ai/oauth/claude-code-client-metadata",
    )?.name,
    "claude-code",
  );
});

Deno.test("McpOAuthClientPolicy.parse: builtin gemini takes only the listed redirects", () => {
  const policy = McpOAuthClientPolicy.parse({
    clients: [{
      builtin: "gemini",
      "redirect-uris": [
        "https://oauth-redirect.googleusercontent.com/r/own-partner",
        "https://oauth-redirect.googleusercontent.com/a/own-app",
      ],
    }],
  });
  const gemini = policy.entryNamed("gemini")!;
  assertEquals(gemini.displayName, "Gemini");
  for (
    const own of [
      "https://oauth-redirect.googleusercontent.com/r/own-partner",
      "https://oauth-redirect.googleusercontent.com/a/own-app",
    ]
  ) {
    assertEquals(policy.entryForRedirects([own])?.name, "gemini");
  }
  assertEquals(
    policy.entryForRedirects([
      "https://oauth-redirect.googleusercontent.com/r/other-partner",
    ]),
    undefined,
  );
});

Deno.test("McpOAuthClientPolicy.parse: builtin chatgpt adds listed connector redirects and their documents", () => {
  const policy = McpOAuthClientPolicy.parse({
    clients: [{
      builtin: "chatgpt",
      "redirect-uris": ["https://chatgpt.com/connector/oauth/own-connector"],
    }],
  });
  assertEquals(
    policy.entryForRedirects([
      "https://chatgpt.com/connector/oauth/own-connector",
    ])?.name,
    "chatgpt",
  );
  assertEquals(
    policy.entryForRedirects([
      "https://chatgpt.com/connector_platform_oauth_redirect",
    ])?.name,
    "chatgpt",
  );
  assertEquals(
    policy.entryForMetadataDocument(
      "https://chatgpt.com/oauth/own-connector/client.json",
    )?.name,
    "chatgpt",
  );
  assertEquals(
    policy.entryForRedirects([
      "https://chatgpt.com/connector/oauth/other-connector",
    ]),
    undefined,
  );
  assertEquals(
    policy.entryForMetadataDocument(
      "https://chatgpt.com/oauth/other-connector/client.json",
    ),
    undefined,
  );
});

Deno.test("McpOAuthClientPolicy.entryForMetadataDocument: an exact URL outranks a pattern", () => {
  const policy = McpOAuthClientPolicy.parse({
    clients: [
      { name: "any-doc", "client-ids": ["https://docs.example/*/client.json"] },
      { name: "one-doc", "client-ids": ["https://docs.example/a/client.json"] },
    ],
  });
  assertEquals(
    policy.entryForMetadataDocument("https://docs.example/a/client.json")?.name,
    "one-doc",
  );
  assertEquals(
    policy.entryForMetadataDocument("https://docs.example/b/client.json")?.name,
    "any-doc",
  );
  assertEquals(
    policy.entryForMetadataDocument("https://evil.example/client.json"),
    undefined,
  );
});

Deno.test("McpOAuthClientPolicy.wildcardPatterns: names an operator's * outside loopback", () => {
  const policy = McpOAuthClientPolicy.parse({
    clients: [
      { builtin: "local" },
      {
        name: "wide",
        "redirect-uris": ["https://app.example/cb/*", "https://app.example/x"],
        "client-ids": ["https://docs.example/*/client.json"],
      },
      { name: "loop", "redirect-uris": ["http://localhost/*/cb"] },
    ],
  });
  assertEquals(policy.wildcardPatterns(), [
    { entry: "wide", pattern: "https://app.example/cb/*" },
    { entry: "wide", pattern: "https://docs.example/*/client.json" },
  ]);
});

Deno.test("McpOAuthClientPolicy.admitsSignIn: a sign-in stays allowed only while its entry admits how it signed in", () => {
  const policy = McpOAuthClientPolicy.parse({
    clients: [
      {
        builtin: "gemini",
        "redirect-uris": ["https://oauth-redirect.googleusercontent.com/r/own"],
      },
      { builtin: "claude-code" },
      {
        name: "pre",
        "client-id": "pre-1",
        "redirect-uris": ["https://pre.example/cb"],
      },
    ],
  });
  const own = "https://oauth-redirect.googleusercontent.com/r/own";
  const other = "https://oauth-redirect.googleusercontent.com/r/other";
  assertEquals(
    policy.admitsSignIn("mcp-gemini", {
      clientId: "gemini.abcdefghijklmnopqrstuv",
      redirectUri: own,
    }),
    true,
  );
  assertEquals(
    policy.admitsSignIn("mcp-gemini", {
      clientId: "gemini.abcdefghijklmnopqrstuv",
      redirectUri: other,
    }),
    false,
  );
  // a registered id names its entry; another entry's id never passes
  assertEquals(
    policy.admitsSignIn("mcp-gemini", {
      clientId: "claude.abcdefghijklmnopqrstuv",
      redirectUri: own,
    }),
    false,
  );
  assertEquals(
    policy.admitsSignIn("mcp-claude-code", {
      clientId: "https://claude.ai/oauth/claude-code-client-metadata",
      redirectUri: "http://localhost:4000/callback",
    }),
    true,
  );
  assertEquals(
    policy.admitsSignIn("mcp-claude-code", {
      clientId: "https://chatgpt.com/oauth/codex/client.json",
      redirectUri: "http://localhost:4000/callback",
    }),
    false,
  );
  assertEquals(
    policy.admitsSignIn("mcp-pre", {
      clientId: "pre-1",
      redirectUri: "https://pre.example/cb",
    }),
    true,
  );
  assertEquals(
    policy.admitsSignIn("mcp-pre", {
      clientId: "pre.abcdefghijklmnopqrstuv",
      redirectUri: "https://pre.example/cb",
    }),
    false,
  );
  assertEquals(
    policy.admitsSignIn("mcp-codex", {
      clientId: "https://chatgpt.com/oauth/codex/client.json",
      redirectUri: "http://localhost:4000/callback",
    }),
    false,
  );
});

Deno.test("McpOAuthClientPolicy: the default ceiling is every workflow action", () => {
  assertEquals(
    McpOAuthClientPolicy.parse(undefined).defaultCeiling.toDocument(),
    {
      version: 1,
      ceiling: [{
        actions: ["approve", "read", "run", "signal"],
        resource: "workflow:*",
      }],
    },
  );
});

Deno.test("McpOAuthClientPolicy.parse: a default or entry ceiling may name data reads and behaviors beside workflows", () => {
  const policy = McpOAuthClientPolicy.parse({
    "default-ceiling": {
      version: 1,
      ceiling: [
        { resource: "workflow:*", actions: ["read", "run"] },
        { resource: "data:team-a-*", actions: ["read"] },
        { resource: "behavior:team-a-*", actions: ["read", "run"] },
      ],
    },
    clients: [{
      name: "a",
      "redirect-uris": ["https://a.com/cb"],
      ceiling: {
        version: 1,
        ceiling: [{ resource: "data:*", actions: ["read"] }],
      },
    }],
  });
  assertEquals(
    policy.defaultCeiling.allows("read", { kind: "data", name: "team-a-db" }),
    true,
  );
  assertEquals(
    policy.defaultCeiling.allows("run", { kind: "model", name: "team-a-db" }),
    true,
  );
  assertEquals(
    policy.ceilingOf(policy.entryNamed("a")!).toDocument().ceiling,
    [{ actions: ["read"], resource: "data:*" }],
  );
  assertThrows(
    () =>
      McpOAuthClientPolicy.parse({
        "default-ceiling": {
          version: 1,
          ceiling: [{ resource: "data:*", actions: ["run"] }],
        },
      }),
    Error,
    "a data entry can allow only read",
  );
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
        clients: [{
          builtin: "claude",
          "redirect-uris": ["https://claude.ai/api/mcp/auth_callback"],
        }],
      },
      "only chatgpt and gemini take redirect-uris",
    ],
    [
      { clients: [{ builtin: "gemini" }] },
      "builtin gemini needs redirect-uris",
    ],
    [
      { clients: [{ builtin: "gemini", name: "g" }] },
      "builtin gemini takes only redirect-uris",
    ],
    [
      {
        clients: [{
          builtin: "gemini",
          "redirect-uris": ["https://oauth-redirect.googleusercontent.com/r/*"],
        }],
      },
      "must be an exact URL",
    ],
    [
      {
        clients: [{
          builtin: "gemini",
          "redirect-uris": ["https://evil.example/r/own"],
        }],
      },
      "must be an exact URL",
    ],
    [
      {
        clients: [{
          builtin: "gemini",
          "redirect-uris": [
            "https://oauth-redirect.googleusercontent.com/x/own",
          ],
        }],
      },
      "must be an exact URL",
    ],
    [
      {
        clients: [{
          builtin: "chatgpt",
          "redirect-uris": ["https://chatgpt.com/connector/oauth/*"],
        }],
      },
      "must be an exact URL",
    ],
    [
      {
        clients: [{
          builtin: "chatgpt",
          "redirect-uris": ["https://chatgpt.com/connector/oauth/a?b=c"],
        }],
      },
      "must be an exact URL",
    ],
    [
      {
        clients: [{
          builtin: "chatgpt",
          "redirect-uris": ["https://chatgpt.com/connector/oauth/codex"],
        }],
      },
      "would claim Codex's document",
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
    }, "only workflow:, data: and behavior: entries"],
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

const ANTIGRAVITY_DOC = "https://antigravity.google/oauth/client-metadata.json";
const ANTIGRAVITY_CALLBACK = "https://antigravity.google/oauth-callback";

Deno.test("McpOAuthClientPolicy.parse: builtin antigravity admits exactly its document, and only while listed", () => {
  const listed = McpOAuthClientPolicy.parse({
    clients: [{ builtin: "antigravity" }],
  });
  const entry = listed.entryNamed("antigravity")!;
  assertEquals(entry.displayName, "Google Antigravity");
  assertEquals(entry.clientIds, [ANTIGRAVITY_DOC]);
  assertEquals(entry.redirectUris, []);
  assertEquals(listed.entryForMetadataDocument(ANTIGRAVITY_DOC), entry);
  assertEquals(
    listed.admitsSignIn("mcp-antigravity", {
      clientId: ANTIGRAVITY_DOC,
      redirectUri: ANTIGRAVITY_CALLBACK,
    }),
    true,
  );
  assertEquals(
    listed.admitsSignIn("mcp-claude-code", {
      clientId: ANTIGRAVITY_DOC,
      redirectUri: ANTIGRAVITY_CALLBACK,
    }),
    false,
  );
  for (
    const nearMiss of [
      "https://antigravity.google/oauth/other.json",
      "https://antigravity.google/oauth/client-metadata.json?x=1",
      "http://antigravity.google/oauth/client-metadata.json",
      "https://evil.antigravity.google/oauth/client-metadata.json",
    ]
  ) {
    assertEquals(
      listed.entryForMetadataDocument(nearMiss),
      undefined,
      nearMiss,
    );
  }
  // its redirect comes only from the document, never from a registration
  assertEquals(listed.entryForRedirects([ANTIGRAVITY_CALLBACK]), undefined);

  const unlisted = McpOAuthClientPolicy.parse({
    clients: [{ builtin: "claude-code" }, { builtin: "local" }],
  });
  assertEquals(unlisted.entryForMetadataDocument(ANTIGRAVITY_DOC), undefined);
  assertEquals(
    unlisted.admitsSignIn("mcp-antigravity", {
      clientId: ANTIGRAVITY_DOC,
      redirectUri: ANTIGRAVITY_CALLBACK,
    }),
    false,
  );
});

Deno.test("McpOAuthClientPolicy.parse: builtin antigravity takes no other keys", () => {
  for (
    const extra of [
      { "redirect-uris": [ANTIGRAVITY_CALLBACK] },
      { "client-ids": ["https://antigravity.google/oauth/*"] },
      { name: "agy" },
    ]
  ) {
    assertThrows(
      () =>
        McpOAuthClientPolicy.parse({
          clients: [{ builtin: "antigravity", ...extra }],
        }),
      Error,
      "builtin takes no other keys",
    );
  }
});

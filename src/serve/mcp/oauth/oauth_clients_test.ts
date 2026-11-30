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
import { McpOAuthClientPolicy } from "../../../domain/access/mcp_oauth_client_policy.ts";
import { ClientMetadataFetcher } from "./client_metadata_document.ts";
import {
  clientSecretMatches,
  registeredClientId,
  resolveClient,
} from "./oauth_clients.ts";

const SECRET = "enterprise-secret";

async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return `sha256:${
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  }`;
}

async function policy(): Promise<McpOAuthClientPolicy> {
  return McpOAuthClientPolicy.parse({
    clients: [
      { builtin: "local" },
      { builtin: "claude-code" },
      {
        name: "gemini-enterprise",
        "redirect-uris": [
          "https://vertexaisearch.cloud.google.com/oauth-redirect",
        ],
        "client-id": "ge.client",
        "client-secret-hash": await sha256(SECRET),
      },
    ],
  });
}

function fetcher(calls: string[]): ClientMetadataFetcher {
  return new ClientMetadataFetcher({
    fetch: (input) => {
      calls.push(String(input));
      return Promise.resolve(Response.json({
        client_id: String(input),
        redirect_uris: ["http://localhost/callback"],
      }));
    },
  });
}

Deno.test("resolveClient: a pre-registered id wins even when it holds a dot", async () => {
  const resolved = await resolveClient(
    "ge.client",
    await policy(),
    fetcher([]),
  );
  assert(resolved.ok);
  assertEquals(resolved.client.kind, "preregistered");
  assertEquals(resolved.client.confidential, true);
});

Deno.test("resolveClient: a metadata document on the allowlist is fetched, and its redirects decide", async () => {
  const calls: string[] = [];
  const url = "https://claude.ai/oauth/claude-code-client-metadata";
  const resolved = await resolveClient(url, await policy(), fetcher(calls));
  assert(resolved.ok);
  assertEquals(resolved.client.kind, "metadata_document");
  assertEquals(calls, [url]);
  assert(resolved.client.allowsRedirect("http://localhost:5050/callback"));
  assert(!resolved.client.allowsRedirect("http://localhost:5050/other"));
});

Deno.test("resolveClient: without fetching, a listed document names its entry and allows no redirect", async () => {
  const calls: string[] = [];
  const url = "https://claude.ai/oauth/claude-code-client-metadata";
  const resolved = await resolveClient(url, await policy(), fetcher(calls), {
    fetchDocument: false,
  });
  assert(resolved.ok);
  assertEquals(resolved.client.entry.name, "claude-code");
  assertEquals(calls, []);
  assert(!resolved.client.allowsRedirect("http://localhost/callback"));
});

Deno.test("resolveClient: an unlisted document is refused without a fetch", async () => {
  const calls: string[] = [];
  const resolved = await resolveClient(
    "https://evil.example/client.json",
    await policy(),
    fetcher(calls),
  );
  assertEquals(resolved.ok, false);
  assertEquals(calls, []);
});

Deno.test("resolveClient: a registered id names an entry that takes registrations", async () => {
  const p = await policy();
  const id = registeredClientId(p.entryNamed("local")!);
  const resolved = await resolveClient(id, p, fetcher([]));
  assert(resolved.ok);
  assertEquals(resolved.client.kind, "registered");
  assertEquals(resolved.client.confidential, false);
  assert(
    resolved.client.allowsRedirect("http://127.0.0.1:6274/oauth/callback"),
  );
});

Deno.test("resolveClient: a registered id can't stand in for a confidential pre-registered entry", async () => {
  const p = await policy();
  for (
    const id of [
      "gemini-enterprise.AAAAAAAAAAAAAAAAAAAAAA",
      registeredClientId(p.entryNamed("gemini-enterprise")!),
    ]
  ) {
    assertEquals((await resolveClient(id, p, fetcher([]))).ok, false, id);
  }
  assertEquals(
    p.entryForRedirects([
      "https://vertexaisearch.cloud.google.com/oauth-redirect",
    ]),
    undefined,
  );
});

Deno.test("resolveClient: malformed and unknown ids are refused", async () => {
  const p = await policy();
  for (
    const id of [
      "",
      "x".repeat(513),
      "nobody.AAAAAAAAAAAAAAAAAAAAAA",
      "local.short",
    ]
  ) {
    assertEquals((await resolveClient(id, p, fetcher([]))).ok, false, id);
  }
});

Deno.test("clientSecretMatches: a confidential client needs its exact secret; a public one needs none", async () => {
  const p = await policy();
  const confidential = await resolveClient("ge.client", p, fetcher([]));
  const pub = await resolveClient(
    registeredClientId(p.entryNamed("local")!),
    p,
    fetcher([]),
  );
  assert(confidential.ok && pub.ok);
  assertEquals(await clientSecretMatches(confidential.client, SECRET), true);
  assertEquals(await clientSecretMatches(confidential.client, "wrong"), false);
  assertEquals(
    await clientSecretMatches(confidential.client, undefined),
    false,
  );
  assertEquals(await clientSecretMatches(confidential.client, ""), false);
  assertEquals(await clientSecretMatches(pub.client, undefined), true);
});

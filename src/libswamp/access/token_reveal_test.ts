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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { collect } from "../testing.ts";
import { ownNamespaceTerm } from "../../domain/data/namespace.ts";
import { createLibSwampContext } from "../context.ts";
import {
  createServerTokenRevealDeps,
  serverTokenReveal,
  type ServerTokenRevealDeps,
  type ServerTokenRevealEvent,
} from "./token_reveal.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import { serverTokenSecretFingerprint } from "../../domain/models/access/server_token_model.ts";

function tokenRecord(
  name: string,
  overrides?: Partial<Record<string, unknown>>,
): DataRecord {
  return {
    id: `data-${name}`,
    name: "token-main",
    modelId: name,
    modelName: name,
    modelType: "swamp/server-token",
    attributes: {
      name,
      state: "active",
      principalId: "user:adam",
      principalEmail: "adam@example.com",
      createdAt: "2026-06-18T00:00:00.000Z",
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      vaultName: "_token-secrets",
      secretKey: `server-token-${name}`,
      ...overrides,
    },
  } as unknown as DataRecord;
}

function makeDeps(
  overrides?: Partial<ServerTokenRevealDeps>,
): ServerTokenRevealDeps {
  return {
    findCurrentId: (name) => Promise.resolve(name),
    query: () => Promise.resolve([tokenRecord("test-token")]),
    readSecret: () => Promise.resolve("abc123secret"),
    ...overrides,
  };
}

Deno.test("serverTokenReveal: reveals the full token credential", async () => {
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), makeDeps(), "test-token"),
  );

  assertEquals(events[0], { kind: "resolving", name: "test-token" });
  const completed = events[1] as Extract<
    ServerTokenRevealEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data, {
    name: "test-token",
    token: "test-token.abc123secret",
    expired: false,
    vaultRef: {
      vaultName: "_token-secrets",
      secretKey: "server-token-test-token",
    },
  });
});

Deno.test("serverTokenReveal: errors when token does not exist", async () => {
  const deps = makeDeps({ query: () => Promise.resolve([]) });
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), deps, "missing"),
  );
  const error = events[1] as Extract<
    ServerTokenRevealEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "token_not_found");
  assertStringIncludes(error.error.message, "'missing'");
});

Deno.test("serverTokenReveal: errors when token is revoked", async () => {
  const deps = makeDeps({
    query: () =>
      Promise.resolve([tokenRecord("revoked-token", { state: "revoked" })]),
  });
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), deps, "revoked-token"),
  );
  const error = events[1] as Extract<
    ServerTokenRevealEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "token_revoked");
  assertStringIncludes(error.error.message, "'revoked-token'");
});

Deno.test("serverTokenReveal: errors when vault read fails", async () => {
  const deps = makeDeps({
    readSecret: () => Promise.reject(new Error("vault provider unavailable")),
  });
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), deps, "test-token"),
  );
  const error = events[1] as Extract<
    ServerTokenRevealEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "vault_read_failed");
  assertStringIncludes(error.error.message, "vault provider unavailable");
});

Deno.test("serverTokenReveal: errors when query fails", async () => {
  const deps = makeDeps({
    query: () => Promise.reject(new Error("datastore unreachable")),
  });
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), deps, "test-token"),
  );
  const error = events[1] as Extract<
    ServerTokenRevealEvent,
    { kind: "error" }
  >;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "token_query_failed");
  assertStringIncludes(error.error.message, "datastore unreachable");
});

Deno.test("serverTokenReveal: reveals a token whose fingerprint matches its secret", async () => {
  const secretFingerprint = await serverTokenSecretFingerprint("abc123secret");
  const deps = makeDeps({
    query: () =>
      Promise.resolve([tokenRecord("test-token", { secretFingerprint })]),
  });
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), deps, "test-token"),
  );
  assertEquals(events[1].kind, "completed");
});

Deno.test("serverTokenReveal: refuses a token whose secret is from another mint", async () => {
  const secretFingerprint = await serverTokenSecretFingerprint("other-secret");
  const deps = makeDeps({
    query: () =>
      Promise.resolve([tokenRecord("test-token", { secretFingerprint })]),
  });
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), deps, "test-token"),
  );

  const error = events[1] as Extract<ServerTokenRevealEvent, { kind: "error" }>;
  assertEquals(error.kind, "error");
  assertEquals(error.error.code, "token_inconsistent");
  assertStringIncludes(
    error.error.message,
    "swamp access token rotate test-token",
  );
  assertEquals(JSON.stringify(events).includes("abc123secret"), false);
});

for (
  const [label, name, overrides] of [
    [
      "a token minted by OAuth login",
      "alice-login",
      { oauthIdentity: { email: "alice@example.com" } },
    ],
    ["a login token minted before its marker existed", "oauth-1a2b3c4d", {}],
  ] as const
) {
  Deno.test(`serverTokenReveal: refuses ${label} when login tokens are refused`, async () => {
    let secretRead = false;
    const deps = makeDeps({
      query: () => Promise.resolve([tokenRecord(name, overrides)]),
      readSecret: () => {
        secretRead = true;
        return Promise.resolve("abc123secret");
      },
    });
    const events = await collect<ServerTokenRevealEvent>(
      serverTokenReveal(createLibSwampContext(), deps, name, {
        refuseLoginTokens: true,
      }),
    );
    const error = events[1] as Extract<
      ServerTokenRevealEvent,
      { kind: "error" }
    >;
    assertEquals(error.kind, "error");
    assertEquals(error.error.code, "token_not_revealable");
    assertStringIncludes(error.error.message, `'${name}'`);
    assertEquals(secretRead, false);
  });
}

Deno.test("serverTokenReveal: a minted token whose name only resembles a login token is revealed", async () => {
  for (
    const name of ["oauth-1a2b3c4", "oauth-1a2b3c4d5", "my-oauth-1a2b3c4d"]
  ) {
    const deps = makeDeps({
      query: () => Promise.resolve([tokenRecord(name)]),
    });
    const events = await collect<ServerTokenRevealEvent>(
      serverTokenReveal(createLibSwampContext(), deps, name, {
        refuseLoginTokens: true,
      }),
    );
    assertEquals(events[1].kind, "completed", name);
  }
});

Deno.test("serverTokenReveal: a local reveal still reveals a login token", async () => {
  const deps = makeDeps({
    query: () =>
      Promise.resolve([
        tokenRecord("oauth-1a2b3c4d", {
          oauthIdentity: { email: "alice@example.com" },
        }),
      ]),
  });
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), deps, "oauth-1a2b3c4d"),
  );
  assertEquals(events[1].kind, "completed");
});

Deno.test("serverTokenReveal: reads the record login reaches when two share the name, and advises rotating it by id", async () => {
  const shadowed = {
    ...tokenRecord("my-ui", { state: "revoked" }),
    modelId: "def-old",
  } as DataRecord;
  const current = {
    ...tokenRecord("my-ui", {
      secretFingerprint: await serverTokenSecretFingerprint("other-secret"),
    }),
    modelId: "def-new",
  } as DataRecord;
  const deps = makeDeps({
    findCurrentId: () => Promise.resolve("def-new"),
    query: () => Promise.resolve([shadowed, current]),
  });
  const events = await collect<ServerTokenRevealEvent>(
    serverTokenReveal(createLibSwampContext(), deps, "my-ui"),
  );
  const error = events[1] as Extract<ServerTokenRevealEvent, { kind: "error" }>;
  assertEquals(error.error.code, "token_inconsistent");
  assertStringIncludes(
    error.error.message,
    "swamp access token rotate def-new",
  );
});

Deno.test("createServerTokenRevealDeps: reads only the repository's own namespace", async () => {
  const predicates: string[] = [];
  const deps = createServerTokenRevealDeps(
    {
      definitionRepo: {},
      unifiedDataRepo: { namespace: "team-a" },
      dataQueryService: {
        query: (predicate: string) => {
          predicates.push(predicate);
          return Promise.resolve([]);
        },
      },
    } as unknown as Parameters<typeof createServerTokenRevealDeps>[0],
    {} as Parameters<typeof createServerTokenRevealDeps>[1],
  );
  await deps.query("true");
  assertEquals(predicates, [`true && ${ownNamespaceTerm("team-a")}`]);
});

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
import { exists } from "@std/fs";
import { join } from "@std/path";
import type { AuthCredentials } from "../../domain/auth/auth_credentials.ts";
import type { WhoamiResponse } from "../../infrastructure/http/swamp_club_client.ts";
import { createLibSwampContext } from "../context.ts";
import { noStoredLoginKey, notAuthenticated } from "../errors.ts";
import { collect } from "../testing.ts";
import { withMockedEnv } from "../../infrastructure/persistence/path_test_helpers.ts";
import {
  generateTestPostQuantumKey,
  generateTestSigningKey,
  mintTestProof,
  trustedKeysFor,
} from "../../domain/auth/proof_test_helpers.ts";
import {
  type AuthDeps,
  type AuthWhoamiEvent,
  createAuthDeps,
  entitlementsOf,
  rollUpPlanName,
  whoami,
  type WhoamiIdentity,
} from "./whoami.ts";

function makeDeps(overrides: {
  credentials?: AuthCredentials | null;
  whoamiResponse?: WhoamiResponse;
  serverUrlOverride?: string;
}): AuthDeps {
  return {
    loadCredentials: () => Promise.resolve(overrides.credentials ?? null),
    saveCredentials: () => Promise.resolve(),
    fetchWhoami: (
      _serverUrl: string,
      _apiKey: string,
      _signal: AbortSignal,
    ) =>
      Promise.resolve(
        overrides.whoamiResponse ?? { authenticated: false },
      ),
    serverUrlOverride: overrides.serverUrlOverride,
  };
}

const testCredentials: AuthCredentials = {
  serverUrl: "https://swamp-club.com",
  apiKey: "swamp_test_key",
  apiKeyId: "key-1",
  username: "adam",
};

const testWhoamiResponse: WhoamiResponse = {
  authenticated: true,
  id: "user-1",
  username: "adam",
  email: "adam@example.com",
  name: "Adam",
  organizations: [
    { slug: "si", name: "Swamp Club", role: "admin", personal: false },
  ],
};

Deno.test("whoami yields loading_credentials -> contacting_server -> completed on success", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({
    credentials: testCredentials,
    whoamiResponse: testWhoamiResponse,
  });

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  assertEquals(events, [
    { kind: "loading_credentials" },
    { kind: "contacting_server", serverUrl: "https://swamp-club.com" },
    {
      kind: "completed",
      identity: {
        serverUrl: "https://swamp-club.com",
        id: "user-1",
        username: "adam",
        email: "adam@example.com",
        name: "Adam",
        collectives: ["si"],
        fingerprint: "e9cff35b7e42e328",
      },
    },
  ]);
});

Deno.test("whoami yields not_authenticated error when no credentials", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({ credentials: null });

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "loading_credentials" });
  const last = events[1] as Extract<AuthWhoamiEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "not_authenticated");
});

Deno.test("whoami yields not_authenticated without contacting the server when the stored key is empty", async () => {
  const ctx = createLibSwampContext();
  let fetchCalls = 0;
  const deps: AuthDeps = {
    ...makeDeps({}),
    // The identity cache older versions left after an env-key run: no key of
    // its own.
    loadCredentials: () =>
      Promise.resolve({
        serverUrl: "https://swamp-club.com",
        apiKey: "",
        apiKeyId: "",
        username: "adam",
        collectives: ["myorg"],
        apiKeyFingerprint: "e439cb8a5820ad98",
      }),
    fetchWhoami: () => {
      fetchCalls++;
      return Promise.resolve({ authenticated: false });
    },
  };

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  assertEquals(fetchCalls, 0);
  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "loading_credentials" });
  const last = events[1] as Extract<AuthWhoamiEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "not_authenticated");
  assertEquals(last.error.message, noStoredLoginKey().message);
});

Deno.test("whoami: an env-key identity cache read without a key source is not authenticated", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const configDir = `${tmpDir}/swamp`;
    await createAuthDeps({
      repo: { configDir, getApiKey: () => "swamp_test_env_key" },
    }).saveCredentials({ ...testCredentials, collectives: ["myorg"] });

    let fetchCalls = 0;
    const deps: AuthDeps = {
      ...createAuthDeps({
        repo: { configDir, getApiKey: () => undefined },
      }),
      fetchWhoami: () => {
        fetchCalls++;
        return Promise.resolve({ authenticated: false });
      },
    };
    const events = await collect<AuthWhoamiEvent>(
      whoami(createLibSwampContext(), deps),
    );

    assertEquals(fetchCalls, 0);
    const last = events[events.length - 1] as Extract<
      AuthWhoamiEvent,
      { kind: "error" }
    >;
    assertEquals(last.kind, "error");
    assertEquals(last.error.code, "not_authenticated");
    // The env-key run left no login record, so there is nothing to explain.
    assertEquals(last.error.message, notAuthenticated().message);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("whoami yields invalid_api_key error when server says not authenticated", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({
    credentials: testCredentials,
    whoamiResponse: { authenticated: false },
  });

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  assertEquals(events.length, 3);
  assertEquals(events[0], { kind: "loading_credentials" });
  assertEquals(events[1], {
    kind: "contacting_server",
    serverUrl: "https://swamp-club.com",
  });
  const last = events[2] as Extract<AuthWhoamiEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "invalid_api_key");
});

Deno.test("whoami uses serverUrlOverride when provided", async () => {
  const ctx = createLibSwampContext();
  const fetchedUrls: string[] = [];
  const deps: AuthDeps = {
    loadCredentials: () => Promise.resolve(testCredentials),
    saveCredentials: () => Promise.resolve(),
    fetchWhoami: (serverUrl, _apiKey, _signal) => {
      fetchedUrls.push(serverUrl);
      return Promise.resolve(testWhoamiResponse);
    },
    serverUrlOverride: "https://custom.server",
  };

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  assertEquals(fetchedUrls, ["https://custom.server"]);
  assertEquals(events[1], {
    kind: "contacting_server",
    serverUrl: "https://custom.server",
  });
});

Deno.test("whoami excludes collectives when response has no organizations", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({
    credentials: testCredentials,
    whoamiResponse: {
      authenticated: true,
      id: "user-1",
      username: "adam",
      email: "adam@example.com",
      name: "Adam",
    },
  });

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  const completed = events[2] as Extract<
    AuthWhoamiEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.identity.collectives, undefined);
});

Deno.test("whoami yields cancelled error when signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const ctx = createLibSwampContext({ signal: controller.signal });
  const deps: AuthDeps = {
    loadCredentials: () => Promise.resolve(testCredentials),
    saveCredentials: () => Promise.resolve(),
    fetchWhoami: (_serverUrl, _apiKey, signal) => {
      signal.throwIfAborted();
      return Promise.resolve(testWhoamiResponse);
    },
    serverUrlOverride: undefined,
  };

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  const last = events[events.length - 1] as Extract<
    AuthWhoamiEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "cancelled");
});

Deno.test("whoami does not persist credentials when saveCredentials is a no-op", async () => {
  const ctx = createLibSwampContext();
  let saveCalled = false;
  const envCredentials: AuthCredentials = {
    serverUrl: "https://swamp-club.com",
    apiKey: "swamp_env_key",
    apiKeyId: "",
    username: "",
  };

  const deps: AuthDeps = {
    loadCredentials: () => Promise.resolve(envCredentials),
    saveCredentials: () => {
      saveCalled = true;
      return Promise.resolve();
    },
    fetchWhoami: () => Promise.resolve(testWhoamiResponse),
    serverUrlOverride: undefined,
  };

  const noOpDeps: AuthDeps = {
    ...deps,
    saveCredentials: () => Promise.resolve(),
  };
  const events = await collect<AuthWhoamiEvent>(whoami(ctx, noOpDeps));

  const completed = events[events.length - 1] as Extract<
    AuthWhoamiEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(saveCalled, false);
});

Deno.test("createAuthDeps: saveCredentials caches identity when SWAMP_API_KEY is set", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const repo = {
      configDir: `${tmpDir}/swamp`,
      getApiKey: () => "swamp_test_env_key",
    };

    await createAuthDeps({ repo }).saveCredentials({
      ...testCredentials,
      collectives: ["myorg"],
    });

    const loaded = await createAuthDeps({ repo }).loadCredentials();
    assertEquals(loaded?.apiKey, "swamp_test_env_key");
    assertEquals(loaded?.username, "adam");
    assertEquals(loaded?.collectives, ["myorg"]);
    // The identity is cached beside, never in, the login record.
    assertEquals(await exists(join(tmpDir, "swamp", "auth.json")), false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("whoami: collective token response includes collectiveToken, collectiveSlug, and scopes", async () => {
  const ctx = createLibSwampContext();
  const collectiveWhoami: WhoamiResponse = {
    authenticated: true,
    collectiveToken: true,
    collectiveId: "org-1",
    collectiveSlug: "myorg",
    scopes: ["extensions:push", "extensions:yank"],
    organizations: [
      { slug: "myorg", name: "My Org", role: "token", personal: false },
    ],
  };
  const deps = makeDeps({
    credentials: testCredentials,
    whoamiResponse: collectiveWhoami,
  });

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  const completed = events[events.length - 1] as Extract<
    AuthWhoamiEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.identity.collectiveToken, true);
  assertEquals(completed.identity.collectiveSlug, "myorg");
  assertEquals(completed.identity.scopes, [
    "extensions:push",
    "extensions:yank",
  ]);
  assertEquals(completed.identity.collectives, ["myorg"]);
  assertEquals(completed.identity.username, "");
  assertEquals(completed.identity.fingerprint, "e9cff35b7e42e328");
});

Deno.test("whoami: collective token skips saveCredentials", async () => {
  const ctx = createLibSwampContext();
  let saveCalled = false;
  const collectiveWhoami: WhoamiResponse = {
    authenticated: true,
    collectiveToken: true,
    collectiveId: "org-1",
    collectiveSlug: "myorg",
    scopes: ["extensions:push"],
    organizations: [
      { slug: "myorg", name: "My Org", role: "token", personal: false },
    ],
  };
  const deps: AuthDeps = {
    loadCredentials: () => Promise.resolve(testCredentials),
    saveCredentials: () => {
      saveCalled = true;
      return Promise.resolve();
    },
    fetchWhoami: () => Promise.resolve(collectiveWhoami),
    serverUrlOverride: undefined,
  };

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  assertEquals(
    (events[events.length - 1] as Extract<
      AuthWhoamiEvent,
      { kind: "completed" }
    >).kind,
    "completed",
  );
  assertEquals(saveCalled, false);
});

Deno.test("whoami: personal key response still saves credentials", async () => {
  const ctx = createLibSwampContext();
  let saveCalled = false;
  const deps: AuthDeps = {
    loadCredentials: () => Promise.resolve(testCredentials),
    saveCredentials: () => {
      saveCalled = true;
      return Promise.resolve();
    },
    fetchWhoami: () => Promise.resolve(testWhoamiResponse),
    serverUrlOverride: undefined,
  };

  await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  assertEquals(saveCalled, true);
});

Deno.test("whoami: refresh rewrites a stored username that differs from the server's", async () => {
  const ctx = createLibSwampContext();
  const saved: AuthCredentials[] = [];
  const stored = {
    ...testCredentials,
    username: "otheruser",
  };
  for (
    const [response, expected] of [
      [testWhoamiResponse, "adam"],
      [{ ...testWhoamiResponse, username: undefined }, "otheruser"],
    ] as const
  ) {
    await collect<AuthWhoamiEvent>(whoami(ctx, {
      loadCredentials: () => Promise.resolve(stored),
      saveCredentials: (credentials) => {
        saved.push(credentials);
        return Promise.resolve();
      },
      fetchWhoami: () => Promise.resolve(response),
    }));
    const last = saved[saved.length - 1];
    assertEquals(last.username, expected);
    assertEquals(last.apiKey, testCredentials.apiKey);
    assertEquals(last.apiKeyId, testCredentials.apiKeyId);
  }
});

Deno.test("createAuthDeps: saveCredentials writes file when SWAMP_API_KEY is not set", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const deps = createAuthDeps({
      repo: {
        configDir: `${tmpDir}/swamp`,
        getApiKey: () => undefined,
      },
    });

    await deps.saveCredentials(testCredentials);
    const stat = await Deno.stat(`${tmpDir}/swamp/auth.json`);
    assertEquals(stat.isFile, true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

/**
 * kept in step with tests/fixtures/whoami-owner-response.json in the swamp-club
 * repo, which a server test asserts against, so a field rename there breaks a
 * test here
 */
const ownerFixture: WhoamiResponse = JSON.parse(
  await Deno.readTextFile(
    new URL("./whoami_response.fixture.json", import.meta.url),
  ),
);

Deno.test("whoami maps server entitlement onto the identity", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({
    credentials: testCredentials,
    whoamiResponse: ownerFixture,
  });

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));
  const completed = events.at(-1) as Extract<
    AuthWhoamiEvent,
    { kind: "completed" }
  >;

  assertEquals(completed.identity.plan, "team");
  assertEquals(completed.identity.collectiveEntitlements?.length, 2);

  const [acme, keeb] = completed.identity.collectiveEntitlements!;
  assertEquals(acme.slug, "acme");
  assertEquals(acme.plan, "team");
  assertEquals(acme.planName, "Team");
  assertEquals(acme.subscriptionStatus, "active");
  assertEquals(acme.trial, null);

  assertEquals(keeb.plan, "free");
  assertEquals(keeb.trial?.state, "active");
  assertEquals(keeb.trial?.daysRemaining, 13);

  assertEquals(acme.privateExtensions, "allowed");
  assertEquals(keeb.privateExtensions, "allowed");
});

Deno.test("entitlementsOf: passes the registry's privateExtensions verdict on as it came, unknown values included", () => {
  const entitlements = entitlementsOf({
    authenticated: true,
    collectiveEntitlements: [
      { slug: "alice", plan: "free", privateExtensions: "allowed" },
      { slug: "acme", plan: "free", privateExtensions: "trial-ended" },
      { slug: "lapsed", plan: "free", privateExtensions: "paywalled" },
      { slug: "future", plan: "free", privateExtensions: "waitlisted" },
      { slug: "older", plan: "free" },
    ],
  });

  assertEquals(
    entitlements?.map((e) => [e.slug, e.privateExtensions]),
    [
      ["alice", "allowed"],
      ["acme", "trial-ended"],
      ["lapsed", "paywalled"],
      ["future", "waitlisted"],
      ["older", undefined],
    ],
  );
  assertEquals("privateExtensions" in entitlements![4], false);
});

Deno.test("entitlementsOf: drops a privateExtensions value that is not a string", () => {
  const entitlements = entitlementsOf({
    authenticated: true,
    collectiveEntitlements: [
      {
        slug: "acme",
        plan: "free",
        privateExtensions: true as unknown as string,
      },
    ],
  });

  assertEquals("privateExtensions" in entitlements![0], false);
});

Deno.test("whoami leaves entitlement absent when the server sends none", async () => {
  // An older or self-hosted swamp-club. The renderers key off this to fall
  // back to the pre-entitlement output.
  const ctx = createLibSwampContext();
  const deps = makeDeps({
    credentials: testCredentials,
    whoamiResponse: testWhoamiResponse,
  });

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));
  const completed = events.at(-1) as Extract<
    AuthWhoamiEvent,
    { kind: "completed" }
  >;

  assertEquals(completed.identity.plan, undefined);
  assertEquals(completed.identity.collectiveEntitlements, undefined);
  assertEquals(completed.identity.collectives, ["si"]);
});

Deno.test("whoami omits subscriptionStatus the server withheld from a member", async () => {
  const ctx = createLibSwampContext();
  const deps = makeDeps({
    credentials: testCredentials,
    whoamiResponse: {
      ...ownerFixture,
      organizations: [
        { slug: "acme", name: "Acme", role: "member", personal: false },
      ],
      collectiveEntitlements: [
        { slug: "acme", plan: "team", planName: "Team", trial: null },
      ],
    },
  });

  const events = await collect<AuthWhoamiEvent>(whoami(ctx, deps));
  const completed = events.at(-1) as Extract<
    AuthWhoamiEvent,
    { kind: "completed" }
  >;

  const entitlement = completed.identity.collectiveEntitlements![0];
  assertEquals("subscriptionStatus" in entitlement, false);
  assertEquals(entitlement.plan, "team");
});

Deno.test("whoami caches only slugs, never entitlement", async () => {
  // AuthCredentials.collectives is a persisted on-disk cache. A plan written
  // there would go stale and become a second, wrong source of truth for a
  // question the server owns.
  const ctx = createLibSwampContext();
  let saved: AuthCredentials | null = null;
  const deps: AuthDeps = {
    loadCredentials: () => Promise.resolve(testCredentials),
    saveCredentials: (credentials) => {
      saved = credentials;
      return Promise.resolve();
    },
    fetchWhoami: () => Promise.resolve(ownerFixture),
    serverUrlOverride: undefined,
  };

  await collect<AuthWhoamiEvent>(whoami(ctx, deps));

  assertEquals(saved!.collectives, ["acme", "keeb"]);
  assertEquals("plan" in saved!, false);
  assertEquals("collectiveEntitlements" in saved!, false);
});

Deno.test("whoami: SWAMP_API_KEY takes precedence over a login, reporting the env key's fingerprint", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const configDir = `${tmpDir}/swamp`;
    await createAuthDeps({
      repo: { configDir, getApiKey: () => undefined },
    }).saveCredentials(testCredentials);

    const deps: AuthDeps = {
      ...createAuthDeps({
        repo: { configDir, getApiKey: () => "swamp_test_env_key" },
      }),
      fetchWhoami: () => Promise.resolve(testWhoamiResponse),
    };
    const events = await collect<AuthWhoamiEvent>(
      whoami(createLibSwampContext(), deps),
    );

    const completed = events[events.length - 1] as Extract<
      AuthWhoamiEvent,
      { kind: "completed" }
    >;
    assertEquals(completed.kind, "completed");
    assertEquals(completed.identity.fingerprint, "e439cb8a5820ad98");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

function rollUpIdentity(
  plan: string | undefined,
  entitlements: WhoamiIdentity["collectiveEntitlements"],
): WhoamiIdentity {
  return {
    serverUrl: "https://club.example.com",
    id: "user-1",
    username: "alice",
    email: "alice@example.com",
    name: "Alice",
    ...(plan ? { plan } : {}),
    ...(entitlements ? { collectiveEntitlements: entitlements } : {}),
  };
}

Deno.test("rollUpPlanName: no plan from the server rolls up to nothing", () => {
  assertEquals(rollUpPlanName(rollUpIdentity(undefined, undefined)), undefined);
});

Deno.test("rollUpPlanName: free is not a plan, so it rolls up to nothing", () => {
  assertEquals(
    rollUpPlanName(
      rollUpIdentity("free", [{
        slug: "keeb",
        plan: "free",
        planName: "Free",
      }]),
    ),
    undefined,
  );
});

Deno.test("rollUpPlanName: admin borrows the matching collective's plan name", () => {
  assertEquals(
    rollUpPlanName(
      rollUpIdentity("admin", [
        { slug: "acme", plan: "team", planName: "Team" },
        { slug: "swamp", plan: "admin", planName: "Admin" },
      ]),
    ),
    "Admin",
  );
});

Deno.test("rollUpPlanName: personal borrows the Personal License name", () => {
  assertEquals(
    rollUpPlanName(
      rollUpIdentity("personal", [
        {
          slug: "alice",
          plan: "personal",
          planName: "Personal License",
          subscriptionStatus: null,
          trial: null,
        },
      ]),
    ),
    "Personal License",
  );
});

Deno.test("rollUpPlanName: no matching collective falls back to the plan id", () => {
  assertEquals(
    rollUpPlanName(
      rollUpIdentity("team", [{
        slug: "keeb",
        plan: "free",
        planName: "Free",
      }]),
    ),
    "team",
  );
  assertEquals(
    rollUpPlanName(
      rollUpIdentity("team", [{ slug: "acme", plan: "team" }]),
    ),
    "team",
  );
});

async function whoamiWithProof(
  pq: "signed" | "none",
  trusted: boolean,
): Promise<WhoamiIdentity> {
  const ed = await generateTestSigningKey();
  const ml = await generateTestPostQuantumKey();
  const minted = await mintTestProof(ed, testCredentials.apiKey, {
    iat: 1_800_000_000,
    exp: 1_800_086_400,
    ...(pq === "signed" ? { pq: ml } : {}),
  });
  const configDir = await Deno.makeTempDir();
  try {
    const deps: AuthDeps = {
      ...makeDeps({
        credentials: testCredentials,
        whoamiResponse: {
          ...testWhoamiResponse,
          verificationProof: minted.proof,
          verificationSignature: minted.signature,
          publicKeys: minted.publicKeys,
        },
      }),
      ...(trusted ? { trustedKeys: trustedKeysFor(ed, ml) } : {}),
    };
    const events = await withMockedEnv(
      { SWAMP_CONFIG_DIR: configDir },
      () => collect<AuthWhoamiEvent>(whoami(createLibSwampContext(), deps)),
    );
    const completed = events[events.length - 1];
    if (completed.kind !== "completed") {
      throw new Error(`whoami ended with ${completed.kind}`);
    }
    return completed.identity;
  } finally {
    await Deno.remove(configDir, { recursive: true }).catch(() => {});
  }
}

Deno.test("whoami: reports the proof's post-quantum signature against the trusted keys", async () => {
  assertEquals(
    (await whoamiWithProof("signed", true)).postQuantumSignature,
    "verified",
  );
  assertEquals(
    (await whoamiWithProof("none", true)).postQuantumSignature,
    "absent",
  );
});

Deno.test("whoami: reports no post-quantum status without trusted keys or a proof", async () => {
  assertEquals(
    "postQuantumSignature" in await whoamiWithProof("signed", false),
    false,
  );
  const events = await collect<AuthWhoamiEvent>(
    whoami(
      createLibSwampContext(),
      makeDeps({
        credentials: testCredentials,
        whoamiResponse: testWhoamiResponse,
      }),
    ),
  );
  const completed = events[events.length - 1];
  assertEquals(completed.kind, "completed");
  if (completed.kind === "completed") {
    assertEquals("postQuantumSignature" in completed.identity, false);
  }
});

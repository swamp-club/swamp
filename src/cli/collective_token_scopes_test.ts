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

import { assertEquals, assertRejects } from "@std/assert";
import { type AuthGateOutcome, runAuthGate } from "./auth_gate.ts";
import { resolveCollectiveTokenScopes } from "./collective_token_scopes.ts";
import { AuthVerificationRepository } from "../infrastructure/persistence/auth_verification_repository.ts";
import type { WhoamiResponse } from "../infrastructure/http/swamp_club_client.ts";
import {
  generateTestSigningKey,
  mintTestProof,
  toSigninToken,
  trustedKeysFor,
} from "../domain/auth/proof_test_helpers.ts";

const NOW = 1_800_000_000;
const DAY = 86_400;
const API_KEY = "swamp_org_test_scopes_key";
const PROOF_SCOPES = ["serve:*"];

interface WhoamiStub {
  calls: number;
  whoami(): Promise<WhoamiResponse>;
}

function unreachableWhoami(): WhoamiStub {
  const stub: WhoamiStub = {
    calls: 0,
    whoami: () => {
      stub.calls++;
      return Promise.reject(new TypeError("dns error: no name resolution"));
    },
  };
  return stub;
}

function answeringWhoami(response: WhoamiResponse): WhoamiStub {
  const stub: WhoamiStub = {
    calls: 0,
    whoami: () => {
      stub.calls++;
      return Promise.resolve(response);
    },
  };
  return stub;
}

const noCache = () => Promise.resolve(undefined);

function passOn(
  authMode: "verified" | "offline",
  proofScopes?: string[],
): AuthGateOutcome {
  return { kind: "pass", authMode, proofScopes };
}

Deno.test("resolveCollectiveTokenScopes: an offline serve with no fresh scope cache takes its scopes from the signin token it passed on", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const key = await generateTestSigningKey();
    const token = toSigninToken(
      await mintTestProof(key, API_KEY, {
        iat: NOW - 90 * DAY,
        scopes: PROOF_SCOPES,
      }),
    );
    const verificationRepo = new AuthVerificationRepository({
      configDir: dir,
      getSigninToken: () => token,
    });
    const unrelated = await mintTestProof(key, "swamp_unrelated", {
      iat: NOW - DAY,
    });
    await verificationRepo.save(
      unrelated.proof,
      unrelated.signature,
      unrelated.publicKeys,
    );
    const gate = await runAuthGate({
      loadCredential: () =>
        Promise.resolve({
          apiKey: API_KEY,
          serverUrl: "https://swamp-club.test",
        }),
      verificationRepo,
      trustedKeys: trustedKeysFor(key),
      verifyIdentity: () =>
        Promise.resolve({ outcome: { kind: "unreachable", reason: "dns" } }),
      now: () => NOW,
      canWrite: false,
    });
    const whoami = unreachableWhoami();

    const resolved = await resolveCollectiveTokenScopes({
      loadScopeCache: noCache,
      whoami: whoami.whoami,
      gate,
    });

    assertEquals(resolved, { scopes: PROOF_SCOPES, fromLiveAnswer: false });
    assertEquals(whoami.calls, 0);
  } finally {
    const cleanup = Deno.remove(dir, { recursive: true });
    await (Deno.build.os === "windows" ? cleanup.catch(() => {}) : cleanup);
  }
});

Deno.test("resolveCollectiveTokenScopes: a pass with no network call falls back to the proof when whoami fails", async () => {
  const whoami = unreachableWhoami();
  const resolved = await resolveCollectiveTokenScopes({
    loadScopeCache: noCache,
    whoami: whoami.whoami,
    gate: passOn("verified", PROOF_SCOPES),
  });
  assertEquals(resolved, { scopes: PROOF_SCOPES, fromLiveAnswer: false });
  assertEquals(whoami.calls, 1);
});

Deno.test("resolveCollectiveTokenScopes: without a proof a failing whoami still fails", async () => {
  for (const gate of [passOn("offline"), passOn("verified"), undefined]) {
    await assertRejects(
      () =>
        resolveCollectiveTokenScopes({
          loadScopeCache: noCache,
          whoami: unreachableWhoami().whoami,
          gate,
        }),
      TypeError,
    );
  }
});

Deno.test("resolveCollectiveTokenScopes: a fresh scope cache is used without asking swamp-club", async () => {
  const whoami = unreachableWhoami();
  const resolved = await resolveCollectiveTokenScopes({
    loadScopeCache: () => Promise.resolve(["vault:*"]),
    whoami: whoami.whoami,
    gate: passOn("offline", PROOF_SCOPES),
  });
  assertEquals(resolved, { scopes: ["vault:*"], fromLiveAnswer: false });
  assertEquals(whoami.calls, 0);
});

Deno.test("resolveCollectiveTokenScopes: a live answer wins over the proof and may be cached", async () => {
  const whoami = answeringWhoami({
    authenticated: true,
    scopes: ["datastore:*"],
  });
  const resolved = await resolveCollectiveTokenScopes({
    loadScopeCache: noCache,
    whoami: whoami.whoami,
    gate: passOn("verified", PROOF_SCOPES),
  });
  assertEquals(resolved, { scopes: ["datastore:*"], fromLiveAnswer: true });
});

Deno.test("resolveCollectiveTokenScopes: an unauthenticated answer resolves no scopes", async () => {
  const resolved = await resolveCollectiveTokenScopes({
    loadScopeCache: noCache,
    whoami: answeringWhoami({ authenticated: false }).whoami,
    gate: passOn("verified"),
  });
  assertEquals(resolved, { scopes: undefined, fromLiveAnswer: false });
});

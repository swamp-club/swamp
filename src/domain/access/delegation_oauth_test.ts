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

import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  accessTokenMatches,
  type CodeRefusalReason,
  delegationStanding,
  DelegationTransitionError,
  exchangeAuthorizationCode,
  issueAuthorizationCode,
  OAUTH_CODE_LIFE_MS,
  pkceS256Challenge,
  rotateOAuthRefresh,
} from "./delegation.ts";
import {
  type DelegationRecord,
  DelegationSchema,
} from "../models/access/delegation_model.ts";
import { consentedRecord, T0 } from "./delegation_test_helpers.ts";

const VERIFIER = "v".repeat(43) + "-._~ABC123";
const RESOURCE = "https://serve.example/mcp";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

async function oauthRecord(): Promise<DelegationRecord> {
  return {
    ...consentedRecord(),
    oauth: {
      clientId: "claude.abc",
      confidential: false,
      redirectUri: REDIRECT,
      codeChallenge: await pkceS256Challenge(VERIFIER),
      resource: RESOURCE,
      state: "xyz",
      browserHash: `sha256:${"b".repeat(64)}`,
    },
  };
}

function exchange(
  code: string,
  overrides: Partial<Record<string, string>> = {},
) {
  return {
    code,
    verifier: VERIFIER,
    redirectUri: REDIRECT,
    clientId: "claude.abc",
    resource: RESOURCE,
    ...overrides,
  };
}

Deno.test("pkceS256Challenge: matches the RFC 7636 appendix B example", async () => {
  assertEquals(
    await pkceS256Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  );
});

Deno.test("issueAuthorizationCode: only after consent, stored as a hash for a minute", async () => {
  const record = await oauthRecord();
  const { record: next, code } = await issueAuthorizationCode(record, T0);
  assert(code.startsWith(`swdc1.${record.id}.`));
  assert(next.oauth!.codeHash!.startsWith("sha256:"));
  assertEquals(Date.parse(next.oauth!.codeExpiresAt!), T0 + OAUTH_CODE_LIFE_MS);
  assert(!JSON.stringify(next).includes(code));
  DelegationSchema.parse(next);
  await assertRejects(
    () => issueAuthorizationCode({ ...record, phase: "awaiting_consent" }, T0),
    DelegationTransitionError,
  );
  await assertRejects(
    () => issueAuthorizationCode(consentedRecord(), T0),
    DelegationTransitionError,
    "not an MCP sign-in",
  );
});

Deno.test("exchangeAuthorizationCode: issues tokens once for the matching client, redirect, resource and verifier", async () => {
  const { record, code } = await issueAuthorizationCode(
    await oauthRecord(),
    T0,
  );
  const out = await exchangeAuthorizationCode(
    record,
    exchange(code),
    T0 + 1000,
  );
  assertEquals(out.kind, "issued");
  if (out.kind !== "issued") return;
  assertEquals(out.record.phase, "issued");
  assert(
    await accessTokenMatches(out.record, out.tokens.access.value, T0 + 2000),
  );

  const again = await exchangeAuthorizationCode(
    out.record,
    exchange(code),
    T0 + 2000,
  );
  assertEquals(again.kind, "reused");
  if (again.kind !== "reused") return;
  assertEquals(again.record.phase, "ended");
  assertEquals(again.record.ended?.cause, "code_reused");
  assertEquals(
    delegationStanding(again.record, T0 + 3000, undefined).kind,
    "ended",
  );
});

Deno.test("exchangeAuthorizationCode: refuses each mismatch without ending anything", async () => {
  const { record, code } = await issueAuthorizationCode(
    await oauthRecord(),
    T0,
  );
  const cases: [Record<string, string>, CodeRefusalReason][] = [
    [{ code: `swdc1.${record.id}.${"0".repeat(64)}` }, "invalid_code"],
    [{ clientId: "other" }, "client_mismatch"],
    [
      { redirectUri: "https://claude.com/api/mcp/auth_callback" },
      "redirect_mismatch",
    ],
    [{ resource: "https://serve.example/other" }, "resource_mismatch"],
    [{ verifier: "w".repeat(43) }, "pkce_mismatch"],
    [{ verifier: "short" }, "pkce_mismatch"],
  ];
  for (const [overrides, reason] of cases) {
    const out = await exchangeAuthorizationCode(
      record,
      exchange(code, overrides),
      T0,
    );
    assertEquals(out, { kind: "refused", reason }, reason);
  }
  assertEquals(
    await exchangeAuthorizationCode(
      record,
      exchange(code),
      T0 + OAUTH_CODE_LIFE_MS,
    ),
    { kind: "refused", reason: "expired_code" },
  );
});

Deno.test("rotateOAuthRefresh: each refresh replaces the refresh token, and the previous one ends the link", async () => {
  const issued = await issueAuthorizationCode(await oauthRecord(), T0);
  const first = await exchangeAuthorizationCode(
    issued.record,
    exchange(issued.code),
    T0,
  );
  if (first.kind !== "issued") throw new Error("not issued");
  const standing = delegationStanding(first.record, T0, undefined);

  const r1 = await rotateOAuthRefresh(
    first.record,
    first.tokens.refresh.value,
    T0 + 10,
    standing,
  );
  assertEquals(r1.kind, "rotated");
  if (r1.kind !== "rotated") return;
  assert(r1.tokens.refresh.value !== first.tokens.refresh.value);
  assert(await accessTokenMatches(r1.record, r1.tokens.access.value, T0 + 20));
  assert(
    await accessTokenMatches(r1.record, first.tokens.access.value, T0 + 20),
  );

  const wrong = await rotateOAuthRefresh(
    r1.record,
    `swdr1.${r1.record.id}.${"0".repeat(64)}`,
    T0 + 20,
    standing,
  );
  assertEquals(wrong, { kind: "refused", reason: "mismatch" });

  const reused = await rotateOAuthRefresh(
    r1.record,
    first.tokens.refresh.value,
    T0 + 30,
    standing,
  );
  assertEquals(reused.kind, "reused");
  if (reused.kind !== "reused") return;
  assertEquals(reused.record.ended?.cause, "refresh_reused");
  assertEquals(reused.record.tokens, undefined);
});

Deno.test("rotateOAuthRefresh: a delegation that is not standing is refused with its reason", async () => {
  const issued = await issueAuthorizationCode(await oauthRecord(), T0);
  const first = await exchangeAuthorizationCode(
    issued.record,
    exchange(issued.code),
    T0,
  );
  if (first.kind !== "issued") throw new Error("not issued");
  assertEquals(
    await rotateOAuthRefresh(first.record, first.tokens.refresh.value, T0, {
      kind: "expired",
    }),
    { kind: "refused", reason: "expired" },
  );
  assertEquals(
    await rotateOAuthRefresh(
      consentedRecord(),
      first.tokens.refresh.value,
      T0,
      { kind: "expired" },
    ),
    { kind: "refused", reason: "not_issued" },
  );
});

Deno.test("rotateOAuthRefresh: a refresh token several rotations old also ends the link", async () => {
  const issued = await issueAuthorizationCode(await oauthRecord(), T0);
  const first = await exchangeAuthorizationCode(
    issued.record,
    exchange(issued.code),
    T0,
  );
  if (first.kind !== "issued") throw new Error("not issued");
  let record = first.record;
  let refresh = first.tokens.refresh.value;
  for (let i = 0; i < 3; i++) {
    const out = await rotateOAuthRefresh(
      record,
      refresh,
      T0 + i,
      delegationStanding(record, T0, undefined),
    );
    if (out.kind !== "rotated") throw new Error(out.kind);
    record = out.record;
    refresh = out.tokens.refresh.value;
  }
  assertEquals(record.oauth?.retiredRefreshHashes?.length, 3);
  const reused = await rotateOAuthRefresh(
    record,
    first.tokens.refresh.value,
    T0 + 10,
    delegationStanding(record, T0, undefined),
  );
  assertEquals(reused.kind, "reused");
});

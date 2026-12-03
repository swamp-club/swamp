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
  PINNED_PUBLIC_KEYS,
  type SigningAlgorithm,
} from "./pinned_public_keys.ts";
import { verifyProof, verifyProofSignature } from "./proof_verifier.ts";
import { TrustedSigningKeys } from "./trusted_signing_keys.ts";
import {
  base64urlEncode,
  canonicalJson,
  computeProofFingerprint,
  type ProofPayload,
} from "./verification_proof.ts";

async function generateTestKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKeyB64: string;
  kid: string;
}> {
  const keyPair = await crypto.subtle.generateKey(
    "Ed25519",
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const rawPublic = await crypto.subtle.exportKey("raw", keyPair.publicKey);
  return {
    privateKey: keyPair.privateKey,
    publicKeyB64: base64urlEncode(new Uint8Array(rawPublic)),
    kid: `test-${crypto.randomUUID()}`,
  };
}

async function signTestProof(
  payload: ProofPayload,
  privateKey: CryptoKey,
): Promise<{ proofJson: string; signatureB64: string }> {
  const proofJson = canonicalJson(
    payload as unknown as Record<string, unknown>,
  );
  const data = new TextEncoder().encode(proofJson);
  const signature = await crypto.subtle.sign("Ed25519", privateKey, data);
  return {
    proofJson,
    signatureB64: base64urlEncode(new Uint8Array(signature)),
  };
}

const TEST_API_KEY = "swamp_test_key_for_verification";

function trust(
  ...keys: { publicKeyB64: string; kid: string }[]
): TrustedSigningKeys {
  return TrustedSigningKeys.of(
    keys.map((k) => ({
      kid: k.kid,
      alg: "Ed25519" as const,
      key: k.publicKeyB64,
    })),
  );
}

Deno.test("verifyProof: accepts valid proof", async () => {
  const keys = await generateTestKeyPair();
  const fpr = await computeProofFingerprint(TEST_API_KEY);
  const payload: ProofPayload = {
    fpr,
    iat: Math.floor(Date.now() / 1000),
    kid: keys.kid,
    org: ["test-collective"],
    scopes: ["vault:*"],
    sub: "user-123",
  };
  const { proofJson, signatureB64 } = await signTestProof(
    payload,
    keys.privateKey,
  );

  const result = await verifyProof(
    proofJson,
    signatureB64,
    trust(keys),
    TEST_API_KEY,
  );
  assertEquals(result.valid, true);
  if (result.valid) {
    assertEquals(result.sub, "user-123");
    assertEquals(result.org, ["test-collective"]);
    assertEquals(result.scopes, ["vault:*"]);
  }
});

Deno.test("verifyProof: rejects expired proof", async () => {
  const keys = await generateTestKeyPair();
  const fpr = await computeProofFingerprint(TEST_API_KEY);
  const payload: ProofPayload = {
    exp: Math.floor(Date.now() / 1000) - 3600,
    fpr,
    iat: Math.floor(Date.now() / 1000) - 7200,
    kid: keys.kid,
    org: [],
    scopes: [],
    sub: "user-1",
  };
  const { proofJson, signatureB64 } = await signTestProof(
    payload,
    keys.privateKey,
  );

  const result = await verifyProof(
    proofJson,
    signatureB64,
    trust(keys),
    TEST_API_KEY,
  );
  assertEquals(result.valid, false);
  if (!result.valid) assertEquals(result.reason, "proof expired");
});

Deno.test("verifyProof: rejects fingerprint mismatch", async () => {
  const keys = await generateTestKeyPair();
  const fpr = await computeProofFingerprint(TEST_API_KEY);
  const payload: ProofPayload = {
    fpr,
    iat: Math.floor(Date.now() / 1000),
    kid: keys.kid,
    org: [],
    scopes: [],
    sub: "user-1",
  };
  const { proofJson, signatureB64 } = await signTestProof(
    payload,
    keys.privateKey,
  );

  const result = await verifyProof(
    proofJson,
    signatureB64,
    trust(keys),
    "different_api_key",
  );
  assertEquals(result.valid, false);
  if (!result.valid) assertEquals(result.reason, "fingerprint mismatch");
});

Deno.test("verifyProof: rejects wrong signature", async () => {
  const keys = await generateTestKeyPair();
  const otherKeys = await generateTestKeyPair();
  const fpr = await computeProofFingerprint(TEST_API_KEY);
  const payload: ProofPayload = {
    fpr,
    iat: Math.floor(Date.now() / 1000),
    kid: keys.kid,
    org: [],
    scopes: [],
    sub: "user-1",
  };
  const { proofJson } = await signTestProof(payload, keys.privateKey);
  const { signatureB64: wrongSig } = await signTestProof(
    payload,
    otherKeys.privateKey,
  );

  const result = await verifyProof(
    proofJson,
    wrongSig,
    trust(keys),
    TEST_API_KEY,
  );
  assertEquals(result.valid, false);
  if (!result.valid) {
    assertEquals(result.reason, "signature verification failed");
  }
});

Deno.test("verifyProof: refuses a kid no trusted key carries, even when a trusted key signed it", async () => {
  const keys = await generateTestKeyPair();
  const fpr = await computeProofFingerprint(TEST_API_KEY);
  const payload: ProofPayload = {
    fpr,
    iat: Math.floor(Date.now() / 1000),
    kid: "unknown-kid",
    org: [],
    scopes: [],
    sub: "user-1",
  };
  const { proofJson, signatureB64 } = await signTestProof(
    payload,
    keys.privateKey,
  );

  const result = await verifyProof(
    proofJson,
    signatureB64,
    trust(keys),
    TEST_API_KEY,
  );
  assertEquals(result, { valid: false, reason: "no pinned key for kid" });
});

Deno.test("verifyProof: accepts proof without exp (CI signin token)", async () => {
  const keys = await generateTestKeyPair();
  const fpr = await computeProofFingerprint(TEST_API_KEY);
  const payload: ProofPayload = {
    fpr,
    iat: Math.floor(Date.now() / 1000) - 86400 * 30,
    kid: keys.kid,
    org: ["ci-collective"],
    scopes: ["vault:*", "serve:*"],
    sub: "collective-id",
  };
  const { proofJson, signatureB64 } = await signTestProof(
    payload,
    keys.privateKey,
  );

  const result = await verifyProof(
    proofJson,
    signatureB64,
    trust(keys),
    TEST_API_KEY,
  );
  assertEquals(result.valid, true);
});

Deno.test("verifyProof: supports key rotation with multiple keys", async () => {
  const oldKeys = await generateTestKeyPair();
  const newKeys = await generateTestKeyPair();
  const fpr = await computeProofFingerprint(TEST_API_KEY);
  const payload: ProofPayload = {
    fpr,
    iat: Math.floor(Date.now() / 1000),
    kid: oldKeys.kid,
    org: [],
    scopes: [],
    sub: "user-1",
  };
  const { proofJson, signatureB64 } = await signTestProof(
    payload,
    oldKeys.privateKey,
  );

  const result = await verifyProof(
    proofJson,
    signatureB64,
    trust(oldKeys, newKeys),
    TEST_API_KEY,
  );
  assertEquals(result.valid, true);
});

Deno.test("verifyProof: rejects malformed proof JSON", async () => {
  const result = await verifyProof(
    "not valid json",
    "AAAA",
    TrustedSigningKeys.pinned(),
    TEST_API_KEY,
  );
  assertEquals(result.valid, false);
  if (!result.valid) assertEquals(result.reason, "malformed proof payload");
});

Deno.test("verifyProof: a proof signed by its own key is refused against the pinned keys", async () => {
  // the forgery from swamp-club#5371: any key pair, any claims. Naming the
  // forger's kid finds no pinned key; naming the pinned kid fails the signature
  const keys = await generateTestKeyPair();
  const now = Math.floor(Date.now() / 1000);
  for (
    const [kid, reason] of [
      [keys.kid, "no pinned key for kid"],
      [PINNED_PUBLIC_KEYS[0].kid, "signature verification failed"],
    ]
  ) {
    const { proofJson, signatureB64 } = await signTestProof(
      {
        exp: now + 365 * 86_400,
        fpr: await computeProofFingerprint(TEST_API_KEY),
        iat: now,
        kid,
        org: ["any-collective"],
        scopes: ["vault:*"],
        sub: "forged",
      },
      keys.privateKey,
    );

    const result = await verifyProof(
      proofJson,
      signatureB64,
      TrustedSigningKeys.pinned(),
      TEST_API_KEY,
    );
    assertEquals(result, { valid: false, reason }, kid);
  }
});

async function signedProof(keys: { privateKey: CryptoKey; kid: string }) {
  return await signTestProof(
    {
      fpr: await computeProofFingerprint(TEST_API_KEY),
      iat: Math.floor(Date.now() / 1000),
      kid: keys.kid,
      org: [],
      scopes: [],
      sub: "user-1",
    },
    keys.privateKey,
  );
}

Deno.test("verifyProof: during a rotation overlap a proof signed by either trusted key passes", async () => {
  const oldKeys = await generateTestKeyPair();
  const newKeys = await generateTestKeyPair();
  const overlap = trust(oldKeys, newKeys);

  for (const signer of [oldKeys, newKeys]) {
    const { proofJson, signatureB64 } = await signedProof(signer);
    const result = await verifyProof(
      proofJson,
      signatureB64,
      overlap,
      TEST_API_KEY,
    );
    assertEquals(result.valid, true);
  }
});

Deno.test("verifyProof: once a key is removed its proofs are refused", async () => {
  const oldKeys = await generateTestKeyPair();
  const newKeys = await generateTestKeyPair();
  const { proofJson, signatureB64 } = await signedProof(oldKeys);

  const result = await verifyProof(
    proofJson,
    signatureB64,
    trust(newKeys),
    TEST_API_KEY,
  );
  assertEquals(result, { valid: false, reason: "no pinned key for kid" });
});

Deno.test("verifyProof: a trusted key of an unknown algorithm never matches, and the others still verify", async () => {
  const keys = await generateTestKeyPair();
  const { proofJson, signatureB64 } = await signedProof(keys);
  // as a binary older than a new algorithm would see a key using it
  const unknownAlg = "ML-DSA-65" as unknown as SigningAlgorithm;

  assertEquals(
    await verifyProof(
      proofJson,
      signatureB64,
      TrustedSigningKeys.of([
        { kid: keys.kid, alg: unknownAlg, key: keys.publicKeyB64 },
      ]),
      TEST_API_KEY,
    ),
    { valid: false, reason: "signature verification failed" },
  );
  const mixed = TrustedSigningKeys.of([
    { kid: "pq-1", alg: unknownAlg, key: "unparsed" },
    { kid: keys.kid, alg: "Ed25519", key: keys.publicKeyB64 },
  ]);
  assertEquals(
    (await verifyProof(proofJson, signatureB64, mixed, TEST_API_KEY)).valid,
    true,
  );
});

Deno.test("verifyProofSignature: accepts a signed proof without its API key", async () => {
  const keys = await generateTestKeyPair();
  const payload: ProofPayload = {
    fpr: await computeProofFingerprint(TEST_API_KEY),
    iat: Math.floor(Date.now() / 1000),
    kid: keys.kid,
    org: ["test-collective"],
    scopes: [],
    sub: "user-123",
  };
  const { proofJson, signatureB64 } = await signTestProof(
    payload,
    keys.privateKey,
  );

  const result = await verifyProofSignature(
    proofJson,
    signatureB64,
    trust(keys),
  );
  assertEquals(result, { valid: true, payload });
});

Deno.test("verifyProofSignature: rejects a signature from another key", async () => {
  const keys = await generateTestKeyPair();
  const otherKeys = await generateTestKeyPair();
  const payload: ProofPayload = {
    fpr: "any",
    iat: Math.floor(Date.now() / 1000),
    kid: keys.kid,
    org: [],
    scopes: [],
    sub: "user-1",
  };
  const { proofJson } = await signTestProof(payload, keys.privateKey);
  const { signatureB64: wrongSig } = await signTestProof(
    payload,
    otherKeys.privateKey,
  );

  const result = await verifyProofSignature(proofJson, wrongSig, trust(keys));
  assertEquals(result, {
    valid: false,
    reason: "signature verification failed",
  });
});

Deno.test("verifyProofSignature: rejects an expired proof unless ignoreExpiry is set", async () => {
  const keys = await generateTestKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const payload: ProofPayload = {
    exp: now - 3600,
    fpr: "any",
    iat: now - 7200,
    kid: keys.kid,
    org: [],
    scopes: [],
    sub: "user-1",
  };
  const { proofJson, signatureB64 } = await signTestProof(
    payload,
    keys.privateKey,
  );
  const trustedKeys = trust(keys);

  assertEquals(
    await verifyProofSignature(proofJson, signatureB64, trustedKeys, { now }),
    { valid: false, reason: "proof expired" },
  );
  assertEquals(
    await verifyProofSignature(proofJson, signatureB64, trustedKeys, {
      now,
      ignoreExpiry: true,
    }),
    { valid: true, payload },
  );
});

Deno.test("verifyProofSignature: rejects malformed proof JSON", async () => {
  const result = await verifyProofSignature(
    "not json",
    "sig",
    TrustedSigningKeys.pinned(),
  );
  assertEquals(result, { valid: false, reason: "malformed proof payload" });
});

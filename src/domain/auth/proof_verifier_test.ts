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
import { PINNED_PUBLIC_KEYS } from "./pinned_public_keys.ts";
import {
  verifyPostQuantumSignature,
  verifyProof,
  verifyProofSignature,
} from "./proof_verifier.ts";
import {
  generateTestPostQuantumKey,
  generateTestSigningKey,
  type MintedProof,
  mintTestProof,
  signPostQuantum,
  trustedKeysFor,
} from "./proof_test_helpers.ts";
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
  const keys = await generateTestKeyPair();
  const now = Math.floor(Date.now() / 1000);
  for (
    const [kid, reason] of [
      [keys.kid, "no pinned key for kid"],
      [PINNED_PUBLIC_KEYS[0].kid, "signature verification failed"],
      [
        PINNED_PUBLIC_KEYS.find((k) => k.alg === "ML-DSA-65")!.kid,
        "no pinned key for kid",
      ],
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

Deno.test("verifyProof: the Ed25519 check never tries an ML-DSA-65 key, and leaves other pinned keys usable", async () => {
  const keys = await generateTestKeyPair();
  const { proofJson, signatureB64 } = await signedProof(keys);

  assertEquals(
    await verifyProof(
      proofJson,
      signatureB64,
      TrustedSigningKeys.of([
        { kid: keys.kid, alg: "ML-DSA-65", key: keys.publicKeyB64 },
      ]),
      TEST_API_KEY,
    ),
    { valid: false, reason: "no pinned key for kid" },
  );
  const mixed = TrustedSigningKeys.of([
    { kid: "pq-1", alg: "ML-DSA-65", key: "unparsed" },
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

const PQ_NOW = 1_800_000_000;

async function dualSigned(pq?: unknown) {
  const ed = await generateTestSigningKey();
  const ml = await generateTestPostQuantumKey();
  const minted = await mintTestProof(ed, TEST_API_KEY, {
    iat: PQ_NOW,
    exp: PQ_NOW + 86_400,
    pq: pq ?? ml,
  });
  return { ed, ml, minted, trusted: trustedKeysFor(ed, ml) };
}

async function reSigned(
  ed: Awaited<ReturnType<typeof generateTestSigningKey>>,
  payload: Record<string, unknown>,
): Promise<MintedProof> {
  const proof = canonicalJson(payload);
  const signature = await crypto.subtle.sign(
    "Ed25519",
    ed.privateKey,
    new TextEncoder().encode(proof),
  );
  return {
    proof,
    signature: base64urlEncode(new Uint8Array(signature)),
    publicKeys: [ed.publicKey],
  };
}

Deno.test("verifyPostQuantumSignature: a pq signed by a pinned ML-DSA-65 key is verified", async () => {
  const { minted, trusted } = await dualSigned();
  assertEquals(
    await verifyPostQuantumSignature(minted.proof, trusted),
    "verified",
  );
});

Deno.test("verifyPostQuantumSignature: a proof without pq is absent", async () => {
  const ed = await generateTestSigningKey();
  const ml = await generateTestPostQuantumKey();
  const minted = await mintTestProof(ed, TEST_API_KEY, { iat: PQ_NOW });
  assertEquals(
    await verifyPostQuantumSignature(minted.proof, trustedKeysFor(ed, ml)),
    "absent",
  );
});

Deno.test("verifyPostQuantumSignature: a pq naming a kid that is not pinned is unknown-kid", async () => {
  const { ed, minted } = await dualSigned();
  const otherMl = await generateTestPostQuantumKey();
  assertEquals(
    await verifyPostQuantumSignature(
      minted.proof,
      trustedKeysFor(ed, otherMl),
    ),
    "unknown-kid",
  );
});

Deno.test("verifyPostQuantumSignature: an Ed25519 key with the pq kid is never tried", async () => {
  const { ed, ml, minted } = await dualSigned();
  const impostor = await generateTestSigningKey(ml.kid);
  assertEquals(
    await verifyPostQuantumSignature(
      minted.proof,
      trustedKeysFor(ed, impostor),
    ),
    "unknown-kid",
  );
});

Deno.test("verifyPostQuantumSignature: a signature over other bytes is invalid", async () => {
  const ed = await generateTestSigningKey();
  const ml = await generateTestPostQuantumKey();
  const pq = await signPostQuantum(ml, { sub: "someone-else" });
  const minted = await mintTestProof(ed, TEST_API_KEY, { iat: PQ_NOW, pq });
  assertEquals(
    await verifyPostQuantumSignature(minted.proof, trustedKeysFor(ed, ml)),
    "invalid",
  );
});

Deno.test("verifyPostQuantumSignature: a malformed pq or proof is invalid", async () => {
  const ml = await generateTestPostQuantumKey();
  for (
    const pq of [
      42,
      null,
      ["a", "b"],
      "",
      "no-dot",
      `${ml.kid}.`,
      `${ml.kid}.!!!not-base64!!!`,
      `${ml.kid}.AAAA`,
    ]
  ) {
    const ed = await generateTestSigningKey();
    const minted = await mintTestProof(ed, TEST_API_KEY, { iat: PQ_NOW, pq });
    assertEquals(
      await verifyPostQuantumSignature(minted.proof, trustedKeysFor(ed, ml)),
      "invalid",
      JSON.stringify(pq),
    );
  }
  assertEquals(
    await verifyPostQuantumSignature("not json", trustedKeysFor(ml)),
    "invalid",
  );
});

Deno.test("verifyPostQuantumSignature: a runtime that cannot import ML-DSA-65 is unsupported", async () => {
  const { minted, trusted } = await dualSigned();
  assertEquals(
    await verifyPostQuantumSignature(minted.proof, trusted, {
      importKey: () =>
        Promise.reject(
          new DOMException("Unrecognized algorithm", "NotSupportedError"),
        ),
    }),
    "unsupported",
  );
});

Deno.test("verifyPostQuantumSignature: the pinned production key is selected by the pq kid", async () => {
  const pinnedPq = PINNED_PUBLIC_KEYS.find((k) => k.alg === "ML-DSA-65")!;
  const ed = await generateTestSigningKey();
  const forged = await generateTestPostQuantumKey(pinnedPq.kid);
  const minted = await mintTestProof(ed, TEST_API_KEY, {
    iat: PQ_NOW,
    pq: forged,
  });
  assertEquals(
    await verifyPostQuantumSignature(
      minted.proof,
      TrustedSigningKeys.pinned(),
    ),
    "invalid",
  );
});

Deno.test("verifyProof: Ed25519 alone decides validity, whatever pq reports", async () => {
  for (const pq of [undefined, "unknown.AAAA", 42, "no-dot"]) {
    const ed = await generateTestSigningKey();
    const ml = await generateTestPostQuantumKey();
    const minted = await mintTestProof(ed, TEST_API_KEY, {
      iat: PQ_NOW,
      exp: PQ_NOW + 86_400,
      pq,
    });
    const trusted = trustedKeysFor(ed, ml);
    assertEquals(
      (await verifyProof(
        minted.proof,
        minted.signature,
        trusted,
        TEST_API_KEY,
        PQ_NOW,
      )).valid,
      true,
      JSON.stringify(pq),
    );
    assertEquals(
      (await verifyProofSignature(minted.proof, minted.signature, trusted, {
        now: PQ_NOW,
      })).valid,
      true,
    );
  }

  const { ed, minted, trusted } = await dualSigned();
  const otherEd = await generateTestSigningKey(ed.publicKey.kid);
  const resigned = await reSigned(otherEd, JSON.parse(minted.proof));
  assertEquals(
    await verifyPostQuantumSignature(resigned.proof, trusted),
    "verified",
  );
  assertEquals(
    await verifyProof(
      resigned.proof,
      resigned.signature,
      trusted,
      TEST_API_KEY,
      PQ_NOW,
    ),
    { valid: false, reason: "signature verification failed" },
  );
});

Deno.test("verifyProof: stripping or altering pq breaks the Ed25519 signature", async () => {
  const { minted, trusted } = await dualSigned();
  const payload = JSON.parse(minted.proof) as Record<string, unknown>;
  const pq = payload.pq as string;
  const { pq: _dropped, ...stripped } = payload;
  const flipped = pq.slice(0, -1) + (pq.endsWith("A") ? "B" : "A");

  for (
    const proof of [
      canonicalJson(stripped),
      canonicalJson({ ...payload, pq: flipped }),
    ]
  ) {
    assertEquals(
      await verifyProof(
        proof,
        minted.signature,
        trusted,
        TEST_API_KEY,
        PQ_NOW,
      ),
      { valid: false, reason: "signature verification failed" },
    );
  }
  assertEquals(
    await verifyPostQuantumSignature(
      canonicalJson({ ...payload, pq: flipped }),
      trusted,
    ),
    "invalid",
  );
});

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

import { TrustedSigningKeys } from "./trusted_signing_keys.ts";
import {
  base64urlEncode,
  canonicalJson,
  computeProofFingerprint,
  POST_QUANTUM_ALGORITHM,
  type PublicKeyEntry,
} from "./verification_proof.ts";

export interface TestSigningKey {
  readonly privateKey: CryptoKey;
  readonly publicKey: PublicKeyEntry;
}

export async function generateTestSigningKey(
  kid = `test-${crypto.randomUUID()}`,
): Promise<TestSigningKey> {
  const pair = await crypto.subtle.generateKey(
    "Ed25519",
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicKey: { kid, key: base64urlEncode(new Uint8Array(raw)) },
  };
}

export interface TestPostQuantumKey {
  readonly alg: "ML-DSA-65";
  readonly kid: string;
  readonly privateKey: CryptoKey;
  /** raw public key, base64url */
  readonly key: string;
}

export async function generateTestPostQuantumKey(
  kid = crypto.randomUUID().replaceAll("-", "").slice(0, 24),
): Promise<TestPostQuantumKey> {
  const pair = await crypto.subtle.generateKey(
    POST_QUANTUM_ALGORITHM,
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const raw = await crypto.subtle.exportKey(
    "raw-public" as unknown as "raw",
    pair.publicKey,
  );
  return {
    alg: "ML-DSA-65",
    kid,
    privateKey: pair.privateKey,
    key: base64urlEncode(new Uint8Array(raw)),
  };
}

export function trustedKeysFor(
  ...keys: readonly (TestSigningKey | TestPostQuantumKey)[]
): TrustedSigningKeys {
  return TrustedSigningKeys.of(
    keys.map((k) =>
      "publicKey" in k
        ? {
          kid: k.publicKey.kid,
          alg: "Ed25519" as const,
          key: k.publicKey.key,
        }
        : { kid: k.kid, alg: k.alg, key: k.key }
    ),
  );
}

export interface MintedProof {
  readonly proof: string;
  readonly signature: string;
  readonly publicKeys: PublicKeyEntry[];
}

export async function mintTestProof(
  key: TestSigningKey,
  apiKey: string,
  options: {
    iat: number;
    exp?: number;
    sub?: string;
    scopes?: string[];
    /** a key signs pq the server's way; any other value is set verbatim */
    pq?: unknown;
  },
): Promise<MintedProof> {
  const payload: Record<string, unknown> = {
    fpr: await computeProofFingerprint(apiKey),
    iat: options.iat,
    kid: key.publicKey.kid,
    org: [],
    scopes: options.scopes ?? [],
    sub: options.sub ?? "test-user",
  };
  if (options.exp !== undefined) payload.exp = options.exp;
  if (isPostQuantumKey(options.pq)) {
    payload.pq = await signPostQuantum(options.pq, payload);
  } else if (options.pq !== undefined) {
    payload.pq = options.pq;
  }
  const proof = canonicalJson(payload);
  const signature = await crypto.subtle.sign(
    "Ed25519",
    key.privateKey,
    new TextEncoder().encode(proof),
  );
  return {
    proof,
    signature: base64urlEncode(new Uint8Array(signature)),
    publicKeys: [key.publicKey],
  };
}

export function toSigninToken(minted: MintedProof): string {
  return `${
    base64urlEncode(new TextEncoder().encode(minted.proof))
  }.${minted.signature}`;
}

function isPostQuantumKey(value: unknown): value is TestPostQuantumKey {
  return typeof value === "object" && value !== null &&
    (value as { alg?: unknown }).alg === "ML-DSA-65";
}

/** ML-DSA over the payload without pq, as swamp-club signs it */
export async function signPostQuantum(
  key: TestPostQuantumKey,
  payloadWithoutPq: Record<string, unknown>,
): Promise<string> {
  const signature = await crypto.subtle.sign(
    POST_QUANTUM_ALGORITHM,
    key.privateKey,
    new TextEncoder().encode(canonicalJson(payloadWithoutPq)),
  );
  return `${key.kid}.${base64urlEncode(new Uint8Array(signature))}`;
}

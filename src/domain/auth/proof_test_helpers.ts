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

// proofs signed by a throwaway key verify only where a test hands that key to
// the gate as trustedKeys; production trusts the pinned keys alone

import { TrustedSigningKeys } from "./trusted_signing_keys.ts";
import {
  base64urlEncode,
  canonicalJson,
  computeProofFingerprint,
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

export function trustedKeysFor(
  ...keys: readonly TestSigningKey[]
): TrustedSigningKeys {
  return TrustedSigningKeys.of(
    keys.map((k) => ({
      kid: k.publicKey.kid,
      alg: "Ed25519" as const,
      key: k.publicKey.key,
    })),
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
  options: { iat: number; exp?: number; sub?: string; scopes?: string[] },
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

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

import type { PinnedPublicKey } from "./pinned_public_keys.ts";
import type { TrustedSigningKeys } from "./trusted_signing_keys.ts";
import {
  base64urlDecode,
  computeProofFingerprint,
  parseProofPayload,
  type ProofPayload,
} from "./verification_proof.ts";

export type ProofVerificationResult =
  | { valid: true; sub: string; org: string[]; scopes: string[] }
  | { valid: false; reason: string };

export async function verifyProof(
  proofJson: string,
  signatureB64: string,
  trustedKeys: TrustedSigningKeys,
  apiKey: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<ProofVerificationResult> {
  const payload = parseProofPayload(proofJson);
  if (!payload) {
    return { valid: false, reason: "malformed proof payload" };
  }

  if (payload.exp !== undefined && payload.exp <= now) {
    return { valid: false, reason: "proof expired" };
  }

  const expectedFpr = await computeProofFingerprint(apiKey);
  if (payload.fpr !== expectedFpr) {
    return { valid: false, reason: "fingerprint mismatch" };
  }

  return await verifySignature(payload, proofJson, signatureB64, trustedKeys);
}

export interface ProofSignatureOptions {
  readonly now?: number;
  readonly ignoreExpiry?: boolean;
}

export type ProofSignatureResult =
  | { readonly valid: true; readonly payload: ProofPayload }
  | { readonly valid: false; readonly reason: string };

/**
 * the fingerprint is not checked, so a valid result shows only that swamp-club
 * issued the proof to an account, not that the caller holds its key;
 * verifyProof adds that check
 */
export async function verifyProofSignature(
  proofJson: string,
  signatureB64: string,
  trustedKeys: TrustedSigningKeys,
  options: ProofSignatureOptions = {},
): Promise<ProofSignatureResult> {
  const payload = parseProofPayload(proofJson);
  if (!payload) {
    return { valid: false, reason: "malformed proof payload" };
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (
    !options.ignoreExpiry && payload.exp !== undefined && payload.exp <= now
  ) {
    return { valid: false, reason: "proof expired" };
  }

  const result = await verifySignature(
    payload,
    proofJson,
    signatureB64,
    trustedKeys,
  );
  return result.valid ? { valid: true, payload } : result;
}

// the proof's kid only picks among trusted keys, so naming a key that is not
// pinned gets a forger nothing
async function verifySignature(
  payload: ProofPayload,
  proofJson: string,
  signatureB64: string,
  trustedKeys: TrustedSigningKeys,
): Promise<ProofVerificationResult> {
  const candidates = trustedKeys.keys.filter((k) => k.kid === payload.kid);
  if (candidates.length === 0) {
    return { valid: false, reason: "no pinned key for kid" };
  }
  const data = new TextEncoder().encode(proofJson);
  for (const trusted of candidates) {
    if (await signatureMatches(trusted, data, signatureB64)) {
      return {
        valid: true,
        sub: payload.sub,
        org: payload.org,
        scopes: payload.scopes,
      };
    }
  }
  return { valid: false, reason: "signature verification failed" };
}

async function signatureMatches(
  trusted: PinnedPublicKey,
  data: Uint8Array,
  signatureB64: string,
): Promise<boolean> {
  // a key whose algorithm this build cannot verify never matches, and the
  // other trusted keys are still tried
  if (trusted.alg !== "Ed25519") return false;
  try {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      base64urlDecode(trusted.key).buffer as ArrayBuffer,
      "Ed25519",
      false,
      ["verify"],
    );
    const signature = base64urlDecode(signatureB64);
    return await crypto.subtle.verify(
      "Ed25519",
      cryptoKey,
      signature.buffer as ArrayBuffer,
      data.buffer as ArrayBuffer,
    );
  } catch {
    return false;
  }
}

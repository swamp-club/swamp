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

export type SigningAlgorithm = "Ed25519";

export const SUPPORTED_SIGNING_ALGORITHMS: readonly SigningAlgorithm[] = [
  "Ed25519",
];

export interface PinnedPublicKey {
  /** the kid swamp-club names in the proofs this key signs */
  readonly kid: string;
  readonly alg: SigningAlgorithm;
  /** raw public key, base64url */
  readonly key: string;
}

// the only keys a proof may be signed by. Rotate by adding the new key in one
// release and removing the old one in a later release, after swamp-club has
// switched to the new key and the overlap period has passed
export const PINNED_PUBLIC_KEYS: readonly PinnedPublicKey[] = [
  {
    kid: "6aab0d1b1c656c22adc781d5",
    alg: "Ed25519",
    key: "rIXC70V_y64Se9pDjifRLMBWMhOmsa5z3mMCyCZXKns",
  },
];

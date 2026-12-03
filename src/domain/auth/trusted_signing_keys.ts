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

import {
  PINNED_PUBLIC_KEYS,
  type PinnedPublicKey,
} from "./pinned_public_keys.ts";

/**
 * the keys a proof signature is checked against. Never built from a key a
 * proof, a cache or a server response supplies: production uses pinned()
 */
export class TrustedSigningKeys {
  readonly keys: readonly PinnedPublicKey[];

  private constructor(keys: readonly PinnedPublicKey[]) {
    this.keys = Object.freeze([...keys]);
  }

  static pinned(): TrustedSigningKeys {
    return TrustedSigningKeys.checked(PINNED_PUBLIC_KEYS);
  }

  /** for tests that sign proofs with a throwaway key */
  static of(keys: readonly PinnedPublicKey[]): TrustedSigningKeys {
    return TrustedSigningKeys.checked(keys);
  }

  private static checked(
    keys: readonly PinnedPublicKey[],
  ): TrustedSigningKeys {
    if (keys.length === 0) {
      throw new Error("TrustedSigningKeys needs at least one key");
    }
    if (new Set(keys.map((k) => k.kid)).size !== keys.length) {
      throw new Error("TrustedSigningKeys needs a distinct kid per key");
    }
    return new TrustedSigningKeys(keys);
  }
}

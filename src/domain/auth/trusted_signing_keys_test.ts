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

import { assertEquals, assertThrows } from "@std/assert";
import { PINNED_PUBLIC_KEYS } from "./pinned_public_keys.ts";
import { TrustedSigningKeys } from "./trusted_signing_keys.ts";

Deno.test("TrustedSigningKeys.pinned: holds exactly the pinned keys", () => {
  assertEquals(TrustedSigningKeys.pinned().keys, PINNED_PUBLIC_KEYS);
});

Deno.test("TrustedSigningKeys.of: refuses an empty set", () => {
  assertThrows(() => TrustedSigningKeys.of([]), Error, "at least one key");
});

Deno.test("TrustedSigningKeys.of: refuses two keys with one kid", () => {
  assertThrows(
    () =>
      TrustedSigningKeys.of([
        { kid: "k", alg: "Ed25519", key: "a" },
        { kid: "k", alg: "Ed25519", key: "b" },
      ]),
    Error,
    "distinct kid",
  );
});

Deno.test("TrustedSigningKeys.of: is not changed by mutating the input", () => {
  const input = [{ kid: "k1", alg: "Ed25519" as const, key: "a" }];
  const trusted = TrustedSigningKeys.of(input);
  input.push({ kid: "k2", alg: "Ed25519", key: "b" });
  assertEquals(trusted.keys.length, 1);
});

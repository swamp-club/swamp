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

import { assert, assertEquals } from "@std/assert";
import {
  PINNED_PUBLIC_KEYS,
  SUPPORTED_SIGNING_ALGORITHMS,
} from "./pinned_public_keys.ts";
import {
  base64urlDecode,
  importPostQuantumPublicKey,
} from "./verification_proof.ts";

Deno.test("PINNED_PUBLIC_KEYS: is never empty", () => {
  assert(PINNED_PUBLIC_KEYS.length > 0, "no proof could ever verify");
});

Deno.test("PINNED_PUBLIC_KEYS: every key uses a supported algorithm", () => {
  for (const pinned of PINNED_PUBLIC_KEYS) {
    assert(SUPPORTED_SIGNING_ALGORITHMS.includes(pinned.alg));
  }
});

Deno.test("PINNED_PUBLIC_KEYS: every Ed25519 key is a raw 32-byte public key", async () => {
  for (const pinned of PINNED_PUBLIC_KEYS) {
    if (pinned.alg !== "Ed25519") continue;
    const bytes = base64urlDecode(pinned.key);
    assertEquals(bytes.length, 32);
    const key = await crypto.subtle.importKey(
      "raw",
      bytes.buffer as ArrayBuffer,
      "Ed25519",
      false,
      ["verify"],
    );
    assertEquals(key.algorithm.name, "Ed25519");
  }
});

Deno.test("PINNED_PUBLIC_KEYS: every ML-DSA-65 key is a raw 1952-byte public key", async () => {
  const pqKeys = PINNED_PUBLIC_KEYS.filter((k) => k.alg === "ML-DSA-65");
  assert(pqKeys.length > 0, "no post-quantum key is pinned");
  for (const pinned of pqKeys) {
    const bytes = base64urlDecode(pinned.key);
    assertEquals(bytes.length, 1952);
    const key = await importPostQuantumPublicKey(bytes);
    assertEquals(key.algorithm.name, "ML-DSA-65");
  }
});

Deno.test("PINNED_PUBLIC_KEYS: no key or kid is pinned twice", () => {
  const keys = PINNED_PUBLIC_KEYS.map((k) => `${k.alg}:${k.key}`);
  assertEquals(new Set(keys).size, keys.length);
  const kids = PINNED_PUBLIC_KEYS.map((k) => k.kid);
  assertEquals(new Set(kids).size, kids.length);
});

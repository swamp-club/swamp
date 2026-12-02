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
import { forwardedClientAddress } from "./client_address.ts";

Deno.test("forwardedClientAddress: one trusted proxy reads the rightmost entry", () => {
  assertEquals(
    forwardedClientAddress("203.0.113.66, 192.0.2.10", "10.0.0.1", 1),
    "192.0.2.10",
  );
  assertEquals(
    forwardedClientAddress("192.0.2.10", "10.0.0.1", 1),
    "192.0.2.10",
  );
});

Deno.test("forwardedClientAddress: each further trusted hop moves one entry left", () => {
  const header = "203.0.113.66, 198.51.100.7, 192.0.2.10";
  assertEquals(forwardedClientAddress(header, "10.0.0.1", 2), "198.51.100.7");
  assertEquals(forwardedClientAddress(header, "10.0.0.1", 3), "203.0.113.66");
});

Deno.test("forwardedClientAddress: a chain shorter than the hops reads its leftmost entry", () => {
  assertEquals(
    forwardedClientAddress("192.0.2.10", "10.0.0.1", 3),
    "192.0.2.10",
  );
});

Deno.test("forwardedClientAddress: no usable entry falls back to the socket peer", () => {
  for (const header of [null, undefined, "", " ", ",", " , ,"]) {
    assertEquals(forwardedClientAddress(header, "10.0.0.1", 1), "10.0.0.1");
  }
});

Deno.test("forwardedClientAddress: trims entries and skips empty ones", () => {
  assertEquals(
    forwardedClientAddress(" 203.0.113.66 ,, 192.0.2.10 , ", "10.0.0.1", 1),
    "192.0.2.10",
  );
  assertEquals(
    forwardedClientAddress("203.0.113.66,,192.0.2.10", "10.0.0.1", 2),
    "203.0.113.66",
  );
});

Deno.test("forwardedClientAddress: returns an entry with a port or an IPv6 literal verbatim", () => {
  assertEquals(
    forwardedClientAddress("203.0.113.66, 192.0.2.10:51234", "10.0.0.1", 1),
    "192.0.2.10:51234",
  );
  assertEquals(
    forwardedClientAddress("203.0.113.66, [2001:db8::1]:443", "10.0.0.1", 1),
    "[2001:db8::1]:443",
  );
  assertEquals(
    forwardedClientAddress("2001:db8::2", "10.0.0.1", 1),
    "2001:db8::2",
  );
});

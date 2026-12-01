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

import { assertEquals, assertNotEquals } from "@std/assert";
import fc from "fast-check";
import { networkOf } from "./rate_limiter.ts";

const arbHextet = fc.integer({ min: 0, max: 0xffff });
const arbGroups = fc.array(arbHextet, { minLength: 8, maxLength: 8 });
const arbIpv4 = fc.array(fc.integer({ min: 0, max: 255 }), {
  minLength: 4,
  maxLength: 4,
});

function full(groups: number[]): string {
  return groups.map((g) => g.toString(16)).join(":");
}

/** the longest run of zero groups written as ::, as an address may arrive */
function compressed(groups: number[]): string {
  let best = { at: -1, len: 0 };
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > best.len) best = { at: i, len: j - i };
    i = j;
  }
  if (best.len < 2) return full(groups);
  const head = groups.slice(0, best.at).map((g) => g.toString(16)).join(":");
  const tail = groups.slice(best.at + best.len).map((g) => g.toString(16))
    .join(":");
  return `${head}::${tail}`;
}

/** neither IPv4-mapped nor NAT64, the two forms keyed by their IPv4 */
function notMapped(groups: number[]): boolean {
  const mapped = groups.slice(0, 5).every((g) => g === 0) &&
    groups[5] === 0xffff;
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b &&
    groups.slice(2, 6).every((g) => g === 0);
  return !mapped && !nat64;
}

Deno.test("networkOf: every address in one /64 shares one key, whatever its spelling", () => {
  fc.assert(
    fc.property(
      arbGroups.filter(notMapped),
      fc.array(arbHextet, { minLength: 4, maxLength: 4 }),
      (groups, host) => {
        const other = [...groups.slice(0, 4), ...host];
        if (!notMapped(other)) return;
        assertEquals(networkOf(full(groups)), networkOf(compressed(other)));
      },
    ),
  );
});

Deno.test("networkOf: distinct /64s never share a key", () => {
  fc.assert(
    fc.property(arbGroups, arbGroups, (a, b) => {
      if (!notMapped(a) || !notMapped(b)) return;
      if (a.slice(0, 4).join() === b.slice(0, 4).join()) return;
      assertNotEquals(networkOf(full(a)), networkOf(full(b)));
    }),
  );
});

Deno.test("networkOf: an IPv4 address keys the same plain or mapped, and apart from every other", () => {
  fc.assert(
    fc.property(arbIpv4, arbIpv4, (a, b) => {
      const plain = a.join(".");
      assertEquals(networkOf(plain), plain);
      assertEquals(networkOf(`::ffff:${plain}`), plain);
      assertEquals(networkOf(`64:ff9b::${plain}`), plain);
      if (a.join() !== b.join()) {
        assertNotEquals(networkOf(plain), networkOf(b.join(".")));
      }
    }),
  );
});

Deno.test("networkOf: applying it twice changes nothing", () => {
  fc.assert(
    fc.property(
      fc.oneof(
        arbGroups.map(full),
        arbGroups.map(compressed),
        arbIpv4.map((a) => a.join(".")),
        fc.string(),
      ),
      (address) => {
        assertEquals(networkOf(networkOf(address)), networkOf(address));
      },
    ),
  );
});

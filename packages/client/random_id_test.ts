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

import { assert, assertEquals, assertMatch } from "@std/assert";
import { randomId } from "./random_id.ts";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const withoutRandomUUID = {
  getRandomValues: (array: Uint8Array<ArrayBuffer>) =>
    crypto.getRandomValues(array),
};

Deno.test("randomId: without randomUUID, builds a version 4 UUID from getRandomValues", () => {
  const ids = new Set<string>();
  for (let i = 0; i < 10_000; i++) {
    const id = randomId(withoutRandomUUID);
    assertMatch(id, UUID_V4);
    ids.add(id);
  }
  assertEquals(ids.size, 10_000);
});

Deno.test("randomId: sets the version and variant bits whatever the random bytes are", () => {
  for (const fill of [0x00, 0xff]) {
    const id = randomId({
      getRandomValues: (array: Uint8Array<ArrayBuffer>) => array.fill(fill),
    });
    assertMatch(id, UUID_V4);
  }
});

Deno.test("randomId: uses randomUUID when the source has it", () => {
  let called = 0;
  const id = randomId({
    randomUUID: () => {
      called++;
      return "00000000-0000-4000-8000-000000000000";
    },
    getRandomValues: (array: Uint8Array<ArrayBuffer>) => array,
  });
  assertEquals(id, "00000000-0000-4000-8000-000000000000");
  assertEquals(called, 1);
});

Deno.test("randomId: the default source is the platform's crypto", () => {
  assertMatch(randomId(), UUID_V4);
  assert(randomId() !== randomId());
});

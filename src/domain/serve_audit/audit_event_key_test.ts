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

import { assertEquals, assertMatch, assertNotEquals } from "@std/assert";
import fc from "fast-check";
import { auditEventKey, sequenceOfAuditKey } from "./audit_event_key.ts";

const UNSEQUENCED =
  /^events\/2026-09-04\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl$/;

Deno.test("auditEventKey property: the highest sequence reads back from the key", () => {
  fc.assert(
    fc.property(
      fc.array(fc.maxSafeNat(), { minLength: 1, maxLength: 20 }),
      (sequences) => {
        assertEquals(
          sequenceOfAuditKey(auditEventKey("2026-09-04", sequences)),
          sequences.reduce((a, b) => Math.max(a, b)),
        );
      },
    ),
  );
});

Deno.test("auditEventKey property: keys of one day sort in sequence order", () => {
  fc.assert(
    fc.property(fc.maxSafeNat(), fc.maxSafeNat(), (a, b) => {
      fc.pre(a < b);
      assertEquals(
        auditEventKey("2026-09-04", [a]) < auditEventKey("2026-09-04", [b]),
        true,
      );
    }),
  );
});

Deno.test("auditEventKey: two objects with the same highest sequence get different keys", () => {
  assertNotEquals(
    auditEventKey("2026-09-04", [7]),
    auditEventKey("2026-09-04", [7]),
  );
});

Deno.test("auditEventKey: leaves the sequence out when it is not known for every event", () => {
  for (const sequences of [null, [], [-1], [3, 1.5], [3, NaN], [2 ** 60]]) {
    const key = auditEventKey("2026-09-04", sequences);
    assertMatch(key, UNSEQUENCED);
    assertEquals(sequenceOfAuditKey(key), null);
  }
});

Deno.test("sequenceOfAuditKey: reads no sequence from any other name", () => {
  const uuid = "12345678-1234-4234-8234-123456789012";
  for (
    const name of [
      `${uuid}.jsonl`,
      "batch.jsonl",
      "0000000000000007.jsonl",
      `7-${uuid}.jsonl`,
      `00000000000000007-${uuid}.jsonl`,
      `0000000000000007-${uuid}.jsonl.tmp`,
      `9999999999999999-${uuid}.jsonl`,
    ]
  ) {
    assertEquals(sequenceOfAuditKey(`events/2026-09-04/${name}`), null, name);
  }
  assertEquals(
    sequenceOfAuditKey(`events/2026-09-04/0000000000000007-${uuid}.jsonl`),
    7,
  );
});

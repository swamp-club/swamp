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
import fc from "fast-check";
import {
  type CommandLeaseHandover,
  type HandedOverLease,
  handedOverLeaseEndsAt,
  parseCommandLeaseHandover,
  serializeCommandLeaseHandover,
} from "./command_lease_handover.ts";

const arbText = fc.string({ minLength: 1, maxLength: 64 });
const arbLease: fc.Arbitrary<HandedOverLease> = fc.record({
  leaseId: arbText,
  lockKey: arbText,
  principal: arbText,
  fence: fc.integer({ min: 1, max: 2 ** 40 }),
  ttlMs: fc.integer({ min: 1, max: 120_000 }),
  remainingMs: fc.integer({ min: -10_000, max: 120_000 }),
  requestId: arbText,
}, {
  requiredKeys: [
    "leaseId",
    "lockKey",
    "principal",
    "fence",
    "ttlMs",
    "remainingMs",
  ],
});
const arbHandover: fc.Arbitrary<CommandLeaseHandover> = fc.record({
  recordedAt: fc.date({
    min: new Date("2000-01-01T00:00:00Z"),
    max: new Date("2100-01-01T00:00:00Z"),
    noInvalidDate: true,
  }).map((date) => date.toISOString()),
  leases: fc.array(arbLease, { maxLength: 20 }),
});

Deno.test("CommandLeaseHandover: every record round-trips through the control plane", () => {
  fc.assert(
    fc.property(arbHandover, (handover) => {
      assertEquals(
        parseCommandLeaseHandover(serializeCommandLeaseHandover(handover)),
        handover,
      );
    }),
  );
});

Deno.test("parseCommandLeaseHandover: any JSON is read or refused, never thrown on", () => {
  fc.assert(
    fc.property(fc.json(), (json) => {
      parseCommandLeaseHandover(new TextEncoder().encode(json));
    }),
  );
});

Deno.test("handedOverLeaseEndsAt: handed over again and again unrenewed, between clocks that differ, a lease only runs down", () => {
  fc.assert(
    fc.property(
      arbLease,
      fc.array(fc.integer({ min: -30_000, max: 30_000 }), { maxLength: 6 }),
      (lease, moves) => {
        let now = Date.parse("2026-10-30T12:00:00.000Z");
        let remainingMs = lease.remainingMs;
        for (const move of moves) {
          const recordedAt = new Date(now).toISOString();
          now += move;
          const left = handedOverLeaseEndsAt(
            { ...lease, remainingMs },
            recordedAt,
            now,
            120_000,
          ) - now;
          assertEquals(left, remainingMs - Math.max(0, move));
          remainingMs = left;
        }
      },
    ),
  );
});

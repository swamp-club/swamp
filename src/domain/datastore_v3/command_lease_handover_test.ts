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
import {
  type CommandLeaseHandover,
  type HandedOverLease,
  handedOverLeaseEndsAt,
  MAX_HANDED_OVER_LEASES,
  parseCommandLeaseHandover,
  serializeCommandLeaseHandover,
} from "./command_lease_handover.ts";

const LEASE: HandedOverLease = {
  leaseId: "8d7e0c39-1c7f-4b8e-9f43-7a1c5d2e9b10",
  lockKey: "data/aws/ec2/0b6c4bb4-9d61-4f0c-9a43-6f0c1f7b2a01/.lock",
  principal: "user:alice",
  fence: 3,
  ttlMs: 10_000,
  remainingMs: 7_000,
};
const RECORDED_AT = "2026-10-30T12:00:00.000Z";

function read(value: unknown): CommandLeaseHandover | undefined {
  return parseCommandLeaseHandover(
    new TextEncoder().encode(
      typeof value === "string" ? value : JSON.stringify(value),
    ),
  );
}

Deno.test("parseCommandLeaseHandover: a record that is not a handover is undefined", () => {
  for (
    const bad of [
      "not json",
      [],
      null,
      { recordedAt: RECORDED_AT },
      { recordedAt: "yesterday", leases: [] },
      { recordedAt: 7, leases: [] },
      { recordedAt: RECORDED_AT, leases: { 0: LEASE } },
    ]
  ) {
    assertEquals(read(bad), undefined, JSON.stringify(bad));
  }
});

Deno.test("parseCommandLeaseHandover: an unreadable lease is left out, and the ones beside it kept", () => {
  const bad: unknown[] = [
    null,
    "lease",
    { ...LEASE, leaseId: "" },
    { ...LEASE, lockKey: 7 },
    { ...LEASE, principal: "x".repeat(1025) },
    { ...LEASE, fence: 0 },
    { ...LEASE, fence: 1.5 },
    { ...LEASE, ttlMs: 0 },
    { ...LEASE, ttlMs: "10000" },
    { ...LEASE, remainingMs: 0.5 },
    { ...LEASE, remainingMs: null },
    { ...LEASE, requestId: "" },
  ];
  for (const lease of bad) {
    assertEquals(
      read({ recordedAt: RECORDED_AT, leases: [lease, LEASE] }),
      { recordedAt: RECORDED_AT, leases: [LEASE] },
      JSON.stringify(lease),
    );
  }
});

Deno.test("parseCommandLeaseHandover: a record of any size yields a bounded number of leases", () => {
  const leases = Array.from(
    { length: MAX_HANDED_OVER_LEASES + 5 },
    () => LEASE,
  );
  assertEquals(
    read({ recordedAt: RECORDED_AT, leases })?.leases.length,
    MAX_HANDED_OVER_LEASES,
  );
});

Deno.test("serializeCommandLeaseHandover: writes no field a handover does not name", () => {
  const lease = { ...LEASE, secret: "never written" };
  const text = new TextDecoder().decode(
    serializeCommandLeaseHandover({ recordedAt: RECORDED_AT, leases: [lease] }),
  );
  assertEquals(JSON.parse(text), { recordedAt: RECORDED_AT, leases: [LEASE] });
});

Deno.test("handedOverLeaseEndsAt: the time left when it was recorded, never more than that from now nor than the longest TTL", () => {
  const recorded = Date.parse(RECORDED_AT);
  const endsAt = (now: number, remainingMs = 7_000) =>
    handedOverLeaseEndsAt({ ...LEASE, remainingMs }, RECORDED_AT, now, 120_000);
  assertEquals(endsAt(recorded + 2_000), recorded + 7_000);
  // this node's clock runs an hour behind the recording leader's
  const behind = recorded - 3_600_000;
  assertEquals(endsAt(behind), behind + 7_000);
  assertEquals(endsAt(recorded, 86_400_000), recorded + 120_000);
});

Deno.test("handedOverLeaseEndsAt: a lease renewed to a shorter TTL keeps the later expiry its holder may count on", () => {
  const recorded = Date.parse(RECORDED_AT);
  assertEquals(
    handedOverLeaseEndsAt(
      { ...LEASE, ttlMs: 10_000, remainingMs: 50_000 },
      RECORDED_AT,
      recorded,
      120_000,
    ),
    recorded + 50_000,
  );
});

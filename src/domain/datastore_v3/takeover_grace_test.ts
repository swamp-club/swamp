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
  commandLeaseTtlKeyOf,
  leaderFenceOfTtlKey,
  parseCommandLeaseTtl,
  serializeCommandLeaseTtl,
  takeoverGraceEndsAt,
} from "./takeover_grace.ts";

const base = {
  leadAt: 1_000_000,
  leaderFence: 5,
  maxTtlMs: 120_000,
  skewMs: 0,
  address: "https://serve-b:9090",
  takeover: true,
};

Deno.test("takeoverGraceEndsAt: no earlier serve lead means no grace", () => {
  assertEquals(
    takeoverGraceEndsAt({ ...base, terms: { records: [], unrecorded: [] } }),
    base.leadAt,
  );
});

Deno.test("takeoverGraceEndsAt: the longest TTL an earlier term recorded, from the lead", () => {
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      terms: {
        records: [
          { leaderFence: 2, ttlMs: 30_000 },
          { leaderFence: 4, ttlMs: 10_000 },
        ],
        unrecorded: [],
      },
    }),
    base.leadAt + 30_000,
  );
});

Deno.test("takeoverGraceEndsAt: a term that recorded nothing granted no command lease", () => {
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      terms: { records: [{ leaderFence: 4, ttlMs: 0 }], unrecorded: [] },
    }),
    base.leadAt,
  );
});

Deno.test("takeoverGraceEndsAt: an earlier grace still running carries over", () => {
  const graceUntil = new Date(base.leadAt + 90_000).toISOString();
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      skewMs: 10_000,
      terms: {
        records: [{ leaderFence: 4, ttlMs: 30_000, graceUntil }],
        unrecorded: [],
      },
    }),
    base.leadAt + 100_000,
  );
});

Deno.test("takeoverGraceEndsAt: a serve lead with no record, or unreadable records, waits the longest TTL", () => {
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      terms: { records: [{ leaderFence: 4, ttlMs: 0 }], unrecorded: [3] },
    }),
    base.leadAt + 120_000,
  );
  assertEquals(
    takeoverGraceEndsAt({ ...base, terms: undefined }),
    base.leadAt + 120_000,
  );
});

Deno.test("takeoverGraceEndsAt: later terms are not this leader's, and no TTL counts past the longest", () => {
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      terms: {
        records: [
          { leaderFence: 6, ttlMs: 60_000 },
          { leaderFence: 4, ttlMs: 999_999_999 },
        ],
        unrecorded: [7],
      },
    }),
    base.leadAt + 120_000,
  );
});

Deno.test("parseCommandLeaseTtl: round-trips, and refuses what is not a record", () => {
  const record = {
    leaderFence: 3,
    ttlMs: 30_000,
    graceUntil: "2026-11-30T00:00:00.000Z",
    address: "https://serve-a:9090",
  };
  assertEquals(parseCommandLeaseTtl(serializeCommandLeaseTtl(record)), record);
  assertEquals(
    parseCommandLeaseTtl(
      serializeCommandLeaseTtl({ leaderFence: 3, ttlMs: 0 }),
    ),
    { leaderFence: 3, ttlMs: 0 },
  );
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  for (
    const bad of [
      encode([]),
      encode({ leaderFence: 0, ttlMs: 1 }),
      encode({ leaderFence: 1, ttlMs: -1 }),
      encode({ leaderFence: 1, ttlMs: 1.5 }),
      encode({ leaderFence: 1, ttlMs: 1, graceUntil: "soon" }),
      encode({ leaderFence: 1, ttlMs: 1, address: "" }),
      new TextEncoder().encode("{"),
    ]
  ) {
    assertEquals(parseCommandLeaseTtl(bad), undefined);
  }
});

Deno.test("leaderFenceOfTtlKey: reads only the canonical key of a fence", () => {
  assertEquals(leaderFenceOfTtlKey(commandLeaseTtlKeyOf(12)), 12);
  assertEquals(leaderFenceOfTtlKey("command-lease-ttls/012"), undefined);
  assertEquals(leaderFenceOfTtlKey("command-lease-ttls/1/x"), undefined);
  assertEquals(leaderFenceOfTtlKey("leases/1/complete"), undefined);
});

Deno.test("takeoverGraceEndsAt: a term this node led counts for nothing, though a grace it carried does", () => {
  const graceUntil = new Date(base.leadAt + 20_000).toISOString();
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      terms: {
        records: [{ leaderFence: 4, ttlMs: 30_000, address: base.address }],
        unrecorded: [],
      },
    }),
    base.leadAt,
  );
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      terms: {
        records: [
          { leaderFence: 4, ttlMs: 30_000, address: base.address, graceUntil },
        ],
        unrecorded: [],
      },
    }),
    base.leadAt + 20_000,
  );
});

Deno.test("takeoverGraceEndsAt: a node starting as leader waits for no term without a record", () => {
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      takeover: false,
      terms: { records: [], unrecorded: [3] },
    }),
    base.leadAt,
  );
  assertEquals(
    takeoverGraceEndsAt({ ...base, takeover: false, terms: undefined }),
    base.leadAt,
  );
  assertEquals(
    takeoverGraceEndsAt({
      ...base,
      takeover: false,
      terms: {
        records: [{ leaderFence: 4, ttlMs: 30_000, address: "https://a:9090" }],
        unrecorded: [],
      },
    }),
    base.leadAt + 30_000,
  );
});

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

import { assert } from "@std/assert";
import fc from "fast-check";
import { earlyRenewalDelayMs } from "./serve_lock.ts";

// The heartbeat's own sizes: an interval of a third of the TTL, and a renewal
// deadline of the interval less a fifth of it, capped at the client's timeout.
const sizes = fc.integer({ min: 30, max: 120_000 }).chain((ttl) => {
  const interval = Math.max(1, Math.floor(ttl / 3));
  const window = ttl - Math.min(2_000, Math.floor(ttl / 10));
  return fc.record({
    interval: fc.constant(interval),
    window: fc.constant(window),
    roundTrip: fc.integer({ min: 1, max: interval })
      .map((cap) =>
        Math.max(
          1,
          Math.min(cap, interval - Math.min(2_000, Math.floor(interval / 5))),
        )
      ),
    sentAgo: fc.integer({ min: 0, max: window }),
  });
});

Deno.test("earlyRenewalDelayMs: whenever a grant leaves a renewal's round trip, the first renewal is answered before the local deadline", () => {
  fc.assert(
    fc.property(sizes, ({ interval, window, roundTrip, sentAgo }) => {
      const left = window - sentAgo;
      fc.pre(left >= roundTrip);
      const early = earlyRenewalDelayMs(left, interval, roundTrip);
      const sentAt = early ?? interval;
      assert(sentAt >= 0, `sent at ${sentAt}`);
      assert(
        sentAt + roundTrip <= left,
        `sent at ${sentAt}, answered by ${
          sentAt + roundTrip
        }, deadline ${left}`,
      );
    }),
    { numRuns: 2_000 },
  );
});

Deno.test("earlyRenewalDelayMs: a grant early in its window renews only at the interval", () => {
  fc.assert(
    fc.property(sizes, ({ interval, window, roundTrip, sentAgo }) => {
      const left = window - sentAgo;
      fc.pre(left >= interval + roundTrip);
      assert(earlyRenewalDelayMs(left, interval, roundTrip) === undefined);
    }),
    { numRuns: 2_000 },
  );
});

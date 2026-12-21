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
import fc from "fast-check";
import {
  claimSignalStart,
  endSignalStart,
  type SignalStartRequest,
} from "./signal_start_claim.ts";
import { InMemorySignalWaitStore } from "./signal_wait_store_test_helpers.ts";

const NOW = new Date("2026-03-01T00:00:00.000Z");

function request(
  workflowId: string,
  scope: string | undefined,
): SignalStartRequest {
  return {
    workflowId,
    workflowName: "deploy",
    key: "pr-opened",
    ...(scope !== undefined ? { scope } : {}),
    runId: crypto.randomUUID(),
    receiptId: crypto.randomUUID(),
    receivedAt: NOW.toISOString(),
    submittedBy: "user:alice",
  };
}

Deno.test("claimSignalStart: of any number of concurrent claims on one item, exactly one is acquired", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 12 }),
      fc.option(fc.string({ minLength: 1, maxLength: 8 }), { nil: undefined }),
      async (claimants, scope) => {
        const store = new InMemorySignalWaitStore();
        const workflowId = crypto.randomUUID();
        const claims = await Promise.all(
          Array.from(
            { length: claimants },
            () => claimSignalStart(store, request(workflowId, scope), NOW),
          ),
        );
        const acquired = claims.filter((claim) => claim.kind === "acquired");
        assertEquals(acquired.length, 1);
        const winner = acquired[0];
        assert(winner.kind === "acquired");
        for (const claim of claims) {
          if (claim.kind === "held") {
            assertEquals(claim.start.runId, winner.start.runId);
          }
        }
      },
    ),
    { numRuns: 50 },
  );
});

Deno.test("claimSignalStart: across any sequence of claims and ends, the item is held by at most one run", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }),
      async (steps) => {
        const store = new InMemorySignalWaitStore();
        const workflowId = crypto.randomUUID();
        let holder: Awaited<ReturnType<typeof claimSignalStart>> | undefined;
        for (const claim of steps) {
          if (claim) {
            const result = await claimSignalStart(
              store,
              request(workflowId, "S"),
              NOW,
            );
            if (holder?.kind === "acquired") {
              assertEquals(result.kind, "held");
            } else {
              assertEquals(result.kind, "acquired");
              holder = result;
            }
          } else if (holder?.kind === "acquired") {
            assertEquals(
              await endSignalStart(store, holder.start, NOW),
              "ended",
            );
            holder = undefined;
          }
        }
      },
    ),
    { numRuns: 50 },
  );
});

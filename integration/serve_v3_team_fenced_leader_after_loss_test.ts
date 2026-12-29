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

import "../src/domain/models/models.ts";
import { assertEquals, assertNotEquals } from "@std/assert";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  assertCopyRepaired,
  assertFeedReplicatedOnly,
  assertNoOrphanAppend,
  assertOldLeaderGated,
  failover,
  sidecar,
} from "./serve_v3_team_fenced_leader_helpers.ts";

await initializeLogging({});

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): a member commit held before its append, released once the old leader's renewal saw the higher fence, is refused as fenced and lands nowhere (swamp-club#4581)",
  fn: async () => {
    const observed = await failover({ stage: "append", release: "after-loss" });
    assertOldLeaderGated(observed);
    assertEquals(observed.heldState?.holdsCurrentLease, true);
    assertEquals(
      [observed.reply?.status, observed.reply?.json.code],
      [409, "datastore_v3_writer_fenced"],
    );
    assertNoOrphanAppend(
      observed,
      "ServeUpstreamError:datastore_v3_writer_fenced",
    );
    assertEquals(observed.bAt2Restored, undefined);
    assertFeedReplicatedOnly(observed);
    assertCopyRepaired(observed);
  },
});

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): a member commit appended before the stall and not yet replicated is kept from the feed while the leader holds its lease, missing from the new leader, and the resumed old leader stays gated for reads and new commits (swamp-club#4581)",
  fn: async () => {
    const observed = await failover({
      stage: "confirm_replicated",
      release: "after-loss",
    });
    assertOldLeaderGated(observed);
    assertEquals(observed.heldState?.holdsCurrentLease, true);
    assertEquals(observed.aAt2?.txnId, observed.sentTxn);
    assertEquals(observed.aAt2?.fence, observed.lostState.fence);
    // the feed's published bound holds while the lease does
    assertEquals(
      observed.heldState?.feedBound,
      observed.heldState!.head - 1,
    );
    assertEquals(observed.bAt2Restored, undefined);
    assertNotEquals(observed.bAt2.txnId, observed.sentTxn);
    assertEquals(
      [
        observed.reply?.status,
        observed.reply?.json.code,
        observed.reply?.json.seq,
      ],
      [503, "datastore_v3_writer_fenced", 2],
    );
  },
});

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): the old leader's feed never sends a commit appended before the stall that the new leader never had (swamp-club#4581, step 3)",
  fn: async () => {
    assertFeedReplicatedOnly(
      await failover({ stage: "confirm_replicated", release: "after-loss" }),
    );
  },
});

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): a member copy fed the commit the new leader never had converges on the new leader (swamp-club#4581, step 5)",
  fn: async () => {
    assertCopyRepaired(
      await failover({ stage: "confirm_replicated", release: "after-loss" }),
    );
  },
});

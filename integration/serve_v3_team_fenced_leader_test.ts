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
import { assertEquals } from "@std/assert";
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
    "serve team failover (F43): a member commit confirmed before the leader stalls is at the new leader, and the resumed old leader takes no commit, answers no read and, once stopped, serves no feed (swamp-club#4581)",
  fn: async () => {
    const observed = await failover();
    assertOldLeaderGated(observed);
    // confirmed replicated before the stall, so the feed agrees with the new leader
    assertEquals(observed.first.json.seq, 1);
    assertEquals(observed.copy.caughtUp[0], "caught-up");
    assertEquals(observed.copy.held, observed.bAt2.txnId);
  },
});

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): a member commit held before its append and released as the old leader resumes leaves the old leader gated for reads and new commits (swamp-club#4581)",
  fn: async () => {
    const observed = await failover({ stage: "append", release: "at-resume" });
    assertOldLeaderGated(observed);
    assertEquals(observed.heldState?.holdsCurrentLease, true);
    assertEquals(observed.bAt2Restored, undefined);
  },
});

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): a member commit released as the old leader resumes is not appended at the old fence (swamp-club#4581, step 2)",
  fn: async () => {
    assertNoOrphanAppend(
      await failover({ stage: "append", release: "at-resume" }),
      "ServeNotLeaderError:serve_not_leader",
    );
  },
});

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): the old leader's feed never sends a commit appended as it resumed (swamp-club#4581, step 3)",
  fn: async () => {
    assertFeedReplicatedOnly(
      await failover({ stage: "append", release: "at-resume" }),
    );
  },
});

Deno.test({
  ...sidecar,
  name:
    "serve team failover (F43): a member copy fed the commit appended as the old leader resumed converges on the new leader (swamp-club#4581, step 5)",
  fn: async () => {
    assertCopyRepaired(
      await failover({ stage: "append", release: "at-resume" }),
    );
  },
});

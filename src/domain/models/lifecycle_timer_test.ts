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
  TIMER_DUE_TAG,
  TIMER_SKIP_REASONS,
  TIMER_TAG,
  timerRunTags,
} from "./lifecycle_timer.ts";

Deno.test("timerRunTags: names the timer and its due time", () => {
  assertEquals(
    timerRunTags("escalate", new Date("2026-12-14T09:00:00.000Z")),
    {
      [TIMER_TAG]: "escalate",
      [TIMER_DUE_TAG]: "2026-12-14T09:00:00.000Z",
    },
  );
  assertEquals(TIMER_TAG, "swamp.lifecycle.timer");
});

Deno.test("TIMER_SKIP_REASONS: the reasons the design names", () => {
  assertEquals([...TIMER_SKIP_REASONS].sort(), [
    "claimed",
    "paused",
    "remote_unsupported",
    "requires_not_met",
    "stale",
    "too_late",
    "transition_pending",
    "wrong_state",
  ]);
});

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
import { FollowerHold, type FollowerHoldDeps } from "./follower_hold.ts";

function hold(overrides: Partial<FollowerHoldDeps>) {
  return new FollowerHold({
    role: () => "follower",
    followsAtBoot: true,
    settlingCause: () => undefined,
    policySuspect: () => false,
    ...overrides,
  });
}

Deno.test("FollowerHold: a follower is held while its read model settles, and released once it has", () => {
  let cause: string | undefined = "incomplete";
  const subject = hold({ settlingCause: () => cause });
  assertEquals(subject.holding(), true);
  cause = undefined;
  assertEquals(subject.holding(), false);
});

Deno.test("FollowerHold: a follower is held while its policy was loaded from rolled-back rows", () => {
  let suspect = true;
  const subject = hold({ policySuspect: () => suspect });
  assertEquals(subject.holding(), true);
  suspect = false;
  assertEquals(subject.holding(), false);
});

Deno.test("FollowerHold: a single node and a leader are never held, settling or not", () => {
  const single = hold({
    role: () => undefined,
    followsAtBoot: false,
    settlingCause: () => "incomplete",
    policySuspect: () => true,
  });
  assertEquals(single.holding(), false);
  const leader = hold({
    role: () => "leader",
    settlingCause: () => "replay-pending",
    policySuspect: () => true,
  });
  assertEquals(leader.holding(), false);
});

Deno.test("FollowerHold: a follower booting before leadership exists is held, and released when its role flips to leader", () => {
  let role: "leader" | "follower" | undefined = undefined;
  const subject = hold({
    role: () => role,
    settlingCause: () => "repair-pending",
  });
  assertEquals(subject.holding(), true);
  role = "follower";
  assertEquals(subject.holding(), true);
  role = "leader";
  assertEquals(subject.holding(), false);
});

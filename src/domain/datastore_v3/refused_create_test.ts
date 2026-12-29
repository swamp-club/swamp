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
  DISCARDED_AT_SERVE_REASON,
  refusedCreateKind,
} from "./refused_create.ts";

const HELD =
  "Op 0's key auto-definitions/aws/ec2/job.yaml belongs to another aggregate";

const NAME_TAKEN =
  "auto-definition.save of auto-definitions/@demo/probe/job.yaml: another behavior already has its name";

Deno.test("refusedCreateKind: a taken name, by code or in what an older swamp kept, and an admin's discard are refused; the rest is stopped (swamp-club#6615)", () => {
  const kind = (reason: string, code?: string) =>
    refusedCreateKind({ state: "rejected", reason, code });
  assertEquals(
    {
      nameTaken: kind("another", "name-taken"),
      keyHeld: kind(HELD, "key-owned-elsewhere"),
      keyHeldNoCode: kind(HELD),
      nameTakenNoCode: kind(NAME_TAKEN),
      discarded: kind(DISCARDED_AT_SERVE_REASON),
      sentenceWithOtherCode: kind(HELD, "content-refused"),
      otherSentence: kind(
        "Op 0 (x put) cannot write auto-definitions/a/b.yaml",
      ),
      landed: kind("the partition moved on", "seq-gap"),
      waiting: refusedCreateKind({ state: "offline", reason: HELD }),
    },
    {
      nameTaken: "refused",
      keyHeld: "refused",
      keyHeldNoCode: "refused",
      nameTakenNoCode: "refused",
      discarded: "refused",
      sentenceWithOtherCode: "stopped",
      otherSentence: "stopped",
      landed: undefined,
      waiting: undefined,
    },
  );
});

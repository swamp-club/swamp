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
import { ItemDigest } from "./item_digest.ts";
import {
  drawPromotionDiff,
  type PromotionState,
  promotionState,
} from "./promotion_diff.ts";

const A = ItemDigest.parse("a".repeat(64));
const B = ItemDigest.parse("b".repeat(64));
const C = ItemDigest.parse("c".repeat(64));

const CASES: [
  string,
  ItemDigest | undefined,
  ItemDigest | undefined,
  ItemDigest | undefined,
  PromotionState,
][] = [
  ["both sides agree on what was not sent", A, B, A, "in_sync"],
  ["both sides removed it", undefined, A, undefined, "in_sync"],
  ["only the server has it", undefined, undefined, A, "server_own"],
  ["only the workspace has it", A, undefined, undefined, "new"],
  ["the workspace removed it", undefined, A, A, "removed_here"],
  [
    "the workspace removed it and the server changed it",
    undefined,
    A,
    B,
    "removed_here",
  ],
  ["the server removed it", A, A, undefined, "removed_there"],
  ["the server changed it", A, A, B, "server_changed"],
  ["the workspace changed it", B, A, A, "changed"],
  ["both changed it", A, B, C, "conflict"],
  ["both have it and nothing was sent", A, undefined, B, "conflict"],
  [
    "the workspace changed it and the server removed it",
    A,
    B,
    undefined,
    "conflict",
  ],
];

for (const [name, local, sent, server, state] of CASES) {
  Deno.test(`promotionState: ${name}: ${state}`, () => {
    assertEquals(promotionState({ local, sent, server }), state);
  });
}

Deno.test("drawPromotionDiff: gives every key of any side one state", () => {
  const diff = drawPromotionDiff({
    local: new Map([["vault:main", A], ["behavior:edge", B]]),
    sent: new Map([["behavior:edge", A], ["workflow:old", A]]),
    server: new Map([["behavior:edge", A], ["behavior:theirs", C]]),
  });
  assertEquals([...diff], [
    ["behavior:edge", "changed"],
    ["behavior:theirs", "server_own"],
    ["vault:main", "new"],
    ["workflow:old", "in_sync"],
  ]);
});

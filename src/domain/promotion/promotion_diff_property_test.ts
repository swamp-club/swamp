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
import { ItemDigest } from "./item_digest.ts";
import {
  drawPromotionDiff,
  PROMOTION_STATES,
  type PromotionState,
  promotionState,
} from "./promotion_diff.ts";
import { PromotionItem } from "./promotion_item.ts";
import { arbStorableJson } from "./promotion_test_helpers.ts";

const VALUES = [undefined, "a", "b", "c"] as const;
type Value = typeof VALUES[number];

function digest(value: Value): ItemDigest | undefined {
  return value === undefined ? undefined : ItemDigest.parse(value.repeat(64));
}

/** states of (local, sent, server) renamed in order of appearance, "-" for none */
const EXPECTED: Readonly<Record<string, PromotionState>> = {
  "---": "in_sync",
  "-a-": "in_sync",
  "a-a": "in_sync",
  "aaa": "in_sync",
  "aba": "in_sync",
  "--a": "server_own",
  "a--": "new",
  "-aa": "removed_here",
  "-ab": "removed_here",
  "aa-": "removed_there",
  "aab": "server_changed",
  "abb": "changed",
  "ab-": "conflict",
  "a-b": "conflict",
  "abc": "conflict",
};

function pattern(values: readonly Value[]): string {
  const seen: Value[] = [];
  return values.map((value) => {
    if (value === undefined) return "-";
    if (!seen.includes(value)) seen.push(value);
    return "abc"[seen.indexOf(value)];
  }).join("");
}

Deno.test("promotionState property: every combination of three digests has the state of the table", () => {
  const patterns = new Set<string>();
  const states = new Set<PromotionState>();
  for (const local of VALUES) {
    for (const sent of VALUES) {
      for (const server of VALUES) {
        const key = pattern([local, sent, server]);
        const state = promotionState({
          local: digest(local),
          sent: digest(sent),
          server: digest(server),
        });
        assertEquals(state, EXPECTED[key], key);
        patterns.add(key);
        states.add(state);
      }
    }
  }
  assertEquals([...patterns].sort(), Object.keys(EXPECTED).sort());
  assertEquals([...states].sort(), [...PROMOTION_STATES].sort());
});

const arbDigests = fc.dictionary(
  fc.constantFrom("behavior:a", "behavior:b", "vault:a", "workflow:a"),
  fc.constantFrom("a", "b", "c"),
).map((values) =>
  new Map(
    Object.entries(values).map(([key, value]) => [
      key,
      ItemDigest.parse(value.repeat(64)),
    ]),
  )
);

Deno.test("drawPromotionDiff property: a send of the workspace's items leaves them in sync", () => {
  fc.assert(
    fc.property(arbDigests, arbDigests, arbDigests, (local, sent, server) => {
      const diff = drawPromotionDiff({
        local,
        sent: new Map([...sent, ...local]),
        server: new Map([...server, ...local]),
      });
      for (const key of local.keys()) assertEquals(diff.get(key), "in_sync");
    }),
  );
});

Deno.test("drawPromotionDiff property: a sent behavior the server saved under its own id and typeVersion is in sync", () => {
  fc.assert(
    fc.property(
      fc.uuid({ version: 4 }),
      fc.uuid({ version: 4 }),
      fc.dictionary(fc.stringMatching(/^[a-z]{1,8}$/), arbStorableJson()),
      (localId, serverId, globalArguments) => {
        const item = PromotionItem.behavior("command/shell", {
          id: localId,
          name: "edge",
          version: 1,
          globalArguments,
        });
        const saved = PromotionItem.behavior("command/shell", {
          ...item.content,
          id: serverId,
          typeVersion: "2026.01.02.1",
        });
        const sent = new Map([[item.key, ItemDigest.of(item)]]);
        const diff = drawPromotionDiff({
          local: sent,
          sent,
          server: new Map([[saved.key, ItemDigest.of(saved)]]),
        });
        assert([...diff.values()].every((state) => state === "in_sync"));
        assertEquals(diff.size, 1);
      },
    ),
  );
});

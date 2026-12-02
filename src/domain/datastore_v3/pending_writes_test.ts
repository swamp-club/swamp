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
import type { OutboxEntry } from "./commit_outbox.ts";
import { tombstoneOp } from "./op.ts";
import { PendingWrites } from "./pending_writes.ts";
import {
  dataKey,
  MODEL_ID,
  MODEL_TYPE,
  modelCommit,
  modelIntent,
  savePut,
} from "./v3_test_helpers.ts";

async function entry(
  sequence: number,
  writes: readonly { name: string; text: string | null }[],
  extra: Partial<OutboxEntry> = {},
): Promise<OutboxEntry> {
  const ops = [];
  for (const { name, text } of writes) {
    ops.push(
      text === null
        ? tombstoneOp({
          intent: modelIntent({ kind: "data.delete", name, version: 1 }),
          key: dataKey(name, 1),
        })
        : await savePut(name, 1, text),
    );
  }
  return {
    commit: modelCommit(sequence, ops, { txnId: `t-${sequence}` }),
    unitId: `unit-${sequence}`,
    base: { seq: 0, txnId: undefined },
    sequence,
    createdAt: 0,
    state: "offline",
    ...extra,
  };
}

const key = (name: string) => dataKey(name, 1).toString();

Deno.test("PendingWrites.of: only offline and prepared entries not given up are pending", async () => {
  const pending = PendingWrites.of([
    await entry(1, [{ name: "offline", text: "o" }]),
    await entry(2, [{ name: "prepared", text: "p" }], { state: undefined }),
    await entry(3, [{ name: "rejected", text: "r" }], { state: "rejected" }),
    await entry(4, [{ name: "quarantined", text: "q" }], {
      state: "quarantined",
    }),
    await entry(5, [{ name: "abandoned", text: "a" }], { abandonedAt: 1 }),
  ]);
  assert(pending.changeOf("", key("offline")) !== undefined);
  assert(pending.changeOf("", key("prepared")) !== undefined);
  for (const name of ["rejected", "quarantined", "abandoned"]) {
    assertEquals(pending.changeOf("", key(name)), undefined, name);
  }
  assert(pending.holdsUnit("unit-1"));
  assert(!pending.holdsUnit("unit-3"));
  assert(
    pending.hasName("", `data/${MODEL_TYPE.normalized}/${MODEL_ID}/offline`),
  );
  assert(
    !pending.hasName("", `data/${MODEL_TYPE.normalized}/${MODEL_ID}/rejected`),
  );
});

Deno.test("PendingWrites.of: a key's change is the one the flush lands last, whatever order the entries are listed in", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.record({
          name: fc.constantFrom("a", "b"),
          text: fc.option(fc.constantFrom("x", "y", "z"), { nil: null }),
        }),
        { minLength: 1, maxLength: 8 },
      ),
      fc.nat(),
      async (writes, shuffle) => {
        const entries = await Promise.all(
          writes.map((write, i) => entry(i + 1, [write])),
        );
        const listed = [...entries];
        // listed in an order of its own, landed by sequence
        for (let i = listed.length - 1; i > 0; i--) {
          const j = (shuffle + i * 7) % (i + 1);
          [listed[i], listed[j]] = [listed[j], listed[i]];
        }
        const pending = PendingWrites.of(listed);
        for (const name of ["a", "b"]) {
          const last = writes.findLastIndex((write) => write.name === name);
          const change = pending.changeOf("", key(name));
          if (last === -1) {
            assertEquals(change, undefined);
            continue;
          }
          assertEquals(change?.sequence, last + 1);
          assertEquals(change?.put === null, writes[last].text === null);
        }
      },
    ),
  );
});

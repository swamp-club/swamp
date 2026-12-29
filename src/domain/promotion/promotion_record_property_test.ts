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

import { assertEquals, assertThrows } from "@std/assert";
import fc from "fast-check";
import { UserError } from "../errors.ts";
import { ItemDigest } from "./item_digest.ts";
import { PROMOTION_ITEM_KINDS, promotionItemKey } from "./promotion_item.ts";
import { PromotionRecord } from "./promotion_record.ts";

// A small pool, so commands collide on items and workflows often.
const arbName = fc.constantFrom("a", "b", "__proto__");
const arbItem = fc.record({
  kind: fc.constantFrom(...PROMOTION_ITEM_KINDS),
  name: arbName,
});
const arbPause = fc.record({
  workflow: arbName,
  serverWorkflowId: fc.constantFrom("w1", "w2"),
});
const arbDigest = fc.constantFrom("a", "b").map((c) => c.repeat(64));

const arbCommand = fc.oneof(
  fc.record({ kind: fc.constant("start" as const) }),
  fc.record({
    kind: fc.constant("setSent" as const),
    item: arbItem,
    digest: arbDigest,
  }),
  fc.record({ kind: fc.constant("dropSent" as const), item: arbItem }),
  fc.record({ kind: fc.constant("addPause" as const), pause: arbPause }),
  fc.record({ kind: fc.constant("settlePause" as const), pause: arbPause }),
  fc.record({ kind: fc.constant("dropPause" as const), workflow: arbName }),
);

const START = {
  workspace: "edge-dns",
  serverAddress: "https://serve.acme.internal",
  repoId: "repo-1",
  serverName: "edge",
};

Deno.test("PromotionRecord property: random commands leave one digest per item and one pause per workflow, and a round trip changes nothing", () => {
  fc.assert(
    fc.property(fc.array(arbCommand, { maxLength: 60 }), (commands) => {
      let record = PromotionRecord.start(START);
      const sent = new Map<string, string>();
      const pauses = new Map<string, string>();
      for (const command of commands) {
        switch (command.kind) {
          case "start":
            record = PromotionRecord.start(START);
            sent.clear();
            pauses.clear();
            break;
          case "setSent":
            record.setSent(command.item, ItemDigest.parse(command.digest));
            sent.set(
              promotionItemKey(command.item.kind, command.item.name),
              command.digest,
            );
            break;
          case "dropSent":
            assertEquals(
              record.dropSent(command.item),
              sent.delete(
                promotionItemKey(command.item.kind, command.item.name),
              ),
            );
            break;
          case "addPause":
            record.addPendingPause(command.pause);
            pauses.set(command.pause.workflow, command.pause.serverWorkflowId);
            break;
          case "settlePause": {
            const { workflow, serverWorkflowId } = command.pause;
            const current = pauses.get(workflow) === serverWorkflowId;
            assertEquals(record.settlePendingPause(command.pause), current);
            if (current) pauses.delete(workflow);
            break;
          }
          case "dropPause":
            assertEquals(
              record.dropPendingPause(command.workflow),
              pauses.delete(command.workflow),
            );
            break;
        }
        const held = new Map(
          [...record.sent].map(([key, digest]) => [key, digest.value]),
        );
        assertEquals(held, sent);
        assertEquals(
          record.pendingPauses.map((p) => [p.workflow, p.serverWorkflowId])
            .sort(),
          [...pauses].sort(),
        );
        assertEquals(
          PromotionRecord.fromData(
            JSON.parse(JSON.stringify(record.toData())),
          ).toData(),
          record.toData(),
        );
      }
    }),
  );
});

Deno.test("PromotionRecord property: a record is used by its own repo alone", () => {
  const arbRepo = fc.string({ minLength: 1 }).filter((s) => s.trim() !== "");
  fc.assert(
    fc.property(arbRepo, fc.string(), (own, other) => {
      const record = PromotionRecord.start({ ...START, repoId: own });
      assertEquals(record.readFor(own), { kind: "found", record });
      record.requireRepo(own);
      if (other === own) return;
      assertEquals(record.readFor(other), { kind: "other_repo" });
      assertThrows(() => record.requireRepo(other), UserError);
    }),
  );
});

Deno.test("PromotionRecord property: a record is an untouched start exactly while nothing was sent and its pauses are the ones it started with", () => {
  fc.assert(
    fc.property(
      fc.array(arbPause, { maxLength: 3 }),
      fc.array(arbCommand, { maxLength: 30 }),
      (carried, commands) => {
        const started = PromotionRecord.start(START);
        for (const pause of carried) started.addPendingPause(pause);
        const record = PromotionRecord.fromData(started.toData());
        const pausesOf = (r: PromotionRecord) =>
          r.pendingPauses.map((p) => `${p.workflow}=${p.serverWorkflowId}`)
            .sort();
        for (const command of commands) {
          switch (command.kind) {
            case "start":
              break;
            case "setSent":
              record.setSent(command.item, ItemDigest.parse(command.digest));
              break;
            case "dropSent":
              record.dropSent(command.item);
              break;
            case "addPause":
              record.addPendingPause(command.pause);
              break;
            case "settlePause":
              record.settlePendingPause(command.pause);
              break;
            case "dropPause":
              record.dropPendingPause(command.workflow);
              break;
          }
          assertEquals(
            record.isUntouchedStart(started),
            record.sent.size === 0 &&
              JSON.stringify(pausesOf(record)) ===
                JSON.stringify(pausesOf(started)),
          );
        }
      },
    ),
  );
});

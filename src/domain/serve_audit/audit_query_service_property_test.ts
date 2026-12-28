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
import fc from "fast-check";
import { AuditChainState } from "./audit_chain.ts";
import { type ChainedAuditEvent, createAuditEvent } from "./audit_event.ts";
import { auditEventKey } from "./audit_event_key.ts";
import { AuditQueryService } from "./audit_query_service.ts";
import type { AuditStore } from "./audit_store.ts";

const DAYS = ["2026-03-01", "2026-03-02", "2026-03-03"];

interface Session {
  /** picks the event the serve continues from; undefined starts at the seed */
  readonly from: number | undefined;
  readonly batches: readonly number[];
  readonly day: number;
}

const arbSessions: fc.Arbitrary<Session[]> = fc.array(
  fc.record({
    from: fc.option(fc.nat(), { nil: undefined }),
    batches: fc.array(fc.integer({ min: 1, max: 4 }), {
      minLength: 1,
      maxLength: 3,
    }),
    day: fc.nat({ max: DAYS.length - 1 }),
  }),
  { minLength: 1, maxLength: 6 },
).map((sessions) => {
  const days = sessions.map((session) => session.day).sort();
  return sessions.map((session, i) => ({ ...session, day: days[i] }));
});

async function filesOf(
  sessions: readonly Session[],
): Promise<ChainedAuditEvent[][]> {
  const files: ChainedAuditEvent[][] = [];
  for (const [index, { from, batches, day }] of sessions.entries()) {
    const stored = files.flat();
    const parent = from === undefined || stored.length === 0
      ? undefined
      : stored[from % stored.length];
    const chain = new AuditChainState(parent?.sequence, parent?.digest);
    for (const size of batches) {
      const file: ChainedAuditEvent[] = [];
      for (let i = 0; i < size; i++) {
        const event = createAuditEvent({
          instanceId: `serve-${index}`,
          category: "admin",
          stage: "response",
          outcome: "success",
          action: "workspace.list",
          resourceKind: "workspace",
          resourceName: "*",
          principalKind: "user",
          principalId: "alice",
          initiatedBy: "user:alice",
          sourceIp: "127.0.0.1",
          requestId: "request",
        });
        file.push(
          await chain.chain({ ...event, timestamp: `${DAYS[day]}T12:00:00Z` }),
        );
      }
      files.push(file);
    }
  }
  return files;
}

function verifyFiles(files: readonly ChainedAuditEvent[][]) {
  const encoder = new TextEncoder();
  const stored = new Map(
    files.filter((events) => events.length > 0).map((events) => [
      auditEventKey(
        events[0].timestamp.slice(0, 10),
        events.map((e) => e.sequence),
      ),
      encoder.encode(events.map((e) => JSON.stringify(e)).join("\n")),
    ]),
  );
  const store: AuditStore = {
    put: () => Promise.resolve(),
    get: (key) => Promise.resolve(stored.get(key) ?? null),
    list: (prefix) =>
      Promise.resolve([...stored.keys()].filter((k) => k.startsWith(prefix))),
    delete: () => Promise.resolve(),
  };
  return new AuditQueryService(store).verify(
    `${DAYS[0]}T00:00:00.000Z`,
    `${DAYS[DAYS.length - 1]}T23:59:59.000Z`,
  );
}

Deno.test("AuditQueryService.verify property: any tree of forked chains verifies whole", async () => {
  await fc.assert(
    fc.asyncProperty(arbSessions, async (sessions) => {
      const files = await filesOf(sessions);
      const result = await verifyFiles(files);
      assertEquals(
        [result.valid, result.eventsChecked],
        [true, files.flat().length],
      );
    }),
  );
});

Deno.test("AuditQueryService.verify property: an edited event is reported at its own sequence", async () => {
  await fc.assert(
    fc.asyncProperty(arbSessions, fc.nat(), async (sessions, pick) => {
      const files = await filesOf(sessions);
      const all = files.flat();
      const target = all[pick % all.length];
      const result = await verifyFiles(
        files.map((events) =>
          events.map((e) => e === target ? { ...e, action: "forged" } : e)
        ),
      );
      assertEquals([result.valid, result.brokenAt], [false, target.sequence]);
    }),
  );
});

Deno.test("AuditQueryService.verify property: a deleted event that another follows is reported after it", async () => {
  await fc.assert(
    fc.asyncProperty(arbSessions, fc.nat(), async (sessions, pick) => {
      const files = await filesOf(sessions);
      const followed = files.flatMap((events) => events.slice(0, -1))
        .filter((e) => e.sequence > 1);
      fc.pre(followed.length > 0);
      const target = followed[pick % followed.length];
      const result = await verifyFiles(
        files.map((events) => events.filter((e) => e !== target)),
      );
      assertEquals(
        [result.valid, result.brokenAt],
        [false, target.sequence + 1],
      );
    }),
  );
});

Deno.test("AuditQueryService.verify property: on the oldest day retention left, an edit that also renames the instance is reported", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 3, max: 12 }),
      fc.nat(),
      fc.boolean(),
      async (length, pick, gap) => {
        const files = await filesOf([
          { from: undefined, batches: [4], day: 0 },
          { from: 3, batches: [length], day: 1 },
        ]);
        const kept = files[1];
        const at = 1 + pick % (length - 1);
        const forged = kept.with(at, {
          ...kept[at],
          instanceId: "renamed",
          action: "forged",
          timestamp: kept[0].timestamp,
        });
        const hidesDeletion = gap && at > 1;
        const result = await verifyFiles([
          hidesDeletion ? forged.toSpliced(at - 1, 1) : forged,
        ]);
        assertEquals(
          [result.valid, result.brokenAt],
          [false, kept[at].sequence],
        );
      },
    ),
  );
});

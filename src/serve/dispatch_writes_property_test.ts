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
import { DispatchWrites, WriteOutcomeUnknownError } from "./dispatch_writes.ts";

type Step =
  | { kind: "send" }
  | { kind: "arrive"; pick: number }
  | { kind: "finish"; pick: number }
  | { kind: "answered"; pick: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constant({ kind: "send" as const }),
  ...(["arrive", "finish", "answered"] as const).map((kind) =>
    fc.nat().map((pick) => ({ kind, pick }))
  ),
);

Deno.test("DispatchWrites: however requests repeat or run late, a write runs at most once and every reply is its own", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(step, { maxLength: 60 }),
      fc.integer({ min: 1, max: 6 }),
      async (steps, maxReplies) => {
        const writes = new DispatchWrites({ maxReplies });
        const runs = new Map<number, number>();
        const running = new Map<number, () => void>();
        const answered = new Set<number>();
        // a request keeps the open-from it was sent with, however late it lands
        const sent: { seq: number; openFrom: number }[] = [];
        const replies: Promise<void>[] = [];
        let last = 0;
        const openFrom = (seq: number) => {
          for (let n = 1; n < seq; n++) if (!answered.has(n)) return n;
          return seq;
        };
        const arrive = ({ seq, openFrom }: { seq: number; openFrom: number }) =>
          replies.push(
            writes.run(seq, openFrom, () => {
              runs.set(seq, (runs.get(seq) ?? 0) + 1);
              return new Promise((resolve) =>
                running.set(
                  seq,
                  () => resolve({ status: 200, body: String(seq) }),
                )
              );
            }).then(
              (reply) => assertEquals(reply.body, String(seq)),
              (error) =>
                assertEquals(error instanceof WriteOutcomeUnknownError, true),
            ),
          );
        for (const s of steps) {
          if (s.kind === "send") {
            last++;
            sent.push({ seq: last, openFrom: openFrom(last) });
          } else if (last > 0) {
            const seq = 1 + s.pick % last;
            if (s.kind === "arrive") arrive(sent[s.pick % sent.length]);
            else if (s.kind === "finish") running.get(seq)?.();
            // a worker has an answer only to a write that finished
            else if (runs.has(seq)) {
              running.get(seq)!();
              answered.add(seq);
            }
          }
          await Promise.resolve();
        }
        for (const finish of running.values()) finish();
        await Promise.all(replies);
        for (const count of runs.values()) assertEquals(count, 1);
      },
    ),
  );
});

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

import { assert } from "@std/assert";
import { join } from "@std/path";
import fc from "fast-check";
import {
  modelCommit,
  savePut,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import {
  initializeV3Datastore,
  openV3Datastore,
} from "../src/infrastructure/datastore_v3/v3_datastore.ts";

const HOUR_MS = 60 * 60 * 1000;

const arbRound = fc.record({
  // commits appended before this round's compaction, each stamped hours off
  stamps: fc.array(fc.integer({ min: -72, max: 72 }), { maxLength: 6 }),
  // how far the replica lags the head when the round compacts
  lag: fc.integer({ min: 0, max: 8 }),
  // the compacting writer's clock, hours off the shared one
  clockHours: fc.integer({ min: -48, max: 96 }),
  // the retention cutoff, hours off the compacting writer's clock
  cutoffHours: fc.integer({ min: -48, max: 96 }),
  cutoff: fc.boolean(),
});

Deno.test("openV3Datastore: across retention, clock skew and replication lag, a replicating datastore's compaction point never passes the replicated cursor (swamp-club#5375)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbRound, { minLength: 1, maxLength: 4 }),
      async (rounds) => {
        const dir = await Deno.makeTempDir({
          prefix: "swamp-v3-replicated-compaction-",
        });
        try {
          const datastorePath = join(dir, "datastore");
          await initializeV3Datastore(datastorePath, "test");
          let mark = -1;
          let clockMs = 0;
          const handle = openV3Datastore({
            repoDir: join(dir, "a"),
            datastorePath,
            replicatedMark: () => mark,
            clock: () => new Date(Date.now() + clockMs),
          });
          try {
            const store = handle.commitStore;
            let seq = 0;
            for (const round of rounds) {
              for (const stamp of round.stamps) {
                seq++;
                await store.append(
                  modelCommit(seq, [await savePut("a", seq)], {
                    txnId: crypto.randomUUID(),
                    at: new Date(Date.now() + stamp * HOUR_MS).toISOString(),
                  }),
                );
              }
              const head = store.highWaterMark().cursor;
              // the replica only moves forward
              mark = Math.max(mark, head - round.lag);
              clockMs = round.clockHours * HOUR_MS;
              const before = await store.compactionPoint();
              const signal = AbortSignal.timeout(30_000);
              if (round.cutoff) {
                await handle.compactBefore(
                  new Date(Date.now() + clockMs + round.cutoffHours * HOUR_MS),
                  signal,
                );
              } else {
                await handle.compactIfDue(signal);
              }
              const point = await store.compactionPoint();
              assert(
                point <= Math.max(before, mark),
                `point ${point} passed the replicated cursor ${mark} (was ${before})`,
              );
            }
          } finally {
            await handle.close();
          }
        } finally {
          if (Deno.build.os === "windows") {
            await Deno.remove(dir, { recursive: true }).catch(() => {});
          } else {
            await Deno.remove(dir, { recursive: true });
          }
        }
      },
    ),
    { numRuns: 25 },
  );
});

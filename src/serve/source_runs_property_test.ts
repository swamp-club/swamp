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
import { RemoteMethod } from "../domain/remote/protocol.ts";
import { channelPair } from "../domain/remote/channel_pair_test_helpers.ts";
import { type SourceRun, SourceRuns } from "./source_runs.ts";

const WORKERS = ["w-0", "w-1"];
const at = fc.nat(1);

type Step =
  | { kind: "open"; worker: number }
  | { kind: "reconnect"; worker: number }
  | { kind: "close"; run: number }
  | { kind: "emit"; run: number; worker: number; old: boolean };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("open" as const), worker: at }),
  fc.record({ kind: fc.constant("reconnect" as const), worker: at }),
  fc.record({ kind: fc.constant("close" as const), run: fc.nat(5) }),
  fc.record({
    kind: fc.constant("emit" as const),
    run: fc.nat(5),
    worker: at,
    old: fc.boolean(),
  }),
);

Deno.test("SourceRuns: whatever the order, an emit counts only for an open run, from its own worker on its own connection", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
      const runs = new SourceRuns();
      const connect = (worker: number) => {
        const pair = channelPair();
        runs.registerHandlers(pair.serve, WORKERS[worker]);
        return pair;
      };
      const connections = [[connect(0)], [connect(1)]];
      const opened: {
        run: SourceRun;
        worker: number;
        connection: number;
        open: boolean;
        emits: number;
      }[] = [];
      for (const s of steps) {
        if (s.kind === "open") {
          const connection = connections[s.worker].length - 1;
          const entry = {
            worker: s.worker,
            connection,
            open: true,
            emits: 0,
            run: runs.open({
              worker: WORKERS[s.worker],
              channel: connections[s.worker][connection].serve,
              bundleFingerprint: "",
              config: { config: {}, secrets: [] },
              emit: () => {
                entry.emits++;
                return Promise.resolve();
              },
            }),
          };
          opened.push(entry);
        } else if (s.kind === "reconnect") {
          connections[s.worker].at(-1)!.serve.close();
          connections[s.worker].push(connect(s.worker));
        } else if (opened.length > 0) {
          const target = opened[s.run % opened.length];
          if (s.kind === "close") {
            runs.close(target.run);
            target.open = false;
            continue;
          }
          const from = s.old ? 0 : connections[s.worker].length - 1;
          const live = connections[s.worker].length - 1 === from;
          const { serve, worker } = connections[s.worker][from];
          const before = target.emits;
          const params = {
            runId: target.run.id,
            emitted: { event: { id: "e", body: 1 } },
          };
          if (live) {
            await worker.call(RemoteMethod.emitEvent, params).catch(() => {});
          } else {
            // a closed connection answers nothing, so the frame is fed to it
            serve.handleParsed({
              type: "rpc.request",
              id: crypto.randomUUID(),
              method: RemoteMethod.emitEvent,
              params,
            });
            await Promise.resolve();
          }
          const counts = target.open && live && target.worker === s.worker &&
            target.connection === from;
          assertEquals(target.emits - before, counts ? 1 : 0);
        }
      }
      assertEquals(runs.size, opened.filter((entry) => entry.open).length);
    }),
  );
});

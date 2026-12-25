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
import {
  RunningDispatches,
  type WorkerConnection,
} from "./running_dispatches.ts";
import { RpcChannel } from "../domain/remote/rpc_channel.ts";
import type { DispatchResult } from "../domain/remote/protocol.ts";

const RESULT: DispatchResult = {
  status: "success",
  outputs: [],
  logs: [],
  durationMs: 1,
};

type Step =
  | { kind: "start" | "drop" | "stop" }
  | { kind: "reconnect"; listed: boolean; resume: boolean }
  | { kind: "finish" | "settle"; index: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constantFrom<Step>({ kind: "start" }, { kind: "drop" }, { kind: "stop" }),
  fc.record({
    kind: fc.constant("reconnect" as const),
    listed: fc.boolean(),
    resume: fc.boolean(),
  }),
  fc.record({
    kind: fc.constantFrom("finish" as const, "settle" as const),
    index: fc.nat(5),
  }),
);

Deno.test("RunningDispatches: whatever the order of drops, resumes and ends, a runner starts once and is released once", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
      let released = 0;
      const dispatches = new RunningDispatches({
        onReleased: () => released++,
      });
      const runs: { starts: number; aborted: boolean; end: () => void }[] = [];
      let live:
        | { connection: WorkerConnection; abort: AbortController }
        | null = null;
      const open = () => {
        const abort = new AbortController();
        const connection = {
          channel: new RpcChannel({ send: () => {} }),
          resumable: true,
        };
        live = { connection, abort };
        return { connection, ctx: { signal: abort.signal, stream: () => {} } };
      };
      let current = open();
      const drop = (hold: boolean) => {
        if (live === null) return;
        live.connection.channel.close();
        live.abort.abort();
        dispatches.connectionClosed(live.connection, hold);
        live = null;
      };
      for (const s of steps) {
        if (s.kind === "start" && live !== null) {
          const done = Promise.withResolvers<DispatchResult>();
          const run = {
            starts: 0,
            aborted: false,
            end: () => done.resolve(RESULT),
          };
          dispatches.start(
            `d${runs.length}`,
            current.connection,
            current.ctx,
            (r) => {
              run.starts++;
              r.signal.addEventListener("abort", () => {
                run.aborted = true;
                run.end();
              });
              return done.promise;
            },
          ).catch(() => {});
          runs.push(run);
        } else if (s.kind === "drop") drop(true);
        else if (s.kind === "stop") drop(false);
        else if (s.kind === "reconnect" && live === null) {
          current = open();
          const ids = s.listed ? runs.map((_, i) => `d${i}`) : [];
          dispatches.reconnected(ids);
          if (s.resume) {
            for (const id of ids) {
              dispatches.resume(id, 0, current.connection, current.ctx)
                .catch(() => {});
            }
          }
        } else if (s.kind === "finish") runs[s.index]?.end();
        else if (s.kind === "settle") dispatches.settle(`d${s.index}`);
        await Promise.resolve();
        assert(dispatches.active <= runs.length);
      }
      drop(false);
      dispatches.abandonHeld();
      await dispatches.empty();
      assertEquals(runs.map((r) => r.starts), runs.map(() => 1));
      assertEquals(released, runs.length);
      assertEquals(dispatches.active, 0);
    }),
  );
});

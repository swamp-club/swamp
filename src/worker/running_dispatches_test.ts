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

import { assertEquals, assertRejects } from "@std/assert";
import {
  RunningDispatches,
  type WorkerConnection,
} from "./running_dispatches.ts";
import {
  ChannelClosedError,
  RpcChannel,
  RpcError,
} from "../domain/remote/rpc_channel.ts";
import {
  ARGUMENTS_VALIDATED_EVENT,
  DISPATCH_UNKNOWN,
  type DispatchResult,
  type RpcStreamEvent,
} from "../domain/remote/protocol.ts";

const RESULT: DispatchResult = {
  status: "success",
  outputs: [],
  logs: [],
  durationMs: 1,
};

function connect(resumable = true) {
  const connection: WorkerConnection = {
    channel: new RpcChannel({ send: () => {} }),
    resumable,
  };
  const abort = new AbortController();
  const events: RpcStreamEvent[] = [];
  return {
    connection,
    events,
    ctx: {
      signal: abort.signal,
      stream: (e: RpcStreamEvent) => void events.push(e),
    },
    cancel: () => abort.abort(),
    /** as RpcChannel.close does: the channel reads closed, then its handlers abort */
    drop: () => {
      connection.channel.close("dropped");
      abort.abort();
    },
  };
}

Deno.test("RunningDispatches: a drop holds the runner, and a resume answers with its one result", async () => {
  const dispatches = new RunningDispatches();
  const first = connect();
  const done = Promise.withResolvers<DispatchResult>();
  let starts = 0;
  let aborted = false;
  dispatches.start("d1", first.connection, first.ctx, (run) => {
    starts++;
    run.signal.addEventListener("abort", () => aborted = true);
    return done.promise;
  }).catch(() => {});
  first.drop();
  dispatches.connectionClosed(first.connection, true);
  assertEquals(aborted, false);

  const second = connect();
  dispatches.reconnected(["d1"]);
  const resumed = dispatches.resume("d1", 0, second.connection, second.ctx);
  done.resolve(RESULT);
  assertEquals(await resumed, RESULT);
  assertEquals(starts, 1);
  assertEquals(aborted, false);
  assertEquals(dispatches.size, 1);
  dispatches.settle("d1");
  assertEquals(dispatches.size, 0);
});

Deno.test("RunningDispatches: holding is true from a drop until the dispatch resumes", async () => {
  const dispatches = new RunningDispatches();
  const first = connect();
  const run = Promise.withResolvers<DispatchResult>();
  const answered = dispatches.start(
    "d1",
    first.connection,
    first.ctx,
    () => run.promise,
  );
  assertEquals(dispatches.holding, false);
  first.drop();
  dispatches.connectionClosed(first.connection, true);
  assertEquals(dispatches.holding, true);
  const next = connect();
  dispatches.reconnected(["d1"]);
  const resumed = dispatches.resume("d1", 0, next.connection, next.ctx);
  assertEquals(dispatches.holding, false);
  run.resolve(RESULT);
  await Promise.all([answered, resumed]);
  dispatches.settle("d1");
});

Deno.test("RunningDispatches: holding ends with the hold, while the abandoned runner is still stopping", async () => {
  const dispatches = new RunningDispatches({ holdMs: 1 });
  const first = connect();
  const run = Promise.withResolvers<DispatchResult>();
  const answered = dispatches.start("d1", first.connection, first.ctx, (d) => {
    d.signal.addEventListener("abort", () => stopping.resolve());
    return run.promise;
  });
  const stopping = Promise.withResolvers<void>();
  first.drop();
  dispatches.connectionClosed(first.connection, true);
  await stopping.promise;
  assertEquals(dispatches.size, 1);
  assertEquals(dispatches.holding, false);
  run.resolve(RESULT);
  await answered;
});

Deno.test("RunningDispatches: a result finished while disconnected is kept until settled", async () => {
  const dispatches = new RunningDispatches();
  const first = connect();
  const answered = dispatches.start(
    "d1",
    first.connection,
    first.ctx,
    () => Promise.resolve(RESULT),
  );
  first.drop();
  dispatches.connectionClosed(first.connection, true);
  await answered;
  assertEquals(dispatches.active, 0);
  dispatches.reconnected(["d1"]);
  for (let i = 0; i < 2; i++) {
    const next = connect();
    assertEquals(
      await dispatches.resume("d1", 0, next.connection, next.ctx),
      RESULT,
    );
  }
  dispatches.settle("d1");
  const late = connect();
  const unknown = await assertRejects(
    () => dispatches.resume("d1", 0, late.connection, late.ctx),
    RpcError,
  );
  assertEquals(unknown.code, DISPATCH_UNKNOWN);
});

for (
  const [name, end] of [
    ["the hold runs out", () => {}],
    ["serve does not list it", (d: RunningDispatches) => d.reconnected([])],
    ["serve cannot resume", (d: RunningDispatches) => d.reconnected(undefined)],
    ["serve settles it", (d: RunningDispatches) => d.settle("d1")],
    ["the worker stops", (d: RunningDispatches) => d.abandonHeld()],
  ] as const
) {
  Deno.test(`RunningDispatches: a held runner is stopped once ${name}`, async () => {
    const dispatches = new RunningDispatches({
      holdMs: name === "the hold runs out" ? 1 : 60_000,
    });
    const first = connect();
    const stopped = Promise.withResolvers<void>();
    dispatches.start("d1", first.connection, first.ctx, async (run) => {
      await new Promise<void>((resolve) =>
        run.signal.addEventListener("abort", () => resolve())
      );
      stopped.resolve();
      return RESULT;
    }).catch(() => {});
    first.drop();
    dispatches.connectionClosed(first.connection, true);
    end(dispatches);
    await stopped.promise;
    await dispatches.empty();
    assertEquals(dispatches.size, 0);
  });
}

Deno.test("RunningDispatches: without a serve that can resume, a drop stops the runner at once", async () => {
  const dispatches = new RunningDispatches();
  const first = connect(false);
  let aborted = false;
  const done = Promise.withResolvers<DispatchResult>();
  const answer = dispatches.start("d1", first.connection, first.ctx, (run) => {
    run.signal.addEventListener("abort", () => {
      aborted = true;
      done.resolve(RESULT);
    });
    return done.promise;
  });
  first.drop();
  assertEquals(aborted, true);
  await answer;
  assertEquals(dispatches.size, 0);
});

Deno.test("RunningDispatches: a cancel on a live connection stops the runner", async () => {
  const dispatches = new RunningDispatches();
  const first = connect();
  const answer = dispatches.start(
    "d1",
    first.connection,
    first.ctx,
    (run) =>
      new Promise((resolve) =>
        run.signal.addEventListener("abort", () => resolve(RESULT))
      ),
  );
  first.cancel();
  assertEquals(await answer, RESULT);
  dispatches.settle("d1");
});

Deno.test("RunningDispatches: a resume replays only what serve missed", async () => {
  const dispatches = new RunningDispatches();
  const first = connect();
  let emit: (line: string) => void = () => {};
  const done = Promise.withResolvers<DispatchResult>();
  dispatches.start("d1", first.connection, first.ctx, (run) => {
    emit = (line) => run.stream({ kind: "method_event", line });
    return done.promise;
  }).catch(() => {});
  emit("one");
  emit("two");
  first.drop();
  dispatches.connectionClosed(first.connection, true);
  emit("three");
  const second = connect();
  dispatches.reconnected(["d1"]);
  const resumed = dispatches.resume("d1", 1, second.connection, second.ctx);
  emit("four");
  assertEquals(first.events.map((e) => e.line), ["one", "two"]);
  assertEquals(second.events.map((e) => [e.seq, e.line]), [
    [2, "two"],
    [3, "three"],
    [4, "four"],
  ]);
  done.resolve(RESULT);
  await resumed;
  dispatches.settle("d1");
});

Deno.test("RunningDispatches: output past the buffer is reported lost, and the validated arguments are not", async () => {
  const dispatches = new RunningDispatches({ maxBufferedBytes: 100 });
  const first = connect();
  let emit: (event: RpcStreamEvent) => void = () => {};
  const done = Promise.withResolvers<DispatchResult>();
  dispatches.start("d1", first.connection, first.ctx, (run) => {
    emit = run.stream;
    return done.promise;
  }).catch(() => {});
  first.drop();
  dispatches.connectionClosed(first.connection, true);
  emit({ kind: ARGUMENTS_VALIDATED_EVENT });
  for (let i = 0; i < 20; i++) emit({ kind: "method_event", line: `l${i}` });
  const second = connect();
  dispatches.reconnected(["d1"]);
  const resumed = dispatches.resume("d1", 0, second.connection, second.ctx);
  assertEquals(second.events[0], { kind: ARGUMENTS_VALIDATED_EVENT });
  assertEquals(
    (second.events[1].event as { line: string }).line.includes("was lost"),
    true,
  );
  assertEquals(second.events.at(-1)?.line, "l19");
  done.resolve(RESULT);
  await resumed;
  dispatches.settle("d1");
});

Deno.test("RunningDispatches: a call waits out a drop for the next channel, and fails once abandoned", async () => {
  const dispatches = new RunningDispatches();
  const first = connect();
  let channel: () => Promise<RpcChannel> = () => Promise.reject();
  const done = Promise.withResolvers<DispatchResult>();
  dispatches.start("d1", first.connection, first.ctx, (run) => {
    channel = () => run.orchestrator(new AbortController().signal);
    return done.promise;
  }).catch(() => {});
  assertEquals(await channel(), first.connection.channel);
  first.drop();
  dispatches.connectionClosed(first.connection, true);
  const waiting = channel();
  const second = connect();
  dispatches.reconnected(["d1"]);
  dispatches.resume("d1", 0, second.connection, second.ctx).catch(() => {});
  assertEquals(await waiting, second.connection.channel);
  second.drop();
  dispatches.connectionClosed(second.connection, true);
  const lost = channel();
  dispatches.abandonHeld();
  await assertRejects(() => lost, ChannelClosedError);
  done.resolve(RESULT);
  await dispatches.empty();
});

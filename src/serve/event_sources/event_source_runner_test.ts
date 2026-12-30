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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import type { EventSource } from "../../domain/event_sources/event_source.ts";
import { vaultlessRefusingEvaluate } from "../../domain/expressions/expression_evaluation_service.ts";
import type { EventSourceBuild } from "./event_source_builder.ts";
import {
  type EventSourceNotice,
  EventSourceRunner,
  type EventSourceRunnerDeps,
  LONGEST_RESTART_MS,
} from "./event_source_runner.ts";
import type { SourcePlace } from "./source_placements.ts";
import {
  type EventSourcePlacement,
  SourceWorkerGoneError,
} from "./worker_event_source.ts";
import {
  HandSource,
  orderEvent,
  refusedWith,
  ScriptedSender,
  SkippingClock,
  sourceEntry,
  stopSourceError,
} from "./event_source_test_helpers.ts";

const CODE = () => {};

function built(source: EventSource): EventSourceBuild {
  return {
    kind: "built",
    built: {
      source,
      code: CODE,
      untrustedCollective: () => undefined,
      shownError: (error) => `shown ${(error as Error).message}`,
    },
  };
}

function fixture(
  builds: (() => EventSourceBuild)[],
  overrides: Partial<EventSourceRunnerDeps> = {},
) {
  const clock = new SkippingClock();
  const notices: EventSourceNotice[] = [];
  let next = 0;
  const runner = new EventSourceRunner(sourceEntry(), {
    place: () => ({ kind: "serve" }),
    build: () => Promise.resolve(builds[Math.min(next++, builds.length - 1)]()),
    leads: () => true,
    typesSettled: () => true,
    sender: new ScriptedSender(),
    evaluate: vaultlessRefusingEvaluate(),
    publisher: () => Promise.resolve(undefined),
    foreseenRefusal: () => Promise.resolve(undefined),
    clock,
    onNotice: (_entry, notice) => notices.push(notice),
    ...overrides,
  });
  return { runner, clock, notices, builds: () => next };
}

async function finish(runner: EventSourceRunner): Promise<void> {
  runner.end();
  await runner.ended;
}

Deno.test("EventSourceRunner: runs the source, delivers its events and ends it when told", async () => {
  const source = new HandSource();
  const f = fixture([() => built(source)]);
  f.runner.start();
  await f.runner.firstOutcome;
  assertEquals(f.runner.status().state, "running");
  f.clock.time = 42;
  await source.emit();
  assertEquals(f.runner.status(), {
    state: "running",
    lastEventAt: 42,
    restarts: 0,
  });
  await finish(f.runner);
  assertEquals(source.running, false);
  assertEquals(f.builds(), 1);
  assertEquals(f.notices, [{ kind: "started" }, {
    kind: "ended",
    reason: "ended",
  }]);
});

Deno.test("EventSourceRunner: a run that returned or threw starts again from a new build, later each time up to five minutes", async () => {
  let runs = 0;
  const last = new HandSource();
  const f = fixture([() =>
    built(
      ++runs > 11 ? last : {
        run: () =>
          runs % 2 === 0
            ? Promise.resolve()
            : Promise.reject(new Error("broker gone")),
      },
    )]);
  f.runner.start();
  await last.started.promise;
  assertEquals(f.clock.slept.map((ms) => ms / 1000), [
    1,
    2,
    4,
    8,
    16,
    32,
    64,
    128,
    256,
    300,
    300,
  ]);
  const { restarts, lastError } = f.runner.status();
  assertEquals(restarts, 11);
  assertEquals(lastError, "shown broker gone");
  await finish(f.runner);
});

Deno.test("EventSourceRunner: a delivered event resets the restart delay", async () => {
  let runs = 0;
  const last = new HandSource();
  const f = fixture([() =>
    built(
      ++runs > 4 ? last : {
        run: async ({ emit }) => {
          if (runs === 3) await emit(orderEvent());
          throw new Error("again");
        },
      },
    )]);
  f.runner.start();
  await last.started.promise;
  assertEquals(f.clock.slept, [1_000, 2_000, 1_000, 2_000]);
  await finish(f.runner);
});

Deno.test("EventSourceRunner: a build that may pass is tried again, one an operator must fix stops the source", async () => {
  const f = fixture([
    () => ({ kind: "passing", message: "the vault does not answer" }),
    () => ({ kind: "operator", message: "not installed" }),
  ]);
  f.runner.start();
  await f.runner.ended;
  assertEquals(f.builds(), 2);
  assertEquals(f.runner.status(), {
    state: "stopped",
    restarts: 1,
    lastError: "not installed",
  });
  assertEquals(f.notices, [{
    kind: "ended",
    reason: "stopped",
    code: "not_startable",
    message: "not installed",
  }]);
});

Deno.test("EventSourceRunner: a refused event stops the source for good and says which event and why", async () => {
  const source = new HandSource();
  const f = fixture([() => built(source)], {
    sender: new ScriptedSender(refusedWith("forbidden")),
  });
  f.runner.start();
  await assertRejects(() => source.emit());
  await f.runner.ended;
  const status = f.runner.status();
  assertEquals(status.state, "stopped");
  assert(status.lastError?.startsWith('event "e-1": service:event-source'));
  assertEquals(f.builds(), 1);
  assertEquals(f.notices.map((notice) => notice.kind), ["started", "ended"]);
  assert(!JSON.stringify([status, f.notices]).includes("zq"));
});

Deno.test("EventSourceRunner: a wait is shown while it lasts and told of once", async () => {
  const outcomes = Array.from({ length: 5 }, () => refusedWith("busy"));
  const source = new HandSource();
  const seen: unknown[] = [];
  const f = fixture([() => built(source)], {
    sender: new ScriptedSender(...outcomes, { outcome: "accepted" }),
  });
  const { sleep } = f.clock;
  Object.assign(f.clock, {
    sleep: (ms: number, signal: AbortSignal) => {
      seen.push(f.runner.status().waiting);
      return sleep(ms, signal);
    },
  });
  f.runner.start();
  await source.emit();
  assertEquals(seen.length, 5);
  assertEquals(seen[0], { code: "busy", since: 0, event: '"e-1"' });
  assertEquals(f.notices, [
    { kind: "started" },
    { kind: "refused", code: "busy", event: '"e-1"' },
  ]);
  await waitFor(
    () => f.runner.status().waiting === undefined,
    "the wait to be over",
  );
  await finish(f.runner);
});

Deno.test("EventSourceRunner: starts nothing while this instance does not lead or extension types are being replaced", async () => {
  let leads = false;
  let settled = false;
  const source = new HandSource();
  const f = fixture([() => built(source)], {
    leads: () => leads,
    typesSettled: () => settled,
  });
  f.runner.start();
  await waitFor(() => f.clock.slept.length > 2, "a few looks");
  leads = true;
  await waitFor(() => f.clock.slept.length > 5, "a few more looks");
  assertEquals(f.builds(), 0);
  assertEquals(f.runner.status().state, "standby");
  settled = true;
  await source.started.promise;
  await finish(f.runner);
});

Deno.test("EventSourceRunner: a lost lead ends the run without counting as a failure", async () => {
  let leads = true;
  const first = new HandSource();
  const second = new HandSource();
  const f = fixture([() => built(first), () => built(second)], {
    leads: () => leads,
  });
  f.runner.start();
  await first.started.promise;
  leads = false;
  await assertRejects(() => first.emit());
  await waitFor(() => f.runner.status().state === "standby", "a stand down");
  leads = true;
  await second.started.promise;
  assertEquals(f.runner.status().restarts, 0);
  await finish(f.runner);
});

Deno.test("EventSourceRunner: a source that ignores the abort stays stopping, delivers nothing and is not run again", async () => {
  const sender = new ScriptedSender();
  const source = new HandSource({ deaf: true });
  const f = fixture([() => built(source)], { sender });
  f.runner.start();
  await source.started.promise;
  f.runner.end();
  await assertRejects(() => source.emit());
  assertEquals(f.runner.status().state, "stopping");
  assertEquals(sender.sent, []);
  source.finish();
  await f.runner.ended;
  assertEquals(f.builds(), 1);
});

Deno.test("EventSourceRunner: isCurrent only while the same code runs the same entry", async () => {
  const source = new HandSource();
  const f = fixture([() => built(source)]);
  assertEquals(f.runner.isCurrent(sourceEntry(), CODE), false);
  f.runner.start();
  await source.started.promise;
  assertEquals(f.runner.isCurrent(sourceEntry(), CODE), true);
  assertEquals(f.runner.isCurrent(sourceEntry(), () => {}), false);
  assertEquals(
    f.runner.isCurrent(sourceEntry({ config: { a: 1 } }), CODE),
    false,
  );
  await finish(f.runner);
  assertEquals(f.runner.isCurrent(sourceEntry(), CODE), false);
});

function onWorker(name: string, released: string[] = []): SourcePlace {
  return {
    kind: "worker",
    placement: { worker: name } as EventSourcePlacement,
    release: () => released.push(name),
  };
}

const failing = (error: Error, ranMs = 0, clock?: SkippingClock) => () =>
  built({
    run: () => {
      if (clock) clock.time += ranMs;
      return Promise.reject(error);
    },
  });

Deno.test("EventSourceRunner: without a place it builds nothing, says what it waits for, counts no restart, and starts once there is one", async () => {
  const source = new HandSource();
  let place: SourcePlace = { kind: "waiting", waitingFor: "a worker" };
  const given: unknown[] = [];
  const { runner, clock, notices } = fixture([], {
    place: () => place,
    build: (_entry, placement) => {
      given.push(placement?.worker);
      return Promise.resolve(built(source));
    },
  });
  runner.start();
  await runner.firstOutcome;
  await waitFor(() => clock.slept.length > 2, "it looks again");
  assertEquals(clock.slept.every((ms) => ms === 1_000), true);
  assertEquals(runner.status(), {
    state: "unplaced",
    restarts: 0,
    waitingFor: "a worker",
  });
  assertEquals([given, notices], [[], []]);
  const released: string[] = [];
  place = onWorker("w-1", released);
  await source.started.promise;
  assertEquals(runner.status(), {
    state: "running",
    restarts: 0,
    worker: "w-1",
  });
  assertEquals([given, released], [["w-1"], []]);
  await finish(runner);
  assertEquals(released, ["w-1"]);
  assertEquals(notices, [
    { kind: "started", worker: "w-1" },
    { kind: "ended", reason: "ended", worker: "w-1" },
  ]);
});

Deno.test("EventSourceRunner: gives its place back however a try ends", async () => {
  const outcomes: (() => EventSourceBuild)[] = [
    () => ({ kind: "passing", message: "later" }),
    () => {
      throw new Error("a build that throws");
    },
    () => ({ kind: "operator", message: "never" }),
  ];
  for (const outcome of outcomes) {
    const released: string[] = [];
    const { runner } = fixture([outcome], {
      place: () => onWorker("w-1", released),
    });
    runner.start();
    await waitFor(() => released.length > 0, "the place is given back");
    await finish(runner).catch(() => {});
    assertEquals(runner.status().worker, undefined);
  }
});

Deno.test("EventSourceRunner: asks for another worker after a failure there, but not after the worker left", async () => {
  const asked: (string | undefined)[] = [];
  const names = ["w-1", "w-2", "w-3", "w-4"];
  const source = new HandSource();
  const { runner, notices } = fixture([
    failing(new Error("crash")),
    failing(new SourceWorkerGoneError("w-2", "closed")),
    failing(new Error("crash")),
    () => built(source),
  ], {
    place: (_entry, { lastFailedOn }) => {
      asked.push(lastFailedOn);
      return onWorker(names[asked.length - 1]);
    },
  });
  runner.start();
  await source.started.promise;
  assertEquals(asked, [undefined, "w-1", "w-1", "w-3"]);
  assertEquals(
    notices.flatMap((n) => n.kind === "ended" ? [[n.reason, n.worker]] : []),
    [["failed", "w-1"], ["worker_gone", "w-2"], ["failed", "w-3"]],
  );
  await finish(runner);
});

Deno.test("EventSourceRunner: a long run ended by its worker's leaving resets the restart delay, a short one or a long one that failed does not", async () => {
  const gone = new SourceWorkerGoneError("w-1", "closed");
  for (
    const [error, ranMs, expected] of [
      [gone, 0, [1_000, 2_000, 4_000]],
      [gone, LONGEST_RESTART_MS, [1_000, 1_000, 1_000]],
      [new Error("crash"), LONGEST_RESTART_MS, [1_000, 2_000, 4_000]],
    ] as const
  ) {
    const clock = new SkippingClock();
    const { runner } = fixture([failing(error, ranMs, clock)], {
      clock,
      place: () => onWorker("w-1"),
    });
    runner.start();
    await waitFor(() => clock.slept.length >= 3, "three restarts");
    assertEquals(clock.slept.slice(0, 3), [...expected]);
    await finish(runner);
  }
});

Deno.test("EventSourceRunner: a run that asks not to be started again stops the source for good, with its reason and worker", async () => {
  let released = 0;
  const f = fixture([
    () => built({ run: () => Promise.reject(new Error("no broker")) }),
    () => built({ run: () => Promise.reject(stopSourceError("a stream")) }),
  ], {
    place: () => ({
      kind: "worker",
      placement: { worker: "w-1" } as EventSourcePlacement,
      release: () => released++,
    }),
  });
  f.runner.start();
  await f.runner.ended;
  assertEquals([f.builds(), released], [2, 2]);
  assertEquals(f.clock.slept, [1_000]);
  assertEquals(f.runner.status(), {
    state: "stopped",
    restarts: 1,
    lastError: "shown a stream",
  });
  assertEquals(f.notices.slice(2), [
    { kind: "started", worker: "w-1" },
    {
      kind: "ended",
      reason: "stopped",
      code: "source_gave_up",
      message: "shown a stream",
      worker: "w-1",
    },
  ]);
});

Deno.test("EventSourceRunner: an event still being sent settles before a source that gave up has ended", async () => {
  const sending = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const f = fixture([() =>
    built({
      run: async ({ emit }) => {
        emit(orderEvent()).catch(() => {});
        await sending.promise;
        throw stopSourceError("no id");
      },
    })], {
    sender: {
      send: async () => {
        sending.resolve();
        await answer.promise;
        return { outcome: "accepted" };
      },
    },
  });
  let ended = false;
  f.runner.start();
  const done = f.runner.ended.then(() => {
    ended = true;
  });
  await waitFor(() => f.runner.status().state === "stopped", "it stops");
  assertEquals(ended, false);
  answer.resolve();
  await done;
  assertEquals(f.runner.status().lastEventAt, undefined);
});

Deno.test("EventSourceRunner: told to end, or already stopped by an event, the mark changes nothing", async () => {
  const onAbort = (signal: AbortSignal) =>
    new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(stopSourceError("late")))
    );
  const started = Promise.withResolvers<void>();
  const told = fixture([() =>
    built({
      run: ({ signal }) => {
        started.resolve();
        return onAbort(signal);
      },
    })]);
  told.runner.start();
  await started.promise;
  await finish(told.runner);
  assertEquals(told.runner.status().state, "stopping");
  assertEquals(told.notices.at(-1), { kind: "ended", reason: "ended" });

  const refused = fixture([() =>
    built({
      run: async ({ emit }) => {
        await emit(orderEvent()).catch(() => {});
        throw stopSourceError("late");
      },
    })], { sender: new ScriptedSender(refusedWith("forbidden")) });
  refused.runner.start();
  await refused.runner.ended;
  assertEquals(
    refused.notices.map((n) => n.kind === "ended" ? n.code : n.kind),
    ["started", "forbidden"],
  );
});

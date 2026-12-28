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
} from "./event_source_runner.ts";
import {
  HandSource,
  orderEvent,
  refusedWith,
  ScriptedSender,
  SkippingClock,
  sourceEntry,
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

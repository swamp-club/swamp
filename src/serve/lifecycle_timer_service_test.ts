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
import { waitFor } from "@swamp-club/swamp-testing";
import { LifecycleDefinitionSchema } from "../domain/models/lifecycle.ts";
import { FIRE_CLAIM_TTL_MS } from "./fire_claim_ttl.ts";
import {
  claimTimerFire,
  reapTimerFires,
  timerFireKey,
} from "./lifecycle_timer_claims.ts";
import {
  LifecycleTimerIndex,
  type TimerBehavior,
  type VersionedLifecycleRead,
} from "./lifecycle_timer_index.ts";
import {
  LIFECYCLE_TIMER_REBUILD_TICKS,
  LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS,
  LifecycleTimerService,
  type TimerFireOutcome,
} from "./lifecycle_timer_service.ts";
import type { LifecycleTimerAuditEvent } from "./trigger_audit.ts";
import type { BehaviorRunAuthorization } from "./trigger_authorizer.ts";

const LIFECYCLE = LifecycleDefinitionSchema.parse({
  states: ["review", "escalated"],
  transitions: { escalate: { from: ["review"], to: "escalated" } },
  timers: [{ in: "review", after: "1h", run: "escalate", maxLate: "1d" }],
});

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const HOUR = 3_600_000;
const B1: TimerBehavior = { id: "b1", name: "change-1", type: "@test/change" };

function read(state: string, version: number): VersionedLifecycleRead {
  return {
    kind: "read",
    version,
    value: {
      state,
      previousState: null,
      method: null,
      lifecycleOwner: "@test/change",
      transitionedAt: new Date(T0).toISOString(),
    },
  };
}

function memoryStore() {
  const records = new Map<string, Uint8Array>();
  return {
    records,
    putIfAbsent: (key: string, data: Uint8Array) => {
      if (records.has(key)) return Promise.resolve(false);
      records.set(key, data);
      return Promise.resolve(true);
    },
    get: (key: string) => Promise.resolve(records.get(key) ?? null),
    delete: (key: string) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix: string) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
  };
}

const ALLOWED: BehaviorRunAuthorization = {
  allowed: true,
  behaviorIdOrName: "b1",
  action: "run",
  resource: { kind: "model", name: "change-1", fields: {} },
  decision: null,
};

function harness(options: {
  types?: string[];
  behaviors?: TimerBehavior[];
  record?: VersionedLifecycleRead;
  outcome?: TimerFireOutcome;
  leads?: boolean;
  claim?: (key: string) => Promise<"claimed" | "lost" | "unsupported">;
  leadsNow?: () => boolean;
  fire?: (call: number, signal: AbortSignal) => Promise<TimerFireOutcome>;
  lifecycle?: typeof LIFECYCLE;
  recordFor?: (
    behavior: TimerBehavior,
  ) => VersionedLifecycleRead | Error | undefined;
  every?: (fn: () => void, ms: number) => () => void;
  behaviorsList?: TimerBehavior[];
  authorization?: BehaviorRunAuthorization;
  authorize?: () => BehaviorRunAuthorization;
}) {
  const store = memoryStore();
  const state = {
    now: new Date(T0 + 2 * HOUR),
    record: options.record ?? read("review", 3),
    behaviors: options.behaviors ?? options.behaviorsList ?? [B1],
    reads: 0,
    lists: 0,
  };
  const fired: string[] = [];
  const audits: LifecycleTimerAuditEvent[] = [];
  const denied: string[] = [];
  const index = new LifecycleTimerIndex({
    timerTypes: () => Promise.resolve(options.types ?? ["@test/change"]),
    behaviorsOf: () => {
      state.lists++;
      return Promise.resolve(state.behaviors);
    },
    lifecycleOf: () => options.lifecycle ?? LIFECYCLE,
    readRecord: (behavior) => {
      state.reads++;
      const read = options.recordFor?.(behavior);
      if (read instanceof Error) return Promise.reject(read);
      return Promise.resolve(read ?? state.record);
    },
  });
  const service = new LifecycleTimerService({
    index,
    leads: options.leadsNow ?? (() => options.leads ?? true),
    now: () => state.now,
    claim: options.claim ??
      ((key) => claimTimerFire(store, key, "serve-a", state.now)),
    release: (key) => store.delete(key),
    every: options.every,
    authorize: () =>
      Promise.resolve(
        options.authorize?.() ?? options.authorization ?? ALLOWED,
      ),
    onDenied: (due) => denied.push(due.armed.name),
    fire: (due, signal) => {
      fired.push(`${due.entry.behavior.id}/${due.armed.name}`);
      if (options.fire) return options.fire(fired.length, signal);
      return Promise.resolve(options.outcome ?? { kind: "ran", runId: "r1" });
    },
    audit: (event) => audits.push(event),
    reap: (superseded) => reapTimerFires(store, state.now, superseded),
  });
  return { service, index, store, state, fired, audits, denied };
}

Deno.test("LifecycleTimerService: with no timer types, the lead and every tick list and read nothing", async () => {
  const h = harness({ types: [] });
  await h.service.atLead();
  for (let i = 0; i < LIFECYCLE_TIMER_REBUILD_TICKS * 2; i++) {
    await h.service.tick();
  }
  assertEquals([h.state.lists, h.state.reads], [0, 0]);
  assertEquals(h.fired, []);
  assertEquals(h.store.records.size, 0);
});

Deno.test("LifecycleTimerService: a serve that does not lead fires nothing, even with due timers indexed", async () => {
  const h = harness({ leads: false });
  await h.service.atLead();
  assertEquals(h.state.reads, 0, "atLead builds nothing off the lead");
  await h.index.rebuild();
  assertEquals(h.index.due(h.state.now).length, 1);
  await h.service.tick();
  assertEquals(h.fired, []);
});

Deno.test("LifecycleTimerService: a due timer is claimed, fired once, audited, and not fired again while due", async () => {
  const h = harness({});
  await h.service.atLead();
  await h.service.tick();
  assertEquals(h.fired, ["b1/review:escalate"]);
  assertEquals(
    [...h.store.records.keys()],
    [timerFireKey("b1", "review:escalate", 3)],
  );
  assertEquals(h.audits.map((a) => a.kind), ["timer_fired"]);
  const fired = h.audits[0];
  if (fired.kind !== "timer_fired") throw new Error("not a firing");
  assertEquals([fired.runId, fired.lateMs, fired.anchorVersion], [
    "r1",
    HOUR,
    3,
  ]);
});

Deno.test("LifecycleTimerService: a firing that fails is audited as a failed firing and never fired again, its claim kept past the TTL while the index knows no newer record", async () => {
  const h = harness({
    outcome: { kind: "failed", errorCode: "method_execution_failed" },
  });
  await h.service.atLead();
  for (let i = 0; i < LIFECYCLE_TIMER_REBUILD_TICKS * 3; i++) {
    h.state.now = new Date(h.state.now.getTime() + 60_000);
    await h.service.tick();
  }
  assertEquals(h.fired, ["b1/review:escalate"]);
  const event = h.audits[0];
  if (event.kind !== "timer_fired") throw new Error("not a firing");
  assertEquals([event.errorCode, event.runId], [
    "method_execution_failed",
    undefined,
  ]);
  h.state.now = new Date(h.state.now.getTime() + FIRE_CLAIM_TTL_MS + 1);
  for (let i = 0; i < LIFECYCLE_TIMER_REBUILD_TICKS; i++) {
    await h.service.tick();
  }
  assertEquals(h.store.records.size, 1, "the claim outlives the TTL");
  assertEquals(h.fired.length, 1);
});

Deno.test("LifecycleTimerService: a failed firing whose behavior is absent from the index keeps its claim past the TTL", async () => {
  const h = harness({
    outcome: { kind: "failed", errorCode: "method_execution_failed" },
  });
  await h.service.atLead();
  await h.service.tick();
  assertEquals(h.store.records.size, 1);
  h.state.behaviors = [];
  h.state.now = new Date(h.state.now.getTime() + FIRE_CLAIM_TTL_MS + 1);
  for (let i = 0; i < LIFECYCLE_TIMER_REBUILD_TICKS; i++) {
    await h.service.tick();
  }
  assertEquals(h.store.records.size, 1);
});

Deno.test("LifecycleTimerService: a claim is reaped once the index read a newer record past the TTL", async () => {
  const h = harness({});
  await h.service.atLead();
  await h.service.tick();
  h.state.record = read("escalated", 4);
  h.state.now = new Date(h.state.now.getTime() + FIRE_CLAIM_TTL_MS + 1);
  for (let i = 0; i < LIFECYCLE_TIMER_REBUILD_TICKS; i++) {
    await h.service.tick();
  }
  assertEquals(h.store.records.size, 0);
});

Deno.test("LifecycleTimerService: a lost claim is skipped as claimed and does not fire", async () => {
  const h = harness({ claim: () => Promise.resolve("lost") });
  await h.service.atLead();
  assertEquals(h.fired, []);
  assertEquals(
    h.audits.map((a) => a.kind === "timer_skipped" ? a.reason : a.kind),
    ["claimed"],
  );
});

Deno.test("LifecycleTimerService: a claim that fails or a store that cannot claim still fires, compare-and-run guarding it", async () => {
  for (
    const claim of [
      () => Promise.reject(new Error("store down")),
      () => Promise.resolve("unsupported" as const),
    ]
  ) {
    const h = harness({ claim });
    await h.service.atLead();
    assertEquals(h.fired, ["b1/review:escalate"]);
  }
});

Deno.test("LifecycleTimerService: a refused run is reported to onDenied and does not fire", async () => {
  const h = harness({ authorization: { ...ALLOWED, allowed: false } });
  await h.service.atLead();
  assertEquals(h.fired, []);
  assertEquals(h.denied, ["review:escalate"]);
  assertEquals(h.audits, []);
});

Deno.test("LifecycleTimerService: a firing later than maxLate is skipped as too_late, unclaimed", async () => {
  const h = harness({});
  h.state.now = new Date(T0 + HOUR + 24 * HOUR + 1);
  await h.service.atLead();
  assertEquals(h.fired, []);
  assertEquals(h.store.records.size, 0);
  assertEquals(
    h.audits.map((a) => a.kind === "timer_skipped" ? a.reason : a.kind),
    ["too_late"],
  );
});

Deno.test("LifecycleTimerService: a gate refusal is audited as a skip with its reason", async () => {
  const h = harness({ outcome: { kind: "skipped", reason: "stale" } });
  await h.service.atLead();
  assertEquals(
    h.audits.map((a) => a.kind === "timer_skipped" ? a.reason : a.kind),
    ["stale"],
  );
});

Deno.test("LifecycleTimerService: a firing skipped because its condition is false keeps its claim and is not fired again on the next tick", async () => {
  const h = harness({
    outcome: { kind: "skipped", reason: "requires_not_met" },
  });
  await h.service.atLead();
  assertEquals(h.fired.length, 1);
  assertEquals(
    h.audits.map((a) => a.kind === "timer_skipped" ? a.reason : a.kind),
    ["requires_not_met"],
  );
  assertEquals(h.store.records.size, 1, "the claim is kept");
  await h.service.tick();
  assertEquals(h.fired.length, 1);
});

Deno.test("LifecycleTimerService: a serve that comes to lead after atLead ran builds its index on its first leading tick and fires", async () => {
  let leading = false;
  const h = harness({ leadsNow: () => leading });
  await h.service.atLead();
  await h.service.tick();
  assertEquals(h.fired, []);
  leading = true;
  await h.service.tick();
  assertEquals(h.fired, ["b1/review:escalate"]);
});

Deno.test("LifecycleTimerService: a firing whose run never started gives its claim back and is tried again on the next tick", async () => {
  const h = harness({
    fire: (call) =>
      Promise.resolve(
        call === 1
          ? { kind: "retry", error: "lock busy" }
          : { kind: "ran", runId: "r2" },
      ),
  });
  await h.service.atLead();
  assertEquals(h.fired.length, 1);
  assertEquals(h.store.records.size, 0, "the claim was given back");
  assertEquals(h.audits, [], "nothing fired yet");
  await h.service.tick();
  assertEquals(h.fired.length, 2);
  assertEquals(h.store.records.size, 1);
  assertEquals(h.audits.map((a) => a.kind), ["timer_fired"]);
});

Deno.test("LifecycleTimerService: a firing that failed before executing gives its claim back and is tried again after its backoff, once", async () => {
  const h = harness({
    fire: (call) =>
      Promise.resolve(
        call === 1
          ? {
            kind: "failed",
            errorCode: "method_execution_failed",
            beforeExecuting: true,
          }
          : { kind: "ran", runId: "r2" },
      ),
  });
  await h.service.atLead();
  assertEquals(h.fired.length, 1);
  assertEquals(h.store.records.size, 0, "the claim was given back");
  h.state.now = new Date(
    h.state.now.getTime() + LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS[0] - 1,
  );
  await h.service.tick();
  assertEquals(h.fired.length, 1, "not before the backoff");
  h.state.now = new Date(h.state.now.getTime() + 1);
  await h.service.tick();
  assertEquals(h.fired.length, 2);
  await h.service.tick();
  assertEquals(h.fired.length, 2, "a firing that ran is not fired again");
  assertEquals(h.store.records.size, 1);
  assertEquals(
    h.audits.map((a) =>
      a.kind === "timer_fired" ? a.errorCode ?? "ran" : a.kind
    ),
    ["method_execution_failed", "ran"],
  );
});

Deno.test("LifecycleTimerService: a setup failure's backoff runs from when it failed, so a slow setup is not retried at once", async () => {
  const clock: { state?: { now: Date } } = {};
  const h = harness({
    fire: (call) => {
      if (call === 1 && clock.state !== undefined) {
        clock.state.now = new Date(
          clock.state.now.getTime() +
            LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS[0] * 2,
        );
      }
      return Promise.resolve(
        call === 1
          ? {
            kind: "failed",
            errorCode: "method_execution_failed",
            beforeExecuting: true,
          }
          : { kind: "ran", runId: "r2" },
      );
    },
  });
  clock.state = h.state;
  await h.service.atLead();
  assertEquals(h.fired.length, 1);
  h.state.now = new Date(h.state.now.getTime() + 30_000);
  await h.service.tick();
  assertEquals(h.fired.length, 1, "the wait starts when the attempt failed");
  h.state.now = new Date(
    h.state.now.getTime() + LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS[0],
  );
  await h.service.tick();
  assertEquals(h.fired.length, 2);
});

Deno.test("LifecycleTimerService: a firing that keeps failing before executing stops after its last attempt, keeping its claim", async () => {
  const h = harness({
    outcome: {
      kind: "failed",
      errorCode: "method_execution_failed",
      beforeExecuting: true,
    },
  });
  await h.service.atLead();
  for (const delay of LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS) {
    h.state.now = new Date(h.state.now.getTime() + delay);
    await h.service.tick();
  }
  const attempts = LIFECYCLE_TIMER_SETUP_RETRY_DELAYS_MS.length + 1;
  assertEquals(h.fired.length, attempts);
  assertEquals(h.audits.length, attempts, "each attempt audited once");
  assertEquals(h.store.records.size, 1, "the last attempt keeps its claim");
  for (let i = 0; i < LIFECYCLE_TIMER_REBUILD_TICKS; i++) {
    h.state.now = new Date(h.state.now.getTime() + 10 * 60_000);
    await h.service.tick();
  }
  assertEquals(h.fired.length, attempts, "never fired again");
});

Deno.test("LifecycleTimerService: a refused run takes no claim, so a later grant lets another serve fire it", async () => {
  const h = harness({ authorization: { ...ALLOWED, allowed: false } });
  await h.service.atLead();
  assertEquals(h.store.records.size, 0);
});

Deno.test("LifecycleTimerService: a serve that stops, or loses the lead, between firings starts no further one", async () => {
  const B2 = { ...B1, id: "b2", name: "change-2" };
  let leading = true;
  const h = harness({
    behaviorsList: [B1, B2],
    leadsNow: () => leading,
    fire: () => {
      leading = false;
      return Promise.resolve({ kind: "ran", runId: "r" });
    },
  });
  await h.index.rebuild();
  await h.service.tick();
  assertEquals(h.fired.length, 1);
  const stopped = harness({ behaviorsList: [B1, B2] });
  await stopped.index.rebuild();
  const stopping = stopped.service.stop();
  await stopped.service.tick();
  await stopping;
  assertEquals(stopped.fired, []);
});

Deno.test("LifecycleTimerService: an interval tick does not queue another while one is still firing", async () => {
  let tick: (() => void) | undefined;
  let release: (() => void) | undefined;
  const h = harness({
    every: (fn) => {
      tick = fn;
      return () => {};
    },
    fire: () =>
      new Promise((resolve) => {
        release = () => resolve({ kind: "ran", runId: "r" });
      }),
  });
  await h.index.rebuild();
  let ticks = 0;
  const due = h.index.due.bind(h.index);
  h.index.due = (now) => {
    ticks++;
    return due(now);
  };
  h.service.start();
  tick!();
  await waitFor(() => h.fired.length === 1, "the first firing to start");
  tick!();
  tick!();
  release!();
  await h.service.stop();
  assertEquals(h.fired.length, 1);
  assertEquals(ticks, 1, "the ticks that arrived while it fired were dropped");
});

Deno.test("LifecycleTimerService: a refusal is audited once per anchor per lead, asked again each tick, and a fixed grant fires on the next tick", async () => {
  let allowed = false;
  const h = harness({ authorize: () => ({ ...ALLOWED, allowed }) });
  await h.service.atLead();
  await h.service.tick();
  await h.service.tick();
  assertEquals(h.denied, ["review:escalate"], "one refusal audited");
  assertEquals(h.fired, []);
  allowed = true;
  await h.service.tick();
  assertEquals(h.fired, ["b1/review:escalate"]);
});

Deno.test("LifecycleTimerService: stop aborts a firing in progress and waits for it", async () => {
  let aborted: boolean | undefined;
  let started!: () => void;
  const running = new Promise<void>((resolve) => started = resolve);
  const h = harness({
    fire: (_call, signal) =>
      new Promise((resolve) => {
        started();
        signal.addEventListener("abort", () => {
          aborted = signal.aborted;
          resolve({ kind: "retry", error: "stopped" });
        });
      }),
  });
  await h.index.rebuild();
  h.service.queueLead();
  await running;
  await h.service.stop();
  assertEquals(aborted, true);
});

Deno.test("LifecycleTimerService: a sibling timer of a behavior the first firing moved is skipped, never fired stale", async () => {
  const twoTimers = LifecycleDefinitionSchema.parse({
    states: ["review", "escalated", "approved"],
    transitions: {
      escalate: { from: ["review"], to: "escalated" },
      approve: { from: ["review"], to: "approved" },
    },
    timers: [
      { in: "review", after: "1h", run: "escalate" },
      { in: "review", after: "1h", run: "approve" },
    ],
  });
  const h = harness({
    lifecycle: twoTimers,
    fire: () => {
      h.state.record = read("escalated", 4);
      return Promise.resolve({ kind: "ran", runId: "r1" });
    },
  });
  await h.service.atLead();
  assertEquals(h.fired.length, 1);
  assertEquals(h.audits.map((a) => a.kind), ["timer_fired"]);
});

Deno.test("LifecycleTimerService: a tick that stops early does not forget a failed firing, so it is never fired again in this process", async () => {
  const B2 = { ...B1, id: "b2", name: "change-2" };
  const records: Record<string, VersionedLifecycleRead> = {
    b2: read("escalated", 1),
    b1: read("review", 3),
  };
  const script: boolean[] = [];
  const h = harness({
    behaviorsList: [B2, B1],
    claim: () => Promise.resolve("unsupported"),
    recordFor: (b) => records[b.id],
    leadsNow: () => script.length > 0 ? script.shift()! : true,
    outcome: { kind: "failed", errorCode: "method_execution_failed" },
  });
  await h.service.atLead();
  assertEquals(h.fired, ["b1/review:escalate"]);
  records.b2 = read("review", 2);
  await h.index.rebuild();
  // leads at the tick's start, then loses the lead before b2 fires
  script.push(true, false);
  await h.service.tick();
  await h.service.tick();
  assertEquals(h.fired, ["b1/review:escalate", "b2/review:escalate"]);
});

Deno.test("LifecycleTimerService: a rebuild that cannot read a behavior does not forget its failed firing", async () => {
  let failRead = false;
  const h = harness({
    claim: () => Promise.resolve("unsupported"),
    recordFor: () => failRead ? new Error("datastore hiccup") : undefined,
    outcome: { kind: "failed", errorCode: "method_execution_failed" },
  });
  await h.service.atLead();
  assertEquals(h.fired.length, 1);
  failRead = true;
  await h.index.rebuild();
  await h.service.tick();
  failRead = false;
  await h.index.rebuild();
  await h.service.tick();
  assertEquals(h.fired.length, 1);
});

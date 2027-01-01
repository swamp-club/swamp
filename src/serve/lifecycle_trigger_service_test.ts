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
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { waitFor } from "@swamp-club/swamp-testing";
import { Cron } from "croner";
import { Definition } from "../domain/definitions/definition.ts";
import {
  type LifecycleDefinition,
  LifecycleDefinitionSchema,
  type LifecycleTrigger,
} from "../domain/models/lifecycle.ts";
import { triggerId } from "../domain/models/lifecycle_trigger_firing.ts";
import { nextSlotAfter } from "../domain/workflows/cron_slots.ts";
import { FIRE_CLAIM_TTL_MS } from "./fire_claim_ttl.ts";
import { claimTimerFire } from "./lifecycle_timer_claims.ts";
import {
  countChainDepth,
  triggerChainKey,
} from "./lifecycle_trigger_chains.ts";
import type {
  TimerBehavior,
  VersionedLifecycleRead,
} from "./lifecycle_timer_index.ts";
import type {
  SignalSender,
  SignalSendOutcome,
  SignalSendRequest,
} from "../domain/models/signal_sender.ts";
import {
  authorizeTriggerFiring,
  fireTrigger,
} from "./lifecycle_trigger_actions.ts";
import {
  LIFECYCLE_TRIGGER_LOOKBACK_MS,
  type LifecycleSignalLostEvent,
  LifecycleTriggerService,
  type LifecycleTriggerServiceDeps,
  SIGNAL_RETRY_DELAYS_MS,
  triggerDeclarations,
  type TriggerFireOutcome,
  type TriggerFiring,
  type TriggerWatch,
} from "./lifecycle_trigger_service.ts";
import type { ResolveTriggerTargets } from "./lifecycle_trigger_target.ts";
import type { LifecycleTriggerAuditEvent } from "./trigger_audit.ts";
import type { BehaviorRunAuthorization } from "./trigger_authorizer.ts";

// validateLifecycle is not run here, so a loop load would refuse can be built
const LIFECYCLE = LifecycleDefinitionSchema.parse({
  states: ["draft", "review", "approved"],
  initial: "draft",
  final: ["approved"],
  transitions: {
    submit: { from: ["draft"], to: "review" },
    remind: { from: ["review"] },
    bounce: { from: ["review"], to: "review" },
    approve: { from: ["review"], to: "approved" },
  },
  triggers: [
    { on: { schedule: "0 9 * * *" }, in: ["review"], run: "remind" },
    { on: { transition: { to: "approved" } }, run: "remind" },
  ],
});
const LOOP = LifecycleDefinitionSchema.parse({
  ...LIFECYCLE,
  triggers: [{ on: { transition: { to: "review" } }, run: "bounce" }],
});
const ON_RELEASE = LifecycleDefinitionSchema.parse({
  ...LIFECYCLE,
  triggers: [{
    on: {
      transition: {
        type: "@test/release",
        to: "shipped",
        target: "${{ self.name }}",
      },
    },
    in: ["review"],
    run: "approve",
  }],
});
const RELEASE_LIFECYCLE = LifecycleDefinitionSchema.parse({
  states: ["open", "shipped"],
  transitions: { ship: { from: ["open"], to: "shipped" } },
});

const B1: TimerBehavior = { id: "b1", name: "change-1", type: "@test/change" };
const S1: TimerBehavior = { id: "s1", name: "rel-1", type: "@test/release" };
// croner reads the schedule in the host's zone, so the slot comes from it too
const SLOT = nextSlotAfter(
  new Cron("0 9 * * *", { paused: true }),
  new Date("2026-12-14T00:00:00.000Z"),
)!;
const AT_0859 = new Date(SLOT.getTime() - 10_000);
const MIN = 60_000;
const LOOP_CAP = 30;
const depthsTo = (last: number) =>
  Array.from({ length: last }, (_, i) => i + 1);
const AT_0900 = new Date(SLOT.getTime() + 10_000);

const noted = ({ id, type }: TimerBehavior) => ({ type, modelId: id });

function watch(
  behavior: TimerBehavior,
  lifecycle: LifecycleDefinition = LIFECYCLE,
): TriggerWatch {
  return {
    behavior,
    definition: Definition.create({ name: behavior.name, type: behavior.type }),
    lifecycle,
  };
}

function read(
  state: string,
  version: number,
  runId?: string,
  transitionedAt = AT_0859,
  chain?: { id: string; depth: number },
): VersionedLifecycleRead {
  return {
    kind: "read",
    version,
    value: {
      state,
      previousState: null,
      method: null,
      lifecycleOwner: "@test/change",
      transitionedAt: transitionedAt.toISOString(),
      ...(runId !== undefined ? { runId } : {}),
      ...(chain !== undefined ? { chain } : {}),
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
    put: (key: string, data: Uint8Array) => {
      records.set(key, data);
      return Promise.resolve();
    },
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
  watches?: TriggerWatch[];
  authorize?: LifecycleTriggerServiceDeps["authorize"];
  records?: Map<string, VersionedLifecycleRead>;
  now?: Date;
  leads?: boolean | (() => boolean);
  claim?: LifecycleTriggerServiceDeps["claim"];
  fire?: (firing: TriggerFiring) => Promise<TriggerFireOutcome>;
  authorization?: BehaviorRunAuthorization;
  resolveTargets?: ResolveTriggerTargets;
  store?: ReturnType<typeof memoryStore>;
  lookbackMs?: number;
  countRepeat?: LifecycleTriggerServiceDeps["countRepeat"];
  release?: LifecycleTriggerServiceDeps["release"];
  isClaimed?: LifecycleTriggerServiceDeps["isClaimed"];
  readRecord?: LifecycleTriggerServiceDeps["readRecord"];
  watchOf?: LifecycleTriggerServiceDeps["watchOf"];
  unsentReadLimitMs?: number;
}) {
  const store = options.store ?? memoryStore();
  const records = options.records ?? new Map([["b1", read("review", 1)]]);
  // versions before the latest, as a record's history keeps them
  const history = new Map<string, Map<number, VersionedLifecycleRead>>();
  const put = (id: string, ...reads: VersionedLifecycleRead[]) => {
    for (const r of reads) {
      if (r.kind !== "read") continue;
      const versions = history.get(id) ?? new Map();
      versions.set(r.version, r);
      history.set(id, versions);
      records.set(id, r);
    }
  };
  const state = {
    now: options.now ?? AT_0859,
    fired: [] as TriggerFiring[],
    audits: [] as LifecycleTriggerAuditEvent[],
    lost: [] as LifecycleSignalLostEvent[],
    interval: () => {},
    denied: 0,
    released: [] as string[],
    watchedCalls: [] as boolean[],
    lookups: [] as string[],
    reads: 0,
    versionReads: 0,
    claims: 0,
  };
  const service = new LifecycleTriggerService({
    leads: () =>
      typeof options.leads === "function"
        ? options.leads()
        : options.leads ?? true,
    now: () => state.now,
    watched: (includeSources) => {
      state.watchedCalls.push(includeSources);
      return Promise.resolve(options.watches ?? [watch(B1)]);
    },
    watchOf: (type, id) => {
      state.lookups.push(id);
      return options.watchOf
        ? options.watchOf(type, id)
        : Promise.resolve(options.watches?.find((w) => w.behavior.id === id));
    },
    declarations: () =>
      triggerDeclarations(
        (options.watches ?? [watch(B1)]).map((w) => [
          w.behavior.type,
          w.lifecycle.triggers ?? [],
        ]),
      ),
    readRecord: (behavior) => {
      state.reads++;
      if (options.readRecord) return options.readRecord(behavior);
      return Promise.resolve(records.get(behavior.id) ?? { kind: "absent" });
    },
    readVersions: (behavior) => {
      const versions = new Set(history.get(behavior.id)?.keys() ?? []);
      const latest = records.get(behavior.id);
      if (latest?.kind === "read") versions.add(latest.version);
      return Promise.resolve([...versions].sort((a, b) => a - b));
    },
    readVersion: (behavior, version) => {
      state.versionReads++;
      const latest = records.get(behavior.id);
      if (latest?.kind === "read" && latest.version === version) {
        return Promise.resolve(latest);
      }
      return Promise.resolve(
        history.get(behavior.id)?.get(version) ?? { kind: "absent" },
      );
    },
    claim: (key) => {
      state.claims++;
      return options.claim
        ? options.claim(key)
        : claimTimerFire(store, key, "serve-1");
    },
    release: (key) => {
      if (options.release) return options.release(key);
      state.released.push(key);
      store.records.delete(key);
      return Promise.resolve();
    },
    isClaimed: options.isClaimed ??
      ((key) => Promise.resolve(store.records.has(key))),
    onSignalLost: (event) => {
      state.lost.push(event);
    },
    authorize: options.authorize ??
      (() => Promise.resolve(options.authorization ?? ALLOWED)),
    onDenied: () => {
      state.denied++;
    },
    fire: (firing) => {
      state.fired.push(firing);
      return options.fire
        ? options.fire(firing)
        : Promise.resolve({ kind: "ran", runId: `run-${state.fired.length}` });
    },
    audit: (event) => {
      state.audits.push(event);
    },
    reap: () => Promise.resolve(0),
    ...(options.resolveTargets
      ? { resolveTargets: options.resolveTargets }
      : {}),
    every: (fn) => {
      state.interval = fn;
      return () => {};
    },
    ...(options.lookbackMs !== undefined
      ? { lookbackMs: options.lookbackMs }
      : {}),
    ...(options.unsentReadLimitMs !== undefined
      ? { unsentReadLimitMs: options.unsentReadLimitMs }
      : {}),
    ...(options.countRepeat ? { countRepeat: options.countRepeat } : {}),
  });
  return { service, state, store, records, put };
}

const skips = (audits: LifecycleTriggerAuditEvent[]) =>
  audits.flatMap((a) => a.kind === "trigger_skipped" ? [a.reason] : []);

Deno.test("LifecycleTriggerService: names the types it watches only once it has looked", async () => {
  const { service } = harness({});
  assertEquals(service.watchedTypes, null);
  await service.atLead();
  assertEquals([...service.watchedTypes ?? []], ["@test/change"]);
});

Deno.test("LifecycleTriggerService: a schedule slot that comes due while leading fires once, for a behavior in an allowed state", async () => {
  const { service, state, records } = harness({});
  records.set("b2", read("draft", 1));
  await service.atLead();
  assertEquals(state.fired, []);
  state.now = AT_0900;
  await service.tick();
  await service.tick();
  assertEquals(
    state.fired.map((f) => [f.behavior.id, f.trigger.run, f.event]),
    [
      ["b1", "remind", SLOT.toISOString()],
    ],
  );
  assertEquals(state.fired[0].anchor, { state: "review", version: 1 });
  assertEquals(state.audits.map((a) => a.kind), ["trigger_fired"]);
});

Deno.test("LifecycleTriggerService: a slot that passed before this serve led is not fired", async () => {
  const { service, state } = harness({ now: AT_0900 });
  await service.atLead();
  await service.tick();
  assertEquals(state.fired, []);
});

Deno.test("LifecycleTriggerService: it runs only on a written claim; lost, unsupported and a failed claim do not run", async () => {
  for (
    const [claim, reason] of [
      [() => Promise.resolve("lost" as const), "claimed"],
      [() => Promise.resolve("unsupported" as const), "claim_failed"],
      [() => Promise.reject(new Error("store down")), "claim_failed"],
    ] as const
  ) {
    const { service, state } = harness({ claim });
    await service.atLead();
    state.now = AT_0900;
    await service.tick();
    assertEquals(state.fired, [], reason);
    assertEquals(skips(state.audits), [reason]);
  }
});

Deno.test("LifecycleTriggerService: a firing a second serve already claimed is not run again", async () => {
  const { service, state, store } = harness({});
  await service.atLead();
  state.now = AT_0900;
  await service.tick();
  const [key] = [...store.records.keys()];
  const second = harness({ claim: (k) => claimTimerFire(store, k, "serve-2") });
  await second.service.atLead();
  second.state.now = AT_0900;
  await second.service.tick();
  assertEquals(state.fired.length, 1);
  assertEquals(second.state.fired, []);
  assertEquals(skips(second.state.audits), ["claimed"]);
  assertEquals(store.records.has(key), true);
});

Deno.test("LifecycleTriggerService: a run that never started releases its claim and is tried again next tick", async () => {
  let calls = 0;
  const { service, state } = harness({
    fire: () =>
      Promise.resolve(
        ++calls === 1
          ? { kind: "retry", error: "lock busy" }
          : { kind: "ran", runId: "r" },
      ),
  });
  await service.atLead();
  state.now = AT_0900;
  await service.tick();
  assertEquals(state.released.length, 1);
  await service.tick();
  assertEquals(state.fired.length, 2);
  assertEquals(state.audits.map((a) => a.kind), ["trigger_fired"]);
});

Deno.test("LifecycleTriggerService: a denied firing takes no claim and is audited once", async () => {
  const { service, state } = harness({
    authorization: { ...ALLOWED, allowed: false },
  });
  await service.atLead();
  state.now = AT_0900;
  await service.tick();
  assertEquals([state.fired.length, state.claims, state.denied], [0, 0, 1]);
});

Deno.test("LifecycleTriggerService: reaching a same-type trigger's state after the lead fires it, anchored on that record", async () => {
  const { service, state, records } = harness({});
  await service.atLead();
  records.set("b1", read("approved", 2));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.map((f) => [f.trigger.run, f.event, f.anchor]), [
    ["remind", "v2", { state: "approved", version: 2 }],
  ]);
});

Deno.test("LifecycleTriggerService: a state reached before the lookback when this serve led does not fire", async () => {
  const { service, state } = harness({
    records: new Map([[
      "b1",
      read("approved", 5, undefined, new Date(AT_0859.getTime() - 16 * MIN)),
    ]]),
  });
  await service.atLead();
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired, []);
});

Deno.test("LifecycleTriggerService: not leading, it reads and claims nothing", async () => {
  const { service, state } = harness({ leads: false });
  await service.atLead();
  state.now = AT_0900;
  await service.tick();
  assertEquals([state.watchedCalls.length, state.reads, state.claims], [
    0,
    0,
    0,
  ]);
});

Deno.test("LifecycleTriggerService: without a target resolver, other-type triggers are not watched", async () => {
  const records = new Map([["b1", read("review", 1)], ["s1", read("open", 1)]]);
  const { service, state } = harness({
    watches: [watch(B1, ON_RELEASE)],
    records,
  });
  await service.atLead();
  records.set("s1", read("shipped", 2));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.watchedCalls.every((c) => c === false), true);
  assertEquals(state.fired, []);
});

Deno.test("LifecycleTriggerService: another type's transition fires on the resolved targets in an allowed state, and audits missing names", async () => {
  const records = new Map([["b1", read("review", 1)], ["s1", read("open", 1)]]);
  const asked: string[] = [];
  const { service, state } = harness({
    watches: [watch(B1, ON_RELEASE), watch(S1, RELEASE_LIFECYCLE)],
    records,
    resolveTargets: ({ source, targetType }) => {
      asked.push(`${source.name}@${source.version}->${targetType}`);
      return Promise.resolve({
        kind: "targets",
        targets: [{ id: "b1", name: "change-1" }],
        missing: ["ghost"],
      });
    },
  });
  await service.atLead();
  records.set("s1", read("shipped", 2));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(asked, ["rel-1@2->@test/change"]);
  assertEquals(
    state.fired.map((f) => [f.behavior.id, f.trigger.run, f.event]),
    [
      ["b1", "approve", "s1.v2"],
    ],
  );
  assertEquals(skips(state.audits), ["target_missing"]);
  assertEquals(state.watchedCalls.every((c) => c === true), true);
});

Deno.test("LifecycleTriggerService: a refused target resolution is audited with its reason and fires nothing", async () => {
  const records = new Map([["b1", read("review", 1)], ["s1", read("open", 1)]]);
  const { service, state } = harness({
    watches: [watch(B1, ON_RELEASE), watch(S1, RELEASE_LIFECYCLE)],
    records,
    resolveTargets: () =>
      Promise.resolve({
        kind: "refused",
        reason: "target_failed",
        message: "no",
      }),
  });
  await service.atLead();
  records.set("s1", read("shipped", 2));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired, []);
  assertEquals(skips(state.audits), ["target_failed"]);
});

Deno.test("LifecycleTriggerService: a behavior created after the lead and moved into a trigger's state fires, and one first seen with an older record does not", async () => {
  const B2: TimerBehavior = {
    id: "b2",
    name: "change-2",
    type: "@test/change",
  };
  const B3: TimerBehavior = {
    id: "b3",
    name: "change-3",
    type: "@test/change",
  };
  const watches = [watch(B1)];
  const records = new Map([["b1", read("review", 1)]]);
  const { service, state } = harness({ watches, records });
  await service.atLead();
  watches.push(watch(B2), watch(B3));
  records.set("b2", read("approved", 1, undefined, AT_0900));
  records.set("b3", read("approved", 4, undefined, new Date(0)));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.map((f) => [f.behavior.id, f.event]), [
    ["b2", "v1"],
  ]);
});

Deno.test("LifecycleTriggerService: another type's transition skips a resolved target outside the trigger's states and anchors one inside", async () => {
  const B2: TimerBehavior = {
    id: "b2",
    name: "change-2",
    type: "@test/change",
  };
  const records = new Map([
    ["b1", read("review", 3)],
    ["b2", read("draft", 1)],
    ["s1", read("open", 1)],
  ]);
  const { service, state } = harness({
    watches: [
      watch(B1, ON_RELEASE),
      watch(B2, ON_RELEASE),
      watch(S1, RELEASE_LIFECYCLE),
    ],
    records,
    resolveTargets: () =>
      Promise.resolve({
        kind: "targets",
        targets: [{ id: "b1", name: "change-1" }, {
          id: "b2",
          name: "change-2",
        }],
        missing: [],
      }),
  });
  await service.atLead();
  records.set("s1", read("shipped", 2, undefined, AT_0900));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.map((f) => [f.behavior.id, f.anchor]), [
    ["b1", { state: "review", version: 3 }],
  ]);
});

const before = (minutes: number) => new Date(AT_0859.getTime() - minutes * MIN);

const versionsSkipped = (audits: LifecycleTriggerAuditEvent[]) =>
  audits.flatMap((a) =>
    a.kind === "versions_skipped" ? [[a.from, a.to, a.count]] : []
  );

Deno.test("LifecycleTriggerService: a change made inside the lookback before the lead, or after it before the first rebuild, fires once", async () => {
  const B2: TimerBehavior = {
    id: "b2",
    name: "change-2",
    type: "@test/change",
  };
  const { service, state } = harness({
    watches: [watch(B1), watch(B2)],
    records: new Map([
      ["b1", read("approved", 2, undefined, AT_0859)],
      ["b2", read("approved", 3, undefined, before(14))],
    ]),
  });
  await service.atLead();
  for (let i = 0; i < 10; i++) await service.tick();
  await service.atLead();
  assertEquals(state.fired.map((f) => [f.behavior.id, f.event, f.anchor]), [
    ["b1", "v2", { state: "approved", version: 2 }],
    ["b2", "v3", { state: "approved", version: 3 }],
  ]);
  assertEquals(skips(state.audits), ["claimed", "claimed"]);
});

Deno.test("LifecycleTriggerService: a lead held only after atLead ran still looks back no further than the lookback", async () => {
  let held = false;
  const { sent, fire } = fakeSender(Array(5).fill({ outcome: "accepted" }));
  const { service, put } = harness({
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    leads: () => held,
    fire,
  });
  put(
    "b1",
    read("review", 1, undefined, before(300)),
    read("draft", 2, undefined, before(200)),
    read("review", 3, undefined, before(22)),
    read("draft", 4, undefined, before(12)),
    read("review", 5, undefined, before(10)),
  );
  await service.atLead();
  await service.tick();
  assertEquals(sent.length, 0);
  held = true;
  for (let i = 0; i < 20; i++) await service.tick();
  assertEquals(sent.map((s) => s.idempotencyKey.split(":").at(-1)), ["v5"]);
});

Deno.test("LifecycleTriggerService: a signal whose payload was edited is not sent again for an event already claimed", async () => {
  const store = memoryStore();
  const { sent, fire } = fakeSender(
    Array(5).fill({ outcome: "started", recorded: false }),
  );
  for (const note of ["one", "two"]) {
    const { service } = harness({
      watches: [watch(
        B1,
        signalling({
          on: ON_REVIEW_SIGNAL.on,
          signal: { ...ON_REVIEW_SIGNAL.signal!, payload: { note } },
        }),
      )],
      store,
      fire,
    });
    await service.atLead();
  }
  assertEquals(sent.length, 1);
});

Deno.test("LifecycleTriggerService: the lookback cannot reach the fire claim TTL", () => {
  assertThrows(() => harness({ lookbackMs: FIRE_CLAIM_TTL_MS }));
  harness({ lookbackMs: FIRE_CLAIM_TTL_MS - 1 });
});

Deno.test("LifecycleTriggerService: a second serve taking the lead does not fire a version the first fired", async () => {
  const records = () => new Map([["b1", read("approved", 2)]]);
  const first = harness({ records: records() });
  await first.service.atLead();
  const second = harness({ records: records(), store: first.store });
  await second.service.atLead();
  assertEquals(first.state.fired.map((f) => f.event), ["v2"]);
  assertEquals(second.state.fired, []);
  assertEquals(skips(second.state.audits), ["claimed"]);
});

function releaseHarness() {
  const records = new Map([
    ["b1", read("review", 1, undefined, before(30))],
    ["s1", read("open", 5, undefined, before(30))],
  ]);
  return harness({
    watches: [watch(B1, ON_RELEASE), watch(S1, RELEASE_LIFECYCLE)],
    records,
    resolveTargets: () =>
      Promise.resolve({
        kind: "targets",
        targets: [{ id: "b1", name: "change-1" }],
        missing: [],
      }),
  });
}

Deno.test("LifecycleTriggerService: a record that skips versions between looks fires another type's trigger for each, oldest first", async () => {
  const { service, state, put } = releaseHarness();
  await service.atLead();
  put("s1", read("shipped", 6, undefined, AT_0900));
  put("s1", read("shipped", 7, undefined, AT_0900));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.map((f) => [f.behavior.id, f.event]), [
    ["b1", "s1.v6"],
    ["b1", "s1.v7"],
  ]);
  assertEquals(versionsSkipped(state.audits), []);
});

Deno.test("LifecycleTriggerService: past 50 new versions, the newest 50 fire and the rest are audited as skipped", async () => {
  const { service, state, put } = releaseHarness();
  await service.atLead();
  for (let v = 6; v <= 65; v++) {
    put("s1", read("shipped", v, undefined, AT_0900));
  }
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.length, 50);
  assertEquals(state.fired[0].event, "s1.v16");
  assertEquals(state.fired[49].event, "s1.v65");
  assertEquals(versionsSkipped(state.audits), [[6, 15, 10]]);
});

Deno.test("LifecycleTriggerService: the first look fires the newest 50 versions inside the lookback, audits the rest and reads no further back", async () => {
  const { service, state, put } = releaseHarness();
  for (let v = 1; v <= 40; v++) {
    put("s1", read("open", v, undefined, before(60)));
  }
  for (let v = 41; v <= 100; v++) {
    put("s1", read("shipped", v, undefined, before(10)));
  }
  await service.atLead();
  assertEquals(state.fired.length, 50);
  assertEquals(state.fired[0].event, "s1.v51");
  assertEquals(versionsSkipped(state.audits), [[41, 50, 10]]);
  assertEquals(state.versionReads <= 50 + 8, true);
});

Deno.test("LifecycleTriggerService: a same-type trigger for a version the behavior moved past is skipped as stale, and fires for the latest", async () => {
  const { service, state, put } = harness({
    records: new Map([["b1", read("review", 5, undefined, before(30))]]),
  });
  await service.atLead();
  put("b1", read("approved", 6, undefined, AT_0900));
  put("b1", read("approved", 7, undefined, AT_0900));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(
    state.audits.flatMap((a) =>
      a.kind === "trigger_skipped" ? [[a.event, a.reason]] : []
    ),
    [["v6", "stale"]],
  );
  assertEquals(state.fired.map((f) => [f.event, f.anchor]), [
    ["v7", { state: "approved", version: 7 }],
  ]);
  assertEquals(state.claims, 1);
});

Deno.test("LifecycleTriggerService: a transition recorded on this serve is observed on the next tick, and its mark outlasts a tick that reads the old version", async () => {
  const { service, state, records } = harness({
    records: new Map([["b1", read("review", 1, undefined, before(30))]]),
  });
  await service.atLead();
  service.noteTransition(noted(B1));
  await service.tick();
  assertEquals(state.fired, []);
  records.set("b1", read("approved", 2, undefined, AT_0900));
  await service.tick();
  assertEquals(state.fired.map((f) => f.event), ["v2"]);
  const reads = state.reads;
  await service.tick();
  assertEquals(state.reads, reads);
});

const B2: TimerBehavior = { id: "b2", name: "change-2", type: "@test/change" };
const S2: TimerBehavior = { id: "s2", name: "rel-2", type: "@test/release" };
const targeting = (...targets: TimerBehavior[]): ResolveTriggerTargets => () =>
  Promise.resolve({ kind: "targets", targets, missing: [] });

Deno.test("LifecycleTriggerService: a behavior created since the last rebuild fires its trigger on the next tick, once", async () => {
  const watches = [watch(B1)];
  const { service, state, put } = harness({ watches });
  await service.atLead();
  watches.push(watch(B2));
  service.noteTransition(noted(B2));
  await service.tick();
  assertEquals(state.fired, []);
  put("b2", read("approved", 1, undefined, AT_0900));
  await service.tick();
  assertEquals(state.fired.map((f) => [f.behavior.id, f.event]), [
    ["b2", "v1"],
  ]);
  assertEquals(state.watchedCalls.length, 1);
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.length, 1);
  assertEquals(state.lookups, ["b2"]);
});

Deno.test("LifecycleTriggerService: a source created since the last rebuild fires a target created since it on the next tick, and so does a source seen before", async () => {
  for (const source of [S1, S2]) {
    const watches = [watch(B1, ON_RELEASE), watch(S1, RELEASE_LIFECYCLE)];
    const { service, state, put } = harness({
      watches,
      resolveTargets: targeting(B2),
    });
    put("s1", read("open", 1));
    await service.atLead();
    watches.push(watch(B2, ON_RELEASE), watch(S2, RELEASE_LIFECYCLE));
    put("b2", read("review", 1));
    put(source.id, read("shipped", 2, undefined, AT_0900));
    service.noteTransition(noted(source));
    await service.tick();
    assertEquals(state.fired.map((f) => [f.behavior.id, f.event]), [
      ["b2", `${source.id}.v2`],
    ]);
    assertEquals(state.watchedCalls.length, 1);
  }
});

Deno.test("LifecycleTriggerService: a target found since the last rebuild that does not carry the trigger is not fired", async () => {
  const watches = [watch(B1, ON_RELEASE), watch(S1, RELEASE_LIFECYCLE)];
  const { service, state, put } = harness({
    watches,
    resolveTargets: targeting(B2),
  });
  await service.atLead();
  watches.push(watch(B2));
  put("b2", read("review", 1));
  put("s1", read("shipped", 1));
  service.noteTransition(noted(S1));
  await service.tick();
  assertEquals([state.fired, state.lookups], [[], ["b2"]]);
});

Deno.test("LifecycleTriggerService: a mark for a type no trigger concerns is dropped without a lookup, a listing or a record read", async () => {
  const other = { type: "@test/other", modelId: "o1" };
  const release = harness({ watches: [watch(B1, ON_RELEASE)] });
  for (
    const [h, mark] of [
      [harness({}), other],
      // no resolver, so another type's transition fires nothing
      [release, noted(S1)],
    ] as const
  ) {
    await h.service.atLead();
    const reads = h.state.reads;
    h.service.noteTransition(mark);
    await h.service.tick();
    assertEquals(h.state.lookups, []);
    assertEquals(h.state.reads, reads);
    assertEquals(h.state.watchedCalls.length, 1);
  }
});

Deno.test("LifecycleTriggerService: a marked behavior that is not found, or whose lookup fails, is looked up each tick until the rebuild", async () => {
  for (const fails of [true, false]) {
    const { service, state } = harness({
      watchOf: () =>
        fails ? Promise.reject(new Error("down")) : Promise.resolve(undefined),
    });
    await service.atLead();
    service.noteTransition(noted(B2));
    // the tick that rebuilds clears the mark
    while (state.watchedCalls.length < 2) await service.tick();
    const lookups = state.lookups.length;
    assert(lookups > 1);
    await service.tick();
    assertEquals(state.lookups.length, lookups);
    assertEquals(state.fired, []);
  }
});

Deno.test("LifecycleTriggerService: a target whose lookup fails is audited as target_failed", async () => {
  const { service, state, put } = harness({
    watches: [watch(B1, ON_RELEASE), watch(S1, RELEASE_LIFECYCLE)],
    resolveTargets: targeting(B2, B1),
    watchOf: () => Promise.reject(new Error("down")),
  });
  await service.atLead();
  put("s1", read("shipped", 1));
  service.noteTransition(noted(S1));
  await service.tick();
  assertEquals(skips(state.audits), ["target_failed"]);
  assertEquals(state.fired.map((f) => f.behavior.id), ["b1"]);
});

Deno.test("LifecycleTriggerService: the last look at stop resolves no other type's trigger and looks up no unseen behavior", async () => {
  const resolved: string[] = [];
  const { service, state, put } = harness({
    watches: [
      watch(B1, ON_RELEASE),
      watch(S1, {
        ...RELEASE_LIFECYCLE,
        triggers: signalling(ON_REVIEW_SIGNAL).triggers,
      }),
    ],
    resolveTargets: ({ source }) => {
      resolved.push(source.name);
      return Promise.resolve({ kind: "targets", targets: [B1], missing: [] });
    },
  });
  await service.atLead();
  put("s1", read("shipped", 1));
  service.noteTransition(noted(S1));
  service.noteTransition(noted(B2));
  await service.stop();
  assertEquals([resolved, state.lookups, state.fired], [[], [], []]);
});

// the chain counter over the harness's store, as serve wires it
function chainCounter(
  store: ReturnType<typeof memoryStore>,
): LifecycleTriggerServiceDeps["countRepeat"] {
  return (firing) =>
    countChainDepth(
      store,
      triggerChainKey(
        firing.chainId,
        firing.behavior.id,
        triggerId(firing.trigger),
      ),
      firing.depth,
    );
}

Deno.test("LifecycleTriggerService: a firing takes its chain from the record that fired, one deeper, and a record without one starts a chain", async () => {
  const B2: TimerBehavior = {
    id: "b2",
    name: "change-2",
    type: "@test/change",
  };
  const { service, state } = harness({
    watches: [watch(B1), watch(B2)],
    records: new Map([
      ["b1", read("approved", 3, "g", AT_0859, { id: "chain-a", depth: 4 })],
      // an older binary's record carries no chain
      ["b2", read("approved", 7, "g", AT_0859)],
    ]),
  });
  await service.atLead();
  assertEquals(
    state.fired.map((f) => [f.behavior.id, f.chainId, f.depth]),
    [["b1", "chain-a", 5], ["b2", "b2:v7", 1]],
  );
});

Deno.test("LifecycleTriggerService: a new leader continues a chain's depth from the record", async () => {
  const records = new Map([[
    "b1",
    read("review", 5, "g", AT_0859, { id: "chain-a", depth: 99 }),
  ]]);
  let version = 6;
  const { service, state } = harness({
    watches: [watch(B1, LOOP)],
    records,
    fire: (f) => {
      // a loop the limits fail to stop ends here, so the test fails, not hangs
      if (state.fired.length > LOOP_CAP) {
        return Promise.resolve({ kind: "ran", runId: "r" });
      }
      records.set(
        "b1",
        read("review", version++, "g", AT_0859, {
          id: f.chainId,
          depth: f.depth,
        }),
      );
      return Promise.resolve({ kind: "ran", runId: "r" });
    },
  });
  await service.atLead();
  assertEquals(state.fired.map((f) => [f.chainId, f.depth]), [
    ["chain-a", 100],
  ]);
  assertEquals(skips(state.audits), ["trigger_chain_too_deep"]);
});

Deno.test("LifecycleTriggerService: a loop stops at its 11th distinct depth as trigger_chain_repeated", async () => {
  const store = memoryStore();
  const records = new Map([["b1", read("draft", 1, undefined, before(30))]]);
  let version = 2;
  const { service, state } = harness({
    watches: [watch(B1, LOOP)],
    records,
    store,
    countRepeat: chainCounter(store),
    fire: (f) => {
      // a loop the limits fail to stop ends here, so the test fails, not hangs
      if (state.fired.length > LOOP_CAP) {
        return Promise.resolve({ kind: "ran", runId: "r" });
      }
      records.set(
        "b1",
        read("review", version++, "g", AT_0900, {
          id: f.chainId,
          depth: f.depth,
        }),
      );
      return Promise.resolve({ kind: "ran", runId: "r" });
    },
  });
  await service.atLead();
  records.set("b1", read("review", version++, undefined, AT_0900));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.map((f) => f.depth), depthsTo(10));
  assertEquals(skips(state.audits), ["trigger_chain_repeated"]);
});

/** a chain of this many firings, each of a different trigger, from s1 on */
async function runSteps(firings: number) {
  const states = Array.from({ length: firings + 2 }, (_, i) => `s${i}`);
  const steps = LifecycleDefinitionSchema.parse({
    states,
    initial: "s0",
    transitions: Object.fromEntries(
      states.slice(1).map((to, i) => [`to${i + 1}`, { from: [`s${i}`], to }]),
    ),
    triggers: states.slice(1, -1).map((on, i) => ({
      on: { transition: { to: on } },
      run: `to${i + 2}`,
    })),
  });
  const store = memoryStore();
  const records = new Map([["b1", read("s0", 1, undefined, before(30))]]);
  let version = 2;
  const { service, state } = harness({
    watches: [watch(B1, steps)],
    records,
    store,
    countRepeat: chainCounter(store),
    fire: (f) => {
      const to = Number(f.trigger.run!.slice(2));
      records.set(
        "b1",
        read(`s${to}`, version++, "g", AT_0900, {
          id: f.chainId,
          depth: f.depth,
        }),
      );
      return Promise.resolve({ kind: "ran", runId: "r" });
    },
  });
  await service.atLead();
  records.set("b1", read("s1", version++, undefined, AT_0900));
  for (let i = 0; i < 10; i++) await service.tick();
  return state;
}

Deno.test("LifecycleTriggerService: a chain of 15 firings of different triggers runs to the end", async () => {
  const state = await runSteps(15);
  assertEquals(state.fired.map((f) => f.depth), depthsTo(15));
  assertEquals(skips(state.audits), []);
});

Deno.test("LifecycleTriggerService: a chain of different triggers fires to depth 100 and is refused past it as trigger_chain_too_deep", async () => {
  const atLimit = await runSteps(100);
  assertEquals(atLimit.fired.map((f) => f.depth), depthsTo(100));
  assertEquals(skips(atLimit.audits), []);

  const past = await runSteps(102);
  assertEquals(past.fired.map((f) => f.depth), depthsTo(100));
  assertEquals(skips(past.audits), ["trigger_chain_too_deep"]);
});

Deno.test("LifecycleTriggerService: fan-in of 12 firings of one trigger on one behavior at one depth all fire", async () => {
  const sources = Array.from({ length: 12 }, (_, i): TimerBehavior => ({
    id: `s${i}`,
    name: `rel-${i}`,
    type: "@test/release",
  }));
  const records = new Map<string, VersionedLifecycleRead>([
    ["b1", read("review", 1, undefined, before(30))],
  ]);
  for (const s of sources) {
    records.set(s.id, read("open", 1, undefined, before(30)));
  }
  const store = memoryStore();
  const { service, state } = harness({
    watches: [
      watch(B1, ON_RELEASE),
      ...sources.map((s) => watch(s, RELEASE_LIFECYCLE)),
    ],
    records,
    store,
    countRepeat: chainCounter(store),
    resolveTargets: () =>
      Promise.resolve({
        kind: "targets",
        targets: [{ id: "b1", name: "change-1" }],
        missing: [],
      }),
  });
  await service.atLead();
  for (const s of sources) {
    records.set(
      s.id,
      read("shipped", 2, "g", AT_0900, { id: "chain-a", depth: 2 }),
    );
  }
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.length, 12);
  assertEquals(
    new Set(state.fired.map((f) => `${f.chainId}@${f.depth}`)),
    new Set(["chain-a@3"]),
  );
  assertEquals(skips(state.audits), []);
});

Deno.test("LifecycleTriggerService: a chain counter that fails fires anyway, and one that says repeated keeps the claim and runs nothing", async () => {
  const failing = harness({
    records: new Map([["b1", read("approved", 2)]]),
    countRepeat: () => Promise.reject(new Error("store down")),
  });
  await failing.service.atLead();
  assertEquals(failing.state.fired.map((f) => f.event), ["v2"]);

  const repeated = harness({
    records: new Map([["b1", read("approved", 2)]]),
    countRepeat: () => Promise.resolve("repeated"),
  });
  await repeated.service.atLead();
  assertEquals(repeated.state.fired, []);
  assertEquals(skips(repeated.state.audits), ["trigger_chain_repeated"]);
  assertEquals(repeated.state.released, []);
  assertEquals(repeated.store.records.size, 1);
});

function signalling(trigger: LifecycleTrigger): LifecycleDefinition {
  return { ...LIFECYCLE, triggers: [trigger] };
}

const ON_REVIEW_SIGNAL: LifecycleTrigger = {
  on: { transition: { to: "review" } },
  signal: {
    workflow: "deploy",
    key: "change-ready",
    scope: "${{ self.name }}",
    payload: {
      since: "${{ lifecycle.since }}",
      state: "${{ lifecycle.state }}",
    },
  },
};

/** answers each send with the next of outcomes, then accepted */
function fakeSender(outcomes: Array<SignalSendOutcome | Error> = []) {
  const sent: SignalSendRequest[] = [];
  const sender: SignalSender = {
    send(request) {
      sent.push(request);
      const next = outcomes.shift() ?? { outcome: "accepted" as const };
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve(next);
    },
  };
  const fire = (firing: TriggerFiring) =>
    fireTrigger(firing, new AbortController().signal, {
      run: () => Promise.resolve({ kind: "ran", runId: "r" }),
      currentDefinition: () =>
        Promise.resolve(Definition.create({ name: "change-1", type: B1.type })),
      behaviorType: () => Promise.resolve({}),
      sender,
    });
  return { sent, fire };
}

const signalled = (audits: LifecycleTriggerAuditEvent[]) =>
  audits.flatMap((a) => a.kind === "trigger_signalled" ? [a] : []);

Deno.test("LifecycleTriggerService: a signal trigger fires for each skipped version, oldest first, none stale, each payload reading the version that fired", async () => {
  const { sent, fire } = fakeSender();
  const { service, state, put } = harness({
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    records: new Map([["b1", read("review", 5, undefined, before(30))]]),
    fire,
  });
  await service.atLead();
  assertEquals(sent, []);
  const [at6, at7] = [new Date(AT_0900.getTime() + 1), AT_0900];
  put("b1", read("review", 6, undefined, at6, { id: "c", depth: 3 }));
  put("b1", read("review", 7, undefined, at7));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.map((f) => [f.event, f.anchor]), [
    ["v6", undefined],
    ["v7", undefined],
  ]);
  assertEquals(
    sent.map((s) => [s.payload, s.scope, s.chain]),
    [
      [{ since: at6.toISOString(), state: "review" }, "change-1", {
        id: "c",
        depth: 4,
      }],
      [{ since: at7.toISOString(), state: "review" }, "change-1", {
        id: "b1:v7",
        depth: 1,
      }],
    ],
  );
  assertEquals(
    signalled(state.audits).map((a) => [a.event, a.scope, a.result.outcome]),
    [["v6", "change-1", "accepted"], ["v7", "change-1", "accepted"]],
  );
  assertEquals(skips(state.audits), []);
});

Deno.test("LifecycleTriggerService: a signal its delivery refuses for permission is audited, keeps its claim and is not sent again, by this serve or a new leader", async () => {
  const refusal: SignalSendOutcome = {
    outcome: "refused",
    code: "forbidden",
    message: "no signal grant",
  };
  const store = memoryStore();
  const { sent, fire } = fakeSender([refusal]);
  const options = {
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    records: new Map([["b1", read("review", 1)]]),
    store,
    fire,
    // a denied run would be refused here, before the claim
    authorize: (firing: TriggerFiring) =>
      authorizeTriggerFiring(
        firing,
        () => Promise.resolve({ ...ALLOWED, allowed: false }),
      ),
  };
  const first = harness(options);
  await first.service.atLead();
  for (let i = 0; i < 10; i++) await first.service.tick();
  assertEquals(sent.length, 1);
  assertEquals(first.state.denied, 0);
  assertEquals(first.state.released, []);
  assertEquals(signalled(first.state.audits).map((a) => a.result), [refusal]);
  const second = harness(options);
  await second.service.atLead();
  assertEquals(sent.length, 1);
  assertEquals(skips(second.state.audits), ["claimed"]);
});

Deno.test("LifecycleTriggerService: a send that throws releases its claim and is sent again under the same idempotency key", async () => {
  const { sent, fire } = fakeSender([
    new Error("connection lost"),
    { outcome: "duplicate" },
  ]);
  const { service, state } = harness({
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    records: new Map([["b1", read("review", 1)]]),
    fire,
  });
  await service.atLead();
  assertEquals(state.released.length, 1);
  await service.tick();
  assertEquals(sent.length, 1);
  state.now = new Date(state.now.getTime() + SIGNAL_RETRY_DELAYS_MS[0]);
  await service.tick();
  await service.tick();
  assertEquals(sent.length, 2);
  assertEquals(sent[0].idempotencyKey, sent[1].idempotencyKey);
  assertEquals(
    signalled(state.audits).map((a) => a.result.outcome),
    ["duplicate"],
  );
});

Deno.test("LifecycleTriggerService: a signal first tried late is given up on at the lookback's end, as a new leader would", async () => {
  const { sent, fire } = fakeSender(Array(20).fill(BUSY));
  const { service, state, store } = harness({
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    records: new Map([["b1", read("review", 1)]]),
    now: new Date(AT_0859.getTime() + LIFECYCLE_TRIGGER_LOOKBACK_MS - MIN),
    fire,
  });
  await service.atLead();
  for (const later of [MIN / 2, MIN / 2]) {
    assertEquals(signalled(state.audits), []);
    state.now = new Date(state.now.getTime() + later);
    await service.tick();
  }
  assertEquals(sent.length, 3);
  assertEquals(signalled(state.audits).map((a) => a.result), [BUSY]);
  assertEquals(store.records.size, 1);
});

type Harness = ReturnType<typeof harness>;
type Lead = { held: boolean };

Deno.test("LifecycleTriggerService: a signal that is lost is warned of in serve's log, and one that is delivered or already claimed is not", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [{
      category: [],
      sinks: ["capture"],
      lowestLevel: "warning",
    }],
    reset: true,
  });
  try {
    const lines = async (options: Parameters<typeof harness>[0]) => {
      records.length = 0;
      const { service } = harness({
        watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
        ...options,
      });
      await service.atLead();
      return records.map((r) => r.message.join(""));
    };
    const denied = fakeSender([{
      outcome: "refused",
      code: "forbidden",
      message: "allow it the signal action on workflow:deploy",
    }]);
    const [line, ...rest] = await lines({ fire: denied.fire });
    assertEquals(rest, []);
    for (const part of ["change-1", "deploy", "forbidden", "allow it"]) {
      assertStringIncludes(line, part);
    }
    assertEquals(
      (await lines({ countRepeat: () => Promise.resolve("repeated") })).length,
      1,
    );
    assertEquals(
      (await lines({ claim: () => Promise.resolve("unsupported") })).length,
      1,
    );
    assertEquals(await lines({ claim: () => Promise.resolve("lost") }), []);
    assertEquals(
      await lines({ fire: fakeSender([{ outcome: "accepted" }]).fire }),
      [],
    );
    records.length = 0;
    const stopped = harness({
      watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
      fire: fakeSender([BUSY]).fire,
    });
    await stopped.service.atLead();
    assertEquals(records, []);
    await stopped.service.stop();
    const [waiting, ...others] = records.map((r) => r.message.join(""));
    assertEquals(others, []);
    const until = new Date(AT_0859.getTime() + LIFECYCLE_TRIGGER_LOOKBACK_MS);
    for (const part of ["change-1", "busy", until.toISOString()]) {
      assertStringIncludes(waiting, part);
    }
    assertEquals(
      stopped.state.lost.map((l) => [l.code, l.sendableUntil]),
      [["busy", until.toISOString()]],
    );
    records.length = 0;
    await stopMidBatch(ON_REVIEW_SIGNAL);
    const cut = records.map((r) => r.message.join(""));
    assertEquals(cut.filter((l) => l.includes("trying again")), []);
    assertEquals(
      cut.filter((l) => l.includes(until.toISOString())).length,
      FIVE.length,
    );
  } finally {
    await reset();
  }
});

const BUSY: SignalSendOutcome = {
  outcome: "refused",
  code: "busy",
  message: "at the cap",
};

Deno.test("LifecycleTriggerService: a signal refused for a cause that may pass is sent again after each delay, then audited once as refused with its claim kept", async () => {
  const { sent, fire } = fakeSender(Array(20).fill(BUSY));
  const { service, state, store } = harness({
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    records: new Map([["b1", read("review", 1)]]),
    fire,
  });
  await service.atLead();
  for (const [i, delay] of SIGNAL_RETRY_DELAYS_MS.entries()) {
    state.now = new Date(state.now.getTime() + delay - 1);
    await service.tick();
    assertEquals(sent.length, i + 1);
    assertEquals(signalled(state.audits), []);
    assertEquals(store.records.size, 0);
    state.now = new Date(state.now.getTime() + 1);
    await service.tick();
    assertEquals(sent.length, i + 2);
  }
  assertEquals(new Set(sent.map((s) => s.idempotencyKey)).size, 1);
  assertEquals(signalled(state.audits).map((a) => a.result), [BUSY]);
  assertEquals(store.records.size, 1);
  state.now = new Date(state.now.getTime() + 60 * MIN);
  await service.tick();
  assertEquals(sent.length, SIGNAL_RETRY_DELAYS_MS.length + 1);
});

for (
  const [when, end] of [
    ["serve stops", (h: Harness) => h.service.stop()],
    ["the lead is lost", (h: Harness, lead: Lead) => {
      lead.held = false;
      return h.service.tick();
    }],
    ["the lead is taken again", (h: Harness) => h.service.atLead()],
  ] as const
) {
  Deno.test(`LifecycleTriggerService: a scheduled signal still waiting when ${when} is audited as refused, since no leader offers its slot again`, async () => {
    const lead: Lead = { held: true };
    const { sent, fire } = fakeSender([BUSY]);
    const h = harness({
      watches: [
        watch(
          B1,
          signalling({
            on: { schedule: "0 9 * * *" },
            signal: { workflow: "deploy", key: "daily" },
          }),
        ),
      ],
      records: new Map([["b1", read("review", 1)]]),
      now: AT_0900,
      leads: () => lead.held,
      fire,
    });
    await h.service.atLead();
    h.state.now = new Date(h.state.now.getTime() + 24 * 60 * MIN);
    await h.service.tick();
    assertEquals(sent.length, 1);
    assertEquals(signalled(h.state.audits), []);
    await end(h, lead);
    await h.service.stop();
    assertEquals(sent.length, 1);
    assertEquals(signalled(h.state.audits).map((a) => a.result), [BUSY]);
  });
}

const DAILY_SIGNAL: LifecycleTrigger = {
  on: { schedule: "0 9 * * *" },
  signal: { workflow: "deploy", key: "daily" },
};
const FIVE: TimerBehavior[] = [1, 2, 3, 4, 5].map((n) => ({
  id: `b${n}`,
  name: `change-${n}`,
  type: B1.type,
}));

/** five signals due, and serve stops while the first is being sent */
async function stopMidBatch(
  trigger: LifecycleTrigger,
  options: Parameters<typeof harness>[0] = {},
) {
  const sending = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<TriggerFireOutcome>();
  const h = harness({
    watches: FIVE.map((b) => watch(b, signalling(trigger))),
    records: new Map(FIVE.map((b) => [b.id, read("review", 1)])),
    fire: () => {
      sending.resolve();
      return cancelled.promise;
    },
    ...options,
  });
  // stop waits only for queued work, so the ticks come from the lead and the interval
  h.service.queueLead();
  if ("schedule" in trigger.on) {
    await waitFor(() => h.state.reads >= FIVE.length, "the lead's first look");
    h.state.now = AT_0900;
    h.service.start();
    h.state.interval();
  }
  await sending.promise;
  const stopped = h.service.stop();
  cancelled.resolve({ kind: "retry", error: "cancelled" });
  await stopped;
  return h;
}

Deno.test("LifecycleTriggerService: every scheduled signal serve stops before sending is audited as refused and told as lost", async () => {
  const { state, store } = await stopMidBatch(DAILY_SIGNAL);
  assertEquals(state.fired.length, 1);
  assertEquals(
    signalled(state.audits).map((a) => [
      a.behaviorName,
      a.event,
      a.workflow,
      a.key,
      a.result.outcome === "refused" ? a.result.code : a.result.outcome,
    ]).sort(),
    FIVE.map((b) => [b.name, SLOT.toISOString(), "deploy", "daily", "aborted"]),
  );
  assertEquals(
    state.lost.map((l) => [l.behaviorName, l.code, l.sendableUntil]).sort(),
    FIVE.map((b) => [b.name, "aborted", undefined]),
  );
  assertEquals(store.records.size, 0);
});

Deno.test("LifecycleTriggerService: a transition's signals serve stops before sending are told with the time a serve can still send them by, and a new leader sends them", async () => {
  const { state, store, records } = await stopMidBatch(ON_REVIEW_SIGNAL);
  assertEquals(signalled(state.audits), []);
  const until = new Date(AT_0859.getTime() + LIFECYCLE_TRIGGER_LOOKBACK_MS)
    .toISOString();
  assertEquals(
    state.lost.toSorted((a, b) => a.behaviorName.localeCompare(b.behaviorName)),
    FIVE.map((b) => ({
      kind: "lifecycle_signal_lost",
      behaviorName: b.name,
      trigger: "self reaching review -> signal deploy/change-ready",
      event: "v1",
      workflow: "deploy",
      key: "change-ready",
      code: "aborted",
      sendableUntil: until,
    })),
  );
  const { sent, fire } = fakeSender();
  const next = harness({
    watches: FIVE.map((b) => watch(b, signalling(ON_REVIEW_SIGNAL))),
    records,
    store,
    fire,
  });
  await next.service.atLead();
  assertEquals(sent.length, FIVE.length);
});

Deno.test("LifecycleTriggerService: at stop, a signal already claimed is not told as lost, and one whose claim cannot be read is", async () => {
  const claimed = await stopMidBatch(ON_REVIEW_SIGNAL, {
    isClaimed: (key) =>
      key.includes("/b3/")
        ? Promise.reject(new Error("store down"))
        : Promise.resolve(!key.includes("/b4/")),
  });
  assertEquals(
    claimed.state.lost.map((l) => l.behaviorName).sort(),
    ["change-3", "change-4"],
  );
});

Deno.test("LifecycleTriggerService: at stop, a transition's signal past the lookback, or whose claim stays held, is audited as refused", async () => {
  const held = await stopMidBatch(ON_REVIEW_SIGNAL, {
    release: () => Promise.reject(new Error("store down")),
  });
  assertEquals(signalled(held.state.audits).length, 1);
  assertEquals(
    held.state.lost.map((l) => l.sendableUntil !== undefined),
    [false, true, true, true, true],
  );

  const looks = { count: 0 };
  const late = await stopMidBatch(ON_REVIEW_SIGNAL, {
    isClaimed: () => {
      looks.count++;
      return Promise.resolve(false);
    },
    records: new Map(
      FIVE.map((b) => [
        b.id,
        read(
          "review",
          1,
          undefined,
          before(LIFECYCLE_TRIGGER_LOOKBACK_MS / MIN),
        ),
      ]),
    ),
  });
  assertEquals(looks.count, FIVE.length);
  assertEquals(signalled(late.state.audits).length, FIVE.length);
  assert(late.state.lost.every((l) => l.sendableUntil === undefined));
});

for (const here of [true, false]) {
  Deno.test(
    `LifecycleTriggerService: a transition since the last tick, ${
      here ? "recorded by this serve" : "recorded elsewhere"
    }, has its signal told at stop, and a new leader sends it`,
    async () => {
      const h = harness({
        watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
        records: new Map([["b1", read("draft", 1)]]),
      });
      await h.service.atLead();
      if (here) h.service.noteTransition(noted(B1));
      h.put("b1", read("review", 2));
      await h.service.stop();
      assertEquals([h.state.fired, signalled(h.state.audits)], [[], []]);
      assertEquals(
        h.state.lost.map((l) => [l.event, l.code, l.sendableUntil]),
        [[
          "v2",
          "aborted",
          new Date(AT_0859.getTime() + LIFECYCLE_TRIGGER_LOOKBACK_MS)
            .toISOString(),
        ]],
      );
      const { sent, fire } = fakeSender();
      const next = harness({
        watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
        records: h.records,
        store: h.store,
        fire,
      });
      await next.service.atLead();
      assertEquals(sent.length, 1);
    },
  );
}

Deno.test("LifecycleTriggerService: a slot that came due since the last tick has its signal audited as refused at stop, by a leader only", async () => {
  for (const leading of [true, false]) {
    const lead = { held: true };
    const { service, state } = harness({
      watches: [watch(B1, signalling(DAILY_SIGNAL))],
      leads: () => lead.held,
    });
    await service.atLead();
    state.now = AT_0900;
    lead.held = leading;
    await service.stop();
    const events = leading ? [SLOT.toISOString()] : [];
    assertEquals(state.fired, []);
    assertEquals(signalled(state.audits).map((a) => a.event), events);
    assertEquals(state.lost.map((l) => l.event), events);
    assert(state.lost.every((l) => l.sendableUntil === undefined));
  }
});

Deno.test("LifecycleTriggerService: a serve stopped before its first look tells the signals inside the lookback", async () => {
  const { service, state } = harness({
    watches: [B1, S1].map((b) => watch(b, signalling(ON_REVIEW_SIGNAL))),
    records: new Map([
      ["b1", read("review", 1)],
      [
        "s1",
        read(
          "review",
          1,
          undefined,
          new Date(AT_0859.getTime() - LIFECYCLE_TRIGGER_LOOKBACK_MS - MIN),
        ),
      ],
    ]),
  });
  await service.stop();
  assertEquals(state.lost.map((l) => l.behaviorName), ["change-1"]);
});

Deno.test("LifecycleTriggerService: the last look at stop offers no run trigger", async () => {
  const { service, state, put } = harness({});
  await service.atLead();
  put("b1", read("approved", 2), read("approved", 3));
  state.now = AT_0900;
  await service.stop();
  assertEquals([state.fired, state.audits, state.lost], [[], [], []]);
});

Deno.test("LifecycleTriggerService: at stop, a waiting signal a new leader has delivered is not told as lost", async () => {
  const { sent, fire } = fakeSender([BUSY, { outcome: "accepted" }]);
  const options = {
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    store: memoryStore(),
    fire,
  };
  const first = harness(options);
  await first.service.atLead();
  await harness(options).service.atLead();
  assertEquals(sent.length, 2);
  await first.service.stop();
  assertEquals([first.state.lost, signalled(first.state.audits)], [[], []]);
});

Deno.test("LifecycleTriggerService: a claim or record read that never settles hides no waiting signal at stop", async () => {
  const stalled = { reads: false };
  const { service, state } = harness({
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    fire: fakeSender([BUSY]).fire,
    isClaimed: () => new Promise(() => {}),
    readRecord: () =>
      stalled.reads
        ? new Promise(() => {})
        : Promise.resolve(read("review", 1)),
    unsentReadLimitMs: 5,
  });
  await service.atLead();
  stalled.reads = true;
  await service.stop();
  assertEquals(state.lost.map((l) => l.code), ["busy"]);
});

Deno.test("LifecycleTriggerService: run triggers left unstarted at stop are not told as lost signals", async () => {
  const { state } = await stopMidBatch({
    on: { transition: { to: "review" } },
    run: "remind",
  });
  assertEquals(state.fired.length, 1);
  assertEquals([state.lost, signalled(state.audits)], [[], []]);
});

Deno.test("LifecycleTriggerService: a tick that throws leaves the rest of its firings for the next tick", async () => {
  const { sent, fire } = fakeSender();
  let asked = 0;
  const { service } = harness({
    watches: FIVE.map((b) => watch(b, signalling(ON_REVIEW_SIGNAL))),
    records: new Map(FIVE.map((b) => [b.id, read("review", 1)])),
    authorize: () =>
      ++asked === 1
        ? Promise.reject(new Error("no policy"))
        : Promise.resolve({ allowed: true }),
    fire,
  });
  await assertRejects(() => service.atLead(), Error, "no policy");
  assertEquals(sent.length, 0);
  await service.tick();
  assertEquals(sent.length, FIVE.length - 1);
});

Deno.test("LifecycleTriggerService: two signal triggers on one event are sent under keys of their own, kept by a further send", async () => {
  const other: LifecycleTrigger = {
    ...ON_REVIEW_SIGNAL,
    signal: { ...ON_REVIEW_SIGNAL.signal!, scope: "${{ self.id }}" },
  };
  const { sent, fire } = fakeSender([{ outcome: "accepted" }, BUSY]);
  const { service, state } = harness({
    watches: [watch(B1, { ...LIFECYCLE, triggers: [ON_REVIEW_SIGNAL, other] })],
    records: new Map([["b1", read("review", 1)]]),
    fire,
  });
  await service.atLead();
  state.now = new Date(state.now.getTime() + MIN);
  await service.tick();
  const [first, second, again] = sent.map((s) => s.idempotencyKey);
  assertEquals(sent.length, 3);
  assert(first !== second);
  assertEquals(again, second);
});

Deno.test("LifecycleTriggerService: the waits before further sends stay inside the lookback, so a new leader offers no older signal", () => {
  assert(
    SIGNAL_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) <=
      LIFECYCLE_TRIGGER_LOOKBACK_MS,
  );
});

Deno.test("LifecycleTriggerService: a signal waiting to be sent again is taken over by a new leader, and the old one does not send it twice", async () => {
  const { sent, fire } = fakeSender([BUSY]);
  const store = memoryStore();
  const options = {
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    records: new Map([["b1", read("review", 1)]]),
    store,
    fire,
  };
  const first = harness(options);
  await first.service.atLead();
  const second = harness(options);
  await second.service.atLead();
  assertEquals(signalled(second.state.audits).length, 1);
  first.state.now = new Date(first.state.now.getTime() + MIN);
  await first.service.tick();
  assertEquals(sent.length, 2);
  assertEquals(skips(first.state.audits), ["claimed"]);
});

Deno.test("LifecycleTriggerService: a serve that takes the lead again drops the signals it had waiting and offers them once from the lookback", async () => {
  const { sent, fire } = fakeSender([BUSY]);
  const { service, state } = harness({
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    records: new Map([["b1", read("review", 1)]]),
    fire,
  });
  await service.atLead();
  state.now = new Date(state.now.getTime() + MIN);
  await service.atLead();
  assertEquals(sent.length, 2);
  assertEquals(skips(state.audits), []);
});

Deno.test("LifecycleTriggerService: a waiting signal whose claim cannot be released is audited as refused and not sent again", async () => {
  const { sent, fire } = fakeSender([BUSY]);
  const { service, state } = harness({
    watches: [watch(B1, signalling(ON_REVIEW_SIGNAL))],
    records: new Map([["b1", read("review", 1)]]),
    fire,
    release: () => Promise.reject(new Error("store down")),
  });
  await service.atLead();
  state.now = new Date(state.now.getTime() + 60 * MIN);
  await service.tick();
  assertEquals(sent.length, 1);
  assertEquals(signalled(state.audits).map((a) => a.result), [BUSY]);
});

Deno.test("LifecycleTriggerService: a scheduled signal reads the current record, one per behavior in a state that is not final", async () => {
  const { sent, fire } = fakeSender();
  const B2: TimerBehavior = { ...B1, id: "b2", name: "change-2" };
  const lifecycle = signalling({
    on: { schedule: "0 9 * * *" },
    signal: {
      workflow: "digest",
      key: "daily",
      payload: {
        state: "${{ lifecycle.state }}",
        since: "${{ lifecycle.since }}",
      },
    },
  });
  const { service, state } = harness({
    watches: [
      watch(B1, lifecycle),
      watch(B2, lifecycle),
      watch({ ...B1, id: "b3", name: "change-3" }, lifecycle),
    ],
    records: new Map([
      ["b1", read("review", 4)],
      ["b2", read("approved", 2)],
    ]),
    fire,
  });
  await service.atLead();
  state.now = AT_0900;
  await service.tick();
  assertEquals(state.fired.map((f) => [f.behavior.id, f.anchor]), [
    ["b1", undefined],
    ["b3", undefined],
  ]);
  assertEquals(sent.map((s) => s.payload), [
    { state: "review", since: AT_0859.toISOString() },
    { state: "draft", since: null },
  ]);
});

Deno.test("LifecycleTriggerService: a signal trigger on another type's transition never fires", async () => {
  const { sent, fire } = fakeSender();
  const { service, state, put } = harness({
    watches: [
      watch(
        B1,
        signalling({
          on: { transition: { type: "@test/release", to: "shipped" } },
          signal: { workflow: "deploy", key: "shipped" },
        }),
      ),
      watch(S1, RELEASE_LIFECYCLE),
    ],
    resolveTargets: () =>
      Promise.resolve({
        kind: "targets",
        targets: [{ id: "b1", name: "change-1" }],
        missing: [],
      }),
    fire,
  });
  put("s1", read("shipped", 1));
  await service.atLead();
  assertEquals([sent, state.fired, state.audits], [[], [], []]);
});

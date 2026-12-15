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
import { Cron } from "croner";
import { Definition } from "../domain/definitions/definition.ts";
import { LifecycleDefinitionSchema } from "../domain/models/lifecycle.ts";
import { nextSlotAfter } from "../domain/workflows/cron_slots.ts";
import { claimTimerFire } from "./lifecycle_timer_claims.ts";
import type {
  TimerBehavior,
  VersionedLifecycleRead,
} from "./lifecycle_timer_index.ts";
import type { TimerFireOutcome } from "./lifecycle_timer_service.ts";
import {
  LifecycleTriggerService,
  type LifecycleTriggerServiceDeps,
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
const AT_0900 = new Date(SLOT.getTime() + 10_000);

function watch(
  behavior: TimerBehavior,
  lifecycle = LIFECYCLE,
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
  records?: Map<string, VersionedLifecycleRead>;
  now?: Date;
  leads?: boolean;
  claim?: LifecycleTriggerServiceDeps["claim"];
  fire?: (firing: TriggerFiring) => Promise<TimerFireOutcome>;
  authorization?: BehaviorRunAuthorization;
  resolveTargets?: ResolveTriggerTargets;
}) {
  const store = memoryStore();
  const records = options.records ?? new Map([["b1", read("review", 1)]]);
  const state = {
    now: options.now ?? AT_0859,
    fired: [] as TriggerFiring[],
    audits: [] as LifecycleTriggerAuditEvent[],
    denied: 0,
    released: [] as string[],
    watchedCalls: [] as boolean[],
    reads: 0,
    claims: 0,
  };
  const service = new LifecycleTriggerService({
    leads: () => options.leads ?? true,
    now: () => state.now,
    watched: (includeSources) => {
      state.watchedCalls.push(includeSources);
      return Promise.resolve(options.watches ?? [watch(B1)]);
    },
    readRecord: (behavior) => {
      state.reads++;
      return Promise.resolve(records.get(behavior.id) ?? { kind: "absent" });
    },
    claim: (key) => {
      state.claims++;
      return options.claim
        ? options.claim(key)
        : claimTimerFire(store, key, "serve-1");
    },
    release: (key) => {
      state.released.push(key);
      store.records.delete(key);
      return Promise.resolve();
    },
    authorize: () => Promise.resolve(options.authorization ?? ALLOWED),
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
    every: () => () => {},
  });
  return { service, state, store, records };
}

const skips = (audits: LifecycleTriggerAuditEvent[]) =>
  audits.flatMap((a) => a.kind === "trigger_skipped" ? [a.reason] : []);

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

Deno.test("LifecycleTriggerService: a state already reached when this serve led does not fire", async () => {
  const { service, state } = harness({
    records: new Map([["b1", read("approved", 5)]]),
  });
  await service.atLead();
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired, []);
});

Deno.test("LifecycleTriggerService: a chain of trigger runs stops past depth 10 with trigger_chain_too_deep", async () => {
  const records = new Map([["b1", read("draft", 1)]]);
  let version = 2;
  const { service, state } = harness({
    watches: [watch(B1, LOOP)],
    records,
    // a record carries the gate's run id, never the id the run reports
    fire: () => {
      records.set("b1", read("review", version, `gate-${version}`));
      return Promise.resolve({ kind: "ran", runId: `output-${version++}` });
    },
  });
  await service.atLead();
  records.set("b1", read("review", version++));
  for (let i = 0; i < 10; i++) await service.tick();
  assertEquals(state.fired.map((f) => f.depth), [
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    8,
    9,
    10,
  ]);
  assertEquals(skips(state.audits), ["trigger_chain_too_deep"]);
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

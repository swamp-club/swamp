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
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  ControlPlaneDashboardSessionStore,
  DashboardSessionCapacityError,
} from "./dashboard_session_store.ts";

function createStore(
  options?: { readonly putIfAbsent?: boolean },
): ControlPlaneStore {
  const records = new Map<string, Uint8Array>();
  const store: ControlPlaneStore = {
    put: (key, data) => {
      records.set(key, data);
      return Promise.resolve();
    },
    get: (key) => Promise.resolve(records.get(key) ?? null),
    delete: (key) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix) =>
      Promise.resolve(
        [...records.keys()].filter((key) => key.startsWith(prefix)),
      ),
  };
  if (options?.putIfAbsent !== false) {
    store.putIfAbsent = (key, data) => {
      if (records.has(key)) return Promise.resolve(false);
      records.set(key, data);
      return Promise.resolve(true);
    };
  }
  return store;
}

const IDENTITY = {
  tokenName: "operator",
  tokenCreatedAt: "2026-10-06T00:00:00.000Z",
};

Deno.test("ControlPlaneDashboardSessionStore: resolves sessions across replica stores", async () => {
  const controlPlane = createStore();
  const firstReplica = new ControlPlaneDashboardSessionStore(controlPlane);
  const secondReplica = new ControlPlaneDashboardSessionStore(controlPlane);

  const created = await firstReplica.create(IDENTITY, "https://serve.test");
  assertEquals(await secondReplica.get(created.id), created);
});

Deno.test("ControlPlaneDashboardSessionStore: removes expired sessions before enforcing capacity", async () => {
  let now = Date.parse("2026-10-06T00:00:00.000Z");
  const store = new ControlPlaneDashboardSessionStore(createStore(), {
    now: () => now,
    idleMs: 10,
    capacity: 1,
  });
  const expired = await store.create(IDENTITY, "https://serve.test");
  now += 11;

  const replacement = await store.create(IDENTITY, "https://serve.test");
  assertEquals(await store.get(expired.id), null);
  assertEquals(await store.get(replacement.id), replacement);
});

Deno.test("ControlPlaneDashboardSessionStore: reclaims expired slots without putIfAbsent", async () => {
  let now = Date.parse("2026-10-06T00:00:00.000Z");
  const store = new ControlPlaneDashboardSessionStore(
    createStore({
      putIfAbsent: false,
    }),
    {
      now: () => now,
      idleMs: 10,
      capacity: 1,
    },
  );
  const expired = await store.create(IDENTITY, "https://serve.test");
  now += 11;

  const replacement = await store.create(
    { ...IDENTITY, tokenName: "another-operator" },
    "https://serve.test",
  );

  assertEquals(await store.get(expired.id), null);
  assertEquals(await store.get(replacement.id), replacement);
});

Deno.test("ControlPlaneDashboardSessionStore: does not release a slot reclaimed from an expired session", async () => {
  let now = Date.parse("2026-10-06T00:00:00.000Z");
  const store = new ControlPlaneDashboardSessionStore(createStore(), {
    now: () => now,
    idleMs: 10,
    capacity: 1,
  });
  const expired = await store.create(IDENTITY, "https://serve.test");
  now += 11;
  const replacement = await store.create(
    { ...IDENTITY, tokenName: "another-operator" },
    "https://serve.test",
  );

  await store.delete(expired.id);
  assertEquals(await store.get(replacement.id), replacement);
  await assertRejects(
    () =>
      store.create(
        { ...IDENTITY, tokenName: "third-operator" },
        "https://serve.test",
      ),
    DashboardSessionCapacityError,
  );
});

Deno.test("ControlPlaneDashboardSessionStore: refuses new active sessions at capacity", async () => {
  const store = new ControlPlaneDashboardSessionStore(createStore(), {
    capacity: 1,
  });
  await store.create(IDENTITY, "https://serve.test");

  await assertRejects(
    () =>
      store.create(
        { ...IDENTITY, tokenName: "another-operator" },
        "https://serve.test",
      ),
    DashboardSessionCapacityError,
  );
});

Deno.test("ControlPlaneDashboardSessionStore: evicts one token's oldest session without exhausting global capacity", async () => {
  let now = Date.parse("2026-10-06T00:00:00.000Z");
  const store = new ControlPlaneDashboardSessionStore(createStore(), {
    now: () => now,
    capacity: 3,
    maxSessionsPerToken: 2,
  });
  const first = await store.create(IDENTITY, "https://serve.test");
  now++;
  const second = await store.create(IDENTITY, "https://serve.test");
  now++;
  const third = await store.create(IDENTITY, "https://serve.test");

  assertEquals(await store.get(first.id), null);
  assertEquals(await store.get(second.id), second);
  assertEquals(await store.get(third.id), third);
  const otherTokenSession = await store.create(
    { ...IDENTITY, tokenName: "another-operator" },
    "https://serve.test",
  );
  assertEquals(await store.get(otherTokenSession.id), otherTokenSession);
});

Deno.test("ControlPlaneDashboardSessionStore: ignores malformed cookie identifiers", async () => {
  const store = new ControlPlaneDashboardSessionStore(createStore());
  assertEquals(await store.get("../../control-plane"), null);
});

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-10-06T00:00:00.000Z");

function clockedStore(
  controlPlane: ControlPlaneStore,
  options?: { readonly idleMs?: number | (() => number); maxMs?: number },
) {
  const clock = { now: START };
  const store = new ControlPlaneDashboardSessionStore(controlPlane, {
    now: () => clock.now,
    idleMs: options?.idleMs ?? HOUR,
    maxMs: options?.maxMs,
  });
  return { clock, store };
}

Deno.test("ControlPlaneDashboardSessionStore: a session left unused ends at its idle window", async () => {
  const { clock, store } = clockedStore(createStore());
  const session = await store.create(IDENTITY, "https://serve.test");
  clock.now += HOUR - 1;
  assertEquals(await store.get(session.id), session);
  clock.now += 1;
  assertEquals(await store.get(session.id), null);
});

Deno.test("ControlPlaneDashboardSessionStore: touch slides the idle end forward", async () => {
  const { clock, store } = clockedStore(createStore());
  const session = await store.create(IDENTITY, "https://serve.test");
  clock.now += 50 * 60 * 1000;
  await store.touch(session);
  clock.now += HOUR - 1;
  assertEquals(await store.get(session.id), session);
  clock.now += 1;
  assertEquals(await store.get(session.id), null);
});

Deno.test("ControlPlaneDashboardSessionStore: touch never carries a session past its absolute end", async () => {
  const { clock, store } = clockedStore(createStore(), { maxMs: 2 * HOUR });
  const session = await store.create(IDENTITY, "https://serve.test");
  for (let i = 0; i < 12; i++) {
    clock.now += 10 * 60 * 1000;
    await store.touch(session);
  }
  assertEquals(clock.now, START + 2 * HOUR);
  assertEquals(await store.get(session.id), null);
});

Deno.test("ControlPlaneDashboardSessionStore: touches closer together than the throttle write nothing", async () => {
  const controlPlane = createStore();
  let puts = 0;
  const counting: ControlPlaneStore = {
    ...controlPlane,
    put: (key, data) => {
      puts++;
      return controlPlane.put(key, data);
    },
  };
  const { clock, store } = clockedStore(counting, { idleMs: 24 * HOUR });
  const session = await store.create(IDENTITY, "https://serve.test");
  clock.now += 30 * 60 * 1000;
  const before = puts;
  await store.touch(session);
  assertEquals(puts, before);
  clock.now += 31 * 60 * 1000;
  await store.touch(session);
  assertEquals(puts, before + 1);
});

Deno.test("ControlPlaneDashboardSessionStore: a short idle window still slides under the throttle", async () => {
  const { clock, store } = clockedStore(createStore(), { idleMs: 10 * 60_000 });
  const session = await store.create(IDENTITY, "https://serve.test");
  for (let i = 0; i < 6; i++) {
    clock.now += 5 * 60_000;
    await store.touch(session);
  }
  assertEquals(await store.get(session.id), session);
});

Deno.test("ControlPlaneDashboardSessionStore: a touch after delete never revives the session", async () => {
  const controlPlane = createStore();
  const { clock, store } = clockedStore(controlPlane);
  const session = await store.create(IDENTITY, "https://serve.test");
  await store.delete(session.id);
  clock.now += 30 * 60 * 1000;
  await store.touch(session);
  assertEquals(await store.get(session.id), null);
  assertEquals(await controlPlane.list("dashboard-sessions/seen/"), []);
});

Deno.test("ControlPlaneDashboardSessionStore: a delete landing inside a touch never revives the session", async () => {
  const controlPlane = createStore();
  let racing: (() => Promise<void>) | null = null;
  const interleaved: ControlPlaneStore = {
    ...controlPlane,
    put: async (key, data) => {
      if (racing !== null && key.startsWith("dashboard-sessions/seen/")) {
        const run = racing;
        racing = null;
        await run();
      }
      await controlPlane.put(key, data);
    },
  };
  const { clock, store } = clockedStore(interleaved);
  const session = await store.create(IDENTITY, "https://serve.test");
  clock.now += 30 * 60 * 1000;
  let raced = false;
  racing = async () => {
    raced = true;
    await store.delete(session.id);
  };
  await store.touch(session);
  assertEquals(raced, true);
  assertEquals(await store.get(session.id), null);
  assertEquals(await controlPlane.list("dashboard-sessions/seen/"), []);
  assertEquals(await controlPlane.list("dashboard-sessions/slots/"), []);
});

Deno.test("ControlPlaneDashboardSessionStore: a session that went unused frees its slot", async () => {
  const controlPlane = createStore();
  const clock = { now: START };
  const store = new ControlPlaneDashboardSessionStore(controlPlane, {
    now: () => clock.now,
    idleMs: HOUR,
    capacity: 1,
  });
  const idle = await store.create(IDENTITY, "https://serve.test");
  clock.now += HOUR;
  const next = await store.create(
    { ...IDENTITY, tokenName: "another-operator" },
    "https://serve.test",
  );
  assertEquals(await store.get(idle.id), null);
  assertEquals(await store.get(next.id), next);
});

Deno.test("ControlPlaneDashboardSessionStore: a slot whose record is not written yet is never reclaimed", async () => {
  const controlPlane = createStore();
  const store = new ControlPlaneDashboardSessionStore(controlPlane, {
    capacity: 1,
  });
  await controlPlane.put(
    "dashboard-sessions/slots/0",
    new TextEncoder().encode(JSON.stringify({
      id: "b".repeat(64),
      expiresAt: new Date(Date.now() + HOUR).toISOString(),
    })),
  );
  await assertRejects(
    () => store.create(IDENTITY, "https://serve.test"),
    DashboardSessionCapacityError,
  );
});

Deno.test("ControlPlaneDashboardSessionStore: touch never revives a session that already went unused", async () => {
  const { clock, store } = clockedStore(createStore());
  const session = await store.create(IDENTITY, "https://serve.test");
  clock.now += HOUR;
  await store.touch(session);
  assertEquals(await store.get(session.id), null);
});

Deno.test("ControlPlaneDashboardSessionStore: delete removes the session's seen key", async () => {
  const controlPlane = createStore();
  const { clock, store } = clockedStore(controlPlane);
  const session = await store.create(IDENTITY, "https://serve.test");
  clock.now += 30 * 60 * 1000;
  await store.touch(session);
  assertEquals(
    (await controlPlane.list("dashboard-sessions/seen/")).length,
    1,
  );
  await store.delete(session.id);
  assertEquals(await controlPlane.list("dashboard-sessions/seen/"), []);
});

Deno.test("ControlPlaneDashboardSessionStore: a touched session keeps its slot against reclaim", async () => {
  const controlPlane = createStore();
  const clock = { now: START };
  const store = new ControlPlaneDashboardSessionStore(controlPlane, {
    now: () => clock.now,
    idleMs: HOUR,
    capacity: 1,
  });
  const session = await store.create(IDENTITY, "https://serve.test");
  clock.now += 50 * 60 * 1000;
  await store.touch(session);
  clock.now += 20 * 60 * 1000;
  await assertRejects(
    () =>
      store.create(
        { ...IDENTITY, tokenName: "another-operator" },
        "https://serve.test",
      ),
    DashboardSessionCapacityError,
  );
  assertEquals(await store.get(session.id), session);
});

Deno.test("ControlPlaneDashboardSessionStore: a replica sees another replica's touch", async () => {
  const controlPlane = createStore();
  const first = clockedStore(controlPlane);
  const second = clockedStore(controlPlane);
  const session = await first.store.create(IDENTITY, "https://serve.test");
  first.clock.now += 50 * 60 * 1000;
  await first.store.touch(session);
  second.clock.now = START + 90 * 60 * 1000;
  assertEquals(await second.store.get(session.id), session);
});

Deno.test("ControlPlaneDashboardSessionStore: the idle window is fixed when the session is created", async () => {
  let setting = HOUR;
  const { clock, store } = clockedStore(createStore(), {
    idleMs: () => setting,
  });
  const early = await store.create(IDENTITY, "https://serve.test");
  setting = 3 * HOUR;
  const late = await store.create(
    { ...IDENTITY, tokenName: "another-operator" },
    "https://serve.test",
  );
  assertEquals(early.idleMs, HOUR);
  assertEquals(late.idleMs, 3 * HOUR);
  clock.now += 2 * HOUR;
  assertEquals(await store.get(early.id), null);
  assertEquals(await store.get(late.id), late);
});

Deno.test("ControlPlaneDashboardSessionStore: a record written before idle windows keeps its own end", async () => {
  const controlPlane = createStore();
  const { clock, store } = clockedStore(controlPlane, { idleMs: HOUR });
  const id = "a".repeat(64);
  const legacy = {
    id,
    ...IDENTITY,
    origin: "https://serve.test",
    createdAt: new Date(START).toISOString(),
    expiresAt: new Date(START + 8 * HOUR).toISOString(),
  };
  await controlPlane.put(
    `dashboard-sessions/${id}`,
    new TextEncoder().encode(JSON.stringify(legacy)),
  );
  // the default 24-hour window applies, so the 8-hour end decides
  clock.now += 8 * HOUR - 1;
  assertEquals(await store.get(id), legacy);
  clock.now += 1;
  assertEquals(await store.get(id), null);
});

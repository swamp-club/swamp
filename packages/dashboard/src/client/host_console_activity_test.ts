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
import type { ServerRequest } from "../../../../src/serve/protocol.ts";
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_EVENT_CAP,
  ACTIVITY_PAGE_SIZE,
  parseActivityPage,
  readConsoleActivity,
  WORKSPACE_ACTIVITY_ACTIONS,
  WORKSPACE_LIFECYCLE_ACTIONS,
} from "./host_console_activity.ts";
import type { AuditEvent } from "./useAuditStream.ts";

// a renamed workspace request fails the type check here
const _workspaceRequests: readonly ServerRequest["type"][] =
  WORKSPACE_ACTIVITY_ACTIONS;

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

function event(n: number): AuditEvent {
  return {
    id: `e${n}`,
    timestamp: new Date(NOW - 1000 * (10_000 - n)).toISOString(),
    instanceId: "root",
    category: "admin",
    stage: "response",
    outcome: "success",
    action: "workspace.suspend",
    resourceKind: "workspace",
    resourceName: "web",
    principalKind: "user",
    principalId: "alice",
    initiatedBy: "alice",
    sourceIp: "127.0.0.1",
    requestId: `r${n}`,
  };
}

/** answers audit.query with newest pages from events, oldest first, as the root pages them back */
function root(all: AuditEvent[], truncated = false) {
  const calls: Record<string, unknown>[] = [];
  const request = (type: string, payload?: Record<string, unknown>) => {
    assertEquals(type, "audit.query");
    assertEquals(payload?.newest, true);
    calls.push(payload ?? {});
    const limit = payload?.limit as number;
    const end = payload?.cursor === undefined
      ? all.length
      : all.findIndex((e) => e.id === payload.cursor);
    const start = Math.max(end - limit, 0);
    return Promise.resolve({
      events: all.slice(start, end),
      total: all.length,
      cursor: start > 0 ? all[start].id : undefined,
      ...(truncated ? { truncated } : {}),
    });
  };
  return { request, calls };
}

Deno.test("ACTIVITY_ACTIONS: the changing workspace requests and how sign-ins ended, and never the reads the console polls", () => {
  assertEquals(ACTIVITY_ACTIONS, [
    "workspace.create",
    "workspace.suspend",
    "workspace.resume",
    "workspace.delete",
    "workspace.sign-in",
    "auth.exchange.completed",
    "auth.exchange.denied",
    "auth.login.completed",
    "auth.login.denied",
    "auth.login.expired",
    "auth.sign_in_code.redeemed",
    "auth.sign_in_code.refused",
  ]);
  for (const read of ["workspace.list", "workspace.get", "auth.token.used"]) {
    assertEquals(ACTIVITY_ACTIONS.includes(read), false, read);
  }
});

Deno.test("WORKSPACE_LIFECYCLE_ACTIONS: the four requests that change a workspace, all of them in the activity", () => {
  assertEquals(WORKSPACE_LIFECYCLE_ACTIONS, [
    "workspace.create",
    "workspace.suspend",
    "workspace.resume",
    "workspace.delete",
  ]);
  for (const action of WORKSPACE_LIFECYCLE_ACTIONS) {
    assertEquals(ACTIVITY_ACTIONS.includes(action), true, action);
  }
});

Deno.test("readConsoleActivity: asks for the actions over the last 24 hours and shows the events newest first", async () => {
  const { request, calls } = root([event(1), event(2), event(3)]);
  const activity = await readConsoleActivity(request, NOW);
  assertEquals(calls, [{
    actions: [...ACTIVITY_ACTIONS],
    since: "2026-12-16T12:00:00.000Z",
    limit: ACTIVITY_PAGE_SIZE,
    newest: true,
  }]);
  assertEquals(activity.events.map((e) => e.id), ["e3", "e2", "e1"]);
  assertEquals(activity.total, 3);
  assertEquals(activity.truncated, false);
  assertEquals(activity.since, "2026-12-16T12:00:00.000Z");
});

Deno.test("readConsoleActivity: follows the cursor back with the same window until the root has no more", async () => {
  const all = Array.from(
    { length: ACTIVITY_PAGE_SIZE + 5 },
    (_, i) => event(i),
  );
  const { request, calls } = root(all);
  const activity = await readConsoleActivity(request, NOW);
  assertEquals(calls.length, 2);
  assertEquals(calls[1].cursor, "e5");
  assertEquals(calls[1].since, calls[0].since);
  assertEquals(
    activity.events.map((e) => e.id),
    all.map((e) => e.id).toReversed(),
  );
});

Deno.test("readConsoleActivity: stops at the cap, keeping the newest events, and says how many the window holds", async () => {
  const all = Array.from(
    { length: ACTIVITY_EVENT_CAP + ACTIVITY_PAGE_SIZE },
    (_, i) => event(i),
  );
  const { request, calls } = root(all);
  const activity = await readConsoleActivity(request, NOW);
  assertEquals(calls.length, ACTIVITY_EVENT_CAP / ACTIVITY_PAGE_SIZE);
  assertEquals(activity.events.length, ACTIVITY_EVENT_CAP);
  assertEquals(activity.events[0].id, `e${all.length - 1}`);
  assertEquals(activity.events.at(-1)?.id, `e${ACTIVITY_PAGE_SIZE}`);
  assertEquals(activity.total, all.length);
});

Deno.test("readConsoleActivity: a root that keeps sending a cursor cannot run the read past the cap", async () => {
  let calls = 0;
  const activity = await readConsoleActivity(() => {
    const page = Array.from(
      { length: ACTIVITY_PAGE_SIZE },
      (_, i) => event(calls * ACTIVITY_PAGE_SIZE + i),
    );
    calls++;
    return Promise.resolve({ events: page, cursor: "again", total: 1 });
  }, NOW);
  assertEquals(calls, ACTIVITY_EVENT_CAP / ACTIVITY_PAGE_SIZE);
  assertEquals(activity.events.length, ACTIVITY_EVENT_CAP);
});

Deno.test("readConsoleActivity: a root that read only part of the window says so", async () => {
  const { request } = root([event(1), event(2)], true);
  const activity = await readConsoleActivity(request, NOW);
  assertEquals(activity.truncated, true);
  assertEquals(activity.total, 2);
});

Deno.test("readConsoleActivity: a page with a cursor but nothing it can read ends the read", async () => {
  let calls = 0;
  const activity = await readConsoleActivity(() => {
    calls++;
    return Promise.resolve({ events: [{ id: 1 }], cursor: "c1", total: 1 });
  }, NOW);
  assertEquals(calls, 1);
  assertEquals(activity.events, []);
});

Deno.test("readConsoleActivity: a refused read rejects, for the view to say why", async () => {
  await assertRejects(() =>
    readConsoleActivity(() => Promise.reject(new Error("forbidden")), NOW)
  );
});

Deno.test("parseActivityPage: drops an entry it cannot read, and an empty cursor ends the read", () => {
  assertEquals(
    parseActivityPage({
      events: [event(1), { id: 2 }, null, "x"],
      cursor: "",
      total: 4,
    }),
    { events: [event(1)], cursor: undefined, total: 4, truncated: false },
  );
  assertEquals(parseActivityPage(null), {
    events: [],
    cursor: undefined,
    total: undefined,
    truncated: false,
  });
});

Deno.test("parseActivityPage: reads truncated only when it is true", () => {
  assertEquals(
    parseActivityPage({ events: [], truncated: true }).truncated,
    true,
  );
  assertEquals(
    parseActivityPage({ events: [], truncated: "yes" }).truncated,
    false,
  );
});

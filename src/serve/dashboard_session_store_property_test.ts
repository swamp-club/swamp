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

import { assert } from "@std/assert";
import fc from "fast-check";
import type { ControlPlaneStore } from "../domain/datastore/control_plane_store.ts";
import {
  ControlPlaneDashboardSessionStore,
  type DashboardSession,
} from "./dashboard_session_store.ts";

const HOUR = 60 * 60 * 1000;
const IDLE = 4 * HOUR;
const MAX = 24 * HOUR;

function memoryStore(): ControlPlaneStore {
  const records = new Map<string, Uint8Array>();
  return {
    put: (key, data) => {
      records.set(key, data);
      return Promise.resolve();
    },
    putIfAbsent: (key, data) => {
      if (records.has(key)) return Promise.resolve(false);
      records.set(key, data);
      return Promise.resolve(true);
    },
    get: (key) => Promise.resolve(records.get(key) ?? null),
    delete: (key) => {
      records.delete(key);
      return Promise.resolve();
    },
    list: (prefix) =>
      Promise.resolve([...records.keys()].filter((k) => k.startsWith(prefix))),
  };
}

type Step =
  | { kind: "advance"; ms: number }
  | { kind: "touch" }
  | { kind: "delete" }
  | { kind: "create-other" };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("advance" as const),
    ms: fc.integer({ min: 1, max: 6 * HOUR }),
  }),
  fc.constant({ kind: "touch" as const }),
  fc.constant({ kind: "delete" as const }),
  fc.constant({ kind: "create-other" as const }),
);

Deno.test("ControlPlaneDashboardSessionStore: an ended session never comes back, and none outlives its end", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
      let now = Date.parse("2026-10-06T00:00:00.000Z");
      const store = new ControlPlaneDashboardSessionStore(memoryStore(), {
        now: () => now,
        idleMs: IDLE,
        maxMs: MAX,
        capacity: 2,
      });
      const session: DashboardSession = await store.create(
        { tokenName: "operator", tokenCreatedAt: "2026-10-06T00:00:00.000Z" },
        "https://serve.test",
      );
      let ended = false;
      let others = 0;
      for (const s of steps) {
        if (s.kind === "advance") now += s.ms;
        else if (s.kind === "touch") await store.touch(session);
        else if (s.kind === "delete") await store.delete(session.id);
        else {
          await store.create(
            {
              tokenName: `other-${others++}`,
              tokenCreatedAt: "2026-10-06T00:00:00.000Z",
            },
            "https://serve.test",
          ).catch(() => {});
        }
        const live = await store.get(session.id);
        if (live === null) ended = true;
        else {
          assert(!ended, "an ended session was resolved again");
          assert(now < Date.parse(session.expiresAt));
        }
      }
    }),
  );
});

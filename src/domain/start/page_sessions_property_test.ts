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
import { PageSessions } from "./page_sessions.ts";

const IDLE = 1_000;
const MAX = 4;

type Step =
  | { kind: "open" }
  | { kind: "use"; pick: number }
  | { kind: "end"; pick: number }
  | { kind: "wait"; ms: number };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constant<Step>({ kind: "open" }),
  fc.nat(9).map((pick): Step => ({ kind: "use", pick })),
  fc.nat(9).map((pick): Step => ({ kind: "end", pick })),
  fc.integer({ min: 0, max: 1_500 }).map((ms): Step => ({ kind: "wait", ms })),
);

Deno.test("PageSessions: no session outlives its idle limit, and the store never passes its cap", () => {
  fc.assert(
    fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
      let clock = 0;
      let n = 0;
      const store = new PageSessions(() => clock, () => `s${++n}`, IDLE, MAX);
      const opened: string[] = [];
      const lastUse = new Map<string, number>();
      const ended = new Set<string>();
      for (const s of steps) {
        if (s.kind === "open") {
          const id = store.open({ id: "u", username: "u" });
          opened.push(id);
          lastUse.set(id, clock);
        } else if (s.kind === "wait") {
          clock += s.ms;
        } else if (opened.length > 0) {
          const id = opened[s.pick % opened.length];
          if (s.kind === "end") {
            store.end(id);
            ended.add(id);
          } else {
            const seen = lastUse.get(id)!;
            const account = store.accountFor(id);
            if (ended.has(id) || clock - seen >= IDLE) {
              assert(account === null, "an ended or idle session must be gone");
            }
            if (account !== null) lastUse.set(id, clock);
          }
        }
        assert(store.size <= MAX, "the store never passes its cap");
      }
    }),
  );
});

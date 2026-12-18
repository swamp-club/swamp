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

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import fc from "fast-check";
import { isIdempotencyKey } from "../domain/workflows/signal_wait.ts";
import { triggerSignalKey } from "./lifecycle_trigger_claims.ts";

const arbEvent = fc.oneof(
  fc.string(),
  fc.nat().map((version) => `v${version}`),
  fc.date({ noInvalidDate: true }).map((slot) => slot.toISOString()),
);
const arbId = fc.oneof(fc.uuid(), fc.string({ maxLength: 200 }));
const arbTriggerId = fc.stringMatching(/^[0-9a-f]{8}$/);

Deno.test("triggerSignalKey: every key is a valid idempotency key, and one firing always gives the same key", () => {
  fc.assert(
    fc.property(arbId, arbTriggerId, arbEvent, (id, trigger, event) => {
      const key = triggerSignalKey(id, trigger, event);
      assert(isIdempotencyKey(key), key);
      assert(key.startsWith("lt:"));
      assertEquals(triggerSignalKey(id, trigger, event), key);
    }),
  );
});

Deno.test("triggerSignalKey: another behavior, trigger or event gives another key", () => {
  const arbParts = fc.tuple(fc.uuid(), arbTriggerId, arbEvent);
  fc.assert(
    fc.property(arbParts, arbParts, (a, b) => {
      fc.pre(a.some((part, i) => part !== b[i]));
      assertNotEquals(triggerSignalKey(...a), triggerSignalKey(...b));
    }),
  );
});

Deno.test("triggerSignalKey: a version or a schedule slot stays readable, and what does not fit is hashed", () => {
  assertEquals(triggerSignalKey("b1", "0a1b2c3d", "v3"), "lt:b1:0a1b2c3d:v3");
  assertEquals(
    triggerSignalKey("b1", "0a1b2c3d", "2026-12-14T09:00:00.000Z"),
    "lt:b1:0a1b2c3d:2026-12-14T09:00:00.000Z",
  );
  for (const event of ["a/b", "v".repeat(200)]) {
    assert(/^lt:[0-9a-f]{64}$/.test(triggerSignalKey("b1", "0a1b2c3d", event)));
  }
});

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

import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import { pendingAddressFromKey, pendingRecordKey } from "./pending_signal.ts";
import {
  waitKeyAddressFromKey,
  waitKeyPrefix,
  waitKeyRecordKey,
} from "./wait_key_claim.ts";
import {
  isWaitScope,
  sameScopedWaitKey,
  scopedWaitKey,
  scopeOfInputs,
  waitScopeHash,
} from "./wait_scope.ts";

const anyText = fc.string({ unit: "binary", maxLength: 300 });
const scopeArb = fc.string({ unit: "grapheme", minLength: 1, maxLength: 60 })
  .filter(isWaitScope);
const positive = fc.integer({ min: 1, max: 1_000_000 });

Deno.test("wait scope: whatever an input holds, the scope read is that exact string and in form, or a refusal (property)", () => {
  fc.assert(fc.property(fc.oneof(anyText, fc.anything()), (value) => {
    const read = scopeOfInputs({ item: value }, "item");
    if (read.ok) {
      assertEquals(read.scope, value);
      assert(isWaitScope(read.scope));
    } else {
      assert(typeof value !== "string" || !isWaitScope(value));
    }
  }));
});

Deno.test("wait scope: any scope addresses a record by a path that reads back to the same address (property)", () => {
  fc.assert(
    fc.property(
      fc.option(scopeArb, { nil: undefined }),
      positive,
      positive,
      (scope, slot, number) => {
        const key = scopedWaitKey({ workflowId: "wf", key: "k", scope });
        const claim = { ...key, generation: slot };
        const pending = { ...key, slot, number };
        assertEquals(waitKeyAddressFromKey(waitKeyRecordKey(claim)), claim);
        assertEquals(pendingAddressFromKey(pendingRecordKey(pending)), pending);
      },
    ),
  );
});

Deno.test("wait scope: two scopes share an address only when they are the same string (property)", () => {
  fc.assert(fc.property(scopeArb, scopeArb, (a, b) => {
    const at = (scope: string) =>
      scopedWaitKey({ workflowId: "wf", key: "k", scope });
    assertEquals(sameScopedWaitKey(at(a), at(b)), a === b);
    assertEquals(waitKeyPrefix(at(a)) === waitKeyPrefix(at(b)), a === b);
    assertEquals(/^[0-9a-f]{32}$/.test(waitScopeHash(a)), true);
  }));
});

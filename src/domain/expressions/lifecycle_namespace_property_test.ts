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
import { UserError } from "../errors.ts";
import {
  LIFECYCLE_ERROR_CODES,
  type LifecycleDefinition,
} from "../models/lifecycle.ts";
import { ModelType } from "../models/model_type.ts";
import {
  buildLifecycleNamespace,
  LIFECYCLE_STATE_UNREADABLE_CODE,
  LIFECYCLE_TYPE_UNLOADED_CODE,
} from "./lifecycle_namespace.ts";

const arbState = fc.stringMatching(/^[a-z][a-z_]{0,8}$/);

const arbLifecycle: fc.Arbitrary<LifecycleDefinition> = fc
  .uniqueArray(arbState, { minLength: 2, maxLength: 6 })
  .chain((states) =>
    fc.record({
      states: fc.constant(states),
      initial: fc.constantFrom(...states.slice(0, -1)),
      final: fc.constant([states[states.length - 1]]),
      transitions: fc.constant({}),
    })
  );

type Stored = "absent" | "unreadable" | { state: string; owner: string };

const OWNER = "@test/property";

const arbCase = arbLifecycle.chain((lifecycle) =>
  fc.record({
    lifecycle: fc.option(fc.constant(lifecycle), { nil: undefined }),
    stored: fc.oneof(
      fc.constant<Stored>("absent"),
      fc.constant<Stored>("unreadable"),
      fc.record({
        // a state the lifecycle does not declare, as after a lifecycle edit
        state: fc.oneof(
          fc.constantFrom(...lifecycle.states),
          fc.constant("zz_gone"),
        ),
        owner: fc.constantFrom(OWNER, "@test/other-owner"),
      }).map((r): Stored => r),
    ),
    name: fc.oneof(
      fc.constant("change"),
      fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/),
      fc.stringMatching(/^[a-z]{1,5}:[a-z]{1,5}$/),
    ),
    calls: fc.integer({ min: 1, max: 4 }),
  })
);

Deno.test("data.lifecycleState: always initial, a declared state the gate accepts, null or a defined error, and one record read per call", async () => {
  await fc.assert(
    fc.asyncProperty(arbCase, async ({ lifecycle, stored, name, calls }) => {
      const type = ModelType.create(OWNER);
      let reads = 0;
      let lookups = 0;
      const ns = buildLifecycleNamespace({
        findSubject: (n) => {
          lookups++;
          return Promise.resolve(
            n === "change" ? { type, modelId: "id-1" } : undefined,
          );
        },
        lifecycleOf: () =>
          Promise.resolve(
            lifecycle === undefined ? "none" : { lifecycle, owner: OWNER },
          ),
        readRecord: () => {
          reads++;
          if (stored === "absent") return Promise.resolve({ kind: "absent" });
          if (stored === "unreadable") {
            return Promise.resolve({ kind: "unreadable" });
          }
          return Promise.resolve({
            kind: "read",
            value: {
              state: stored.state,
              previousState: null,
              method: null,
              lifecycleOwner: stored.owner,
              transitionedAt: "2026-12-12T00:00:00.000Z",
            },
          });
        },
      });
      for (let i = 0; i < calls; i++) {
        let result: string | null | undefined;
        let error: unknown;
        try {
          result = await ns.state(name);
        } catch (e) {
          error = e;
        }
        if (name.includes(":") || name !== "change") {
          assert(error instanceof UserError, `${name}: ${error}`);
          continue;
        }
        if (lifecycle === undefined) {
          assertEquals(result, null);
        } else if (stored === "unreadable") {
          assert(error instanceof UserError);
          assertEquals(error.code, LIFECYCLE_STATE_UNREADABLE_CODE);
        } else if (stored === "absent") {
          assertEquals(result, lifecycle.initial);
        } else if (
          !lifecycle.states.includes(stored.state) || stored.owner !== OWNER
        ) {
          assert(error instanceof UserError, `${error}`);
          assertEquals(error.code, LIFECYCLE_ERROR_CODES.lifecycleChanged);
        } else {
          assertEquals(result, stored.state);
          assert(lifecycle.states.includes(result!));
        }
      }
      const readsExpected = name === "change" && lifecycle !== undefined
        ? calls
        : 0;
      assertEquals(reads, readsExpected);
      assertEquals(lookups, name.includes(":") ? 0 : calls);
    }),
    { numRuns: 500 },
  );
});

Deno.test("data.lifecycleState: a behavior created after an earlier call is found by the same reader, as within one workflow run", async () => {
  const type = ModelType.create(OWNER);
  let exists = false;
  const ns = buildLifecycleNamespace({
    findSubject: () =>
      Promise.resolve(exists ? { type, modelId: "id-1" } : undefined),
    lifecycleOf: () =>
      Promise.resolve({
        lifecycle: {
          states: ["draft", "done"],
          initial: "draft",
          final: ["done"],
          transitions: {},
        },
        owner: OWNER,
      }),
    readRecord: () => Promise.resolve({ kind: "absent" }),
  });
  let first: unknown;
  try {
    await ns.state("change");
  } catch (e) {
    first = e;
  }
  assert(first instanceof UserError);
  exists = true;
  assertEquals(await ns.state("change"), "draft");
});

Deno.test("data.lifecycleState: a behavior whose type cannot be loaded is an error naming both, never null", async () => {
  const type = ModelType.create("@missing/ext-type");
  let reads = 0;
  const ns = buildLifecycleNamespace({
    findSubject: () => Promise.resolve({ type, modelId: "id-1" }),
    lifecycleOf: () => Promise.resolve("unloaded"),
    readRecord: () => {
      reads++;
      return Promise.resolve({ kind: "absent" });
    },
  });
  let error: unknown;
  try {
    await ns.state("change");
  } catch (e) {
    error = e;
  }
  assert(error instanceof UserError, `${error}`);
  assertEquals(error.code, LIFECYCLE_TYPE_UNLOADED_CODE);
  assert(error.message.includes('"@missing/ext-type"'), error.message);
  assert(error.message.includes('"change"'), error.message);
  assertEquals(reads, 0);
});

Deno.test("data.lifecycleState: an attached lifecycle that cannot be used throws lifecycle_invalid and reads no record, never null", async () => {
  const type = ModelType.create(OWNER);
  let reads = 0;
  const ns = buildLifecycleNamespace({
    findSubject: () => Promise.resolve({ type, modelId: "id-1" }),
    lifecycleOf: () =>
      Promise.resolve({
        invalid: "two extensions attach lifecycles",
        owners: ["a", "b"],
      }),
    readRecord: () => {
      reads++;
      return Promise.resolve({ kind: "absent" });
    },
  });
  let thrown: unknown;
  try {
    await ns.state("change");
  } catch (e) {
    thrown = e;
  }
  assert(thrown instanceof UserError);
  assertEquals(thrown.code, LIFECYCLE_ERROR_CODES.lifecycleInvalid);
  assertEquals(reads, 0);
});

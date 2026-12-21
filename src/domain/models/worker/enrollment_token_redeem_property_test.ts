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

import { assert, assertEquals, assertRejects } from "@std/assert";
import fc from "fast-check";
import {
  type EnrollmentToken,
  redeemedToken,
} from "./enrollment_token_model.ts";

const NOW = new Date("2026-06-01T00:00:00.000Z");
const SECRET = "s3cret";

function token(overrides: Partial<EnrollmentToken> = {}): EnrollmentToken {
  return {
    name: "fleet",
    state: "unused",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2027-01-01T00:00:00.000Z",
    vaultName: "local",
    secretKey: "key",
    maxEnrollments: 1,
    bindings: [],
    ...overrides,
  };
}

const redeem = (
  stored: EnrollmentToken,
  machineId: string,
  presentedToken = SECRET,
  readSecret = () => Promise.resolve(SECRET),
) =>
  redeemedToken(
    "fleet",
    stored,
    { presentedToken, machineId, offeredLabels: {}, reservedLabelKeys: [] },
    NOW,
    readSecret,
  );

Deno.test("redeemedToken: any order of machines binds each once, never past the allowance, and never alters its input", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 8 }), { maxLength: 30 }),
      fc.integer({ min: 1, max: 5 }),
      async (machines, maxEnrollments) => {
        let stored = token({ maxEnrollments });
        const admitted = new Set<string>();
        for (const n of machines) {
          const machineId = `m${n}`;
          const before = structuredClone(stored);
          const known = admitted.has(machineId);
          if (!known && admitted.size === maxEnrollments) {
            await assertRejects(
              () => redeem(stored, machineId),
              Error,
              "allowance exhausted",
            );
          } else {
            const next = await redeem(stored, machineId);
            assertEquals(next === null, known);
            assertEquals(stored, before);
            stored = next ?? stored;
            admitted.add(machineId);
          }
          assertEquals(
            stored.bindings.map((b) => b.machineId),
            [...admitted],
          );
        }
      },
    ),
  );
});

Deno.test("redeemedToken: a closed token is refused before its secret is read", async () => {
  for (
    const [stored, reason] of [
      [token({ state: "revoked" }), "has been revoked"],
      [token({ state: "expired" }), "has expired"],
      [token({ expiresAt: NOW.toISOString() }), "has expired"],
    ] as const
  ) {
    let read = false;
    await assertRejects(
      () =>
        redeem(stored, "m1", SECRET, () => {
          read = true;
          return Promise.resolve(SECRET);
        }),
      Error,
      reason,
    );
    assert(!read);
  }
});

Deno.test("redeemedToken: a wrong secret is refused even for a bound machine", async () => {
  const stored = token({
    state: "enrolled",
    bindings: [{ machineId: "m1", enrolledAt: NOW.toISOString() }],
  });
  await assertRejects(
    () => redeem(stored, "m1", "wrong"),
    Error,
    "does not match",
  );
});

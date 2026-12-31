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
import { renewSignInIfDue, startSignInRenewal } from "./sign_in_renewal.ts";

const DATES = {
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-31T00:00:00.000Z",
};

for (
  const [what, now, signIn, renewals] of [
    ["fresh", "2026-01-10", DATES, 0],
    ["in its last third", "2026-01-25", DATES, 1],
    ["ended", "2026-03-01", DATES, 1],
    ["not made by up", "2026-03-01", null, 0],
  ] as const
) {
  Deno.test(`renewSignInIfDue: a sign-in ${what} is renewed ${renewals} times`, async () => {
    let renewed = 0;
    await renewSignInIfDue({
      signIn: () => Promise.resolve(signIn),
      renew: () => {
        renewed++;
        return Promise.resolve();
      },
      now: () => new Date(now),
      warn: () => {},
    });
    assertEquals(renewed, renewals);
  });
}

Deno.test("startSignInRenewal: a failed renewal is reported and tried again, and stopping waits for one", async () => {
  const third = Promise.withResolvers<void>();
  let tries = 0;
  const release = Promise.withResolvers<void>();
  let finished = false;
  const warned: unknown[] = [];
  const stop = startSignInRenewal({
    signIn: () => Promise.resolve(DATES),
    renew: async () => {
      if (++tries < 3) throw new Error("offline");
      third.resolve();
      await release.promise;
      finished = true;
    },
    now: () => new Date("2026-01-25"),
    warn: (error) => warned.push(error),
  }, 1);
  await third.promise;
  const stopped = stop();
  assertEquals(finished, false);
  release.resolve();
  await stopped;
  assertEquals(finished, true);
  assertEquals(warned.length, 2);
});

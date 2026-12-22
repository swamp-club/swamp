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
import {
  DeviceAuthPendingError,
  DeviceAuthRefusedError,
} from "../auth/login.ts";
import {
  beginBrowserSignIn,
  type BrowserSignInDeps,
  machineAccountFrom,
  pollBrowserSignIn,
} from "./browser_sign_in.ts";

const ADA = { id: "user-1", username: "ada" };

function fakes(over: Partial<BrowserSignInDeps> = {}) {
  let clock = 1_000_000;
  const calls = { polls: 0, ended: [] as string[] };
  const deps: BrowserSignInDeps = {
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "dev",
        userCode: "ABCD-EFGH",
        verificationUri: "https://swamp-club.com/device",
        expiresIn: 600,
        interval: 5,
      }),
    pollDeviceToken: () => {
      calls.polls++;
      return Promise.resolve({ accessToken: "sess" });
    },
    sessionAccount: () => Promise.resolve(ADA),
    endSession: (token) => {
      calls.ended.push(token);
      return Promise.resolve();
    },
    machineAccount: () => Promise.resolve(ADA),
    now: () => clock,
    ...over,
  };
  return { deps, calls, advance: (ms: number) => clock += ms };
}

Deno.test("pollBrowserSignIn: the machine's own account signs in, and its session is signed out", async () => {
  const { deps, calls, advance } = fakes();
  const pending = await beginBrowserSignIn(deps);
  assertEquals(pending.userCode, "ABCD-EFGH");
  advance(5_000);
  assertEquals(await pollBrowserSignIn(deps, pending), {
    kind: "signed_in",
    account: ADA,
  });
  assertEquals(calls.ended, ["sess"]);
});

Deno.test("pollBrowserSignIn: another account is refused, and its session is still signed out", async () => {
  const { deps, calls, advance } = fakes({
    sessionAccount: () => Promise.resolve({ id: "user-2", username: "eve" }),
  });
  const pending = await beginBrowserSignIn(deps);
  advance(5_000);
  assertEquals(await pollBrowserSignIn(deps, pending), {
    kind: "refused",
    message: "This page belongs to ada. You signed in as eve.",
  });
  assertEquals(calls.ended, ["sess"]);
});

Deno.test("pollBrowserSignIn: the same username on another account is refused", async () => {
  const { deps, advance } = fakes({
    sessionAccount: () => Promise.resolve({ id: "user-9", username: "ada" }),
  });
  const pending = await beginBrowserSignIn(deps);
  advance(5_000);
  assertEquals((await pollBrowserSignIn(deps, pending)).kind, "refused");
});

Deno.test("pollBrowserSignIn: a machine signed in as no person refuses everyone", async () => {
  const { deps, advance } = fakes({
    machineAccount: () => Promise.resolve(null),
  });
  const pending = await beginBrowserSignIn(deps);
  advance(5_000);
  assertEquals((await pollBrowserSignIn(deps, pending)).kind, "refused");
});

Deno.test("pollBrowserSignIn: never asks sooner than the interval, and slows down when told", async () => {
  let pendingAnswers = 2;
  const { deps, calls, advance } = fakes({
    pollDeviceToken: () => {
      calls.polls++;
      if (pendingAnswers-- > 0) {
        return Promise.reject(new DeviceAuthPendingError(pendingAnswers === 0));
      }
      return Promise.resolve({ accessToken: "sess" });
    },
  });
  const pending = await beginBrowserSignIn(deps);
  assertEquals((await pollBrowserSignIn(deps, pending)).kind, "pending");
  assertEquals(calls.polls, 0);
  advance(5_000);
  assertEquals((await pollBrowserSignIn(deps, pending)).kind, "pending");
  assertEquals(calls.polls, 1);
  advance(5_000);
  assertEquals((await pollBrowserSignIn(deps, pending)).kind, "pending");
  assertEquals(calls.polls, 2);
  assertEquals(pending.intervalMs, 10_000);
  advance(5_000);
  assertEquals((await pollBrowserSignIn(deps, pending)).kind, "pending");
  assertEquals(calls.polls, 2);
  advance(5_000);
  assertEquals((await pollBrowserSignIn(deps, pending)).kind, "signed_in");
});

Deno.test("pollBrowserSignIn: an expired code says so without asking", async () => {
  const { deps, calls, advance } = fakes();
  const pending = await beginBrowserSignIn(deps);
  advance(600_000);
  assertEquals(await pollBrowserSignIn(deps, pending), { kind: "expired" });
  assertEquals(calls.polls, 0);
});

Deno.test("pollBrowserSignIn: a refused code is an error", async () => {
  const { deps, advance } = fakes({
    pollDeviceToken: () =>
      Promise.reject(
        new DeviceAuthRefusedError(
          "Device authorization failed: access_denied",
        ),
      ),
  });
  const pending = await beginBrowserSignIn(deps);
  advance(5_000);
  await assertRejects(
    () => pollBrowserSignIn(deps, pending),
    DeviceAuthRefusedError,
    "access_denied",
  );
});

Deno.test("machineAccountFrom: a person's key names the account; a collective key or no answer names none", () => {
  assertEquals(
    machineAccountFrom({ authenticated: true, id: "user-1", username: "ada" }),
    ADA,
  );
  assertEquals(
    machineAccountFrom({
      authenticated: true,
      id: "user-1",
      username: "ada",
      collectiveToken: true,
    }),
    null,
  );
  assertEquals(machineAccountFrom({ authenticated: false }), null);
  assertEquals(machineAccountFrom({ authenticated: true }), null);
});

Deno.test("beginBrowserSignIn: a code's lifetime is bounded, and one with none is refused", async () => {
  const long = fakes({
    startDeviceAuth: () =>
      Promise.resolve({
        deviceCode: "dev",
        userCode: "ABCD",
        verificationUri: "https://swamp-club.example/device",
        expiresIn: 10 ** 9,
        interval: 5,
      }),
  });
  const pending = await beginBrowserSignIn(long.deps);
  assertEquals(pending.expiresAt - long.deps.now(), 1_800_000);
  for (const expiresIn of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const bad = fakes({
      startDeviceAuth: () =>
        Promise.resolve({
          deviceCode: "dev",
          userCode: "ABCD",
          verificationUri: "https://swamp-club.example/device",
          expiresIn,
          interval: 5,
        }),
    });
    await assertRejects(
      () => beginBrowserSignIn(bad.deps),
      Error,
      "no lifetime",
    );
  }
});

Deno.test("pollBrowserSignIn: two polls at once ask swamp-club once", async () => {
  let release = () => {};
  const { deps, calls, advance } = fakes({
    pollDeviceToken: async () => {
      calls.polls++;
      await new Promise<void>((resolve) => release = resolve);
      return { accessToken: "sess" };
    },
  });
  const pending = await beginBrowserSignIn(deps);
  advance(5_000);
  const first = pollBrowserSignIn(deps, pending);
  const second = await pollBrowserSignIn(deps, pending);
  assertEquals(second.kind, "pending");
  release();
  assertEquals((await first).kind, "signed_in");
  assertEquals(calls.polls, 1);
});

Deno.test("pollBrowserSignIn: a failure after the code is used is a refusal to try again, not a code still waiting", async () => {
  const { deps, calls, advance } = fakes({
    machineAccount: () => Promise.reject(new TypeError("network down")),
  });
  const pending = await beginBrowserSignIn(deps);
  advance(5_000);
  const result = await pollBrowserSignIn(deps, pending);
  assertEquals(result.kind, "refused");
  assertEquals(
    result.kind === "refused" && result.message.includes("Try again"),
    true,
  );
  assertEquals(calls.ended, ["sess"]);
});

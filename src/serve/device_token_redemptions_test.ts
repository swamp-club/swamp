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
  createDeviceTokenRedemptions,
  type DeviceTokenRedemption,
} from "./device_token_redemptions.ts";
import type { OAuthUserInfo } from "./oauth_client.ts";

const USER: OAuthUserInfo = {
  sub: "user-1",
  email: "user@example.com",
  name: "User",
  collectives: [],
  groups: [],
};

function grant(token: string): DeviceTokenRedemption {
  return { kind: "granted", token, principalId: "user:user-1", userInfo: USER };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

Deno.test("createDeviceTokenRedemptions: a request arriving while a redemption runs joins it", async () => {
  const redemptions = createDeviceTokenRedemptions();
  const held = deferred<DeviceTokenRedemption>();
  let runs = 0;
  const run = () => {
    runs++;
    return held.promise;
  };
  const first = redemptions.redeem("direct:dashboard", "code", run);
  const second = redemptions.redeem("direct:dashboard", "code", run);
  held.resolve(grant("tok"));
  const [owner, joiner] = await Promise.all([first, second]);
  assertEquals(runs, 1);
  assertEquals(owner, { redemption: grant("tok"), shared: false });
  assertEquals(joiner, { redemption: grant("tok"), shared: true });
});

Deno.test("createDeviceTokenRedemptions: a grant is replayed within the window and forgotten after it", async () => {
  let at = 1_000;
  const redemptions = createDeviceTokenRedemptions({
    replayMs: 100,
    now: () => at,
  });
  let runs = 0;
  const run = () => {
    runs++;
    return Promise.resolve(grant(`tok-${runs}`));
  };
  await redemptions.redeem("direct:cli", "code", run);
  at += 99;
  assertEquals(await redemptions.redeem("direct:cli", "code", run), {
    redemption: grant("tok-1"),
    shared: true,
  });
  at += 1;
  assertEquals(await redemptions.redeem("direct:cli", "code", run), {
    redemption: grant("tok-2"),
    shared: false,
  });
});

Deno.test("createDeviceTokenRedemptions: a grant is never replayed to another route", async () => {
  const redemptions = createDeviceTokenRedemptions();
  let runs = 0;
  const run = () => {
    runs++;
    return Promise.resolve(grant(`tok-${runs}`));
  };
  await redemptions.redeem("direct:dashboard", "code", run);
  const other = await redemptions.redeem("direct:cli", "code", run);
  assertEquals(other, { redemption: grant("tok-2"), shared: false });
});

Deno.test("createDeviceTokenRedemptions: a refusal or failure is shared with joiners but not remembered", async () => {
  const redemptions = createDeviceTokenRedemptions();
  const held = deferred<DeviceTokenRedemption>();
  const started = deferred<void>();
  const run = () => {
    started.resolve();
    return held.promise;
  };
  const first = redemptions.redeem("r", "code", run);
  const second = redemptions.redeem("r", "code", run);
  await started.promise;
  held.reject(new Error("pending"));
  const settled = await Promise.allSettled([first, second]);
  assertEquals(
    settled.map((s) => s.status === "rejected" && String(s.reason)),
    ["Error: pending", "Error: pending"],
  );

  const refused = await redemptions.redeem(
    "r",
    "code",
    () =>
      Promise.resolve<DeviceTokenRedemption>({
        kind: "not_admitted",
        reason: "no",
        sub: "user-1",
      }),
  );
  assertEquals(refused.shared, false);
  const again = await redemptions.redeem(
    "r",
    "code",
    () => Promise.resolve(grant("tok")),
  );
  assertEquals(again, { redemption: grant("tok"), shared: false });
});

Deno.test("createDeviceTokenRedemptions: a run that throws at once leaves nothing in flight", async () => {
  const redemptions = createDeviceTokenRedemptions();
  await assertRejects(
    () =>
      redemptions.redeem("r", "code", () => {
        throw new Error("boom");
      }),
    Error,
    "boom",
  );
  const next = await redemptions.redeem(
    "r",
    "code",
    () => Promise.resolve(grant("tok")),
  );
  assertEquals(next.shared, false);
});

Deno.test("createDeviceTokenRedemptions: past the cap the oldest grant is forgotten first", async () => {
  const redemptions = createDeviceTokenRedemptions({ maxEntries: 2 });
  const run = (token: string) => () => Promise.resolve(grant(token));
  await redemptions.redeem("r", "a", run("a"));
  await redemptions.redeem("r", "b", run("b"));
  await redemptions.redeem("r", "c", run("c"));
  assertEquals((await redemptions.redeem("r", "a", run("a2"))).shared, false);
  assertEquals((await redemptions.redeem("r", "c", run("c2"))).shared, true);
});

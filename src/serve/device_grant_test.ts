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
import { waitFor } from "@swamp-club/swamp-testing";
import { UserError } from "../domain/errors.ts";
import { MAX_GRANT_LIFETIME_MS } from "../domain/serve/pending_grant.ts";
import { type DeviceGrantOptions, runDeviceGrant } from "./device_grant.ts";
import {
  DeviceGrantPollError,
  type DeviceGrantResponse,
  type OAuthTokenResponse,
} from "./oauth_client.ts";

const TOKEN: OAuthTokenResponse = { accessToken: "t", tokenType: "Bearer" };
const START = 1_000_000;

/** a provider that answers each poll in turn, then keeps saying pending */
function world(
  answers: (OAuthTokenResponse | Error)[],
  grant: Partial<DeviceGrantResponse> = {},
) {
  let clock = START;
  const sleeps: number[] = [];
  const seen: string[] = [];
  let polls = 0;
  const options: DeviceGrantOptions = {
    providerUrl: "https://club.example",
    clientId: "cli",
    failure: "Registration failed",
    expiredCode: "expired",
    onPending: (prompt) =>
      seen.push(
        `${prompt.url} ${prompt.userCode} ${
          prompt.expiresAt.getTime() - START
        }`,
      ),
    onEnded: () => seen.push("ended"),
    start: () =>
      Promise.resolve({
        deviceCode: "d",
        userCode: "ABCD",
        verificationUri: "https://club.example/device",
        expiresIn: 900,
        interval: 5,
        ...grant,
      }),
    poll: () => {
      polls++;
      const answer = answers.shift() ??
        new DeviceGrantPollError("authorization_pending");
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(answer);
    },
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  };
  return { options, sleeps, seen, polls: () => polls };
}

Deno.test("runDeviceGrant: asks, polls until approved and says the wait ended", async () => {
  const w = world([
    new DeviceGrantPollError("authorization_pending"),
    new DeviceGrantPollError("slow_down"),
    TOKEN,
  ]);
  assertEquals(await runDeviceGrant(w.options), TOKEN);
  assertEquals(w.seen, ["https://club.example/device ABCD 900000", "ended"]);
  assertEquals(w.sleeps, [5_000, 10_000]);
});

Deno.test("runDeviceGrant: prefers the URL that carries the code", async () => {
  const w = world([TOKEN], {
    verificationUriComplete: "https://club.example/device?user_code=ABCD",
  });
  await runDeviceGrant(w.options);
  assertEquals(
    w.seen[0],
    "https://club.example/device?user_code=ABCD ABCD 900000",
  );
});

Deno.test("runDeviceGrant: waits the whole lifetime of the code, then fails with the expiry's code", async () => {
  const w = world([]);
  const error = await assertRejects(() => runDeviceGrant(w.options), UserError);
  assertEquals(error.code, "expired");
  assertEquals(w.sleeps.reduce((a, b) => a + b, 0), 900_000);
  assertEquals(w.seen.at(-1), "ended");
});

Deno.test("runDeviceGrant: the provider's own expiry is the same failure, and a denial is not", async () => {
  const expired = world([new DeviceGrantPollError("expired_token")]);
  assertEquals(
    (await assertRejects(() => runDeviceGrant(expired.options), UserError))
      .code,
    "expired",
  );
  const denied = world([new DeviceGrantPollError("access_denied")]);
  const error = await assertRejects(
    () => runDeviceGrant(denied.options),
    UserError,
    "Registration failed: access_denied",
  );
  assertEquals(error.code, undefined);
  assertEquals(denied.seen.at(-1), "ended");
});

Deno.test("runDeviceGrant: a poll the provider did not answer leaves the code usable", async () => {
  const w = world([
    new TypeError("connection reset"),
    new DeviceGrantPollError("unknown", "bad gateway", 502),
    new DeviceGrantPollError("unknown", "slow", 429),
    TOKEN,
  ]);
  assertEquals(await runDeviceGrant(w.options), TOKEN);
  assertEquals(w.polls(), 4);
  const refused = world([
    new DeviceGrantPollError("unknown", "no", 403),
    TOKEN,
  ]);
  await assertRejects(
    () => runDeviceGrant(refused.options),
    UserError,
    "Registration failed: no",
  );
});

Deno.test("runDeviceGrant: a lifetime is cut to the limit, and one the provider left out has a default", async () => {
  for (
    const [expiresIn, ms] of [
      [7 * 86_400, MAX_GRANT_LIFETIME_MS],
      [0, 300_000],
      [NaN, 300_000],
    ]
  ) {
    const w = world([TOKEN], { expiresIn });
    await runDeviceGrant(w.options);
    assertEquals(w.seen[0], `https://club.example/device ABCD ${ms}`);
  }
});

Deno.test("runDeviceGrant: a prompt that cannot be shown ends it before any poll", async () => {
  const w = world([TOKEN]);
  await assertRejects(
    () =>
      runDeviceGrant({
        ...w.options,
        onPending: () => {
          throw new UserError("no");
        },
      }),
    UserError,
    "no",
  );
  assertEquals(w.polls(), 0);
  assertEquals(w.seen, []);
});

Deno.test("runDeviceGrant: a poll the provider leaves hanging ends when the code does", async () => {
  const w = world([], { expiresIn: 0.05 });
  let failure: unknown;
  runDeviceGrant({
    ...w.options,
    now: Date.now,
    poll: (_url, _id, _secret, _code, signal) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason))
      ),
  }).catch((error) => failure = error);
  await waitFor(() => failure !== undefined, "the expiry to end the wait");
  assertEquals((failure as UserError).code, "expired");
});

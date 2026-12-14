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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  type ClubRegistration,
  setUpClubRegistration,
} from "./club_registration.ts";
import type { RegisterInstanceRequest } from "./oauth_client.ts";

const COLLECTIVE_KEY = "swamp_org_key";
const PERSONAL_KEY = "swamp_personal";

function setUp(options: {
  apiKey?: string | null;
  oauthClientId?: string;
  allowed?: string[];
  lookup?: (signal: AbortSignal) => Promise<string>;
}) {
  const allowed = options.allowed ?? [];
  const lookups: AbortSignal[] = [];
  const setup = setUpClubRegistration({
    providerUrl: "https://club.example",
    oauthClientId: "oauthClientId" in options ? options.oauthClientId : "clt-1",
    apiKey: "apiKey" in options ? options.apiKey : COLLECTIVE_KEY,
    allowedCollectives: () => allowed,
    lookupKeyCollective: (providerUrl, apiKey, signal) => {
      assertEquals(providerUrl, "https://club.example");
      assertEquals(apiKey, options.apiKey ?? COLLECTIVE_KEY);
      lookups.push(signal);
      return options.lookup?.(signal) ?? Promise.resolve("key-collective");
    },
    build: (oauthClientId, collectiveSlugs): RegisterInstanceRequest => ({
      oauthClientId,
      instanceId: "inst-1",
      collectiveSlugs,
      hostname: "h",
      version: "v",
      deploymentMode: "local",
    }),
  });
  return { setup, allowed, lookups };
}

function registrationOf(
  setup: ReturnType<typeof setUp>["setup"],
): ClubRegistration {
  assert("registration" in setup, "expected a registration");
  return setup.registration;
}

Deno.test("setUpClubRegistration: skips without an OAuth client id", () => {
  const { setup } = setUp({ oauthClientId: undefined });
  assert("skipReason" in setup);
  assertStringIncludes(setup.skipReason, "OAuth client id");
});

Deno.test("setUpClubRegistration: skips without an API key", () => {
  for (const apiKey of [null, undefined, ""]) {
    const { setup } = setUp({ apiKey });
    assert("skipReason" in setup);
    assertStringIncludes(setup.skipReason, "API key");
  }
});

Deno.test("ClubRegistration: a collective key with no allowed collectives registers under its own collective", async () => {
  const { setup } = setUp({ allowed: [] });
  const registration = registrationOf(setup);
  assertEquals(registration.skipReason(), undefined);
  assertEquals(registration.dependsOnAllowedCollectives, false);
  const request = await registration.request(AbortSignal.timeout(5_000));
  assertEquals(request.collectiveSlugs, ["key-collective"]);
  assertEquals(request.oauthClientId, "clt-1");
});

Deno.test("ClubRegistration: a collective key ignores allowed collectives, matching or foreign", async () => {
  for (const allowed of [["key-collective"], ["other"], ["a", "b"]]) {
    const registration = registrationOf(setUp({ allowed }).setup);
    const request = await registration.request(AbortSignal.timeout(5_000));
    assertEquals(request.collectiveSlugs, ["key-collective"]);
  }
});

Deno.test("ClubRegistration: a personal key registers under the allowed collectives in force", async () => {
  const { setup, allowed, lookups } = setUp({
    apiKey: PERSONAL_KEY,
    allowed: ["a", "b"],
  });
  const registration = registrationOf(setup);
  assertEquals(registration.dependsOnAllowedCollectives, true);
  assertEquals(
    (await registration.request(AbortSignal.timeout(5_000))).collectiveSlugs,
    ["a", "b"],
  );
  allowed.push("c");
  assertEquals(
    (await registration.request(AbortSignal.timeout(5_000))).collectiveSlugs,
    ["a", "b", "c"],
  );
  assertEquals(lookups.length, 0);
});

Deno.test("ClubRegistration: a personal key with no allowed collectives is skipped with a reason", async () => {
  const registration = registrationOf(
    setUp({ apiKey: PERSONAL_KEY, allowed: [] }).setup,
  );
  const reason = registration.skipReason();
  assert(reason !== undefined);
  assertStringIncludes(reason, "personal key");
  await assertRejects(
    () => registration.request(AbortSignal.timeout(5_000)),
    Error,
    "personal key",
  );
});

Deno.test("ClubRegistration: keeps the key's collective once looked up", async () => {
  const { setup, lookups } = setUp({});
  const registration = registrationOf(setup);
  await registration.request(AbortSignal.timeout(5_000));
  await registration.request(AbortSignal.timeout(5_000));
  assertEquals(lookups.length, 1);
});

Deno.test("ClubRegistration: a failed lookup is asked again at the next registration", async () => {
  let fail = true;
  const { setup, lookups } = setUp({
    lookup: () =>
      fail
        ? Promise.reject(new Error("whoami down"))
        : Promise.resolve("key-collective"),
  });
  const registration = registrationOf(setup);
  await assertRejects(
    () => registration.request(AbortSignal.timeout(5_000)),
    Error,
    "whoami down",
  );
  fail = false;
  const request = await registration.request(AbortSignal.timeout(5_000));
  assertEquals(request.collectiveSlugs, ["key-collective"]);
  assertEquals(lookups.length, 2);
});

Deno.test("ClubRegistration: the lookup runs under the signal the registration is given", async () => {
  const { setup, lookups } = setUp({});
  const signal = AbortSignal.timeout(5_000);
  await registrationOf(setup).request(signal);
  assertEquals(lookups, [signal]);
});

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

import { assert, assertEquals, assertThrows } from "@std/assert";
import fc from "fast-check";
import { UserError } from "../errors.ts";
import {
  parseProfileName,
  Profile,
  PROFILE_LOG_LEVELS,
  PROFILE_TELEMETRY,
} from "./profile.ts";

const text = fc.string({ minLength: 1 }).filter((s) => s.trim() !== "");
const host = fc.stringMatching(/^[a-z][a-z0-9]{0,12}$/);
const port = fc.integer({ min: 1, max: 65535 });
const address = fc.tuple(
  fc.constantFrom("ws", "wss", "http", "https"),
  host,
  port,
).map(([scheme, name, at]) => `${scheme}://${name}.example:${at}`);

const settings = fc.record({
  description: text,
  server: address,
  tokenFile: text,
  caCert: text,
  extraHeadersFile: text,
  timeoutMs: fc.integer({ min: 1 }),
  logLevel: fc.constantFrom(...PROFILE_LOG_LEVELS),
  telemetry: fc.constantFrom(...PROFILE_TELEMETRY),
  telemetryEndpoint: host.map((name) => `https://${name}.example`),
  explicitOnly: fc.boolean(),
}, { requiredKeys: [] });

Deno.test("Profile: valid settings round trip unchanged", () => {
  fc.assert(fc.property(settings, (value) => {
    const profile = Profile.create("p", value);
    assertEquals(profile.settings, value);
    assertEquals(Profile.create("p", profile.settings), profile);
  }));
});

Deno.test("Profile: an address holding a credential is refused and never echoed", () => {
  fc.assert(
    fc.property(address, fc.uuid(), fc.nat(3), (base, secret, where) => {
      const url = new URL(base);
      if (where === 0) url.username = secret;
      else if (where === 1) url.password = secret;
      else if (where === 2) url.search = secret;
      else url.hash = secret;
      const error = assertThrows(
        () => Profile.create("p", { server: url.href }),
        UserError,
      );
      assert(!error.message.includes(secret));
    }),
  );
});

Deno.test("Profile: names an address only when it shares its origin", () => {
  fc.assert(fc.property(address, address, (own, other) => {
    const profile = Profile.create("p", { server: own });
    assert(profile.names(own) && profile.sharesOriginWith(`${own}/w/team`));
    assert(!profile.names(`${own}/w/team`));
    if (profile.names(other)) assert(profile.sharesOriginWith(other));
  }));
});

Deno.test("Profile: without a server it names no address", () => {
  const profile = Profile.create("p", { telemetry: "disabled" });
  assertEquals(profile.names("wss://prod.example"), false);
  assertEquals(profile.sharesOriginWith("wss://prod.example"), false);
  assert(profile.optsOutOfTelemetry);
});

Deno.test("Profile: a value it cannot use is refused, an unknown key is reported", () => {
  for (
    const bad of [
      { telemetry: "off" },
      { telemetry: false },
      { timeoutMs: 0 },
      { timeoutMs: "5" },
      { logLevel: "loud" },
      { server: "prod.example" },
      { explicitOnly: "true" },
      { tokenFile: " " },
      { telemetryEndpoint: "wss://x.example" },
    ]
  ) assertThrows(() => Profile.create("p", bad), UserError);
  assertEquals(Profile.create("p", { later: 1 }).unknownKeys, ["later"]);
});

Deno.test("parseProfileName: accepts simple names and refuses the rest", () => {
  for (const name of ["prod", "eu-west.1", "A_b", "9"]) {
    assertEquals(parseProfileName(name), name);
  }
  for (const name of ["", "-x", "a b", "a/b", "a\n", "x".repeat(65)]) {
    assertThrows(() => parseProfileName(name), UserError);
  }
});

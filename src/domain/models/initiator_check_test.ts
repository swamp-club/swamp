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
import { InitiatorCheck, isAppStartedRun } from "./initiator_check.ts";

Deno.test("InitiatorCheck: a method sees a frozen copy with the client alone", () => {
  const seen = InitiatorCheck.forMethod(new InitiatorCheck("direct:cli"));
  assertEquals(seen, { client: "direct:cli" });
  assert(Object.isFrozen(seen));
});

Deno.test("InitiatorCheck: nothing shaped like a check counts as one", () => {
  const made = new InitiatorCheck("direct:cli");
  const lookalikes: unknown[] = [
    undefined,
    null,
    true,
    "direct:cli",
    { client: "direct:cli" },
    InitiatorCheck.forMethod(made),
    { ...made },
    structuredClone({ client: "direct:cli" }),
    JSON.parse(JSON.stringify(made)),
    Object.create(InitiatorCheck.prototype),
  ];
  for (const value of lookalikes) {
    assertEquals(InitiatorCheck.forMethod(value), undefined);
  }
});

Deno.test("isAppStartedRun: only the app's own tag says so", () => {
  assertEquals(isAppStartedRun(undefined), false);
  assertEquals(isAppStartedRun({}), false);
  assertEquals(isAppStartedRun({ app: "@acme/cost" }), false);
  assertEquals(isAppStartedRun({ "swamp.app": "" }), true);
  assertEquals(isAppStartedRun({ "swamp.app": "@acme/cost" }), true);
});

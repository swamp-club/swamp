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
import { InitiatorCheck } from "./initiator_check.ts";
import { LinkedInitiator } from "./linked_initiator.ts";

const VIEW = {
  app: "ops",
  link: "l1",
  consentedAt: "2026-12-01T00:00:00.000Z",
};

Deno.test("LinkedInitiator: a method sees a frozen copy with the app, the link and the consent alone", () => {
  const given = { ...VIEW, email: "ann@example.com" };
  const seen = LinkedInitiator.forMethod(new LinkedInitiator(given));
  assertEquals(seen, VIEW);
  assert(Object.isFrozen(seen));
});

Deno.test("LinkedInitiator: nothing shaped like one counts, and neither it nor a check counts as the other", () => {
  const made = new LinkedInitiator(VIEW);
  const lookalikes: unknown[] = [
    undefined,
    null,
    true,
    "ops",
    VIEW,
    LinkedInitiator.forMethod(made),
    { ...made },
    JSON.parse(JSON.stringify(made)),
    Object.create(LinkedInitiator.prototype),
    new InitiatorCheck("integration:ops"),
  ];
  for (const value of lookalikes) {
    assertEquals(LinkedInitiator.forMethod(value), undefined);
  }
  assertEquals(InitiatorCheck.forMethod(made), undefined);
});

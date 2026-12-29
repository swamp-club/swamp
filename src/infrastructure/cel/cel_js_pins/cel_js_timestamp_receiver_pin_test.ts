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

import { assert, assertEquals, assertInstanceOf } from "@std/assert";
import { dynEnvironment, pin } from "./cel_js_pin_test_helpers.ts";

Deno.test(
  pin(
    "a registered receiver function on google.protobuf.Timestamp is called with the Date",
  ),
  () => {
    const env = dynEnvironment();
    let received: unknown;
    env.registerFunction(
      "google.protobuf.Timestamp.fmt(string): string",
      (instant: unknown, layout: string) => {
        received = instant;
        return layout;
      },
    );
    assertEquals(
      env.evaluate("timestamp('2026-01-01T00:00:00Z').fmt('x')"),
      "x",
    );
    assertInstanceOf(received, Date);
    assertEquals(
      (received as Date).toISOString(),
      "2026-01-01T00:00:00.000Z",
    );
    assert(env.check("timestamp('2026-01-01T00:00:00Z').fmt('x')").valid);
    assertEquals(env.check("'s'.fmt('x')").valid, false);
  },
);

Deno.test(
  pin(
    "a registered free function returning google.protobuf.Timestamp takes part in timestamp arithmetic",
  ),
  () => {
    const env = dynEnvironment();
    env.registerFunction(
      "clock(): google.protobuf.Timestamp",
      () => new Date("2026-01-04T00:00:00Z"),
    );
    const shifted = env.evaluate("clock() - duration('72h')");
    assertInstanceOf(shifted, Date);
    assertEquals(shifted.toISOString(), "2026-01-01T00:00:00.000Z");
    assertEquals(
      env.evaluate("clock() > timestamp('2026-01-01T00:00:00Z')"),
      true,
    );
    assert(env.check("clock() - duration('1h') < clock()").valid);
  },
);

Deno.test(
  pin("a duration string has no day unit"),
  () => {
    const env = dynEnvironment();
    let threw = false;
    try {
      env.evaluate("duration('3d')");
    } catch {
      threw = true;
    }
    assert(threw);
  },
);

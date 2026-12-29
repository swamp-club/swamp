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
import { UserError } from "../../domain/errors.ts";
import { RootListener, rootRoute } from "./root_route.ts";

const arbPort = fc.integer({ min: 1, max: 65_535 });
const arbOctet = fc.integer({ min: 0, max: 255 });
const arbLoopback = fc.oneof(
  fc.constant("::1"),
  fc.tuple(arbOctet, arbOctet, arbOctet).map((o) => `127.${o.join(".")}`),
);
const arbOffLoopback = fc.tuple(arbOctet, arbOctet, arbOctet, arbOctet)
  .filter(([first]) => first !== 127)
  .map((o) => o.join("."));

Deno.test("RootListener: any bound loopback address round-trips through the flag, equal by value", () => {
  fc.assert(fc.property(arbLoopback, arbPort, (hostname, port) => {
    const bound = RootListener.bound({ hostname, port });
    assert(bound !== null);
    const parsed = RootListener.parse(bound.toString());
    assertEquals(parsed, bound);
    assertEquals(bound, parsed);
    assertEquals(parsed.port, port);
  }));
});

Deno.test("RootListener: no address off loopback makes a listener", () => {
  fc.assert(fc.property(arbOffLoopback, arbPort, (hostname, port) => {
    assertEquals(RootListener.bound({ hostname, port }), null);
    assertThrows(
      () => RootListener.parse(`http://${hostname}:${port}`),
      UserError,
    );
  }));
});

Deno.test("RootListener.parse: any text parses to a loopback listener or is refused as a UserError", () => {
  fc.assert(fc.property(fc.oneof(fc.string(), fc.webUrl()), (text) => {
    try {
      assert(rootRoute("http://a.example", RootListener.parse(text)) !== null);
    } catch (error) {
      assert(error instanceof UserError);
    }
  }));
});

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
import { PinIndex } from "./dependency_pins.ts";

Deno.test("PinIndex.decide: an unpinned name is free", () => {
  assertEquals(new PinIndex().decide("@ns/d", "2026.01.01.1"), {
    kind: "free",
  });
});

Deno.test("PinIndex.decide: a single pin newer than installed moves up to it", () => {
  const pins = new PinIndex();
  pins.replace("@ns/pp", [{ name: "@ns/pd", version: "2026.02.01.1" }]);
  assertEquals(pins.decide("@ns/pd", "2026.01.01.1"), {
    kind: "move",
    version: "2026.02.01.1",
    pinnedBy: [{ by: "@ns/pp", version: "2026.02.01.1" }],
  });
});

Deno.test("PinIndex.decide: installed at the pin holds", () => {
  const pins = new PinIndex();
  pins.replace("@ns/u2", [{ name: "@ns/s", version: "2026.01.01.1" }]);
  assertEquals(pins.decide("@ns/s", "2026.01.01.1"), {
    kind: "hold",
    atPin: true,
    pinnedBy: [{ by: "@ns/u2", version: "2026.01.01.1" }],
    reason: "pinned: @ns/u2 pins 2026.01.01.1",
  });
});

Deno.test("PinIndex.decide: installed newer than the pin holds, never downgrading", () => {
  const pins = new PinIndex();
  pins.replace("@ns/pp", [{ name: "@ns/pd", version: "2026.02.01.1" }]);
  const decision = pins.decide("@ns/pd", "2026.03.01.1");
  assertEquals(decision.kind, "hold");
  assertEquals(
    decision.kind === "hold" ? decision.reason : "",
    "installed 2026.03.01.1 is newer than the pin, not downgraded: @ns/pp pins 2026.02.01.1",
  );
});

Deno.test("PinIndex.decide: two different pins hold as a conflict", () => {
  const pins = new PinIndex();
  pins.replace("@ns/b", [{ name: "@ns/s", version: "2026.02.01.1" }]);
  pins.replace("@ns/a", [{ name: "@ns/s", version: "2026.03.01.1" }]);
  assertEquals(pins.decide("@ns/s", "2026.01.01.1"), {
    kind: "hold",
    atPin: false,
    pinnedBy: [
      { by: "@ns/a", version: "2026.03.01.1" },
      { by: "@ns/b", version: "2026.02.01.1" },
    ],
    reason:
      "pinned to different versions: @ns/a pins 2026.03.01.1, @ns/b pins 2026.02.01.1",
  });
});

Deno.test("PinIndex.replace: a new manifest drops the pins of the previous one, and self-pins and non-CalVer pins are ignored", () => {
  const pins = new PinIndex();
  pins.replace("@ns/b", [{ name: "@ns/s", version: "2026.01.01.1" }]);
  pins.replace("@ns/b", [
    { name: "@ns/b", version: "2026.01.01.1" },
    { name: "@ns/t", version: "latest" },
  ]);
  assertEquals(pins.pinsOn("@ns/s"), []);
  assertEquals(pins.pinsOn("@ns/b"), []);
  assertEquals(pins.pinsOn("@ns/t"), []);
});

Deno.test("PinIndex.pinsOn: orders pinners by code point, independent of the host locale", () => {
  const pins = new PinIndex();
  for (const by of ["@ns/a_b", "@ns/B", "@ns/a-b", "@ns/a"]) {
    pins.replace(by, [{ name: "@ns/d", version: "2026.01.01.1" }]);
  }
  assertEquals(pins.pinsOn("@ns/d").map((p) => p.by), [
    "@ns/B",
    "@ns/a",
    "@ns/a-b",
    "@ns/a_b",
  ]);
});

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
import fc from "fast-check";
import { decideDelivery } from "./event_delivery.ts";

Deno.test("decideDelivery: no refusal and no unrecorded run is ever acknowledged", () => {
  fc.assert(
    fc.property(
      fc.oneof(
        fc.string(),
        fc.constantFrom("busy", "failed", "forbidden", "toString", "held"),
      ),
      fc.constantFrom("started" as const, "duplicate" as const),
      (code, launched) => {
        const refused = decideDelivery({
          outcome: "refused",
          code,
          message: "",
        });
        assert(refused.action !== "acknowledge");
        assertEquals(refused.code, code);
        assertEquals(
          decideDelivery({ outcome: launched, recorded: false }).action,
          "resend",
        );
      },
    ),
  );
});

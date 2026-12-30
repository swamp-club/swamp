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
import fc from "fast-check";
import type { ServerToken } from "../models/access/server_token_model.ts";
import {
  chooseServerTokenHolder,
  isLiveServerToken,
  type ServerTokenHolder,
} from "./server_token_holders.ts";

const NOW = Date.parse("2026-12-30T00:00:00.000Z");

const arbHolder: fc.Arbitrary<ServerTokenHolder> = fc.record({
  definitionId: fc.uuid(),
  resolution: fc.constantFrom("shadowed" as const, "orphaned" as const),
  token: fc.record({
    state: fc.constantFrom("active", "expired", "revoked"),
    expiresAt: fc.constantFrom(
      "2026-12-29T00:00:00.000Z",
      "2027-12-30T00:00:00.000Z",
    ),
  }).map((token) => token as ServerToken),
});

const arbHolders = fc.uniqueArray(arbHolder, {
  selector: (h) => h.definitionId,
  maxLength: 6,
}).chain((holders) =>
  fc.boolean().map((hasCurrent) =>
    holders.map((h, i): ServerTokenHolder =>
      i === 0 && hasCurrent ? { ...h, resolution: "current" } : h
    )
  )
);

Deno.test("chooseServerTokenHolder: the order of the records never changes the answer", () => {
  fc.assert(
    fc.property(
      arbHolders.chain((holders) =>
        fc.tuple(
          fc.constant(holders),
          fc.shuffledSubarray(holders, { minLength: holders.length }),
        )
      ),
      ([holders, shuffled]) => {
        assertEquals(
          chooseServerTokenHolder(holders, NOW),
          chooseServerTokenHolder(shuffled, NOW),
        );
      },
    ),
  );
});

Deno.test("chooseServerTokenHolder: more than one live token with a definition is never chosen between", () => {
  fc.assert(
    fc.property(arbHolders, (holders) => {
      const live = holders.filter((h) =>
        h.resolution !== "orphaned" && isLiveServerToken(h.token, NOW)
      );
      const choice = chooseServerTokenHolder(holders, NOW);
      assertEquals(choice.kind === "ambiguous", live.length > 1);
      if (live.length === 1) {
        assertEquals(choice, { kind: "chosen", holder: live[0] });
      }
    }),
  );
});

Deno.test("chooseServerTokenHolder: a single token login reaches is always the answer", () => {
  fc.assert(
    fc.property(arbHolder, (h) => {
      const holder: ServerTokenHolder = { ...h, resolution: "current" };
      assertEquals(chooseServerTokenHolder([holder], NOW), {
        kind: "chosen",
        holder,
      });
    }),
  );
});

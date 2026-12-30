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
import type { ServerToken } from "../models/access/server_token_model.ts";
import {
  chooseServerTokenHolder,
  type ServerTokenHolder,
} from "./server_token_holders.ts";

const NOW = Date.parse("2026-12-30T00:00:00.000Z");

function holder(
  definitionId: string,
  resolution: ServerTokenHolder["resolution"],
  token: Partial<ServerToken> = {},
): ServerTokenHolder {
  return {
    definitionId,
    resolution,
    token: {
      name: "my-ui",
      state: "active",
      principalId: "user:me",
      principalEmail: "me@example.com",
      collectives: [],
      groups: [],
      createdAt: "2026-08-07T00:00:00.000Z",
      expiresAt: "2027-08-07T00:00:00.000Z",
      vaultName: "_token-secrets",
      secretKey: "server-token-my-ui",
      ...token,
    },
  };
}

function chosenId(holders: ServerTokenHolder[]): string | undefined {
  const choice = chooseServerTokenHolder(holders, NOW);
  return choice.kind === "chosen" ? choice.holder.definitionId : undefined;
}

Deno.test("chooseServerTokenHolder: the one live token wins over the one login reaches", () => {
  assertEquals(
    chosenId([
      holder("a", "current", { state: "revoked" }),
      holder("b", "shadowed"),
    ]),
    "b",
  );
});

Deno.test("chooseServerTokenHolder: an active token past its expiry is not live", () => {
  assertEquals(
    chosenId([
      holder("a", "current", { state: "revoked" }),
      holder("b", "shadowed", { expiresAt: "2026-12-29T00:00:00.000Z" }),
    ]),
    "a",
  );
});

Deno.test("chooseServerTokenHolder: a shadowed token is chosen when it is the only one", () => {
  assertEquals(chosenId([holder("b", "shadowed", { state: "revoked" })]), "b");
});

Deno.test("chooseServerTokenHolder: two live tokens are ambiguous", () => {
  const choice = chooseServerTokenHolder(
    [holder("b", "shadowed"), holder("a", "current")],
    NOW,
  );
  assertEquals(
    choice.kind === "ambiguous" && choice.holders.map((h) => h.definitionId),
    ["a", "b"],
  );
});

Deno.test("chooseServerTokenHolder: a token without a definition never competes with one that has it", () => {
  assertEquals(
    chosenId([holder("a", "orphaned"), holder("b", "current")]),
    "b",
  );
  assertEquals(
    chooseServerTokenHolder([holder("a", "orphaned")], NOW).kind,
    "orphaned",
  );
});

Deno.test("chooseServerTokenHolder: no records choose nothing", () => {
  assertEquals(chooseServerTokenHolder([], NOW), { kind: "none" });
});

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

import { assertEquals, assertRejects } from "@std/assert";
import type { DatastoreConfig } from "../domain/datastore/datastore_config.ts";
import { UserError } from "../domain/errors.ts";
import type { ServerTokenTarget } from "../libswamp/access/token_holders.ts";
import { pullServerTokenTarget } from "./server_token_target.ts";

const FOUND: ServerTokenTarget = {
  kind: "found",
  id: "def-a",
  name: "ci",
  resolution: "current",
};

/** a machine that has the token's record only once it has pulled */
function secondMachine() {
  const calls: string[] = [];
  let pulled = false;
  return {
    calls,
    source: {
      syncService: {
        pullChanged: (options?: { namespace?: string }) => {
          calls.push(`pull ${options?.namespace}`);
          pulled = true;
          return Promise.resolve(1);
        },
      },
      catalogStore: { invalidate: () => void calls.push("invalidate") },
      datastoreConfig: {
        type: "@test/bucket",
        config: {},
        datastorePath: "/unused",
        namespace: "team-a",
      } as DatastoreConfig,
      resolveToken: () => {
        calls.push("resolve");
        return Promise.resolve<ServerTokenTarget>(
          pulled ? FOUND : { kind: "missing" },
        );
      },
    },
  };
}

Deno.test("pullServerTokenTarget: finds a token another machine minted, by pulling before it looks", async () => {
  const { calls, source } = secondMachine();
  assertEquals(await pullServerTokenTarget(source, "ci", "ci"), FOUND);
  assertEquals(calls, ["pull team-a", "invalidate", "resolve"]);
});

Deno.test("pullServerTokenTarget: refuses a missing token without a datastore to pull from", async () => {
  const { source } = secondMachine();
  await assertRejects(
    () =>
      pullServerTokenTarget({ ...source, syncService: undefined }, "ci", "ci"),
    UserError,
    "Server token 'ci' not found",
  );
});

Deno.test("pullServerTokenTarget: refuses a token whose name is not the one locked", async () => {
  const { source } = secondMachine();
  await assertRejects(
    () => pullServerTokenTarget(source, "def-a", "def-a"),
    UserError,
    "run it again",
  );
});

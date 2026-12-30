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
import type { Principal } from "../../domain/access/principal.ts";
import { InitiatorCheck } from "../../domain/models/initiator_check.ts";
import {
  checkedInitiator,
  type ConnectionContext,
  markDispatched,
  setConnectionAgent,
  setConnectionClient,
  setConnectionDelegation,
} from "./shared.ts";

const PERSON: Principal = { kind: "user", id: "ann" };

interface Case {
  readonly mode?: "none" | "token" | "oauth";
  readonly principal?: Principal | null;
  readonly client?: string;
  readonly delegation?: string;
  readonly agent?: string;
  readonly dispatched?: boolean;
  readonly runtimeTags?: Record<string, string>;
  readonly lastEvaluated?: boolean;
  readonly lockHolderTokens?: string;
}

function checkOf(given: Case): { client: string } | undefined {
  const socket = {} as WebSocket;
  if (given.client !== undefined) setConnectionClient(socket, given.client);
  setConnectionDelegation(socket, given.delegation);
  if (given.agent !== undefined) setConnectionAgent(socket, given.agent);
  if (given.dispatched) markDispatched(socket);
  return InitiatorCheck.forMethod(checkedInitiator(
    socket,
    given.principal === undefined ? PERSON : given.principal,
    {
      authConfig: { mode: given.mode ?? "token" },
    } as Pick<ConnectionContext, "authConfig">,
    {
      runtimeTags: given.runtimeTags,
      lastEvaluated: given.lastEvaluated,
      lockHolderTokens: given.lockHolderTokens,
    },
  ));
}

Deno.test("checkedInitiator: a person's own sign-in counts, with its client", () => {
  assertEquals(checkOf({}), { client: "direct:" });
  assertEquals(checkOf({ mode: "oauth", client: "direct:dashboard" }), {
    client: "direct:dashboard",
  });
  assertEquals(
    checkOf({
      client: "direct:cli",
      runtimeTags: { team: "payments" },
      lastEvaluated: false,
    }),
    { client: "direct:cli" },
  );
});

const ABSENT: Record<string, Case> = {
  "no sign-in": { mode: "none" },
  "nobody": { principal: null },
  "a service": { principal: { kind: "service", id: "scheduler" } },
  "a worker": { principal: { kind: "worker", id: "w1" } },
  "an integration": { client: "integration:ops" },
  "a malformed client": { client: "somebody" },
  "a delegation": { client: "direct:cli", delegation: "d1" },
  "an agent": { client: "direct:cli", agent: "a1" },
  "a dispatched request": { client: "direct:cli", dispatched: true },
  "an app's run": { runtimeTags: { "swamp.app": "@acme/cost" } },
  "a CLI that another run started": { lockHolderTokens: "t1" },
  "cached arguments": { lastEvaluated: true },
};

for (const [name, given] of Object.entries(ABSENT)) {
  Deno.test(`checkedInitiator: ${name} does not count`, () => {
    assertEquals(checkOf(given), undefined);
  });
}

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
import type { DelegationStanding } from "../../domain/access/delegation.ts";
import type { DelegationDirectory } from "../../domain/access/delegation_directory.ts";
import type { IntegrationDirectory } from "../../domain/access/integration_directory.ts";
import type { Principal } from "../../domain/access/principal.ts";
import { InitiatorCheck } from "../../domain/models/initiator_check.ts";
import { LinkedInitiator } from "../../domain/models/linked_initiator.ts";
import {
  checkedInitiator,
  type ConnectionContext,
  linkedInitiator,
  markDispatched,
  setConnectionAgent,
  setConnectionClient,
  setConnectionDelegation,
} from "./shared.ts";

const PERSON: Principal = { kind: "user", id: "ann" };
const CONSENTED = "2026-12-01T00:00:00.000Z";
const RECORD = {
  integrationId: "ops",
  consentedAt: CONSENTED,
  person: { sub: "ann" },
};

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
  readonly standing?: DelegationStanding["kind"];
  readonly record?: Record<string, unknown> | null;
  readonly directory?: null;
  readonly app?: "revoked" | "unknown";
  readonly apps?: null;
}

/** what an app sends when it starts a run for a person who linked it */
const LINKED: Case = { client: "integration:ops", delegation: "d1" };

function seenBy(given: Case) {
  const socket = {} as WebSocket;
  setConnectionClient(socket, given.client);
  setConnectionDelegation(socket, given.delegation);
  if (given.agent !== undefined) setConnectionAgent(socket, given.agent);
  if (given.dispatched) markDispatched(socket);
  const known = (id: string) => id === "d1" && given.record !== null;
  const directory = {
    standingOf: (id: string) => ({
      kind: known(id) ? given.standing ?? "standing" : "unknown",
    }),
    recordOf: (id: string) =>
      known(id) ? { ...RECORD, ...given.record } : undefined,
  } as unknown as DelegationDirectory;
  const apps = {
    standingOf: (id: string) => ({
      kind: id === "ops" ? given.app ?? "active" : "unknown",
    }),
  } as unknown as IntegrationDirectory;
  const from = [
    socket,
    given.principal === undefined ? PERSON : given.principal,
    {
      authConfig: { mode: given.mode ?? "oauth" },
      delegationDirectory: given.directory === null ? undefined : directory,
      integrationDirectory: given.apps === null ? undefined : apps,
    } as ConnectionContext,
    given,
  ] as const;
  return {
    checked: InitiatorCheck.forMethod(checkedInitiator(...from)),
    linked: LinkedInitiator.forMethod(linkedInitiator(...from)),
  };
}

Deno.test("linkedInitiator: an app that a person linked is named, with the link and when they agreed", () => {
  const linked = { app: "ops", link: "d1", consentedAt: CONSENTED };
  for (
    const extra of [
      {},
      { mode: "token" },
      { runtimeTags: { team: "payments" }, lastEvaluated: false },
    ] as const
  ) {
    assertEquals(seenBy({ ...LINKED, ...extra }), {
      checked: undefined,
      linked,
    });
  }
});

/** a run that no person asked for as it is, however it was sent */
const NEITHER: Record<string, Case> = {
  "no sign-in": { mode: "none" },
  "nobody": { principal: null },
  "a service": { principal: { kind: "service", id: "ann" } },
  "a worker": { principal: { kind: "worker", id: "ann" } },
  "an agent": { agent: "a1" },
  "a dispatched request": { dispatched: true },
  "a swamp app's run": { runtimeTags: { "swamp.app": "@acme/cost" } },
  "a CLI that another run started": { lockHolderTokens: "t1" },
  "cached arguments": { lastEvaluated: true },
};

Deno.test("linkedInitiator: what keeps a person's own run from counting keeps an app's from it, too", () => {
  const own: Case = { client: "direct:cli" };
  assert(seenBy(own).checked && seenBy(LINKED).linked);
  for (const [name, given] of Object.entries(NEITHER)) {
    const none = { checked: undefined, linked: undefined };
    assertEquals(seenBy({ ...own, ...given }), none, name);
    assertEquals(seenBy({ ...LINKED, ...given }), none, name);
  }
});

const ABSENT: Record<string, Case> = {
  "an app without a link": { delegation: undefined },
  "a revoked app": { app: "revoked" },
  "an unknown app": { app: "unknown" },
  "no list of apps": { apps: null },
  "a malformed client": { client: "somebody" },
  "a person's own client with a link": { client: "direct:cli" },
  "no client": { client: undefined },
  "an MCP sign-in": { record: { oauth: { clientId: "claude" } } },
  "another app's link": { record: { integrationId: "other" } },
  "another person's link": { record: { person: { sub: "bob" } } },
  "a link without a person": { record: { person: undefined } },
  "a link nobody agreed to": { record: { consentedAt: undefined } },
  "an unknown link": { delegation: "d2" },
  "a record that cannot be read": { record: null },
  "no directory": { directory: null },
  ...Object.fromEntries(
    ([
      "unknown",
      "not_issued",
      "ended",
      "expired",
      "superseded",
      "unreadable",
      "suspended",
      "links_unavailable",
    ] as const).map((standing) => [`a link that is ${standing}`, { standing }]),
  ),
};

for (const [name, given] of Object.entries(ABSENT)) {
  Deno.test(`linkedInitiator: ${name} does not count`, () => {
    assertEquals(seenBy({ ...LINKED, ...given }).linked, undefined);
  });
}

Deno.test("linkedInitiator: no request is both a person's own and an app's", () => {
  const options: { [K in keyof Case]: readonly Case[K][] } = {
    mode: ["none", "token", "oauth"],
    principal: [PERSON, null, { kind: "service", id: "ann" }],
    client: [undefined, "direct:cli", "integration:ops", "somebody"],
    delegation: [undefined, "d1"],
    agent: [undefined, "a1"],
    dispatched: [false, true],
    runtimeTags: [undefined, { "swamp.app": "@acme/cost" }],
    lastEvaluated: [undefined, true],
    lockHolderTokens: [undefined, "t1"],
    record: [{}, { oauth: { clientId: "claude" } }],
  };
  let cases: Case[] = [{}];
  for (const [name, values] of Object.entries(options)) {
    cases = cases.flatMap((given) =>
      values.map((value) => ({ ...given, [name]: value }))
    );
  }
  const count = { checked: 0, linked: 0 };
  for (const given of cases) {
    const { checked, linked } = seenBy(given);
    assert(!(checked && linked), JSON.stringify(given));
    if (checked) count.checked++;
    if (linked) count.linked++;
  }
  assert(count.checked > 0 && count.linked > 0, JSON.stringify(count));
});

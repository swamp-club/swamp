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
import type { DelegationRecord } from "../models/access/delegation_model.ts";
import type { Grant } from "../models/access/grant_model.ts";
import {
  type AccessPrincipal,
  type AccessResource,
  adminFallbackDecision,
  kindResource,
} from "./access_decision_service.ts";
import { type Action, ActionSchema } from "./action.ts";
import type { AgentStanding } from "./agent_ceiling.ts";
import { Ceiling } from "./ceiling.ts";
import {
  controlPlaneRecordResource,
  isControlPlaneRecordResource,
} from "./control_plane_records.ts";
import { GrantBasedAccessDecisionService } from "./grant_based_access_decision_service.ts";
import { createConditionEvaluator } from "./policy_snapshot_loader.ts";
import { PolicySnapshot } from "./policy_snapshot.ts";
import type { ResourceKind } from "./resource_selector.ts";

const KINDS = ["workflow", "model", "data", "access", "vault"] as const;
const PATTERNS = ["*", "@acme/*", "@acme/deploy", "@other/x"] as const;

const arbGrant: fc.Arbitrary<Grant> = fc.record({
  effect: fc.constantFrom("allow" as const, "deny" as const),
  actions: fc.subarray([...ActionSchema.options], { minLength: 1 }),
  kind: fc.constantFrom(...KINDS),
  pattern: fc.constantFrom(...PATTERNS),
  condition: fc.constantFrom(
    undefined,
    'name == "@acme/deploy"',
    'tags.team == "a"',
    'client.startsWith("direct:")',
  ),
}).map(({ effect, actions, kind, pattern, condition }) => ({
  id: crypto.randomUUID(),
  subject: { kind: "user" as const, name: "alice" },
  effect,
  actions,
  resource: { kind, pattern },
  state: "active" as const,
  source: "method" as const,
  createdBy: { kind: "user" as const, id: "admin" },
  createdAt: "2026-01-01T00:00:00Z",
  ...(condition ? { condition } : {}),
}));

const ADMIN: Grant = {
  id: "admin",
  subject: { kind: "user", name: "alice" },
  effect: "allow",
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
  state: "active",
  source: "method",
  createdBy: { kind: "user", id: "admin" },
  createdAt: "2026-01-01T00:00:00Z",
};

const arbGrants = fc.tuple(fc.boolean(), fc.array(arbGrant, { maxLength: 6 }))
  .map(([admin, grants]) => admin ? [ADMIN, ...grants] : grants);

const arbCeiling = fc.array(
  fc.record({
    kind: fc.constantFrom(
      "workflow" as const,
      "model" as const,
      "data" as const,
    ),
    pattern: fc.constantFrom(...PATTERNS),
    all: fc.boolean(),
  }),
  { maxLength: 4 },
).map((entries) =>
  Ceiling.parse({
    version: 1,
    ceiling: entries.map(({ kind, pattern, all }) => ({
      resource: `${kind}:${pattern}`,
      actions: all && kind === "workflow"
        ? ["approve", "read", "run", "signal"]
        : all && kind === "model"
        ? ["read", "run"]
        : ["read"],
    })),
  })
);

const arbResource: fc.Arbitrary<AccessResource> = fc.oneof(
  fc.record({
    kind: fc.constantFrom(
      "workflow" as const,
      "model" as const,
      "data" as const,
    ),
    name: fc.constantFrom("@acme/deploy", "@acme/b", "@other/x", "plain"),
    team: fc.constantFrom(undefined, "a", "b"),
  }).map(({ kind, name, team }) => ({
    kind,
    name,
    fields: { name, tags: team ? { team } : {}, ns: "" },
  })),
  fc.constantFrom(...KINDS).map((kind) => kindResource(kind)),
  fc.constantFrom("swamp/grant", "swamp/server-token").map((type) =>
    controlPlaneRecordResource(type, { name: "r" })
  ),
  fc.constant<AccessResource>({ kind: "access", name: "*", fields: {} }),
);

const arbClient = fc.constantFrom(undefined, "direct:cli", "integration:app");

const arbStanding: fc.Arbitrary<AgentStanding> = fc.oneof(
  {
    weight: 9,
    arbitrary: arbCeiling.map((ceiling) => ({
      kind: "active" as const,
      ceiling,
    })),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "unknown" as const }) },
);

const arbCase = fc.record({
  grants: arbGrants,
  standing: arbStanding,
  integration: arbCeiling,
  client: arbClient,
});

type Case = typeof arbCase extends fc.Arbitrary<infer T> ? T : never;

function setUp({ grants, standing, integration, client }: Case): {
  service: GrantBasedAccessDecisionService;
  caller: AccessPrincipal;
  agent: AccessPrincipal;
} {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, [], createConditionEvaluator()),
    {
      agents: { standingOf: () => standing },
      integrations: {
        standingOf: () => ({ kind: "active", ceiling: integration }),
      },
      delegations: {
        standingOf: () => ({ kind: "standing", ceiling: integration }),
        recordOf: () => ({ integrationId: "app" }) as DelegationRecord,
      },
    },
  );
  const caller: AccessPrincipal = {
    principal: { kind: "user", id: "alice" },
    collectives: [],
    groups: [],
    client,
    delegation: client === "integration:app" ? "d" : undefined,
    agent: undefined,
  };
  return { service, caller, agent: { ...caller, agent: "helper" } };
}

/** what serve's handlers let through: a grant's allow, or the admin fallback on a null */
function served(
  service: GrantBasedAccessDecisionService,
  principal: AccessPrincipal,
  action: Action,
  resource: AccessResource,
): boolean {
  const decision = service.decide(principal, action, resource);
  if (decision !== null) return decision.effect === "allow";
  return adminFallbackDecision(service, principal) !== null;
}

function servedAll(
  service: GrantBasedAccessDecisionService,
  principal: AccessPrincipal,
  action: Action,
  kind: ResourceKind,
): boolean {
  const decision = service.decideAll(principal, action, kind);
  if (decision !== null) return decision.effect === "allow";
  return adminFallbackDecision(service, principal) !== null;
}

Deno.test("agent ceiling: an agent reads exactly what its caller could read directly and its ceiling names", () => {
  fc.assert(
    fc.property(arbCase, arbResource, (input, resource) => {
      const { service, caller, agent } = setUp(input);
      const named = input.standing.kind === "active" &&
        input.standing.ceiling.allows("read", resource);
      assertEquals(
        served(service, agent, "read", resource),
        named && served(service, caller, "read", resource),
      );
    }),
    { numRuns: 1500 },
  );
});

Deno.test("agent ceiling: adding an agent never turns a refusal into an allow, for any action", () => {
  fc.assert(
    fc.property(
      arbCase,
      fc.constantFrom(...ActionSchema.options),
      arbResource,
      (input, action, resource) => {
        const { service, caller, agent } = setUp(input);
        if (!served(service, agent, action, resource)) return;
        assert(served(service, caller, action, resource));
        // only a read may rest on the admin fallback; the rest need a grant
        assert(
          action === "read" ||
            service.decide(caller, action, resource)?.effect === "allow",
        );
        assert(!isControlPlaneRecordResource(resource));
        assert(resource.kind !== "access" && resource.kind !== "vault");
      },
    ),
    { numRuns: 1500 },
  );
});

Deno.test("agent ceiling: an operation over every resource is never wider for the agent", () => {
  fc.assert(
    fc.property(
      arbCase,
      fc.constantFrom(...ActionSchema.options),
      fc.constantFrom(...KINDS),
      (input, action, kind) => {
        const { service, caller, agent } = setUp(input);
        if (servedAll(service, agent, action, kind)) {
          assert(servedAll(service, caller, action, kind));
        }
        if (service.hasAnyGrantForKind(agent, action, kind)) {
          assert(
            input.standing.kind === "active" &&
              input.standing.ceiling.allowsSomewhere(action, kind),
          );
          assert(
            service.hasAnyGrantForKind(caller, action, kind) ||
              adminFallbackDecision(service, caller) !== null,
          );
        }
      },
    ),
    { numRuns: 1000 },
  );
});

Deno.test("agent ceiling: explain allows an agent exactly when decide does", () => {
  fc.assert(
    fc.property(
      arbCase,
      fc.constantFrom(...ActionSchema.options),
      arbResource,
      (input, action, resource) => {
        const { service, agent } = setUp(input);
        const [first] = service.explain(agent, action, resource);
        assertEquals(
          first?.effect === "allow",
          service.decide(agent, action, resource)?.effect === "allow",
        );
      },
    ),
    { numRuns: 1000 },
  );
});

const OPEN = Ceiling.parse({
  version: 1,
  ceiling: ["workflow", "model", "data"].map((kind) => ({
    resource: `${kind}:*`,
    actions: kind === "workflow"
      ? ["approve", "read", "run", "signal"]
      : kind === "model"
      ? ["read", "run"]
      : ["read"],
  })),
});

/** often wide enough that two people share something */
const arbPersonsGrants = fc.tuple(fc.subarray([...KINDS]), arbGrants).map((
  [wide, grants],
): Grant[] => [
  ...wide.map((kind): Grant => ({
    ...ADMIN,
    id: `wide-${kind}`,
    actions: ["read", "run"],
    resource: { kind, pattern: "*" },
  })),
  ...grants,
]);

/** the grants of two people, and an agent of alice's that is also held to bob */
const arbPair = fc.record({
  alice: arbPersonsGrants,
  bob: arbPersonsGrants,
  ceiling: fc.oneof(fc.constant(OPEN), arbCeiling),
  aliceClient: arbClient,
  bobClient: arbClient,
  integration: fc.oneof(fc.constant(OPEN), arbCeiling),
});

type Pair = typeof arbPair extends fc.Arbitrary<infer T> ? T : never;

function pairOf(input: Pair) {
  const person = (id: string, client: string | undefined): AccessPrincipal => ({
    principal: { kind: "user", id },
    collectives: [],
    groups: [],
    client,
    delegation: client === "integration:app" ? "d" : undefined,
    agent: undefined,
  });
  const alice = person("alice", input.aliceClient);
  const bob = person("bob", input.bobClient);
  const bobs = input.bob.map((grant) => ({
    ...grant,
    id: `bob-${grant.id}`,
    subject: { kind: "user" as const, name: "bob" },
  }));
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [...input.alice, ...bobs],
      [],
      createConditionEvaluator(),
    ),
    {
      agents: {
        standingOf: (agent) => ({
          kind: "active",
          ceiling: input.ceiling,
          ...(agent === "for-both" ? { alsoHeldTo: bob } : {}),
        }),
      },
      integrations: {
        standingOf: () => ({ kind: "active", ceiling: input.integration }),
      },
      delegations: {
        standingOf: () => ({ kind: "standing", ceiling: input.integration }),
        recordOf: () => ({ integrationId: "app" }) as DelegationRecord,
      },
    },
  );
  return {
    service,
    alone: { ...alice, agent: "for-alice" },
    both: { ...alice, agent: "for-both" },
    bob,
    grants: input.alice,
  };
}

const arbAction = fc.constantFrom(...ActionSchema.options);
const allows = (decision: { effect: string } | null | undefined) =>
  decision?.effect === "allow";

Deno.test("agent held to a second person: decide and explain allow exactly what the agent may alone and the second person may too", () => {
  let allowed = 0, heldBack = 0;
  fc.assert(
    fc.property(arbPair, arbAction, arbResource, (input, action, resource) => {
      const { service, alone, both, bob } = pairOf(input);
      const mayAlone = allows(service.decide(alone, action, resource));
      const expected = mayAlone && served(service, bob, action, resource);
      assertEquals(allows(service.decide(both, action, resource)), expected);
      assertEquals(
        allows(service.explain(both, action, resource)[0]),
        expected,
      );
      if (expected) allowed++;
      else if (mayAlone) heldBack++;
    }),
    { numRuns: 8000 },
  );
  assert(allowed > 50 && heldBack > 50, `${allowed} and ${heldBack}`);
});

Deno.test("agent held to a second person: decideAll allows exactly what the agent may alone and the second person may too", () => {
  fc.assert(
    fc.property(
      arbPair,
      arbAction,
      fc.constantFrom(...KINDS),
      (input, action, kind) => {
        const { service, alone, both, bob } = pairOf(input);
        assertEquals(
          allows(service.decideAll(both, action, kind)),
          allows(service.decideAll(alone, action, kind)) &&
            servedAll(service, bob, action, kind),
        );
      },
    ),
    { numRuns: 8000 },
  );
});

Deno.test("agent held to a second person: an undecided request of theirs is a refusal, never left open", () => {
  fc.assert(
    fc.property(arbPair, arbAction, arbResource, (input, action, resource) => {
      const { service, both, bob } = pairOf(input);
      if (served(service, bob, action, resource)) return;
      assertEquals(service.decide(both, action, resource)?.effect, "deny");
    }),
    { numRuns: 2000 },
  );
});

Deno.test("agent held to a second person: nothing is offered of a kind that they could do nothing with", () => {
  const could = (
    service: GrantBasedAccessDecisionService,
    person: AccessPrincipal,
    action: Action,
    kind: ResourceKind,
  ) =>
    service.hasAnyGrantForKind(person, action, kind) ||
    adminFallbackDecision(service, person) !== null;
  fc.assert(
    fc.property(
      arbPair,
      arbAction,
      fc.constantFrom(...KINDS),
      (input, action, kind) => {
        const { service, alone, both, bob, grants } = pairOf(input);
        const bobCould = could(service, bob, action, kind);
        assertEquals(
          service.hasAnyGrantForKind(both, action, kind),
          service.hasAnyGrantForKind(alone, action, kind) && bobCould,
        );
        for (const grant of grants) {
          if (grant.resource.kind !== kind) continue;
          assertEquals(
            service.grantUsableThroughClient(both, grant, action),
            service.grantUsableThroughClient(alone, grant, action) && bobCould,
          );
        }
      },
    ),
    { numRuns: 8000 },
  );
});

Deno.test("agent held to a second person: a refusal through them names no grant of theirs", () => {
  fc.assert(
    fc.property(arbPair, arbAction, arbResource, (input, action, resource) => {
      const { service, both } = pairOf(input);
      const told = [
        service.decide(both, action, resource),
        ...service.explain(both, action, resource),
      ];
      assert(!JSON.stringify(told).includes("bob"));
    }),
    { numRuns: 1000 },
  );
});

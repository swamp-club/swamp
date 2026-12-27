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

/** half the callers are admins, the case the fallback rule exists for */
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

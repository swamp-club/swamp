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
import {
  MAX_AGGREGATE_CONDITIONS,
  validateGrantCondition,
} from "../../infrastructure/cel/grant_condition_environment.ts";
import { createConditionEvaluator } from "./policy_snapshot_loader.ts";
import type { Grant } from "../models/access/grant_model.ts";
import type { Group } from "../models/access/group_model.ts";
import {
  type AccessPrincipal,
  type AccessResource,
  kindResource,
} from "./access_decision_service.ts";
import {
  GrantBasedAccessDecisionService,
  SERVICE_TRIGGER_DEFAULT_GRANT_ID,
} from "./grant_based_access_decision_service.ts";
import type { ConditionEvaluator } from "./policy_snapshot.ts";
import { PolicySnapshot } from "./policy_snapshot.ts";

const celEvaluator: ConditionEvaluator = createConditionEvaluator();

function makeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeGroup(name: string, memberIds: string[]): Group {
  return {
    name,
    members: memberIds.map((id) => ({ kind: "user" as const, id })),
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
  };
}

function makePrincipal(
  id: string,
  collectives: string[] = [],
  groups: string[] = [],
): AccessPrincipal {
  return {
    principal: { kind: "user", id },
    collectives,
    groups,
    client: undefined,
    delegation: undefined,
    agent: undefined,
  };
}

function makeResource(
  overrides: Partial<AccessResource> = {},
): AccessResource {
  return {
    kind: "workflow",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", tags: {}, collective: "" },
    ...overrides,
  };
}

Deno.test("decide: returns null (default deny) when no grants exist", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result, null);
});

Deno.test("decide: allows when a matching allow grant exists", () => {
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "allow");
  assertEquals(result?.grantId, grant.id);
});

Deno.test("decide: deny wins over allow", () => {
  const allow = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const deny = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "deny",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([allow, deny], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "deny");
  assertEquals(result?.grantId, deny.id);
});

Deno.test("decide: returns null when action does not match", () => {
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["write"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result, null);
});

Deno.test("decide: returns null when resource kind does not match", () => {
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "model", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result, null);
});

Deno.test("decide: matches via resource pattern", () => {
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "@acme/*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: resolves local group membership from snapshot", () => {
  const grant = makeGrant({
    subject: { kind: "group", name: "release-managers" },
    effect: "allow",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const group = makeGroup("release-managers", ["adam"]);
  const snapshot = new PolicySnapshot([grant], [group], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", makeResource());
  assertEquals(result?.effect, "allow");
  assertEquals(result?.subject, { kind: "group", name: "release-managers" });
});

Deno.test("decide: resolves IdP-asserted group from collectives", () => {
  const grant = makeGrant({
    subject: { kind: "idp-group", name: "platform-eng" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(
    makePrincipal("adam", [], ["platform-eng"]),
    "read",
    makeResource(),
  );
  assertEquals(result?.effect, "allow");
  assertEquals(result?.subject, { kind: "idp-group", name: "platform-eng" });
});

Deno.test("decide: does not match IdP group when not in collectives", () => {
  const grant = makeGrant({
    subject: { kind: "idp-group", name: "platform-eng" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result, null);
});

Deno.test("decide: resolves a collective subject from the principal's collectives", () => {
  const grant = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(
    makePrincipal("adam", ["adam", "acme"]),
    "read",
    makeResource(),
  );
  assertEquals(result?.effect, "allow");
  assertEquals(result?.subject, { kind: "collective", name: "acme" });
});

Deno.test("decide: does not match a collective subject for a non-member", () => {
  const grant = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(
    makePrincipal("adam", ["other"]),
    "read",
    makeResource(),
  );
  assertEquals(result, null);
});

Deno.test("decide: collectives and IdP groups of the same name match only their own subject kind", () => {
  const idpGrant = makeGrant({
    subject: { kind: "idp-group", name: "acme" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const collectiveGrant = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "allow",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot(
    [idpGrant, collectiveGrant],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);

  const collectiveMember = makePrincipal("adam", ["acme"]);
  assertEquals(service.decide(collectiveMember, "read", makeResource()), null);
  assertEquals(
    service.decide(collectiveMember, "run", makeResource())?.grantId,
    collectiveGrant.id,
  );

  const idpMember = makePrincipal("bob", [], ["acme"]);
  assertEquals(service.decide(idpMember, "run", makeResource()), null);
  assertEquals(
    service.decide(idpMember, "read", makeResource())?.grantId,
    idpGrant.id,
  );
});

Deno.test("decide: a deny to a collective wins over a user allow", () => {
  const allow = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const deny = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "deny",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([allow, deny], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(
    makePrincipal("adam", ["acme"]),
    "read",
    makeResource(),
  );
  assertEquals(result?.effect, "deny");
  assertEquals(result?.grantId, deny.id);
});

Deno.test("decideAll: a deny to a collective refuses the kind for its members", () => {
  const allow = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const deny = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "deny",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "@acme/*" },
  });
  const snapshot = new PolicySnapshot([allow, deny], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  assertEquals(
    service.decideAll(makePrincipal("adam", ["acme"]), "read", "workflow")
      ?.grantId,
    deny.id,
  );
  assertEquals(
    service.decideAll(makePrincipal("adam"), "read", "workflow")?.grantId,
    allow.id,
  );
});

Deno.test("decide: a workspace grant decides on the workspace name, and a deny wins", () => {
  const workspace = (name: string): AccessResource => ({
    kind: "workspace",
    name,
    fields: { name },
  });
  const allow = makeGrant({
    actions: ["write", "admin"],
    resource: { kind: "workspace", pattern: "data-*" },
  });
  const deny = makeGrant({
    effect: "deny",
    actions: ["admin"],
    resource: { kind: "workspace", pattern: "data-locked" },
  });
  const conditional = makeGrant({
    actions: ["read"],
    resource: { kind: "workspace", pattern: "*" },
    condition: 'name.startsWith("ops-")',
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([allow, deny, conditional], [], celEvaluator),
  );
  const adam = makePrincipal("adam");
  assertEquals(
    service.decide(adam, "admin", workspace("data-x"))?.effect,
    "allow",
  );
  assertEquals(service.decide(adam, "admin", workspace("ops-x")), null);
  assertEquals(
    service.decide(adam, "admin", workspace("data-locked"))?.effect,
    "deny",
  );
  assertEquals(
    service.decide(adam, "read", workspace("ops-x"))?.effect,
    "allow",
  );
  assertEquals(service.decide(adam, "read", workspace("data-x")), null);
  assertEquals(
    service.decide(adam, "admin", makeResource({ name: "data-x" })),
    null,
    "a workspace grant never reaches a workflow of the same name",
  );
});

Deno.test("decide: evaluates CEL condition on grant", () => {
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
    condition: 'name == "@acme/deploy"',
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "allow");
  assertEquals(result?.condition, 'name == "@acme/deploy"');
});

Deno.test("decide: skips grant when CEL condition is false", () => {
  const grant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
    condition: 'name == "other"',
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result, null);
});

Deno.test("decide: deny with condition only denies when condition is true", () => {
  const deny = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "deny",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
    condition: 'name == "other"',
  });
  const allow = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([deny, allow], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "allow");
});

Deno.test("explain: returns all matching grants without short-circuit", () => {
  const allow1 = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const allow2 = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "@acme/*" },
  });
  const deny = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "deny",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "@acme/deploy" },
  });
  const snapshot = new PolicySnapshot([allow1, allow2, deny], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.explain(
    makePrincipal("adam"),
    "read",
    makeResource(),
  );
  assertEquals(result.length, 3);
  const effects = result.map((d) => d.effect);
  assertEquals(effects.includes("deny"), true);
  assertEquals(effects.filter((e) => e === "allow").length, 2);
  assertEquals(result[0].effect, "deny");
});

Deno.test("explain: sorts deny grants before allow grants regardless of input order", () => {
  const allow = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const deny = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "deny",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "@acme/deploy" },
  });
  const snapshot = new PolicySnapshot([allow, deny], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.explain(
    makePrincipal("adam"),
    "run",
    makeResource(),
  );
  assertEquals(result.length, 2);
  assertEquals(result[0].effect, "deny");
  assertEquals(result[0].grantId, deny.id);
  assertEquals(result[1].effect, "allow");
  assertEquals(result[1].grantId, allow.id);
});

Deno.test("explain: preserves relative order within deny and allow buckets", () => {
  const deny1 = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "deny",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "@acme/deploy" },
  });
  const allow1 = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const deny2 = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "deny",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "@acme/*" },
  });
  const allow2 = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "@acme/*" },
  });
  const snapshot = new PolicySnapshot(
    [deny1, allow1, deny2, allow2],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.explain(
    makePrincipal("adam"),
    "read",
    makeResource(),
  );
  assertEquals(result.length, 4);
  assertEquals(result[0].grantId, deny1.id);
  assertEquals(result[1].grantId, deny2.id);
  assertEquals(result[2].grantId, allow1.id);
  assertEquals(result[3].grantId, allow2.id);
});

Deno.test("explain: returns empty when no grants match", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  const result = service.explain(
    makePrincipal("adam"),
    "read",
    makeResource(),
  );
  assertEquals(result.length, 0);
});

Deno.test("explain: includes grants matched via group and IdP-group subjects", () => {
  const userGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const groupGrant = makeGrant({
    subject: { kind: "group", name: "devs" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const idpGrant = makeGrant({
    subject: { kind: "idp-group", name: "org1" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const group = makeGroup("devs", ["adam"]);
  const snapshot = new PolicySnapshot(
    [userGrant, groupGrant, idpGrant],
    [group],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.explain(
    makePrincipal("adam", [], ["org1"]),
    "read",
    makeResource(),
  );
  assertEquals(result.length, 3);
});

Deno.test("decide: snapshot can be swapped atomically", () => {
  const grant1 = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([grant1], [], celEvaluator),
  );

  assertEquals(
    service.decide(makePrincipal("adam"), "read", makeResource())?.effect,
    "allow",
  );

  service.snapshot = PolicySnapshot.empty();
  assertEquals(
    service.decide(makePrincipal("adam"), "read", makeResource()),
    null,
  );
});

Deno.test("decide: normal decision with few conditions unaffected by aggregate budget", () => {
  const grants = Array.from({ length: 5 }, (_, i) =>
    makeGrant({
      subject: { kind: "user", name: "adam" },
      effect: "allow",
      actions: ["read"],
      resource: { kind: "workflow", pattern: "*" },
      condition: `name == "workflow-${i}"`,
    }));
  const matchingGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
    condition: 'name == "@acme/deploy"',
  });
  grants.push(matchingGrant);
  const snapshot = new PolicySnapshot(grants, [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "allow");
  assertEquals(result?.grantId, matchingGrant.id);
});

Deno.test("decide: denies when aggregate condition budget exceeded", () => {
  const grants = Array.from(
    { length: MAX_AGGREGATE_CONDITIONS + 1 },
    (_, i) =>
      makeGrant({
        subject: { kind: "user", name: "adam" },
        effect: "allow",
        actions: ["read"],
        resource: { kind: "workflow", pattern: "*" },
        condition: `name == "no-match-${i}"`,
      }),
  );
  const snapshot = new PolicySnapshot(grants, [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "deny");
  assertEquals(result?.grantId, "aggregate-budget-exceeded");
});

Deno.test("decide: grants without conditions do not count toward aggregate budget", () => {
  const conditionlessGrants = Array.from(
    { length: MAX_AGGREGATE_CONDITIONS + 50 },
    () =>
      makeGrant({
        subject: { kind: "user", name: "adam" },
        effect: "allow",
        actions: ["read"],
        resource: { kind: "workflow", pattern: "no-match-*" },
      }),
  );
  const matchingGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
  });
  conditionlessGrants.push(matchingGrant);
  const snapshot = new PolicySnapshot(conditionlessGrants, [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "allow");
});

Deno.test("explain: truncates when aggregate condition budget exceeded", () => {
  const matchingGrant = makeGrant({
    subject: { kind: "user", name: "adam" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "workflow", pattern: "*" },
    condition: 'name == "@acme/deploy"',
  });
  const nonMatchingGrants = Array.from(
    { length: MAX_AGGREGATE_CONDITIONS + 10 },
    (_, i) =>
      makeGrant({
        subject: { kind: "user", name: "adam" },
        effect: "allow",
        actions: ["read"],
        resource: { kind: "workflow", pattern: "*" },
        condition: `name == "no-match-${i}"`,
      }),
  );
  const grants = [matchingGrant, ...nonMatchingGrants];
  const snapshot = new PolicySnapshot(grants, [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.explain(makePrincipal("adam"), "read", makeResource());
  assertEquals(
    result.length,
    1,
    "matching grant before budget should be included",
  );
  assertEquals(result[0].grantId, matchingGrant.id);
});

Deno.test("decide: grant with methods matches when methodName is in list", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
    methods: ["read", "list"],
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", methodName: "read" },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: grant with methods does not match when methodName is absent from list", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
    methods: ["read", "list"],
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", methodName: "create" },
  });
  assertEquals(result, null);
});

Deno.test("decide: grant without methods matches all method names", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", methodName: "create" },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: grant with empty methods array matches all method names", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
    methods: [],
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", methodName: "destroy" },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: an allow with methods does not match a request with no methodName", () => {
  for (
    const resource of [
      { kind: "model", pattern: "*" },
      { kind: "workflow", pattern: "*" },
      { kind: "data", pattern: "*" },
      { kind: "access", pattern: "*" },
      { kind: "vault", pattern: "*" },
    ] as const
  ) {
    const grant = makeGrant({
      actions: ["admin"],
      resource,
      methods: ["read"],
    });
    const snapshot = new PolicySnapshot([grant], [], celEvaluator);
    const service = new GrantBasedAccessDecisionService(snapshot);

    const result = service.decide(makePrincipal("adam"), "admin", {
      kind: resource.kind,
      name: "target",
      fields: { name: "target" },
    });
    assertEquals(result, null, resource.kind);
  }
});

Deno.test("decide: a deny with methods refuses a request with no methodName", () => {
  for (
    const kind of ["model", "workflow", "data", "access", "vault"] as const
  ) {
    const deny = makeGrant({
      effect: "deny",
      actions: ["read"],
      resource: { kind, pattern: "*" },
      methods: ["status"],
    });
    const allow = makeGrant({
      actions: ["read"],
      resource: { kind, pattern: "*" },
    });
    const snapshot = new PolicySnapshot([deny, allow], [], celEvaluator);
    const service = new GrantBasedAccessDecisionService(snapshot);

    const result = service.decide(makePrincipal("adam"), "read", {
      kind,
      name: "target",
      fields: { name: "target" },
    });
    assertEquals(result?.effect, "deny", kind);
  }
});

Deno.test("decide: an allow with methods matches a request marked anyMethod", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
    methods: ["deploy"],
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const marked = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy" },
    anyMethod: true,
  });
  assertEquals(marked?.effect, "allow");

  const otherMethod = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", methodName: "destroy" },
    anyMethod: true,
  });
  assertEquals(otherMethod, null);
});

Deno.test("decide: a scoped admin allow on access:* is not an admin for requests with no method", () => {
  const grant = makeGrant({
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
    methods: ["create"],
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const fallback = service.decide(makePrincipal("adam"), "admin", {
    kind: "access",
    name: "*",
    fields: {},
  });
  assertEquals(fallback, null);

  const grantCreate = service.decide(makePrincipal("adam"), "admin", {
    kind: "access",
    name: "*",
    fields: { methodName: "create" },
  });
  assertEquals(grantCreate?.effect, "allow");
});

Deno.test("decideAll: a scoped allow does not authorize every resource of the kind", () => {
  const grant = makeGrant({
    actions: ["read"],
    resource: { kind: "model", pattern: "*" },
    methods: ["status"],
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  assertEquals(service.decideAll(makePrincipal("adam"), "read", "model"), null);
});

Deno.test("decide: deny grant with methods blocks matching method", () => {
  const denyGrant = makeGrant({
    effect: "deny",
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
    methods: ["destroy"],
  });
  const allowGrant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
  });
  const snapshot = new PolicySnapshot(
    [denyGrant, allowGrant],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", methodName: "destroy" },
  });
  assertEquals(result?.effect, "deny");
});

Deno.test("explain: methods filtering applies in explain path", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
    methods: ["read"],
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const withMatch = service.explain(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", methodName: "read" },
  });
  assertEquals(withMatch.length, 1);

  const noMatch = service.explain(makePrincipal("adam"), "run", {
    kind: "model",
    name: "@acme/deploy",
    fields: { name: "@acme/deploy", methodName: "create" },
  });
  assertEquals(noMatch.length, 0);
});

Deno.test("decide: run grant implies approve — allows approve action", () => {
  const snapshot = new PolicySnapshot(
    [makeGrant({ actions: ["run"] })],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const result = service.decide(
    makePrincipal("adam"),
    "approve",
    makeResource(),
  );
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: approve-only grant allows approve but not run", () => {
  const snapshot = new PolicySnapshot(
    [makeGrant({ actions: ["approve"] })],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);

  const approveResult = service.decide(
    makePrincipal("adam"),
    "approve",
    makeResource(),
  );
  assertEquals(approveResult?.effect, "allow");

  const runResult = service.decide(
    makePrincipal("adam"),
    "run",
    makeResource(),
  );
  assertEquals(runResult, null);
});

Deno.test("decide: deny on approve blocks approval even with run grant", () => {
  const snapshot = new PolicySnapshot(
    [
      makeGrant({ actions: ["run"], effect: "allow" }),
      makeGrant({ actions: ["approve"], effect: "deny" }),
    ],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const result = service.decide(
    makePrincipal("adam"),
    "approve",
    makeResource(),
  );
  assertEquals(result?.effect, "deny");
});

Deno.test("decide: run grant without approve still permits run action", () => {
  const snapshot = new PolicySnapshot(
    [makeGrant({ actions: ["run"] })],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const result = service.decide(
    makePrincipal("adam"),
    "run",
    makeResource(),
  );
  assertEquals(result?.effect, "allow");
});

Deno.test("explain: run-implies-approve flows through explain", () => {
  const snapshot = new PolicySnapshot(
    [makeGrant({ actions: ["run"] })],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const results = service.explain(
    makePrincipal("adam"),
    "approve",
    makeResource(),
  );
  assertEquals(results.length, 1);
  assertEquals(results[0].effect, "allow");
});

Deno.test("hasAnyGrantForKind: returns true when user has matching grant", () => {
  const grant = makeGrant({
    actions: ["read"],
    resource: { kind: "model", pattern: "@acme/*" },
  });
  const snapshot = new PolicySnapshot([grant], []);
  const service = new GrantBasedAccessDecisionService(snapshot);
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "read", "model"),
    true,
  );
});

Deno.test("hasAnyGrantForKind: returns false for wrong kind", () => {
  const grant = makeGrant({
    actions: ["read"],
    resource: { kind: "model", pattern: "@acme/*" },
  });
  const snapshot = new PolicySnapshot([grant], []);
  const service = new GrantBasedAccessDecisionService(snapshot);
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "read", "workflow"),
    false,
  );
});

Deno.test("hasAnyGrantForKind: returns false for wrong action", () => {
  const grant = makeGrant({
    actions: ["read"],
    resource: { kind: "model", pattern: "*" },
  });
  const snapshot = new PolicySnapshot([grant], []);
  const service = new GrantBasedAccessDecisionService(snapshot);
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "write", "model"),
    false,
  );
});

Deno.test("hasAnyGrantForKind: returns false for deny-only grants", () => {
  const grant = makeGrant({
    effect: "deny",
    actions: ["read"],
    resource: { kind: "model", pattern: "@secret/*" },
  });
  const snapshot = new PolicySnapshot([grant], []);
  const service = new GrantBasedAccessDecisionService(snapshot);
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "read", "model"),
    false,
  );
});

Deno.test("hasAnyGrantForKind: returns false when no grants exist", () => {
  const snapshot = new PolicySnapshot([], []);
  const service = new GrantBasedAccessDecisionService(snapshot);
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "read", "model"),
    false,
  );
});

Deno.test("hasAnyGrantForKind: matches via group membership", () => {
  const grant = makeGrant({
    subject: { kind: "group", name: "readers" },
    actions: ["read"],
    resource: { kind: "model", pattern: "@acme/*" },
  });
  const group = makeGroup("readers", ["adam"]);
  const snapshot = new PolicySnapshot([grant], [group]);
  const service = new GrantBasedAccessDecisionService(snapshot);
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "read", "model"),
    true,
  );
});

Deno.test("hasAnyGrantForKind: run implies approve", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "workflow", pattern: "@acme/*" },
  });
  const snapshot = new PolicySnapshot([grant], []);
  const service = new GrantBasedAccessDecisionService(snapshot);
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "approve", "workflow"),
    true,
  );
});

Deno.test("decide: matches model grant by extension type when instance name does not match", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "@xero/segment/*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "segment-test-stage-audiences",
    fields: { modelType: "@xero/segment/audience", methodName: "list" },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: exact extension type grant matches model instance via modelType", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "@xero/segment/audience" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "my-audiences",
    fields: { modelType: "@xero/segment/audience" },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: deny grant on extension type blocks model instance", () => {
  const denyGrant = makeGrant({
    effect: "deny",
    actions: ["run"],
    resource: { kind: "model", pattern: "@xero/segment/*" },
  });
  const allowGrant = makeGrant({
    effect: "allow",
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
  });
  const snapshot = new PolicySnapshot(
    [denyGrant, allowGrant],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "segment-test-audiences",
    fields: { modelType: "@xero/segment/audience" },
  });
  assertEquals(result?.effect, "deny");
});

Deno.test("decide: model grant by instance name still works (primary match)", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "my-model-instance" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "my-model-instance",
    fields: { modelType: "@acme/some-type" },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: model type fallback does not apply to non-model resources", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "workflow", pattern: "@acme/deploy" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "workflow",
    name: "some-other-name",
    fields: { modelType: "@acme/deploy" },
  });
  assertEquals(result, null);
});

Deno.test("decide: model type fallback does not match when modelType is absent", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "@xero/segment/*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "segment-test-audiences",
    fields: {},
  });
  assertEquals(result, null);
});

Deno.test("decide: method-scoped grant matches model instance via extension type", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "@xero/segment/*" },
    methods: ["list", "search"],
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const allowed = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "segment-audiences",
    fields: { modelType: "@xero/segment/audience", methodName: "list" },
  });
  assertEquals(allowed?.effect, "allow");

  const denied = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "segment-audiences",
    fields: { modelType: "@xero/segment/audience", methodName: "delete" },
  });
  assertEquals(denied, null);
});

Deno.test("explain: includes model type fallback matches", () => {
  const grant = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "@xero/segment/*" },
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);

  const decisions = service.explain(makePrincipal("adam"), "run", {
    kind: "model",
    name: "segment-test-audiences",
    fields: { modelType: "@xero/segment/audience" },
  });
  assertEquals(decisions.length, 1);
  assertEquals(decisions[0].effect, "allow");
});

function strictService(
  grants: Grant[],
  groups: Group[] = [],
): GrantBasedAccessDecisionService {
  return new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, groups, celEvaluator),
    { runImpliesApprove: false },
  );
}

Deno.test("runImpliesApprove: defaults to true", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  assertEquals(service.runImpliesApprove, true);
});

Deno.test("decide: run grant does not imply approve when runImpliesApprove is false", () => {
  const service = strictService([makeGrant({ actions: ["run"] })]);
  assertEquals(service.runImpliesApprove, false);
  assertEquals(
    service.decide(makePrincipal("adam"), "approve", makeResource()),
    null,
  );
});

Deno.test("decide: run grant still permits run when runImpliesApprove is false", () => {
  const service = strictService([makeGrant({ actions: ["run"] })]);
  assertEquals(
    service.decide(makePrincipal("adam"), "run", makeResource())?.effect,
    "allow",
  );
});

Deno.test("decide: explicit approve grant allows approve when runImpliesApprove is false", () => {
  const service = strictService([
    makeGrant({ actions: ["run"] }),
    makeGrant({ actions: ["approve"] }),
  ]);
  const result = service.decide(
    makePrincipal("adam"),
    "approve",
    makeResource(),
  );
  assertEquals(result?.effect, "allow");
  assertEquals(result?.impliedBy, undefined);
});

Deno.test("decide: deny on run still denies approve when runImpliesApprove is false", () => {
  const service = strictService([
    makeGrant({ actions: ["approve"], effect: "allow" }),
    makeGrant({ actions: ["run"], effect: "deny" }),
  ]);
  const result = service.decide(
    makePrincipal("adam"),
    "approve",
    makeResource(),
  );
  assertEquals(result?.effect, "deny");
  assertEquals(result?.impliedBy, "run");
});

Deno.test("decide: group run grant does not imply approve when runImpliesApprove is false", () => {
  const service = strictService(
    [
      makeGrant({
        subject: { kind: "group", name: "swamp-lanes" },
        actions: ["run", "read"],
      }),
    ],
    [makeGroup("swamp-lanes", ["swamp-resumer"])],
  );
  assertEquals(
    service.decide(makePrincipal("swamp-resumer"), "approve", makeResource()),
    null,
  );
});

Deno.test("decide: marks an approve allowed through a run grant as impliedBy run", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([makeGrant({ actions: ["run"] })], [], celEvaluator),
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "approve", makeResource())
      ?.impliedBy,
    "run",
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "run", makeResource())?.impliedBy,
    undefined,
  );
});

Deno.test("explain: omits run-only allow grants for approve when runImpliesApprove is false", () => {
  const service = strictService([
    makeGrant({ actions: ["run"] }),
    makeGrant({ actions: ["run"], effect: "deny" }),
  ]);
  const results = service.explain(
    makePrincipal("adam"),
    "approve",
    makeResource(),
  );
  assertEquals(results.length, 1);
  assertEquals(results[0].effect, "deny");
  assertEquals(results[0].impliedBy, "run");
});

Deno.test("explain: marks implied and explicit approve decisions", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [makeGrant({ actions: ["run"] }), makeGrant({ actions: ["approve"] })],
      [],
      celEvaluator,
    ),
  );
  const results = service.explain(
    makePrincipal("adam"),
    "approve",
    makeResource(),
  );
  assertEquals(results.map((d) => d.impliedBy), ["run", undefined]);
});

Deno.test("actionsCoveredBy: appends approve implied by an allow run grant", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["run", "read"] })),
    [
      { action: "run" },
      { action: "read" },
      { action: "approve", impliedBy: "run" },
      { action: "signal", impliedBy: "run" },
    ],
  );
});

Deno.test("actionsCoveredBy: does not duplicate an explicit approve", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["run", "approve"] })),
    [{ action: "run" }, { action: "approve" }, {
      action: "signal",
      impliedBy: "run",
    }],
  );
});

Deno.test("actionsCoveredBy: omits implied approve for allow grants when runImpliesApprove is false", () => {
  const service = strictService([]);
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["run", "read"] })),
    [{ action: "run" }, { action: "read" }, {
      action: "signal",
      impliedBy: "run",
    }],
  );
});

Deno.test("actionsCoveredBy: keeps implied approve for deny grants when runImpliesApprove is false", () => {
  const service = strictService([]);
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["run"], effect: "deny" })),
    [
      { action: "run" },
      { action: "approve", impliedBy: "run" },
      { action: "signal", impliedBy: "run" },
    ],
  );
});

Deno.test("hasAnyGrantForKind: run does not imply approve when runImpliesApprove is false", () => {
  const service = strictService([
    makeGrant({
      actions: ["run"],
      resource: { kind: "workflow", pattern: "@acme/*" },
    }),
  ]);
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "approve", "workflow"),
    false,
  );
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "run", "workflow"),
    true,
  );
});

function makeServicePrincipal(id: string): AccessPrincipal {
  return {
    principal: { kind: "service", id },
    collectives: [],
    groups: [],
    client: undefined,
    delegation: undefined,
    agent: undefined,
  };
}

Deno.test("decide: service principal may run a workflow with no grants", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  const result = service.decide(
    makeServicePrincipal("webhook"),
    "run",
    makeResource(),
  );
  assertEquals(result, {
    effect: "allow",
    grantId: SERVICE_TRIGGER_DEFAULT_GRANT_ID,
    subject: { kind: "service", name: "webhook" },
  });
});

Deno.test("decide: service default covers only run on workflows", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  const scheduler = makeServicePrincipal("scheduler");
  for (const action of ["read", "write", "approve", "admin"] as const) {
    assertEquals(service.decide(scheduler, action, makeResource()), null);
  }
  assertEquals(
    service.decide(scheduler, "run", makeResource({ kind: "model" })),
    null,
  );
});

Deno.test("decide: a deny grant on a service principal beats the default", () => {
  const deny = makeGrant({
    subject: { kind: "service", name: "scheduler" },
    effect: "deny",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "@acme/deploy" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny], [], celEvaluator),
  );
  const result = service.decide(
    makeServicePrincipal("scheduler"),
    "run",
    makeResource(),
  );
  assertEquals(result?.effect, "deny");
  assertEquals(result?.grantId, deny.id);
});

Deno.test("decide: a conditioned deny allowlists service runs", () => {
  const deny = makeGrant({
    subject: { kind: "service", name: "webhook" },
    effect: "deny",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
    condition: 'name != "@acme/allowed"',
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny], [], celEvaluator),
  );
  const webhook = makeServicePrincipal("webhook");
  assertEquals(service.decide(webhook, "run", makeResource())?.effect, "deny");
  assertEquals(
    service.decide(
      webhook,
      "run",
      makeResource({
        name: "@acme/allowed",
        fields: { name: "@acme/allowed", tags: {}, collective: "" },
      }),
    )?.grantId,
    SERVICE_TRIGGER_DEFAULT_GRANT_ID,
  );
});

Deno.test("decide: user and worker principals get no service default", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  assertEquals(
    service.decide(makePrincipal("scheduler"), "run", makeResource()),
    null,
  );
  assertEquals(
    service.decide(
      {
        principal: { kind: "worker", id: "scheduler" },
        collectives: [],
        groups: [],
        client: undefined,
        delegation: undefined,
        agent: undefined,
      },
      "run",
      makeResource(),
    ),
    null,
  );
});

Deno.test("explain: reports the service default when no grant matches", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  const decisions = service.explain(
    makeServicePrincipal("scheduler"),
    "run",
    makeResource(),
  );
  assertEquals(decisions.map((d) => d.grantId), [
    SERVICE_TRIGGER_DEFAULT_GRANT_ID,
  ]);
});

Deno.test("explain: omits the service default when a deny matches", () => {
  const deny = makeGrant({
    subject: { kind: "service", name: "scheduler" },
    effect: "deny",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny], [], celEvaluator),
  );
  const decisions = service.explain(
    makeServicePrincipal("scheduler"),
    "run",
    makeResource(),
  );
  assertEquals(decisions.map((d) => d.grantId), [deny.id]);
});

Deno.test("decide: a deny whose condition errors refuses a service principal", () => {
  // The workflow has no `trigger` tag, so CEL throws "No such key".
  const deny = makeGrant({
    subject: { kind: "service", name: "webhook" },
    effect: "deny",
    actions: ["run"],
    resource: { kind: "workflow", pattern: "*" },
    condition: 'tags.trigger != "webhook"',
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny], [], celEvaluator),
  );
  const webhook = makeServicePrincipal("webhook");
  const untagged = makeResource({
    fields: { name: "@acme/deploy", tags: { env: "prod" }, collective: "" },
  });
  assertEquals(service.decide(webhook, "run", untagged)?.grantId, deny.id);
  assertEquals(
    service.explain(webhook, "run", untagged).map((d) => d.grantId),
    [deny.id],
  );

  const tagged = makeResource({
    fields: {
      name: "@acme/deploy",
      tags: { trigger: "webhook" },
      collective: "",
    },
  });
  assertEquals(
    service.decide(webhook, "run", tagged)?.grantId,
    SERVICE_TRIGGER_DEFAULT_GRANT_ID,
  );
});

function allowAndConditionalDeny(condition: string): Grant[] {
  return [
    makeGrant({ effect: "allow", resource: { kind: "model", pattern: "*" } }),
    makeGrant({
      effect: "deny",
      resource: { kind: "model", pattern: "*" },
      condition,
    }),
  ];
}

Deno.test("decide: a deny that needs a resource field the resource lacks fails closed", () => {
  const snapshot = new PolicySnapshot(
    allowAndConditionalDeny('tags.env == "prod"'),
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const result = service.decide(makePrincipal("adam"), "read", {
    kind: "model",
    name: "db",
    fields: { name: "db", modelType: "t" },
  });
  assertEquals(result?.effect, "deny");
});

Deno.test("decide: a deny over a tag the resource does not have refuses, and a guard keeps it to tagged resources", () => {
  const untagged = {
    kind: "model" as const,
    name: "db",
    fields: { name: "db", modelType: "t", tags: {} },
  };
  const decideWith = (condition: string) =>
    new GrantBasedAccessDecisionService(
      new PolicySnapshot(allowAndConditionalDeny(condition), [], celEvaluator),
    ).decide(makePrincipal("adam"), "read", untagged)?.effect;
  assertEquals(decideWith('tags.env == "prod"'), "deny");
  assertEquals(decideWith('"env" in tags && tags.env == "prod"'), "allow");
  assertEquals(decideWith('has(tags.env) && tags.env == "prod"'), "allow");
});

for (
  const [label, condition] of [
    ["a type that cannot evaluate", "principal.sub > 1"],
    ["a field no decision supplies", 'principal.email == "x"'],
    ["a value failure", "1 / 0 == 1"],
  ]
) {
  Deno.test(`decide: a deny refuses and an allow does not match on ${label}`, () => {
    const resource = {
      kind: "model" as const,
      name: "db",
      fields: { name: "db", modelType: "t", tags: {} },
    };
    const principal = makePrincipal("adam");
    const withDeny = new GrantBasedAccessDecisionService(
      new PolicySnapshot(allowAndConditionalDeny(condition), [], celEvaluator),
    );
    assertEquals(withDeny.decide(principal, "read", resource)?.effect, "deny");
    assertEquals(
      withDeny.explain(principal, "read", resource).map((d) => d.effect),
      ["deny", "allow"],
    );
    const onlyAllow = new GrantBasedAccessDecisionService(
      new PolicySnapshot(
        [
          makeGrant({
            effect: "allow",
            resource: { kind: "model", pattern: "*" },
            condition,
          }),
        ],
        [],
        celEvaluator,
      ),
    );
    assertEquals(onlyAllow.decide(principal, "read", resource), null);
    assertEquals(onlyAllow.explain(principal, "read", resource), []);
  });
}

Deno.test("decide: a wrong-typed deny that evaluates false still does not fire", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      allowAndConditionalDeny("principal.sub == 1"),
      [],
      celEvaluator,
    ),
  );
  const result = service.decide(makePrincipal("adam"), "read", {
    kind: "model",
    name: "db",
    fields: { name: "db", modelType: "t", tags: {} },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: a kind-level check still decides nothing on a tag deny, and the deny still withholds the service default", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      allowAndConditionalDeny('tags.env == "prod"'),
      [],
      celEvaluator,
    ),
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "read", kindResource("model"))
      ?.effect,
    "allow",
  );
  const webhook = makeServicePrincipal("webhook");
  const withheld = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({
          subject: { kind: "service", name: "webhook" },
          effect: "deny",
          actions: ["run"],
          resource: { kind: "workflow", pattern: "*" },
          condition: 'tags.trigger != "webhook"',
        }),
      ],
      [],
      celEvaluator,
    ),
  );
  assertEquals(withheld.decide(webhook, "run", kindResource("workflow")), null);
  assertEquals(withheld.explain(webhook, "run", kindResource("workflow")), []);
});

for (
  const [condition, tags, effect] of [
    ['tags.env == "prod"', { env: "prod" }, "deny"],
    ['tags.env == "prod"', { env: "dev" }, "allow"],
    ['"env" in tags && tags.env == "prod"', {}, "allow"],
    ['!("env" in tags) || tags.env != "x"', {}, "deny"],
    ['name == "db"', {}, "deny"],
    ['name != "db"', {}, "allow"],
    ['"ops" in principal.groups', {}, "allow"],
    ['principal.sub == "adam"', {}, "deny"],
  ] as const
) {
  Deno.test(
    `decide: a condition from before run and client decides as it did: ${condition} on ${
      JSON.stringify(tags)
    }`,
    () => {
      const service = new GrantBasedAccessDecisionService(
        new PolicySnapshot(
          allowAndConditionalDeny(condition),
          [],
          celEvaluator,
        ),
      );
      const result = service.decide(makePrincipal("adam"), "read", {
        kind: "model",
        name: "db",
        fields: { name: "db", modelType: "t", tags },
      });
      assertEquals(result?.effect, effect);
      assertEquals(validateGrantCondition(condition, "model").valid, true);
    },
  );
}

Deno.test("decide: an allow that needs a missing resource field does not match", () => {
  const grant = makeGrant({
    effect: "allow",
    resource: { kind: "model", pattern: "*" },
    condition: 'tags.env == "dev"',
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([grant], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "read", {
    kind: "model",
    name: "db",
    fields: { name: "db" },
  });
  assertEquals(result, null);
});

Deno.test("decide: a methodName deny does not refuse a request that has no method", () => {
  const snapshot = new PolicySnapshot(
    allowAndConditionalDeny('methodName == "delete"'),
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const resource = { kind: "model" as const, name: "db", fields: {} };
  assertEquals(
    service.decide(makePrincipal("adam"), "read", resource)?.effect,
    "allow",
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "run", {
      ...resource,
      fields: { methodName: "delete" },
    }),
    null,
  );
});

Deno.test("decide: evaluates name from the resource when fields omit it", () => {
  const snapshot = new PolicySnapshot(
    [makeGrant({
      effect: "allow",
      resource: { kind: "access", pattern: "*" },
      actions: ["admin"],
      condition: 'name == "*"',
    })],
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const result = service.decide(makePrincipal("adam"), "admin", {
    kind: "access",
    name: "*",
    fields: {},
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: a kind-level check is not refused by a deny on resource fields", () => {
  const snapshot = new PolicySnapshot(
    allowAndConditionalDeny('tags.env == "prod"'),
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const result = service.decide(
    makePrincipal("adam"),
    "read",
    kindResource("model"),
  );
  assertEquals(result?.effect, "allow");
});

Deno.test("explain: reports a deny that fails closed on a missing field", () => {
  const snapshot = new PolicySnapshot(
    allowAndConditionalDeny('tags.env == "prod"'),
    [],
    celEvaluator,
  );
  const service = new GrantBasedAccessDecisionService(snapshot);
  const decisions = service.explain(makePrincipal("adam"), "read", {
    kind: "model",
    name: "db",
    fields: { name: "db" },
  });
  assertEquals(decisions.map((d) => d.effect), ["deny", "allow"]);
});

Deno.test("decideAll: allows when an allow covers every resource and no deny applies", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({
          effect: "allow",
          actions: ["write"],
          resource: { kind: "data", pattern: "*" },
        }),
      ],
      [],
      celEvaluator,
    ),
  );
  assertEquals(
    service.decideAll(makePrincipal("adam"), "write", "data")?.effect,
    "allow",
  );
});

Deno.test("decideAll: any applicable deny refuses, whatever its pattern", () => {
  const deny = makeGrant({
    effect: "deny",
    actions: ["write"],
    resource: { kind: "data", pattern: "prod-*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({
          effect: "allow",
          actions: ["write"],
          resource: { kind: "data", pattern: "*" },
        }),
        deny,
      ],
      [],
      celEvaluator,
    ),
  );
  const result = service.decideAll(makePrincipal("adam"), "write", "data");
  assertEquals(result?.effect, "deny");
  assertEquals(result?.grantId, deny.id);
});

Deno.test("decideAll: a deny for another action or kind does not refuse", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({
          effect: "allow",
          actions: ["write"],
          resource: { kind: "data", pattern: "*" },
        }),
        makeGrant({
          effect: "deny",
          actions: ["read"],
          resource: { kind: "data", pattern: "prod-*" },
        }),
        makeGrant({
          effect: "deny",
          actions: ["write"],
          resource: { kind: "model", pattern: "*" },
        }),
        makeGrant({
          subject: { kind: "user", name: "someone-else" },
          effect: "deny",
          actions: ["write"],
          resource: { kind: "data", pattern: "*" },
        }),
      ],
      [],
      celEvaluator,
    ),
  );
  assertEquals(
    service.decideAll(makePrincipal("adam"), "write", "data")?.effect,
    "allow",
  );
});

Deno.test("decideAll: an allow scoped to some resources does not cover every resource", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({
          effect: "allow",
          actions: ["write"],
          resource: { kind: "data", pattern: "dev-*" },
        }),
      ],
      [],
      celEvaluator,
    ),
  );
  assertEquals(service.decideAll(makePrincipal("adam"), "write", "data"), null);
});

Deno.test("decideAll: a deny conditioned only on the principal applies only to principals it matches", () => {
  const grants = ["adam", "eve"].flatMap((name) => [
    makeGrant({
      subject: { kind: "user", name },
      effect: "allow",
      actions: ["write"],
      resource: { kind: "data", pattern: "*" },
    }),
    makeGrant({
      subject: { kind: "user", name },
      effect: "deny",
      actions: ["write"],
      resource: { kind: "data", pattern: "*" },
      condition: '"contractors" in principal.groups',
    }),
  ]);
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      grants,
      [makeGroup("contractors", ["eve"])],
      celEvaluator,
    ),
  );
  assertEquals(
    service.decideAll(makePrincipal("adam"), "write", "data")?.effect,
    "allow",
  );
  assertEquals(
    service.decideAll(makePrincipal("eve"), "write", "data")?.effect,
    "deny",
  );
});

Deno.test("decideAll: a deny conditioned on the resource name or tags refuses", () => {
  for (const condition of ['name == "prod-db"', 'tags.env == "prod"']) {
    const service = new GrantBasedAccessDecisionService(
      new PolicySnapshot(
        [
          makeGrant({
            effect: "allow",
            actions: ["write"],
            resource: { kind: "data", pattern: "*" },
          }),
          makeGrant({
            effect: "deny",
            actions: ["write"],
            resource: { kind: "data", pattern: "*" },
            condition,
          }),
        ],
        [],
        celEvaluator,
      ),
    );
    assertEquals(
      service.decideAll(makePrincipal("adam"), "write", "data")?.effect,
      "deny",
      condition,
    );
  }
});

const GRANT_RECORD: AccessResource = {
  kind: "access",
  name: "swamp/grant",
  fields: { name: "swamp/grant" },
};

Deno.test("decide: any action on a control-plane record is decided as admin", () => {
  const reader = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({
          actions: ["read", "write", "run"],
          resource: { kind: "access", pattern: "*" },
        }),
        makeGrant({
          actions: ["read", "write", "run"],
          resource: { kind: "data", pattern: "*" },
        }),
      ],
      [],
      celEvaluator,
    ),
  );
  for (const action of ["read", "write", "run"] as const) {
    assertEquals(
      reader.decide(makePrincipal("adam"), action, GRANT_RECORD),
      null,
      action,
    );
  }
});

Deno.test("decide: admin on access:* or on the control-plane prefix allows every action on a record", () => {
  for (const pattern of ["*", "swamp/*", "swamp/grant"]) {
    const admin = new GrantBasedAccessDecisionService(
      new PolicySnapshot(
        [
          makeGrant({
            actions: ["admin"],
            resource: { kind: "access", pattern },
          }),
        ],
        [],
        celEvaluator,
      ),
    );
    for (const action of ["read", "write", "run", "admin"] as const) {
      assertEquals(
        admin.decide(makePrincipal("adam"), action, GRANT_RECORD)?.effect,
        "allow",
        `${pattern} ${action}`,
      );
    }
  }
});

Deno.test("decide: a deny of admin on a control-plane record refuses a read of it", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({
          actions: ["admin"],
          resource: { kind: "access", pattern: "*" },
        }),
        makeGrant({
          effect: "deny",
          actions: ["admin"],
          resource: { kind: "access", pattern: "swamp/server-token" },
        }),
      ],
      [],
      celEvaluator,
    ),
  );
  const token: AccessResource = {
    kind: "access",
    name: "swamp/server-token",
    fields: { name: "swamp/server-token" },
  };
  assertEquals(
    service.decide(makePrincipal("adam"), "read", token)?.effect,
    "deny",
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "read", GRANT_RECORD)?.effect,
    "allow",
  );
});

Deno.test("decide: read on access:grant still decides access requests, not records", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({
          actions: ["read"],
          resource: { kind: "access", pattern: "grant" },
        }),
      ],
      [],
      celEvaluator,
    ),
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "read", {
      kind: "access",
      name: "grant",
      fields: { name: "grant" },
    })?.effect,
    "allow",
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "read", GRANT_RECORD),
    null,
  );
});

Deno.test("explain: reports the admin decision for a read of a control-plane record", () => {
  const adminGrant = makeGrant({
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        adminGrant,
        makeGrant({
          actions: ["read"],
          resource: { kind: "access", pattern: "*" },
        }),
      ],
      [],
      celEvaluator,
    ),
  );
  const decisions = service.explain(
    makePrincipal("adam"),
    "read",
    GRANT_RECORD,
  );
  assertEquals(decisions.map((d) => d.grantId), [adminGrant.id]);
});

function explicitSignalService(
  grants: Grant[],
): GrantBasedAccessDecisionService {
  return new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, [], celEvaluator),
    { runImpliesSignal: false },
  );
}

Deno.test("runImpliesSignal: defaults to true", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  assertEquals(service.runImpliesSignal, true);
});

Deno.test("decide: signal-only grant allows signal and nothing else", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([makeGrant({ actions: ["signal"] })], [], celEvaluator),
  );
  const result = service.decide(
    makePrincipal("adam"),
    "signal",
    makeResource(),
  );
  assertEquals(result?.effect, "allow");
  assertEquals(result?.impliedBy, undefined);
  for (const action of ["run", "read", "write", "approve", "admin"] as const) {
    assertEquals(
      service.decide(makePrincipal("adam"), action, makeResource()),
      null,
    );
  }
});

Deno.test("decide: run grant implies signal, marked impliedBy run", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([makeGrant({ actions: ["run"] })], [], celEvaluator),
  );
  const result = service.decide(
    makePrincipal("adam"),
    "signal",
    makeResource(),
  );
  assertEquals(result?.effect, "allow");
  assertEquals(result?.impliedBy, "run");
});

Deno.test("decide: approve grant does not imply signal", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([makeGrant({ actions: ["approve"] })], [], celEvaluator),
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "signal", makeResource()),
    null,
  );
});

Deno.test("decide: run grant does not imply signal when runImpliesSignal is false", () => {
  const service = explicitSignalService([makeGrant({ actions: ["run"] })]);
  assertEquals(service.runImpliesSignal, false);
  assertEquals(
    service.decide(makePrincipal("adam"), "signal", makeResource()),
    null,
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "approve", makeResource())?.effect,
    "allow",
  );
});

Deno.test("decide: runImpliesApprove false leaves the signal implication on", () => {
  const service = strictService([makeGrant({ actions: ["run"] })]);
  assertEquals(
    service.decide(makePrincipal("adam"), "signal", makeResource())?.effect,
    "allow",
  );
});

Deno.test("decide: deny on run denies signal even with an explicit signal grant", () => {
  for (
    const service of [
      explicitSignalService([
        makeGrant({ actions: ["signal"], effect: "allow" }),
        makeGrant({ actions: ["run"], effect: "deny" }),
      ]),
      new GrantBasedAccessDecisionService(
        new PolicySnapshot(
          [
            makeGrant({ actions: ["signal"], effect: "allow" }),
            makeGrant({ actions: ["run"], effect: "deny" }),
          ],
          [],
          celEvaluator,
        ),
      ),
    ]
  ) {
    const result = service.decide(
      makePrincipal("adam"),
      "signal",
      makeResource(),
    );
    assertEquals(result?.effect, "deny");
    assertEquals(result?.impliedBy, "run");
  }
});

Deno.test("actionsCoveredBy: omits implied signal for allow grants when runImpliesSignal is false", () => {
  const service = explicitSignalService([]);
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["run"] })),
    [{ action: "run" }, { action: "approve", impliedBy: "run" }],
  );
});

Deno.test("hasAnyGrantForKind: run implies signal unless runImpliesSignal is false", () => {
  const grants = [
    makeGrant({
      actions: ["run"],
      resource: { kind: "workflow", pattern: "@acme/*" },
    }),
  ];
  assertEquals(
    new GrantBasedAccessDecisionService(
      new PolicySnapshot(grants, [], celEvaluator),
    ).hasAnyGrantForKind(makePrincipal("adam"), "signal", "workflow"),
    true,
  );
  assertEquals(
    explicitSignalService(grants).hasAnyGrantForKind(
      makePrincipal("adam"),
      "signal",
      "workflow",
    ),
    false,
  );
});

function explicitTagService(grants: Grant[]): GrantBasedAccessDecisionService {
  return new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, [], celEvaluator),
    { writeImpliesTag: false },
  );
}

function makeModelResource(tags: Record<string, string>): AccessResource {
  return {
    kind: "model",
    name: "other-model",
    fields: { name: "other-model", modelType: "command/shell", tags },
  };
}

Deno.test("writeImpliesTag: defaults to true", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  assertEquals(service.writeImpliesTag, true);
});

Deno.test("decide: write grant implies tag, marked impliedBy write", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([makeGrant({ actions: ["write"] })], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "tag", makeResource());
  assertEquals(result?.effect, "allow");
  assertEquals(result?.impliedBy, "write");
});

Deno.test("decide: tag-only grant allows tag and nothing else", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([makeGrant({ actions: ["tag"] })], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "tag", makeResource());
  assertEquals(result?.effect, "allow");
  assertEquals(result?.impliedBy, undefined);
  for (
    const action of [
      "run",
      "read",
      "write",
      "approve",
      "signal",
      "admin",
    ] as const
  ) {
    assertEquals(
      service.decide(makePrincipal("adam"), action, makeResource()),
      null,
    );
  }
});

Deno.test("decide: run grant does not imply tag", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([makeGrant({ actions: ["run"] })], [], celEvaluator),
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "tag", makeResource()),
    null,
  );
});

Deno.test("decide: write grant does not imply tag when writeImpliesTag is false", () => {
  const service = explicitTagService([
    makeGrant({ actions: ["write", "run"] }),
  ]);
  assertEquals(service.writeImpliesTag, false);
  assertEquals(
    service.decide(makePrincipal("adam"), "tag", makeResource()),
    null,
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "approve", makeResource())?.effect,
    "allow",
  );
});

Deno.test("decide: deny on write denies tag even with an explicit tag grant", () => {
  const grants = [
    makeGrant({ actions: ["tag"], effect: "allow" }),
    makeGrant({ actions: ["write"], effect: "deny" }),
  ];
  for (
    const service of [
      explicitTagService(grants),
      new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], celEvaluator),
      ),
    ]
  ) {
    const result = service.decide(makePrincipal("adam"), "tag", makeResource());
    assertEquals(result?.effect, "deny");
    assertEquals(result?.impliedBy, "write");
  }
});

Deno.test("decide: a deny on tag overrides the tag a write grant implies (swamp-club#3085)", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        makeGrant({ actions: ["write"], effect: "allow" }),
        makeGrant({ actions: ["tag"], effect: "deny" }),
      ],
      [],
      celEvaluator,
    ),
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "tag", makeResource())?.effect,
    "deny",
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "write", makeResource())?.effect,
    "allow",
  );
});

Deno.test("decide: a tag grant conditioned on a team tag covers only that team's resources (swamp-club#3085)", () => {
  const service = explicitTagService([
    makeGrant({
      actions: ["write"],
      resource: { kind: "model", pattern: "*" },
    }),
    makeGrant({
      actions: ["tag"],
      resource: { kind: "model", pattern: "*" },
      condition: 'tags.team == "team-a"',
    }),
  ]);
  const principal = makePrincipal("adam");
  assertEquals(
    service.decide(principal, "tag", makeModelResource({ team: "team-a" }))
      ?.effect,
    "allow",
  );
  assertEquals(
    service.decide(principal, "tag", makeModelResource({ team: "team-b" })),
    null,
  );
  assertEquals(
    service.decide(principal, "write", makeModelResource({ team: "team-b" }))
      ?.effect,
    "allow",
  );
});

Deno.test("actionsCoveredBy: appends tag implied by an allow write grant", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["write"] })),
    [{ action: "write" }, { action: "tag", impliedBy: "write" }],
  );
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["write", "tag"] })),
    [{ action: "write" }, { action: "tag" }],
  );
});

Deno.test("actionsCoveredBy: omits implied tag for allow grants when writeImpliesTag is false, keeps it for denies", () => {
  const service = explicitTagService([]);
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["write"] })),
    [{ action: "write" }],
  );
  assertEquals(
    service.actionsCoveredBy(makeGrant({ actions: ["write"], effect: "deny" })),
    [{ action: "write" }, { action: "tag", impliedBy: "write" }],
  );
});

Deno.test("hasAnyGrantForKind: write implies tag unless writeImpliesTag is false", () => {
  const grants = [
    makeGrant({
      actions: ["write"],
      resource: { kind: "model", pattern: "*" },
    }),
  ];
  assertEquals(
    new GrantBasedAccessDecisionService(
      new PolicySnapshot(grants, [], celEvaluator),
    ).hasAnyGrantForKind(makePrincipal("adam"), "tag", "model"),
    true,
  );
  assertEquals(
    explicitTagService(grants).hasAnyGrantForKind(
      makePrincipal("adam"),
      "tag",
      "model",
    ),
    false,
  );
});

Deno.test("decide: a vault grant matches vaults by name, never data of the same name (swamp-club#2676)", () => {
  const grant = makeGrant({
    actions: ["read"],
    resource: { kind: "vault", pattern: "prod-*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([grant], [], celEvaluator),
  );
  const vault = (name: string): AccessResource => ({
    kind: "vault",
    name,
    fields: { name },
  });
  assertEquals(
    service.decide(makePrincipal("adam"), "read", vault("prod-db"))?.grantId,
    grant.id,
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "read", vault("dev-db")),
    null,
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "write", vault("prod-db")),
    null,
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "read", {
      kind: "data",
      name: "prod-db",
      fields: { name: "prod-db", ns: "", tags: {} },
    }),
    null,
  );
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "read", "vault"),
    true,
  );
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "read", "data"),
    false,
  );
});

Deno.test("decide: a service principal gets no signal from the trigger default", () => {
  const service = new GrantBasedAccessDecisionService(PolicySnapshot.empty());
  const principal = {
    principal: { kind: "service" as const, id: "scheduler" },
    collectives: [],
    groups: [],
    client: undefined,
    delegation: undefined,
    agent: undefined,
  };
  assertEquals(
    service.decide(principal, "run", makeResource())?.effect,
    "allow",
  );
  assertEquals(service.decide(principal, "signal", makeResource()), null);
});

Deno.test("decide: a vault deny with a key condition decides by the request's key, and an absent key is empty (swamp-club#2676)", () => {
  const deny = makeGrant({
    effect: "deny",
    actions: ["read"],
    resource: { kind: "vault", pattern: "*" },
    condition: 'key == "root"',
  });
  const allow = makeGrant({
    actions: ["read"],
    resource: { kind: "vault", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny, allow], [], celEvaluator),
  );
  const decide = (fields: Record<string, unknown>) =>
    service.decide(makePrincipal("adam"), "read", {
      kind: "vault",
      name: "prod-db",
      fields: { name: "prod-db", ...fields },
    })?.effect;
  assertEquals(decide({ key: "root" }), "deny");
  assertEquals(decide({ key: "api" }), "allow");
  assertEquals(decide({}), "allow");
});

// a deny matches the type in any spelling; an allow only as written
const SPELLINGS: ReadonlyArray<
  { pattern: string; modelType: string; label: string }
> = [
  { label: "mixed case", pattern: "@Acme/*", modelType: "@acme/deploy" },
  {
    label: "AWS :: separators",
    pattern: "AWS::EC2::*",
    modelType: "aws/ec2/vpc",
  },
  {
    label: "dot separators",
    pattern: "Acme.Tools.*",
    modelType: "acme/tools/x",
  },
  { label: "bare for an @ type", pattern: "acme/*", modelType: "@acme/deploy" },
  { label: "@ for a bare type", pattern: "@acme/*", modelType: "acme/deploy" },
  { label: "bare exact", pattern: "exp/probe", modelType: "@exp/probe" },
];

for (const { label, pattern, modelType } of SPELLINGS) {
  const resource: AccessResource = {
    kind: "model",
    name: "my-model",
    fields: { name: "my-model", modelType, tags: {} },
  };

  Deno.test(`decide: deny on model type spelled ${label} denies the type`, () => {
    const deny = makeGrant({
      effect: "deny",
      actions: ["run"],
      resource: { kind: "model", pattern },
    });
    const allow = makeGrant({
      actions: ["run"],
      resource: { kind: "model", pattern: "*" },
    });
    const service = new GrantBasedAccessDecisionService(
      new PolicySnapshot([deny, allow], [], celEvaluator),
    );
    const result = service.decide(makePrincipal("adam"), "run", resource);
    assertEquals(result?.effect, "deny");
    assertEquals(result?.grantId, deny.id);
  });

  Deno.test(`explain: deny on model type spelled ${label} is reported`, () => {
    const deny = makeGrant({
      effect: "deny",
      actions: ["run"],
      resource: { kind: "model", pattern },
    });
    const service = new GrantBasedAccessDecisionService(
      new PolicySnapshot([deny], [], celEvaluator),
    );
    const decisions = service.explain(makePrincipal("adam"), "run", resource);
    assertEquals(decisions.map((d) => [d.effect, d.grantId]), [
      ["deny", deny.id],
    ]);
  });

  Deno.test(`decide: allow on model type spelled ${label} grants nothing more`, () => {
    const allow = makeGrant({
      actions: ["run"],
      resource: { kind: "model", pattern },
    });
    const service = new GrantBasedAccessDecisionService(
      new PolicySnapshot([allow], [], celEvaluator),
    );
    assertEquals(
      service.decide(makePrincipal("adam"), "run", resource),
      null,
    );
  });
}

Deno.test("decide: a deny prefix written for model names does not reach @ types", () => {
  const deny = makeGrant({
    effect: "deny",
    actions: ["run"],
    resource: { kind: "model", pattern: "a*" },
  });
  const allow = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny, allow], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "web",
    fields: { name: "web", modelType: "@acme/deploy", tags: {} },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: a deny spelled as a type path covers a type that is only an @", () => {
  const deny = makeGrant({
    effect: "deny",
    actions: ["run"],
    resource: { kind: "model", pattern: "@::" },
  });
  const allow = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny, allow], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "web",
    fields: { name: "web", modelType: "@", tags: {} },
  });
  assertEquals(result?.effect, "deny");
});

Deno.test("decide: an allow spelled as a type path does not reach a type that is only an @", () => {
  const allow = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "@::" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([allow], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "web",
    fields: { name: "web", modelType: "@", tags: {} },
  });
  assertEquals(result, null);
});

Deno.test("decide: deny folding never reaches instance names", () => {
  const deny = makeGrant({
    effect: "deny",
    actions: ["run"],
    resource: { kind: "model", pattern: "Prod-*" },
  });
  const allow = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny, allow], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "run", {
    kind: "model",
    name: "prod-db",
    fields: { name: "prod-db", modelType: "command/shell", tags: {} },
  });
  assertEquals(result?.effect, "allow");
});

Deno.test("decide: deny on access:@swamp/grant covers grant records", () => {
  const deny = makeGrant({
    effect: "deny",
    actions: ["admin"],
    resource: { kind: "access", pattern: "@Swamp/Grant" },
  });
  const allow = makeGrant({
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny, allow], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "read", {
    kind: "access",
    name: "swamp/grant",
    fields: { name: "g1", modelType: "swamp/grant", tags: {} },
  });
  assertEquals(result?.grantId, deny.id);
});

Deno.test("decide: access deny folding ignores access resources that are not records", () => {
  const deny = makeGrant({
    effect: "deny",
    actions: ["admin"],
    resource: { kind: "access", pattern: "@acme/*" },
  });
  const allow = makeGrant({
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny, allow], [], celEvaluator),
  );
  const result = service.decide(makePrincipal("adam"), "admin", {
    kind: "access",
    name: "*",
    fields: { name: "m", modelType: "@acme/deploy", tags: {} },
  });
  assertEquals(result?.grantId, allow.id);
});

Deno.test("decide: a dotted deny that may name a model does not reach @ types", () => {
  const deny = makeGrant({
    effect: "deny",
    actions: ["run"],
    resource: { kind: "model", pattern: "web.prod" },
  });
  const allow = makeGrant({
    actions: ["run"],
    resource: { kind: "model", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny, allow], [], celEvaluator),
  );
  const decide = (modelType: string) =>
    service.decide(makePrincipal("adam"), "run", {
      kind: "model",
      name: "other",
      fields: { name: "other", modelType, tags: {} },
    })?.grantId;
  assertEquals(decide("web/prod"), deny.id);
  assertEquals(decide("@web/prod"), allow.id);
});

Deno.test("decide: a vault key condition still evaluates when the request carries its verb", () => {
  const grant = makeGrant({
    actions: ["write"],
    resource: { kind: "vault", pattern: "prod" },
    methods: ["put"],
    condition: 'key == "db"',
  });
  const snapshot = new PolicySnapshot([grant], [], celEvaluator);
  const service = new GrantBasedAccessDecisionService(snapshot);
  const principal = makePrincipal("adam");

  const put = service.decide(principal, "write", {
    kind: "vault",
    name: "prod",
    fields: { name: "prod", key: "db", methodName: "put" },
  });
  assertEquals(put?.effect, "allow");
  const otherKey = service.decide(principal, "write", {
    kind: "vault",
    name: "prod",
    fields: { name: "prod", key: "api", methodName: "put" },
  });
  assertEquals(otherKey, null);
  const del = service.decide(principal, "write", {
    kind: "vault",
    name: "prod",
    fields: { name: "prod", key: "db", methodName: "delete" },
  });
  assertEquals(del, null);
});

function conditionService(
  grants: Partial<Grant>[],
): GrantBasedAccessDecisionService {
  return new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      grants.map((overrides) => ({
        id: crypto.randomUUID(),
        subject: { kind: "user" as const, name: "alice" },
        effect: "allow" as const,
        actions: ["approve"],
        resource: { kind: "workflow" as const, pattern: "*" },
        state: "active" as const,
        source: "method" as const,
        createdBy: { kind: "user" as const, id: "admin" },
        createdAt: "2026-01-01T00:00:00Z",
        ...overrides,
      })) as Grant[],
      [],
      createConditionEvaluator(),
    ),
  );
}

const ALICE: AccessPrincipal = {
  principal: { kind: "user", id: "alice" },
  collectives: [],
  groups: [],
  client: undefined,
  delegation: undefined,
  agent: undefined,
};
const WORKFLOW: AccessResource = {
  kind: "workflow",
  name: "w",
  fields: { name: "w", tags: {} },
};
const ownRun = (sub: string): AccessResource => ({
  ...WORKFLOW,
  fields: {
    ...WORKFLOW.fields,
    run: { initiator: { kind: "user", id: sub, sub }, serveDriven: true },
  },
});
const SELF_DENY = {
  effect: "deny" as const,
  condition: "principal.sub == run.initiator.sub",
};
const OTHERS_ALLOW = { condition: "principal.sub != run.initiator.sub" };

Deno.test("decide: a self-approval deny refuses the initiator and leaves others to their allow", () => {
  const service = conditionService([{}, SELF_DENY]);
  assertEquals(
    service.decide(ALICE, "approve", ownRun("alice"))?.effect,
    "deny",
  );
  assertEquals(
    service.decide(ALICE, "approve", ownRun("bob"))?.effect,
    "allow",
  );
});

Deno.test("decide: with no run value, a deny on the run refuses and an allow on it does not match", () => {
  assertEquals(
    conditionService([{}, SELF_DENY]).decide(ALICE, "approve", WORKFLOW)
      ?.effect,
    "deny",
  );
  assertEquals(
    conditionService([OTHERS_ALLOW]).decide(ALICE, "approve", WORKFLOW),
    null,
  );
});

Deno.test("decide: while the run is pending a deny on it waits and an allow on it counts as possible", () => {
  const pending = { ...WORKFLOW, pending: ["run"] };
  const allowed = conditionService([{}, SELF_DENY]).decide(
    ALICE,
    "approve",
    pending,
  );
  assertEquals(allowed?.effect, "allow");
  assertEquals(allowed?.dependsOn, undefined);
  const possible = conditionService([OTHERS_ALLOW]).decide(
    ALICE,
    "approve",
    pending,
  );
  assertEquals(possible?.effect, "allow");
  assertEquals(possible?.dependsOn, ["run"]);
  assertEquals(
    conditionService([SELF_DENY]).decide(ALICE, "approve", pending),
    null,
  );
});

Deno.test("decide: pending covers only the named field, so a deny also needing another missing field refuses", () => {
  const service = conditionService([{}, {
    effect: "deny",
    condition: 'principal.sub == run.initiator.sub || collective == "x"',
  }]);
  assertEquals(
    service.decide(ALICE, "approve", { ...WORKFLOW, pending: ["run"] })?.effect,
    "deny",
  );
});

Deno.test("explain: a decision depending on the run says so, and a pending deny comes after allows", () => {
  const decisions = conditionService([{}, SELF_DENY]).explain(
    ALICE,
    "approve",
    { ...WORKFLOW, pending: ["run"] },
  );
  assertEquals(decisions.map((d) => [d.effect, d.dependsOn]), [
    ["allow", undefined],
    ["deny", ["run"]],
  ]);
});

Deno.test("decide: a client condition applies on every kind, and an absent client reads as direct", () => {
  for (
    const [kind, pattern] of [
      ["workflow", "*"],
      ["model", "*"],
      ["data", "*"],
      ["vault", "*"],
      ["access", "*"],
    ] as const
  ) {
    const service = conditionService([
      { actions: ["read"], resource: { kind, pattern } },
      {
        effect: "deny",
        actions: ["read"],
        resource: { kind, pattern },
        condition: 'client == "direct:token"',
      },
    ]);
    const resource: AccessResource = { kind, name: "n", fields: { name: "n" } };
    const decide = (client?: string) =>
      service.decide({ ...ALICE, client }, "read", resource)?.effect;
    assertEquals(decide("direct:token"), "deny", kind);
    assertEquals(decide("direct:cli"), "allow", kind);
    assertEquals(decide(undefined), "allow", kind);
  }
});

Deno.test("decide: a client condition decides a kind-level check, and direct kind reads as a prefix", () => {
  const service = conditionService([
    { actions: ["read"] },
    {
      effect: "deny",
      actions: ["read"],
      condition: '!client.startsWith("direct:")',
    },
  ]);
  const kind = kindResource("workflow");
  assertEquals(
    service.decide({ ...ALICE, client: "integration:x" }, "read", kind)?.effect,
    "deny",
  );
  assertEquals(service.decide(ALICE, "read", kind)?.effect, "allow");
});

Deno.test("decide: a resource field cannot stand in for the client", () => {
  const service = conditionService([{}, {
    effect: "deny",
    condition: 'client == "integration:slack"',
  }]);
  assertEquals(
    service.decide({ ...ALICE, client: "integration:slack" }, "approve", {
      ...WORKFLOW,
      fields: { ...WORKFLOW.fields, client: "direct:cli" },
    })?.effect,
    "deny",
  );
});

Deno.test("decideAll: a client deny decides for an integration and not for a direct caller", () => {
  const service = conditionService([
    { actions: ["write"], resource: { kind: "data", pattern: "*" } },
    {
      effect: "deny",
      actions: ["write"],
      resource: { kind: "data", pattern: "*" },
      condition: 'client == "integration:slack"',
    },
  ]);
  assertEquals(
    service.decideAll(
      { ...ALICE, client: "integration:slack" },
      "write",
      "data",
    )
      ?.effect,
    "deny",
  );
  assertEquals(service.decideAll(ALICE, "write", "data")?.effect, "allow");
});

Deno.test("decide: while the run is pending an unconditional allow beats a pending one", () => {
  const decision = conditionService([OTHERS_ALLOW, {}]).decide(
    ALICE,
    "approve",
    { ...WORKFLOW, pending: ["run"] },
  );
  assertEquals(decision?.effect, "allow");
  assertEquals(decision?.dependsOn, undefined);
});

Deno.test("explain: an unconditional allow comes before an allow depending on the run", () => {
  const decisions = conditionService([OTHERS_ALLOW, {}]).explain(
    ALICE,
    "approve",
    { ...WORKFLOW, pending: ["run"] },
  );
  assertEquals(decisions.map((d) => d.dependsOn), [undefined, ["run"]]);
});

function rememberedService(
  grants: Grant[],
  remembered: { collectives: string[]; groups: string[] } | undefined,
): GrantBasedAccessDecisionService {
  return new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, [], celEvaluator),
    { rememberedMemberships: () => remembered },
  );
}

Deno.test("decide: a remembered collective applies its deny", () => {
  const allow = makeGrant({ actions: ["read"] });
  const deny = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "deny",
    actions: ["read"],
  });
  const service = rememberedService([allow, deny], {
    collectives: ["acme"],
    groups: [],
  });
  const result = service.decide(makePrincipal("adam"), "read", makeResource());
  assertEquals(result?.effect, "deny");
  assertEquals(result?.grantId, deny.id);
});

Deno.test("decide: a remembered IdP group applies its deny", () => {
  const allow = makeGrant({ actions: ["read"] });
  const deny = makeGrant({
    subject: { kind: "idp-group", name: "approvers" },
    effect: "deny",
    actions: ["read"],
  });
  const service = rememberedService([allow, deny], {
    collectives: [],
    groups: ["approvers"],
  });
  assertEquals(
    service.decide(makePrincipal("adam"), "read", makeResource())?.grantId,
    deny.id,
  );
});

Deno.test("decide: a remembered collective never allows", () => {
  const allow = makeGrant({
    subject: { kind: "collective", name: "acme" },
    actions: ["read", "admin"],
  });
  const service = rememberedService([allow], {
    collectives: ["acme"],
    groups: ["g"],
  });
  assertEquals(
    service.decide(makePrincipal("adam"), "read", makeResource()),
    null,
  );
  assertEquals(
    service.decide(makePrincipal("adam"), "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }),
    null,
  );
  assertEquals(
    service.explain(makePrincipal("adam"), "read", makeResource()),
    [],
  );
  assertEquals(
    service.hasAnyGrantForKind(makePrincipal("adam"), "read", "workflow"),
    false,
  );
});

Deno.test("decide: a collective the principal holds live still allows beside remembered ones", () => {
  const allow = makeGrant({
    subject: { kind: "collective", name: "acme" },
    actions: ["read"],
  });
  const service = rememberedService([allow], {
    collectives: ["acme"],
    groups: [],
  });
  assertEquals(
    service.decide(makePrincipal("adam", ["acme"]), "read", makeResource())
      ?.grantId,
    allow.id,
  );
});

Deno.test("explain: lists a deny reached through a remembered collective", () => {
  const deny = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "deny",
    actions: ["read"],
  });
  const service = rememberedService([deny], {
    collectives: ["acme"],
    groups: [],
  });
  assertEquals(
    service.explain(makePrincipal("adam"), "read", makeResource()).map((d) =>
      d.grantId
    ),
    [deny.id],
  );
});

Deno.test("decideAll: a remembered collective's kind-wide deny refuses", () => {
  const allow = makeGrant({ actions: ["read"] });
  const deny = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "deny",
    actions: ["read"],
  });
  const service = rememberedService([allow, deny], {
    collectives: ["acme"],
    groups: [],
  });
  assertEquals(
    service.decideAll(makePrincipal("adam"), "read", "workflow")?.grantId,
    deny.id,
  );
});

Deno.test("readAccessFingerprint: changes when remembered memberships change", () => {
  const deny = makeGrant({
    subject: { kind: "collective", name: "acme" },
    effect: "deny",
    actions: ["read"],
  });
  const held: {
    remembered?: { collectives: string[]; groups: string[] };
  } = {};
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([deny], [], celEvaluator),
    { rememberedMemberships: () => held.remembered },
  );
  const before = service.readAccessFingerprint(makePrincipal("adam"), []);
  held.remembered = { collectives: ["acme"], groups: [] };
  const after = service.readAccessFingerprint(makePrincipal("adam"), []);
  assertEquals(before === after, false);
});

const ADMIN_ON_ACCESS = makeGrant({
  actions: ["admin"],
  resource: { kind: "access", pattern: "*" },
});

Deno.test("explain: reports the admin fallback when no grant decides and the principal holds admin on access:*", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([ADMIN_ON_ACCESS], [], celEvaluator),
  );
  const decisions = service.explain(
    makePrincipal("adam"),
    "run",
    makeResource(),
  );
  assertEquals(decisions.length, 1);
  assertEquals(decisions[0].effect, "allow");
  assertEquals(decisions[0].grantId, ADMIN_ON_ACCESS.id);
  assertEquals(decisions[0].adminFallback, true);
  assertEquals(
    service.decide(makePrincipal("adam"), "run", makeResource()),
    null,
  );
});

Deno.test("explain: a deny beats the admin fallback", () => {
  const deny = makeGrant({ effect: "deny", actions: ["run"] });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([ADMIN_ON_ACCESS, deny], [], celEvaluator),
  );
  const decisions = service.explain(
    makePrincipal("adam"),
    "run",
    makeResource(),
  );
  assertEquals(decisions.map((d) => [d.grantId, d.effect]), [[
    deny.id,
    "deny",
  ]]);
  assertEquals(decisions[0].adminFallback, undefined);
});

Deno.test("explain: a matching allow is reported as itself, not as the admin fallback", () => {
  const allow = makeGrant({ actions: ["run"] });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([ADMIN_ON_ACCESS, allow], [], celEvaluator),
  );
  const decisions = service.explain(
    makePrincipal("adam"),
    "run",
    makeResource(),
  );
  assertEquals(decisions.map((d) => d.grantId), [allow.id]);
  assertEquals(decisions[0].adminFallback, undefined);
});

Deno.test("explain: no admin fallback without admin on access:*", () => {
  const narrow = makeGrant({
    actions: ["admin"],
    resource: { kind: "access", pattern: "swamp/app-approval" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([narrow], [], celEvaluator),
  );
  assertEquals(
    service.explain(makePrincipal("adam"), "run", makeResource()),
    [],
  );
});

Deno.test("explain: a deny on admin access:* removes the fallback", () => {
  const denyAdmin = makeGrant({
    effect: "deny",
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([ADMIN_ON_ACCESS, denyAdmin], [], celEvaluator),
  );
  assertEquals(
    service.explain(makePrincipal("adam"), "run", makeResource()),
    [],
  );
});

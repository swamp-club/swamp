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

import { Ceiling, CEILING_ACTIONS } from "./ceiling.ts";
import type {
  IntegrationLookup,
  IntegrationStanding,
} from "./integration_directory.ts";
import { assert, assertEquals } from "@std/assert";
import fc from "fast-check";
import type { Grant } from "../models/access/grant_model.ts";
import type { Group } from "../models/access/group_model.ts";
import type {
  AccessPrincipal,
  AccessResource,
} from "./access_decision_service.ts";
import { type Action, ActionSchema } from "./action.ts";
import {
  GrantBasedAccessDecisionService,
  SERVICE_TRIGGER_DEFAULT_GRANT_ID,
} from "./grant_based_access_decision_service.ts";
import { ModelType } from "../models/model_type.ts";
import {
  type ResourceKind,
  resourceSelectorMatches,
} from "./resource_selector.ts";
import { PolicySnapshot } from "./policy_snapshot.ts";
import { createConditionEvaluator } from "./policy_snapshot_loader.ts";
import type { DelegationLookup } from "./delegation_directory.ts";
import type { DelegationRecord } from "../models/access/delegation_model.ts";

const ACTIONS: readonly Action[] = ActionSchema.options;
const IMPLIED = [
  { action: "approve", by: "run", option: "runImpliesApprove" },
  { action: "signal", by: "run", option: "runImpliesSignal" },
  { action: "tag", by: "write", option: "writeImpliesTag" },
] as const;
type ImpliedAction = typeof IMPLIED[number];

const literalEvaluator = (condition: string): boolean => condition === "true";

const OPS_GROUP: Group = {
  name: "ops",
  members: [{ kind: "user", id: "adam" }],
  createdBy: { kind: "user", id: "admin" },
  createdAt: "2026-01-01T00:00:00Z",
};

const PRINCIPAL: AccessPrincipal = {
  principal: { kind: "user", id: "adam" },
  collectives: [],
  groups: ["idp-ops"],
  client: undefined,
  delegation: undefined,
  agent: undefined,
};

const RESOURCE: AccessResource = {
  kind: "workflow",
  name: "@acme/deploy",
  fields: { name: "@acme/deploy", tags: {}, collective: "" },
};

const arbGrant: fc.Arbitrary<Grant> = fc.record({
  subject: fc.constantFrom(
    { kind: "user" as const, name: "adam" },
    { kind: "user" as const, name: "eve" },
    { kind: "group" as const, name: "ops" },
    { kind: "idp-group" as const, name: "idp-ops" },
  ),
  effect: fc.constantFrom("allow" as const, "deny" as const),
  actions: fc.subarray([...ACTIONS], { minLength: 1 }),
  pattern: fc.constantFrom("*", "@acme/*", "@acme/deploy", "@other/*"),
  condition: fc.constantFrom(undefined, "true", "false"),
}).map(({ subject, effect, actions, pattern, condition }) => ({
  id: crypto.randomUUID(),
  subject,
  effect,
  actions,
  resource: { kind: "workflow" as const, pattern },
  state: "active" as const,
  source: "method" as const,
  createdBy: { kind: "user" as const, id: "admin" },
  createdAt: "2026-01-01T00:00:00Z",
  ...(condition ? { condition } : {}),
}));

const arbGrants = fc.array(arbGrant, { maxLength: 12 });

function servicesFor(
  grants: Grant[],
  option: ImpliedAction["option"] = "runImpliesApprove",
): {
  implied: GrantBasedAccessDecisionService;
  explicit: GrantBasedAccessDecisionService;
} {
  const snapshot = new PolicySnapshot(grants, [OPS_GROUP], literalEvaluator);
  return {
    implied: new GrantBasedAccessDecisionService(snapshot),
    explicit: new GrantBasedAccessDecisionService(snapshot, {
      [option]: false,
    }),
  };
}

Deno.test("GrantBasedAccessDecisionService: an implication never changes decisions for other actions", () => {
  fc.assert(
    fc.property(
      arbGrants,
      fc.constantFrom(...IMPLIED),
      fc.constantFrom(...ACTIONS),
      (grants, impliedAction, action) => {
        fc.pre(action !== impliedAction.action);
        const { implied, explicit } = servicesFor(grants, impliedAction.option);
        assertEquals(
          explicit.decide(PRINCIPAL, action, RESOURCE),
          implied.decide(PRINCIPAL, action, RESOURCE),
        );
        assertEquals(
          explicit.explain(PRINCIPAL, action, RESOURCE),
          implied.explain(PRINCIPAL, action, RESOURCE),
        );
        assertEquals(
          explicit.hasAnyGrantForKind(PRINCIPAL, action, "workflow"),
          implied.hasAnyGrantForKind(PRINCIPAL, action, "workflow"),
        );
      },
    ),
  );
});

Deno.test("GrantBasedAccessDecisionService: turning an implication off only narrows its action", () => {
  fc.assert(
    fc.property(arbGrants, fc.constantFrom(...IMPLIED), (grants, target) => {
      const { action, option } = target;
      const { implied, explicit } = servicesFor(grants, option);
      const strict = explicit.decide(PRINCIPAL, action, RESOURCE);
      const lenient = implied.decide(PRINCIPAL, action, RESOURCE);
      if (strict?.effect === "allow") {
        assertEquals(lenient?.effect, "allow");
        assertEquals(strict.impliedBy, undefined);
      }
      if (lenient?.effect === "deny") {
        // Every deny still applies, including a deny on the implying action.
        assertEquals(strict, lenient);
      }
      if (explicit.hasAnyGrantForKind(PRINCIPAL, action, "workflow")) {
        assert(implied.hasAnyGrantForKind(PRINCIPAL, action, "workflow"));
      }
    }),
  );
});

Deno.test("GrantBasedAccessDecisionService: explain for an implied action differs only by allow grants that cover it only through the implying action", () => {
  fc.assert(
    fc.property(arbGrants, fc.constantFrom(...IMPLIED), (grants, target) => {
      const { action, by, option } = target;
      const { implied, explicit } = servicesFor(grants, option);
      const expected = implied
        .explain(PRINCIPAL, action, RESOURCE)
        .filter((d) => !(d.effect === "allow" && d.impliedBy === by));
      assertEquals(explicit.explain(PRINCIPAL, action, RESOURCE), expected);
    }),
  );
});

const arbServiceGrant: fc.Arbitrary<Grant> = fc.record({
  subject: fc.constantFrom(
    { kind: "service" as const, name: "scheduler" },
    { kind: "service" as const, name: "webhook" },
    { kind: "user" as const, name: "scheduler" },
  ),
  effect: fc.constantFrom("allow" as const, "deny" as const),
  actions: fc.subarray([...ACTIONS], { minLength: 1 }),
  kind: fc.constantFrom<ResourceKind>("workflow", "model"),
  pattern: fc.constantFrom("*", "@acme/*", "@acme/deploy", "@other/*"),
  condition: fc.constantFrom(undefined, "true", "false"),
}).map(({ subject, effect, actions, kind, pattern, condition }) => ({
  id: crypto.randomUUID(),
  subject,
  effect,
  actions,
  resource: { kind, pattern },
  state: "active" as const,
  source: "method" as const,
  createdBy: { kind: "user" as const, id: "admin" },
  createdAt: "2026-01-01T00:00:00Z",
  ...(condition ? { condition } : {}),
}));

const arbPrincipal: fc.Arbitrary<AccessPrincipal> = fc.record({
  kind: fc.constantFrom("user" as const, "worker" as const, "service" as const),
  id: fc.constantFrom("scheduler", "webhook"),
}).map(({ kind, id }) => ({
  principal: { kind, id },
  collectives: [],
  groups: [],
  client: undefined,
  delegation: undefined,
  agent: undefined,
}));

const arbResourceKind = fc.constantFrom<ResourceKind>("workflow", "model");

Deno.test("GrantBasedAccessDecisionService: the service default only ever allows a service principal to run a workflow", () => {
  fc.assert(
    fc.property(
      fc.array(arbServiceGrant, { maxLength: 12 }),
      arbPrincipal,
      fc.constantFrom(...ACTIONS),
      arbResourceKind,
      (grants, principal, action, kind) => {
        const service = new GrantBasedAccessDecisionService(
          new PolicySnapshot(grants, [], literalEvaluator),
        );
        const resource = { ...RESOURCE, kind };
        const decision = service.decide(principal, action, resource);
        if (decision?.grantId === SERVICE_TRIGGER_DEFAULT_GRANT_ID) {
          assertEquals(principal.principal.kind, "service");
          assertEquals(action, "run");
          assertEquals(kind, "workflow");
        }
      },
    ),
  );
});

Deno.test("GrantBasedAccessDecisionService: a matching deny always beats the service default", () => {
  fc.assert(
    fc.property(
      fc.array(arbServiceGrant, { maxLength: 12 }),
      fc.constantFrom("scheduler", "webhook"),
      (grants, id) => {
        const deny: Grant = {
          id: crypto.randomUUID(),
          subject: { kind: "service", name: id },
          effect: "deny",
          actions: ["run"],
          resource: { kind: "workflow", pattern: "*" },
          state: "active",
          source: "method",
          createdBy: { kind: "user", id: "admin" },
          createdAt: "2026-01-01T00:00:00Z",
        };
        const service = new GrantBasedAccessDecisionService(
          new PolicySnapshot([...grants, deny], [], literalEvaluator),
        );
        const decision = service.decide(
          {
            principal: { kind: "service", id },
            collectives: [],
            groups: [],
            client: undefined,
            delegation: undefined,
            agent: undefined,
          },
          "run",
          RESOURCE,
        );
        assert(decision !== null);
        assertEquals(decision.effect, "deny");
      },
    ),
  );
});

const erroringEvaluator = (condition: string): boolean => {
  if (condition === "error") throw new Error("No such key: trigger");
  return condition === "true";
};

Deno.test("GrantBasedAccessDecisionService: a service deny that cannot be evaluated never yields the service default", () => {
  fc.assert(
    fc.property(
      fc.array(arbServiceGrant, { maxLength: 12 }),
      fc.constantFrom("scheduler", "webhook"),
      (grants, id) => {
        const undecided: Grant = {
          id: crypto.randomUUID(),
          subject: { kind: "service", name: id },
          effect: "deny",
          actions: ["run"],
          resource: { kind: "workflow", pattern: "*" },
          condition: "error",
          state: "active",
          source: "method",
          createdBy: { kind: "user", id: "admin" },
          createdAt: "2026-01-01T00:00:00Z",
        };
        const service = new GrantBasedAccessDecisionService(
          new PolicySnapshot([...grants, undecided], [], erroringEvaluator),
        );
        const principal: AccessPrincipal = {
          principal: { kind: "service", id },
          collectives: [],
          groups: [],
          client: undefined,
          delegation: undefined,
          agent: undefined,
        };
        const decision = service.decide(principal, "run", RESOURCE);
        assert(decision?.grantId !== SERVICE_TRIGGER_DEFAULT_GRANT_ID);
        assert(
          service.explain(principal, "run", RESOURCE).every((d) =>
            d.grantId !== SERVICE_TRIGGER_DEFAULT_GRANT_ID
          ),
        );
      },
    ),
  );
});

Deno.test("property: a tags deny refuses the resources carrying the tag and, failing closed, any without it", () => {
  const evaluator = createConditionEvaluator();
  const tagValue = fc.constantFrom("prod", "dev", "stage");
  fc.assert(
    fc.property(
      fc.option(fc.dictionary(fc.constantFrom("env", "team"), tagValue), {
        nil: undefined,
      }),
      (tags) => {
        const principal = {
          principal: { kind: "user" as const, id: "p" },
          collectives: [],
          groups: [],
          client: undefined,
          delegation: undefined,
          agent: undefined,
        };
        const snapshot = new PolicySnapshot(
          [
            {
              id: "allow",
              subject: { kind: "user", name: "p" },
              effect: "allow",
              actions: ["read"],
              resource: { kind: "model", pattern: "*" },
              state: "active",
              source: "method",
              createdBy: { kind: "user", id: "admin" },
              createdAt: "2026-01-01T00:00:00Z",
            },
            {
              id: "deny",
              subject: { kind: "user", name: "p" },
              effect: "deny",
              actions: ["read"],
              resource: { kind: "model", pattern: "*" },
              condition: 'tags.env == "prod"',
              state: "active",
              source: "method",
              createdBy: { kind: "user", id: "admin" },
              createdAt: "2026-01-01T00:00:00Z",
            },
          ],
          [],
          evaluator,
        );
        const service = new GrantBasedAccessDecisionService(snapshot);
        const fields: Record<string, unknown> = { name: "m", modelType: "t" };
        if (tags !== undefined) fields.tags = tags;
        const decision = service.decide(principal, "read", {
          kind: "model",
          name: "m",
          fields,
        });
        const expected = tags === undefined || tags.env === undefined ||
            tags.env === "prod"
          ? "deny"
          : "allow";
        assertEquals(decision?.effect, expected);
      },
    ),
  );
});

Deno.test("property: a deny whose condition errors never yields an allow", () => {
  const evaluator = createConditionEvaluator();
  const erroring = fc.constantFrom(
    'tags.absent == "x"',
    "!tags.absent",
    "tags.env > 1",
    "principal.sub > 1",
    'principal.email == "x"',
    "1 / 0 == 1",
  );
  fc.assert(
    fc.property(
      erroring,
      fc.constantFrom("read", "write", "run"),
      (condition, action) => {
        const base = {
          subject: { kind: "user", name: "p" },
          actions: [action],
          resource: { kind: "model", pattern: "*" },
          state: "active",
          source: "method",
          createdBy: { kind: "user", id: "admin" },
          createdAt: "2026-01-01T00:00:00Z",
        };
        const service = new GrantBasedAccessDecisionService(
          new PolicySnapshot(
            [
              { ...base, id: "allow", effect: "allow" },
              { ...base, id: "deny", effect: "deny", condition },
            ] as Grant[],
            [],
            evaluator,
          ),
        );
        const principal = {
          principal: { kind: "user" as const, id: "p" },
          collectives: [],
          groups: [],
          client: undefined,
          delegation: undefined,
          agent: undefined,
        };
        const resource = {
          kind: "model" as const,
          name: "m",
          fields: { name: "m", modelType: "t", tags: { env: "prod" } },
        };
        assertEquals(
          service.decide(principal, action as Action, resource)?.grantId,
          "deny",
        );
        assertEquals(
          service.explain(principal, action as Action, resource)[0].grantId,
          "deny",
        );
      },
    ),
  );
});

// type spellings fold for denies only
const arbSpelling = fc.stringOf(
  fc.constantFrom(..."abAB-@/.:".split("")),
  { minLength: 1, maxLength: 10 },
);
const arbTypePattern = fc.oneof(
  fc.constant("*"),
  arbSpelling,
  arbSpelling.map((p) => `${p}*`),
);
const arbModelType = arbSpelling.filter((t) => {
  try {
    return ModelType.create(t).normalized.length > 0;
  } catch {
    return false;
  }
}).map((t) => ModelType.create(t).normalized);

function typeGrant(effect: "allow" | "deny", pattern: string): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "adam" },
    effect,
    actions: ["run"],
    resource: { kind: "model", pattern },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
  };
}

Deno.test("decide: allow-only grants match model types only as written", () => {
  fc.assert(
    fc.property(
      fc.array(arbTypePattern, { minLength: 1, maxLength: 4 }),
      arbModelType,
      (patterns, modelType) => {
        const service = new GrantBasedAccessDecisionService(
          new PolicySnapshot(
            patterns.map((p) => typeGrant("allow", p)),
            [],
            createConditionEvaluator(),
          ),
        );
        const resource: AccessResource = {
          kind: "model",
          name: "instance",
          fields: { name: "instance", modelType, tags: {} },
        };
        const expected = patterns.some((pattern) =>
          resourceSelectorMatches({ kind: "model", pattern }, modelType) ||
          resourceSelectorMatches({ kind: "model", pattern }, "instance")
        );
        const decision = service.decide(PRINCIPAL, "run", resource);
        assertEquals(decision?.effect === "allow", expected);
      },
    ),
  );
});

Deno.test("decide: a deny that matched as written still denies", () => {
  fc.assert(
    fc.property(
      arbTypePattern,
      arbTypePattern,
      arbModelType,
      (denyPattern, allowPattern, modelType) => {
        fc.pre(resourceSelectorMatches(
          { kind: "model", pattern: denyPattern },
          modelType,
        ));
        const service = new GrantBasedAccessDecisionService(
          new PolicySnapshot(
            [typeGrant("deny", denyPattern), typeGrant("allow", allowPattern)],
            [],
            createConditionEvaluator(),
          ),
        );
        const decision = service.decide(PRINCIPAL, "run", {
          kind: "model",
          name: "instance",
          fields: { name: "instance", modelType, tags: {} },
        });
        assertEquals(decision?.effect, "deny");
      },
    ),
  );
});

const CONDITIONS_WITHOUT_NEW_FIELDS = [
  undefined,
  'name == "w"',
  'name != "w"',
  'tags.env == "prod"',
  '"env" in tags',
  'principal.sub == "alice"',
  "principal.groups.size() > 0",
  'tags.exists(client, client == "env")',
  'tags.exists(run, run == "env")',
  "collective == 'x'",
];

const arbUnrelatedGrant: fc.Arbitrary<Grant> = fc.record({
  id: fc.uuid(),
  subject: fc.constant({ kind: "user" as const, name: "alice" }),
  effect: fc.constantFrom("allow" as const, "deny" as const),
  actions: fc.subarray([...ACTIONS], { minLength: 1 }),
  resource: fc.constant({ kind: "workflow" as const, pattern: "*" }),
  condition: fc.constantFrom(...CONDITIONS_WITHOUT_NEW_FIELDS),
  state: fc.constant("active" as const),
  source: fc.constant("method" as const),
  createdBy: fc.constant({ kind: "user" as const, id: "admin" }),
  createdAt: fc.constant("2026-01-01T00:00:00Z"),
}) as fc.Arbitrary<Grant>;

Deno.test("GrantBasedAccessDecisionService: a grant not naming client or run decides the same with any client, run or pending field", () => {
  const principal: AccessPrincipal = {
    principal: { kind: "user", id: "alice" },
    collectives: [],
    groups: [],
    client: undefined,
    delegation: undefined,
    agent: undefined,
  };
  const base: AccessResource = {
    kind: "workflow",
    name: "w",
    fields: { name: "w", tags: { env: "prod" } },
  };
  fc.assert(fc.property(
    fc.array(arbUnrelatedGrant, { maxLength: 8 }),
    fc.constantFrom(...ACTIONS),
    fc.constantFrom(undefined, "direct:cli", "direct:token"),
    fc.constantFrom(
      undefined,
      { initiator: { kind: "user", id: "alice", sub: "alice" } },
    ),
    fc.boolean(),
    (grants, action, client, run, pending) => {
      const service = new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
      );
      const before = service.decide(principal, action, base);
      const after = service.decide({ ...principal, client }, action, {
        ...base,
        fields: { ...base.fields, ...(run ? { run } : {}) },
        ...(pending ? { pending: ["run"] } : {}),
      });
      assertEquals(after, before);
      assertEquals(
        service.explain({ ...principal, client }, action, {
          ...base,
          ...(pending ? { pending: ["run"] } : {}),
        }),
        service.explain(principal, action, base),
      );
    },
  ));
});

const integrationLookup = (
  standing: IntegrationStanding,
): IntegrationLookup => ({ standingOf: () => standing });

const arbCeiling = fc.array(
  fc.oneof(
    fc.record({
      actions: fc.array(
        fc.constantFrom(...CEILING_ACTIONS),
        { minLength: 1 },
      ),
      resource: fc.constantFrom(
        "workflow:*",
        "workflow:w",
        "workflow:w*",
        "workflow:x",
      ),
    }),
    fc.record({
      actions: fc.constant(["read"]),
      resource: fc.constantFrom("workspace:*", "workspace:w*", "workspace:x"),
    }),
  ),
  { maxLength: 4 },
).map((ceiling) => Ceiling.parse({ version: 1, ceiling }));

const arbPolicyGrants = fc.array(
  fc.record({
    effect: fc.constantFrom("allow" as const, "deny" as const),
    actions: fc.array(fc.constantFrom(...ACTIONS), { minLength: 1 }),
    pattern: fc.constantFrom("*", "w", "w*", "x"),
    kind: fc.constantFrom(
      "workflow" as const,
      "access" as const,
      "model" as const,
      "workspace" as const,
    ),
  }),
  { maxLength: 6 },
).map((rows) =>
  rows.map((row, i): Grant => ({
    id: `grant-${i}`,
    subject: { kind: "user", name: "alice" },
    effect: row.effect,
    actions: row.actions,
    resource: { kind: row.kind, pattern: row.pattern },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: new Date(0).toISOString(),
  }))
);

const PERSON = {
  principal: { kind: "user" as const, id: "alice" },
  collectives: [],
  groups: [],
  agent: undefined,
};

const delegationLookup = (
  consented: Ceiling,
  options: { kind?: "standing" | "ended"; integrationId?: string } = {},
): DelegationLookup => ({
  standingOf: () =>
    options.kind === "ended"
      ? { kind: "ended" }
      : { kind: "standing", ceiling: consented },
  recordOf: () =>
    ({ integrationId: options.integrationId ?? "app" }) as DelegationRecord,
});

Deno.test("effective access: across random policies rights are grants, then the live ceiling, then the consented one", () => {
  fc.assert(fc.property(
    arbPolicyGrants,
    arbCeiling,
    arbCeiling,
    fc.constantFrom(...ACTIONS),
    fc.constantFrom(
      "workflow" as const,
      "model" as const,
      "access" as const,
      "workspace" as const,
    ),
    fc.constantFrom("w", "wz", "x", "*"),
    (grants, ceiling, consented, action, kind, name) => {
      const service = new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
        {
          integrations: integrationLookup({ kind: "active", ceiling }),
          delegations: delegationLookup(consented),
        },
      );
      const resource: AccessResource = { kind, name, fields: { name } };
      const direct = service.decide(
        {
          ...PERSON,
          client: undefined,
          delegation: undefined,
        },
        action,
        resource,
      );
      const through = service.decide(
        { ...PERSON, client: "integration:app", delegation: "d" },
        action,
        resource,
      );
      if (through?.effect === "allow") {
        assertEquals(direct?.effect, "allow");
        assert(
          kind === "workflow" || (kind === "workspace" && action === "read"),
        );
        assert(ceiling.allows(action, resource));
        assert(consented.allows(action, resource));
      }
      if (
        ceiling.allows(action, resource) && consented.allows(action, resource)
      ) {
        assertEquals(through, direct);
      }
    },
  ));
});

Deno.test("effective access: an integration client with no delegation, an ended one or another integration's is refused whatever the grants say", () => {
  fc.assert(fc.property(
    arbPolicyGrants,
    arbCeiling,
    fc.constantFrom(...ACTIONS),
    fc.constantFrom(
      { delegation: undefined, kind: "standing" as const, of: "app" },
      { delegation: "d", kind: "ended" as const, of: "app" },
      { delegation: "d", kind: "standing" as const, of: "other" },
    ),
    (grants, ceiling, action, shape) => {
      const service = new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
        {
          integrations: integrationLookup({ kind: "active", ceiling }),
          delegations: delegationLookup(ceiling, {
            kind: shape.kind,
            integrationId: shape.of,
          }),
        },
      );
      const principal = {
        ...PERSON,
        client: "integration:app",
        delegation: shape.delegation,
        agent: undefined,
      };
      const resource: AccessResource = {
        kind: "workflow",
        name: "w",
        fields: { name: "w" },
      };
      assertEquals(service.decide(principal, action, resource)?.effect, "deny");
      assertEquals(
        service.decideAll(principal, action, "workflow")?.effect,
        "deny",
      );
      assertEquals(
        service.explain(principal, action, resource).map((d) => d.effect),
        ["deny"],
      );
      assertEquals(
        service.hasAnyGrantForKind(principal, action, "workflow"),
        false,
      );
    },
  ));
});

Deno.test("effective access: a delegation named without an integration client is refused", () => {
  const service = new GrantBasedAccessDecisionService(
    new PolicySnapshot([], [], createConditionEvaluator()),
    {},
  );
  const decision = service.decide(
    { ...PERSON, client: undefined, delegation: "d" },
    "read",
    { kind: "workflow", name: "w", fields: { name: "w" } },
  );
  assertEquals(decision?.effect, "deny");
});

Deno.test("effective access: an unknown, revoked or malformed integration is refused whatever the grants say", () => {
  fc.assert(fc.property(
    arbPolicyGrants,
    fc.constantFrom(...ACTIONS),
    fc.constantFrom<IntegrationStanding>(
      { kind: "unknown" },
      { kind: "revoked" },
    ),
    fc.constantFrom("integration:app", "integration:", "agent:cli"),
    (grants, action, standing, client) => {
      const service = new GrantBasedAccessDecisionService(
        new PolicySnapshot(grants, [], createConditionEvaluator()),
        { integrations: integrationLookup(standing) },
      );
      const principal = { ...PERSON, client, delegation: undefined };
      const resource: AccessResource = {
        kind: "workflow",
        name: "w",
        fields: { name: "w" },
      };
      assertEquals(service.decide(principal, action, resource)?.effect, "deny");
      assertEquals(
        service.decideAll(principal, action, "workflow")?.effect,
        "deny",
      );
      assertEquals(
        service.explain(principal, action, resource).map((d) => d.effect),
        ["deny"],
      );
      assertEquals(
        service.hasAnyGrantForKind(principal, action, "workflow"),
        false,
      );
    },
  ));
});

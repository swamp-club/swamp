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

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import type { Grant } from "../models/access/grant_model.ts";
import {
  type AccessPrincipal,
  type AccessResource,
  adminFallbackDecision,
  kindResource,
} from "./access_decision_service.ts";
import {
  AGENT_ALSO_HELD_GRANT_ID,
  AGENT_CEILING_GRANT_ID,
  AGENT_UNKNOWN_GRANT_ID,
  type AgentStanding,
} from "./agent_ceiling.ts";
import { Ceiling } from "./ceiling.ts";
import { controlPlaneRecordResource } from "./control_plane_records.ts";
import {
  GrantBasedAccessDecisionService,
  type GrantBasedAccessDecisionServiceOptions,
  INTEGRATION_CEILING_GRANT_ID,
  integrationRefusalReason,
} from "./grant_based_access_decision_service.ts";
import { createConditionEvaluator } from "./policy_snapshot_loader.ts";
import { PolicySnapshot } from "./policy_snapshot.ts";
import type { DelegationRecord } from "../models/access/delegation_model.ts";

function grant(
  effect: Grant["effect"],
  actions: Grant["actions"],
  kind: Grant["resource"]["kind"],
  pattern: string,
): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "alice" },
    effect,
    actions,
    resource: { kind, pattern },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: new Date(0).toISOString(),
  };
}

const ADMIN = grant("allow", ["admin"], "access", "*");

const ALICE: AccessPrincipal = {
  principal: { kind: "user", id: "alice" },
  collectives: [],
  groups: [],
  client: undefined,
  delegation: undefined,
  agent: undefined,
};

const AGENT: AccessPrincipal = { ...ALICE, agent: "helper" };

const DEPLOY: AccessResource = {
  kind: "workflow",
  name: "deploy",
  fields: { name: "deploy", tags: {} },
};
const BILLING: AccessResource = {
  kind: "workflow",
  name: "billing",
  fields: { name: "billing", tags: {} },
};
const ROOT: AccessResource = { kind: "access", name: "*", fields: {} };

function reading(...resources: string[]): Ceiling {
  return Ceiling.parse({
    version: 1,
    ceiling: resources.map((resource) => ({ actions: ["read"], resource })),
  });
}

function service(
  grants: Grant[],
  standing: AgentStanding | (() => AgentStanding),
  options: GrantBasedAccessDecisionServiceOptions = {},
): GrantBasedAccessDecisionService {
  return new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, [], createConditionEvaluator()),
    {
      ...options,
      agents: {
        standingOf: () =>
          typeof standing === "function" ? standing() : standing,
      },
    },
  );
}

const active = (ceiling: Ceiling): AgentStanding => ({
  kind: "active",
  ceiling,
});

Deno.test("decide: an agent reads what both its caller and its ceiling allow, and nothing else", () => {
  const s = service(
    [grant("allow", ["read", "run"], "workflow", "deploy")],
    active(reading("workflow:deploy", "workflow:billing")),
  );
  assertEquals(s.decide(AGENT, "read", DEPLOY)?.effect, "allow");
  assertEquals(s.decide(AGENT, "read", BILLING), null);
  const run = s.decide(AGENT, "run", DEPLOY);
  assertEquals([run?.effect, run?.grantId], ["deny", AGENT_CEILING_GRANT_ID]);
});

Deno.test("decide: a refusal by the agent's ceiling is a deny, so no handler falls back to admin", () => {
  const s = service([ADMIN], active(reading("workflow:deploy")));
  assertEquals(
    s.decide(AGENT, "read", BILLING)?.grantId,
    AGENT_CEILING_GRANT_ID,
  );
  assertEquals(adminFallbackDecision(s, AGENT), null);
});

Deno.test("decide: an admin's agent reads through the admin's fallback only what its ceiling names", () => {
  const s = service([ADMIN], active(reading("workflow:deploy")));
  const read = s.decide(AGENT, "read", DEPLOY);
  assertEquals([read?.effect, read?.grantId, read?.adminFallback], [
    "allow",
    ADMIN.id,
    true,
  ]);
  assertEquals(s.explain(AGENT, "read", DEPLOY), [read!]);
});

Deno.test("decide: the admin fallback never lets an agent do more than read, even if its ceiling names it", () => {
  const s = service(
    [ADMIN],
    active(Ceiling.parse({
      version: 1,
      ceiling: [{
        actions: ["approve", "read", "run", "signal"],
        resource: "workflow:*",
      }],
    })),
  );
  for (const action of ["run", "approve", "signal"] as const) {
    assertEquals(s.decide(AGENT, action, DEPLOY), null, action);
    assertEquals(s.explain(AGENT, action, DEPLOY), [], action);
    assertEquals(s.hasAnyGrantForKind(AGENT, action, "workflow"), false);
  }
  assertEquals(adminFallbackDecision(s, AGENT), null);
});

Deno.test("decide: an admin's own deny still refuses their agent", () => {
  const deny = grant("deny", ["read"], "workflow", "deploy");
  const s = service([ADMIN, deny], active(reading("workflow:*")));
  assertEquals(s.decide(AGENT, "read", DEPLOY)?.grantId, deny.id);
  assertEquals(s.decideAll(AGENT, "read", "workflow")?.grantId, deny.id);
});

Deno.test("decide: an admin's agent never reaches a control-plane record or the access kind", () => {
  const s = service(
    [ADMIN],
    active(reading("workflow:*", "model:*", "data:*", "workspace:*")),
  );
  const record = controlPlaneRecordResource("swamp/grant", { name: "g" });
  for (const action of ["read", "admin"] as const) {
    for (const resource of [record, ROOT, kindResource("access")]) {
      assertEquals(
        s.decide(AGENT, action, resource)?.effect,
        "deny",
        `${action} ${resource.name}`,
      );
    }
  }
  assertEquals(s.hasAnyGrantForKind(AGENT, "read", "access"), false);
  assertEquals(s.hasAnyGrantForKind(AGENT, "read", "vault"), false);
});

Deno.test("decide: an integration's ceiling refuses before the agent's", () => {
  const s = service([ADMIN], active(reading("workflow:billing")), {
    integrations: {
      standingOf: () => active(reading("workflow:deploy")) as never,
    },
    delegations: {
      standingOf: () => ({
        kind: "standing",
        ceiling: reading("workflow:*"),
      }),
      recordOf: () => ({ integrationId: "app" }) as DelegationRecord,
    },
  });
  const viaApp = { ...AGENT, client: "integration:app", delegation: "d" };
  // both ceilings refuse a run, so the integration's is the one named
  assertEquals(
    s.decide(viaApp, "run", BILLING)?.grantId,
    INTEGRATION_CEILING_GRANT_ID,
  );
  assertEquals(
    s.decide(viaApp, "read", BILLING)?.grantId,
    INTEGRATION_CEILING_GRANT_ID,
  );
  assertEquals(
    s.decide(viaApp, "read", DEPLOY)?.grantId,
    AGENT_CEILING_GRANT_ID,
  );
});

Deno.test("decide: an integration's caller gives an agent no admin fallback", () => {
  const s = service([ADMIN], active(reading("workflow:*")), {
    integrations: {
      standingOf: () => active(reading("workflow:*")) as never,
    },
    delegations: {
      standingOf: () => ({ kind: "standing", ceiling: reading("workflow:*") }),
      recordOf: () => ({ integrationId: "app" }) as DelegationRecord,
    },
  });
  const viaApp = { ...AGENT, client: "integration:app", delegation: "d" };
  assertEquals(s.decide(viaApp, "read", DEPLOY), null);
  assertEquals(s.hasAnyGrantForKind(viaApp, "read", "workflow"), false);
});

Deno.test("decide: an agent nothing defines is refused everything", () => {
  const grants = [ADMIN, grant("allow", ["read"], "workflow", "*")];
  const unwired = new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, [], createConditionEvaluator()),
  );
  for (const s of [unwired, service(grants, { kind: "unknown" })]) {
    assertEquals(
      s.decide(AGENT, "read", DEPLOY)?.grantId,
      AGENT_UNKNOWN_GRANT_ID,
    );
    assertEquals(s.explain(AGENT, "read", DEPLOY)[0].effect, "deny");
    assertEquals(s.decideAll(AGENT, "read", "workflow")?.effect, "deny");
    assertEquals(s.hasAnyGrantForKind(AGENT, "read", "workflow"), false);
    assertEquals(s.grantUsableThroughClient(AGENT, ADMIN, "admin"), false);
  }
});

Deno.test("decide: a narrowed ceiling applies to the next decision", () => {
  let ceiling = reading("workflow:*");
  const s = service([ADMIN], () => active(ceiling));
  assertEquals(s.decide(AGENT, "read", DEPLOY)?.effect, "allow");
  const before = s.readAccessFingerprint(AGENT, []);
  ceiling = reading("workflow:billing");
  assertEquals(s.decide(AGENT, "read", DEPLOY)?.effect, "deny");
  assertNotEquals(s.readAccessFingerprint(AGENT, []), before);
});

Deno.test("hasAnyGrantForKind: an admin's agent may list only the kinds its ceiling reads", () => {
  const s = service([ADMIN], active(reading("workflow:deploy")));
  assert(s.hasAnyGrantForKind(AGENT, "read", "workflow"));
  assertEquals(s.hasAnyGrantForKind(AGENT, "read", "data"), false);
});

Deno.test("readAccessFingerprint: an agent's differs from its caller's", () => {
  const s = service([ADMIN], active(reading("workflow:deploy")));
  assertNotEquals(
    s.readAccessFingerprint(AGENT, []),
    s.readAccessFingerprint(ALICE, []),
  );
});

Deno.test("grantUsableThroughClient: shows an agent's caller only grants the ceiling overlaps", () => {
  const read = grant("allow", ["read"], "workflow", "*");
  const s = service([ADMIN, read], active(reading("workflow:deploy")));
  assert(s.grantUsableThroughClient(AGENT, read, "read"));
  assertEquals(s.grantUsableThroughClient(AGENT, ADMIN, "admin"), false);
});

const BOB: AccessPrincipal = {
  ...ALICE,
  principal: { kind: "user", id: "bob" },
};
const forBob = (grant: Grant): Grant => ({
  ...grant,
  subject: { kind: "user", name: "bob" },
});

Deno.test("agent held to a second person: a refusal through them has its own reason", () => {
  const decisions = service(
    [grant("allow", ["read"], "workflow", "*")],
    { kind: "active", ceiling: reading("workflow:*"), alsoHeldTo: BOB },
  );
  const refused = decisions.decide(AGENT, "read", DEPLOY);
  assertEquals(refused?.effect, "deny");
  assertEquals(refused?.grantId, AGENT_ALSO_HELD_GRANT_ID);
  assertEquals(
    integrationRefusalReason(AGENT_ALSO_HELD_GRANT_ID),
    "whoever resumed the run may not do this",
  );
});

Deno.test("agent held to a second person: an allow depends on every field that either person's depends on", () => {
  const onRun = (field: string): Grant => ({
    ...grant("allow", ["read"], "workflow", "*"),
    condition: `run.${field} == "x"`,
  });
  const pending = { ...DEPLOY, pending: ["run", "other"] };
  const dependsOn = (...grants: Grant[]) => {
    const s = service(grants, {
      kind: "active",
      ceiling: reading("workflow:*"),
      alsoHeldTo: BOB,
    });
    const decided = s.decide(AGENT, "read", pending)?.dependsOn;
    assertEquals(s.explain(AGENT, "read", pending)[0].dependsOn, decided);
    return decided;
  };
  const always = grant("allow", ["read"], "workflow", "*");
  assertEquals(dependsOn(always, forBob(always)), undefined);
  assertEquals(dependsOn(always, forBob(onRun("id"))), ["run", "other"]);
  assertEquals(dependsOn(onRun("id"), forBob(always)), ["run", "other"]);
  assertEquals(dependsOn(onRun("id"), forBob(onRun("id"))), ["run", "other"]);
});

Deno.test("agent held to a second person: the read fingerprint changes with what they may read", () => {
  const alices = grant("allow", ["read"], "workflow", "*");
  const fingerprint = (...bobs: Grant[]) =>
    service([alices, ...bobs.map(forBob)], {
      kind: "active",
      ceiling: reading("workflow:*"),
      alsoHeldTo: BOB,
    }).readAccessFingerprint(AGENT, []);
  const one = grant("allow", ["read"], "workflow", "deploy");
  assertEquals(fingerprint(one), fingerprint(one));
  assertNotEquals(fingerprint(one), fingerprint());
  assertNotEquals(
    fingerprint(one),
    fingerprint(grant("allow", ["read"], "workflow", "billing")),
  );
});

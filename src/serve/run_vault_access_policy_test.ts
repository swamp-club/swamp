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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import type { AccessPrincipal } from "../domain/access/access_decision_service.ts";
import { GrantBasedAccessDecisionService } from "../domain/access/grant_based_access_decision_service.ts";
import { PolicySnapshot } from "../domain/access/policy_snapshot.ts";
import { createConditionEvaluator } from "../domain/access/policy_snapshot_loader.ts";
import { SCHEDULER_PRINCIPAL } from "../domain/access/service_principal.ts";
import type { Grant } from "../domain/models/access/grant_model.ts";
import type { Group } from "../domain/models/access/group_model.ts";
import type { ServerToken } from "../domain/models/access/server_token_model.ts";
import type { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import type { AuditEvent } from "../domain/serve_audit/audit_event.ts";
import {
  RunVaultAccess,
  type RunVaultMethod,
  runWithVaultAccess,
  VaultAccessDeniedError,
} from "../domain/vaults/run_vault_access.ts";
import {
  createRunVaultScope,
  decideRunVaultAccess,
  resumeRunVaultScope,
  type RunPrincipalInputs,
  type RunVaultPolicyDeps,
  runVaultScopeContext,
  ServeRunVaultPolicy,
  serviceRunVaultScope,
} from "./run_vault_access_policy.ts";
import { captureRunPrincipal } from "./run_vault_access_policy.ts";
import type { TokenAdmissionChecker } from "./token_admission.ts";
import {
  type ConnectionContext,
  setConnectionAgent,
} from "./handlers/shared.ts";

function grant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: crypto.randomUUID(),
    subject: { kind: "user", name: "bot" },
    effect: "allow",
    actions: ["read"],
    resource: { kind: "vault", pattern: "roomcontrol" },
    state: "active",
    source: "method",
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function group(name: string, members: string[]): Group {
  return {
    name,
    members: members.map((id) => ({ kind: "user" as const, id })),
    createdBy: { kind: "user", id: "admin" },
    createdAt: "2026-01-01T00:00:00Z",
  };
}

function service(
  grants: Grant[],
  groups: Group[] = [],
): GrantBasedAccessDecisionService {
  return new GrantBasedAccessDecisionService(
    new PolicySnapshot(grants, groups, createConditionEvaluator()),
  );
}

function user(id = "bot", groups: string[] = []): AccessPrincipal {
  return {
    principal: { kind: "user", id },
    collectives: [],
    groups,
    client: undefined,
    delegation: undefined,
    agent: undefined,
  };
}

const accessAdmin = (id: string) =>
  grant({
    subject: { kind: "user", name: id },
    actions: ["admin"],
    resource: { kind: "access", pattern: "*" },
  });

Deno.test("decideRunVaultAccess: with no vault grant every non-reserved vault is allowed", () => {
  const svc = service([
    grant({ resource: { kind: "data", pattern: "vault" } }),
    grant({ effect: "deny", resource: { kind: "data", pattern: "erp" } }),
  ]);
  for (const action of ["read", "write"] as const) {
    const decision = decideRunVaultAccess(
      svc,
      user(),
      "erp",
      action,
      action === "read" ? "get" : "put",
    );
    assertEquals(decision.allowed, true);
    assertEquals(decision.rule, "no-vault-grants");
    assertEquals(decision.restricted, false);
  }
});

Deno.test("decideRunVaultAccess: a reserved vault is refused unless the principal is an access admin", () => {
  const svc = service([accessAdmin("root")]);
  const refused = decideRunVaultAccess(
    svc,
    user(),
    "_token-secrets",
    "read",
    "get",
  );
  assertEquals(refused.allowed, false);
  assertEquals(refused.rule, "reserved");
  assertStringIncludes(refused.reason, "usable by a serve run only");
  assertEquals(
    decideRunVaultAccess(svc, user("root"), "_token-secrets", "read", "get")
      .allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: a vault allow on a reserved vault does not admit a non-admin", () => {
  const svc = service([
    grant({ resource: { kind: "vault", pattern: "*" } }),
  ]);
  const decision = decideRunVaultAccess(
    svc,
    user(),
    "_token-secrets",
    "read",
    "get",
  );
  assertEquals(decision.allowed, false);
  assertEquals(decision.rule, "reserved");
});

Deno.test("decideRunVaultAccess: a deny-only principal loses just the denied vault", () => {
  const deny = grant({
    effect: "deny",
    resource: { kind: "vault", pattern: "erp" },
  });
  const svc = service([deny]);
  const refused = decideRunVaultAccess(svc, user(), "erp", "read", "get");
  assertEquals(refused.allowed, false);
  assertEquals(refused.rule, "vault-deny");
  assertEquals(refused.grantId, deny.id);
  assertEquals(
    refused.reason,
    `denied by grant ${deny.id}; remove or narrow grant ${deny.id} to allow it`,
  );
  const other = decideRunVaultAccess(svc, user(), "roomcontrol", "read", "get");
  assertEquals(other.allowed, true);
  assertEquals(other.rule, "unscoped");
  assertEquals(
    decideRunVaultAccess(svc, user(), "erp", "write", "put").allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: any vault allow scopes the principal for every action", () => {
  const allow = grant();
  const svc = service([allow]);
  const allowed = decideRunVaultAccess(
    svc,
    user(),
    "roomcontrol",
    "read",
    "get",
  );
  assertEquals(allowed.allowed, true);
  assertEquals(allowed.rule, "vault-allow");
  assertEquals(allowed.restricted, true);
  assertEquals(allowed.grantId, allow.id);
  const other = decideRunVaultAccess(svc, user(), "erp", "read", "get");
  assertEquals(other.allowed, false);
  assertEquals(other.rule, "vault-scoped");
  assertStringIncludes(other.reason, "vault:erp");
  assertStringIncludes(
    other.reason,
    "add a vault:erp allow grant for read to this principal",
  );
  assertEquals(
    decideRunVaultAccess(svc, user(), "roomcontrol", "write", "put").allowed,
    false,
  );
  assertEquals(
    decideRunVaultAccess(svc, user("alice"), "erp", "read", "get").allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: a vault allow scopes through a local group and an IdP group", () => {
  const svc = service(
    [
      grant({ subject: { kind: "group", name: "bots" } }),
      grant({ subject: { kind: "idp-group", name: "ci" } }),
    ],
    [group("bots", ["bot"])],
  );
  assertEquals(
    decideRunVaultAccess(svc, user(), "erp", "read", "get").allowed,
    false,
  );
  assertEquals(
    decideRunVaultAccess(svc, user("carol", ["ci"]), "erp", "read", "get")
      .allowed,
    false,
  );
  assertEquals(
    decideRunVaultAccess(
      svc,
      user("carol", ["ci"]),
      "roomcontrol",
      "read",
      "get",
    )
      .allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: an access admin is never vault-scoped but is refused by a vault deny", () => {
  const svc = service([
    accessAdmin("root"),
    grant({
      subject: { kind: "user", name: "root" },
      resource: { kind: "vault", pattern: "roomcontrol" },
    }),
    grant({
      subject: { kind: "user", name: "root" },
      effect: "deny",
      resource: { kind: "vault", pattern: "erp" },
    }),
  ]);
  const other = decideRunVaultAccess(
    svc,
    user("root"),
    "billing",
    "read",
    "get",
  );
  assertEquals(other.allowed, true);
  assertEquals(other.rule, "access-admin");
  const denied = decideRunVaultAccess(svc, user("root"), "erp", "read", "get");
  assertEquals(denied.allowed, false);
  assertEquals(denied.rule, "vault-deny");
});

Deno.test("decideRunVaultAccess: unavailable memberships fail closed only once vault grants exist", () => {
  assertEquals(
    decideRunVaultAccess(service([]), null, "erp", "read", "get").allowed,
    true,
  );
  const decision = decideRunVaultAccess(
    service([grant({ subject: { kind: "user", name: "other" } })]),
    null,
    "erp",
    "read",
    "get",
  );
  assertEquals(decision.allowed, false);
  assertEquals(decision.rule, "membership-unavailable");
});

Deno.test("decideRunVaultAccess: with keyUnknown a refusal that depends on a key condition is undetermined", () => {
  const keyAllow = grant({
    actions: ["read", "write"],
    resource: { kind: "vault", pattern: "outputs" },
    condition: 'key.startsWith("app-")',
  });
  const svc = service([keyAllow]);
  assertEquals(
    decideRunVaultAccess(svc, user(), "outputs", "write", "put").rule,
    "vault-scoped",
  );
  const undetermined = decideRunVaultAccess(
    svc,
    user(),
    "outputs",
    "write",
    "put",
    undefined,
    { keyUnknown: true },
  );
  assertEquals(undetermined.allowed, false);
  assertEquals(undetermined.undetermined, true);
  assertEquals(undetermined.rule, "key-undetermined");
  assertEquals(
    decideRunVaultAccess(svc, user(), "outputs", "write", "put", "app-token")
      .allowed,
    true,
  );
  assertEquals(
    decideRunVaultAccess(svc, user(), "outputs", "write", "put", "other")
      .allowed,
    false,
  );
  assertEquals(
    decideRunVaultAccess(svc, user(), "erp", "write", "put", undefined, {
      keyUnknown: true,
    }).rule,
    "vault-scoped",
  );
});

Deno.test("decideRunVaultAccess: with keyUnknown a key-conditioned allow for another action does not defer a refusal", () => {
  const svc = service([
    grant({
      actions: ["read"],
      resource: { kind: "vault", pattern: "outputs" },
      condition: 'key.startsWith("app-")',
    }),
  ]);
  const decision = decideRunVaultAccess(
    svc,
    user(),
    "outputs",
    "write",
    "put",
    undefined,
    { keyUnknown: true },
  );
  assertEquals(decision.rule, "vault-scoped");
  assertEquals(decision.undetermined, undefined);
  assertEquals(
    decideRunVaultAccess(svc, user(), "outputs", "read", "get", undefined, {
      keyUnknown: true,
    }).rule,
    "key-undetermined",
  );
});

Deno.test("decideRunVaultAccess: a key-conditioned deny through an IdP group is undetermined only without the key", () => {
  const svc = service([
    grant({
      actions: ["read", "write"],
      resource: { kind: "vault", pattern: "*" },
    }),
    grant({
      subject: { kind: "idp-group", name: "ci" },
      effect: "deny",
      actions: ["write"],
      resource: { kind: "vault", pattern: "out*" },
      condition: 'key == ""',
    }),
  ]);
  const ci = user("bot", ["ci"]);
  assertEquals(
    decideRunVaultAccess(svc, ci, "outputs", "write", "put").rule,
    "vault-deny",
  );
  assertEquals(
    decideRunVaultAccess(svc, ci, "outputs", "write", "put", undefined, {
      keyUnknown: true,
    }).undetermined,
    true,
  );
  assertEquals(
    decideRunVaultAccess(svc, user(), "outputs", "write", "put").allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: a key-conditioned deny through a collective is undetermined only without the key", () => {
  const svc = service([
    grant({
      actions: ["read", "write"],
      resource: { kind: "vault", pattern: "*" },
    }),
    grant({
      subject: { kind: "collective", name: "acme" },
      effect: "deny",
      actions: ["write"],
      resource: { kind: "vault", pattern: "out*" },
      condition: 'key == ""',
    }),
  ]);
  const member: AccessPrincipal = { ...user(), collectives: ["acme"] };
  assertEquals(
    decideRunVaultAccess(svc, member, "outputs", "write", "put").rule,
    "vault-deny",
  );
  assertEquals(
    decideRunVaultAccess(svc, member, "outputs", "write", "put", undefined, {
      keyUnknown: true,
    }).undetermined,
    true,
  );
  assertEquals(
    decideRunVaultAccess(svc, user(), "outputs", "write", "put").allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: a key-conditioned deny through a remembered collective is undetermined only without the key", () => {
  const svc = new GrantBasedAccessDecisionService(
    new PolicySnapshot(
      [
        grant({
          actions: ["read", "write"],
          resource: { kind: "vault", pattern: "*" },
        }),
        grant({
          subject: { kind: "collective", name: "acme" },
          effect: "deny",
          actions: ["write"],
          resource: { kind: "vault", pattern: "out*" },
          condition: 'key == ""',
        }),
      ],
      [],
      createConditionEvaluator(),
    ),
    {
      rememberedMemberships: (p) =>
        p.principal.id === "member"
          ? { collectives: ["acme"], groups: [] }
          : undefined,
    },
  );
  const member = user("member");
  assertEquals(
    decideRunVaultAccess(svc, member, "outputs", "write", "put").rule,
    "vault-deny",
  );
  assertEquals(
    decideRunVaultAccess(svc, member, "outputs", "write", "put", undefined, {
      keyUnknown: true,
    }).undetermined,
    true,
  );
  assertEquals(
    decideRunVaultAccess(svc, user("other"), "outputs", "write", "put")
      .allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: with keyUnknown a deny that holds for every key still refuses", () => {
  const deny = grant({
    effect: "deny",
    actions: ["write"],
    resource: { kind: "vault", pattern: "outputs" },
  });
  const svc = service([
    grant({
      actions: ["read", "write"],
      resource: { kind: "vault", pattern: "outputs" },
      condition: 'key.startsWith("app-")',
    }),
    deny,
  ]);
  const decision = decideRunVaultAccess(
    svc,
    user(),
    "outputs",
    "write",
    "put",
    undefined,
    { keyUnknown: true },
  );
  assertEquals(decision.rule, "vault-deny");
  assertEquals(decision.grantId, deny.id);
  assertEquals(decision.undetermined, undefined);
});

Deno.test("decideRunVaultAccess: with keyUnknown and no key condition the decision is unchanged", () => {
  const svc = service([
    grant({ resource: { kind: "vault", pattern: "roomcontrol" } }),
    grant({
      subject: { kind: "user", name: "other" },
      actions: ["write"],
      resource: { kind: "vault", pattern: "erp" },
      condition: 'key == "x"',
    }),
  ]);
  const options = { keyUnknown: true };
  const refused = decideRunVaultAccess(
    svc,
    user(),
    "erp",
    "write",
    "put",
    undefined,
    options,
  );
  assertEquals(refused.rule, "vault-scoped");
  assertEquals(refused.undetermined, undefined);
  assertEquals(
    decideRunVaultAccess(
      svc,
      user(),
      "roomcontrol",
      "read",
      "get",
      undefined,
      options,
    )
      .allowed,
    true,
  );
  assertEquals(
    decideRunVaultAccess(
      svc,
      user(),
      "_token-secrets",
      "read",
      "get",
      undefined,
      options,
    )
      .rule,
    "reserved",
  );
});

function tokenRecord(overrides: Partial<ServerToken> = {}): ServerToken {
  return {
    name: "ci",
    state: "active",
    principalId: "user:bot",
    principalEmail: "bot@example.com",
    collectives: [],
    groups: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    vaultName: "_token-secrets",
    secretKey: "server-token-ci",
    ...overrides,
  };
}

const binding = {
  name: "ci",
  createdAt: "2026-01-01T00:00:00.000Z",
  principalId: "user:bot",
};

Deno.test("ServeRunVaultPolicy: a token session re-reads its record at most once per TTL", async () => {
  let reads = 0;
  let now = 1_000;
  const deps: RunVaultPolicyDeps = {
    authMode: "token",
    policySnapshotLoader: {
      decisionService: service([
        grant({ subject: { kind: "idp-group", name: "ci" } }),
      ]),
    },
    readTokenRecord: () => {
      reads++;
      return Promise.resolve(tokenRecord({ groups: ["ci"] }));
    },
    now: () => now,
    tokenTtlMs: 10_000,
  };
  const policy = new ServeRunVaultPolicy(deps, {
    source: "token",
    principal: { kind: "user", id: "bot" },
    tokenBinding: binding,
    idpGroups: [],
    collectives: [],
  });
  assertEquals((await policy.decide("erp", "read", "get")).allowed, false);
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
  assertEquals(reads, 1);
  now += 10_000;
  await policy.decide("roomcontrol", "read", "get");
  assertEquals(reads, 2);
});

Deno.test("ServeRunVaultPolicy: only a server-token session's binding is recorded on the run", () => {
  const deps: RunVaultPolicyDeps = {
    authMode: "token",
    policySnapshotLoader: { decisionService: service([grant({})]) },
  };
  const token = new ServeRunVaultPolicy(deps, {
    source: "token",
    principal: { kind: "user", id: "bot" },
    tokenBinding: binding,
    idpGroups: [],
    collectives: [],
  });
  assertEquals(token.triggeringPrincipal?.tokenBinding, binding);
  // An OAuth session's login token is short-lived and never re-checked, so a
  // resume of its run must not re-check it either.
  const oauth = new ServeRunVaultPolicy(deps, {
    source: "session",
    principal: { kind: "user", id: "alice" },
    tokenBinding: binding,
    idpGroups: ["ops"],
    collectives: [],
  });
  assertEquals(oauth.triggeringPrincipal?.tokenBinding, undefined);
  assertEquals(oauth.triggeringPrincipal?.membership.idpGroups, ["ops"]);
});

Deno.test("ServeRunVaultPolicy: a revoked token fails closed once vault grants exist", async () => {
  const policyFor = (grants: Grant[]) =>
    new ServeRunVaultPolicy({
      authMode: "token",
      policySnapshotLoader: { decisionService: service(grants) },
      readTokenRecord: () => Promise.resolve(tokenRecord({ state: "revoked" })),
    }, {
      source: "token",
      principal: { kind: "user", id: "bot" },
      tokenBinding: binding,
      idpGroups: [],
      collectives: [],
    });
  assertEquals(
    (await policyFor([]).decide("erp", "read", "get")).allowed,
    true,
  );
  assertEquals(
    (await policyFor([grant({ subject: { kind: "user", name: "x" } })])
      .decide("erp", "read", "get")).allowed,
    false,
  );
});

Deno.test("ServeRunVaultPolicy: an approval reads a secret whatever the runner's grants, but no reserved vault, and none once their token is revoked", async () => {
  const limited = [grant({ resource: { kind: "vault", pattern: "erp" } })];
  const read = (
    grants: Grant[],
    state: ServerToken["state"],
    vault = "agents",
  ) =>
    RunVaultAccess.create({
      policy: new ServeRunVaultPolicy({
        authMode: "token",
        policySnapshotLoader: { decisionService: service(grants) },
        readTokenRecord: () => Promise.resolve(tokenRecord({ state })),
      }, {
        source: "token",
        principal: { kind: "user", id: "bot" },
        tokenBinding: binding,
        idpGroups: [],
        collectives: [],
      }),
    }).forDefinition("helper").check(vault, "read", "get", "key");
  await read(limited, "active");
  const reserved = await assertRejects(
    () => read(limited, "active", "_token-secrets"),
    VaultAccessDeniedError,
  );
  assertStringIncludes(reserved.message, "is a reserved vault");
  for (const grants of [limited, []]) {
    const error = await assertRejects(
      () => read(grants, "revoked"),
      VaultAccessDeniedError,
    );
    assertStringIncludes(error.message, "its server token is no longer valid");
  }
});

Deno.test("ServeRunVaultPolicy: decides against the current snapshot on every operation", async () => {
  const loader = { decisionService: service([]) };
  const policy = new ServeRunVaultPolicy({
    authMode: "token",
    policySnapshotLoader: loader,
  }, {
    source: "session",
    principal: { kind: "user", id: "bot" },
    idpGroups: [],
    collectives: [],
  });
  assertEquals((await policy.decide("erp", "read", "get")).allowed, true);
  loader.decisionService = service([
    grant({ effect: "deny", resource: { kind: "vault", pattern: "erp" } }),
  ]);
  assertEquals((await policy.decide("erp", "read", "get")).allowed, false);
});

Deno.test("ServeRunVaultPolicy: records the triggering principal and its memberships", () => {
  const policy = new ServeRunVaultPolicy({
    authMode: "token",
    policySnapshotLoader: {
      decisionService: service([], [{
        name: "ops",
        members: [{ kind: "service", id: "scheduler" }],
        createdBy: { kind: "user", id: "admin" },
        createdAt: "2026-01-01T00:00:00Z",
      }]),
    },
  }, {
    source: "service",
    principal: SCHEDULER_PRINCIPAL,
    idpGroups: [],
    collectives: [],
  });
  assertEquals(policy.principal, "service:scheduler");
  assertEquals(policy.triggeringPrincipal, {
    kind: "service",
    id: "scheduler",
    membership: { localGroups: ["ops"], idpGroups: [], collectives: [] },
  });
});

Deno.test("serviceRunVaultScope: a trigger principal is scoped by its local groups", async () => {
  const scope = serviceRunVaultScope({
    authMode: "token",
    policySnapshotLoader: {
      decisionService: service(
        [grant({ subject: { kind: "group", name: "triggers" } })],
        [{
          name: "triggers",
          members: [{ kind: "service", id: "scheduler" }],
          createdBy: { kind: "user", id: "admin" },
          createdAt: "2026-01-01T00:00:00Z",
        }],
      ),
    },
  }, SCHEDULER_PRINCIPAL);
  assert(scope);
  assertEquals(
    (await scope.access.decide("erp", "read", "get")).allowed,
    false,
  );
  assertEquals(
    (await scope.access.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
});

Deno.test("createRunVaultScope: no scope when authorization is off or no policy is loaded", () => {
  const inputs = {
    source: "session" as const,
    principal: { kind: "user" as const, id: "bot" },
    idpGroups: [],
    collectives: [],
  };
  assertEquals(
    createRunVaultScope({
      authMode: "none",
      policySnapshotLoader: { decisionService: service([grant()]) },
    }, inputs),
    undefined,
  );
  assertEquals(createRunVaultScope({ authMode: "token" }, inputs), undefined);
});

function recorder(): { events: AuditEvent[]; emitter: AuditEmitter } {
  const events: AuditEvent[] = [];
  return {
    events,
    emitter: {
      emit: (event: AuditEvent) => events.push(event),
    } as unknown as AuditEmitter,
  };
}

Deno.test("createRunVaultScope: a refusal is audited once in the secrets category with its run id", async () => {
  const { events, emitter } = recorder();
  const allow = grant();
  const scope = createRunVaultScope({
    authMode: "token",
    policySnapshotLoader: { decisionService: service([allow]) },
    auditEmitter: emitter,
    instanceId: "i-1",
  }, {
    source: "session",
    principal: { kind: "user", id: "bot" },
    idpGroups: ["eng"],
    collectives: [],
  });
  assert(scope);
  scope.runId = "run-1";
  for (let i = 0; i < 2; i++) {
    await assertRejects(
      () =>
        runWithVaultAccess(
          scope.access,
          () => scope.access.check("erp", "read", "get", "k"),
        ),
      VaultAccessDeniedError,
    );
  }
  assertEquals(events.length, 1);
  const [event] = events;
  assertEquals(event.category, "secrets");
  assertEquals(event.outcome, "denied");
  assertEquals(event.resourceKind, "vault");
  assertEquals(event.resourceName, "erp");
  assertEquals(event.principalId, "bot");
  assertEquals(event.decision?.resourceKind, "vault");
  assertEquals(event.decision?.effect, "deny");
  assertEquals(event.decision?.principalGroups, ["eng"]);
  assertStringIncludes(event.detail ?? "", "run=run-1");
});

Deno.test("createRunVaultScope: a refusal names a user whose name is known", async () => {
  const { events, emitter } = recorder();
  const scope = createRunVaultScope({
    authMode: "token",
    policySnapshotLoader: { decisionService: service([grant()]) },
    auditEmitter: emitter,
    resolvedUserNames: { bot: "bob" },
  }, {
    source: "session",
    principal: { kind: "user", id: "bot" },
    idpGroups: [],
    collectives: [],
  });
  assert(scope);
  await assertRejects(
    () =>
      runWithVaultAccess(
        scope.access,
        () => scope.access.check("erp", "read", "get", "k"),
      ),
    VaultAccessDeniedError,
  );
  const [event] = events;
  assertEquals(event.principalId, "bot");
  assertEquals(event.initiatedBy, "user:bob");
  assertEquals(event.principalUsername, "bob");
});

Deno.test("resumeRunVaultScope: a resume is held to the recorded principal and memberships", async () => {
  const scope = resumeRunVaultScope({
    authMode: "token",
    policySnapshotLoader: {
      decisionService: service([
        grant({ subject: { kind: "idp-group", name: "ci" } }),
      ]),
    },
  }, {
    id: "run-1",
    initiatedBy: "user:bot",
    triggeringPrincipal: {
      kind: "user",
      id: "bot",
      membership: { localGroups: [], idpGroups: ["ci"], collectives: [] },
    },
  });
  assert(scope);
  assertEquals(scope.runId, "run-1");
  assertEquals(scope.access.triggeringPrincipal?.id, "bot");
  assertEquals(
    (await scope.access.decide("erp", "read", "get")).allowed,
    false,
  );
  assertEquals(
    (await scope.access.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
});

Deno.test("resumeRunVaultScope: a run with no recorded principal fails closed once vault grants exist", async () => {
  const run = { id: "run-1", initiatedBy: "user:bot" };
  const without = resumeRunVaultScope({
    authMode: "token",
    policySnapshotLoader: { decisionService: service([]) },
  }, run);
  assert(without);
  assertEquals(
    (await without.access.decide("erp", "read", "get")).allowed,
    true,
  );
  assertEquals(without.access.triggeringPrincipal, undefined);
  const withGrants = resumeRunVaultScope({
    authMode: "token",
    policySnapshotLoader: {
      decisionService: service([
        grant({ subject: { kind: "user", name: "someone-else" } }),
      ]),
    },
  }, run);
  assert(withGrants);
  const decision = await withGrants.access.decide("erp", "read", "get");
  assertEquals(decision.allowed, false);
});

const ALICE_RUN = {
  id: "run-1",
  initiatedBy: "user:alice",
  triggeringPrincipal: {
    kind: "user" as const,
    id: "alice",
    membership: { localGroups: [], idpGroups: [], collectives: [] },
  },
};

function sessionOf(id: string): RunPrincipalInputs {
  return {
    source: "session",
    principal: { kind: "user", id },
    idpGroups: [],
    collectives: [],
  };
}

function crossUserGrants(): Grant[] {
  return [
    grant({
      subject: { kind: "user", name: "alice" },
      resource: { kind: "vault", pattern: "erp" },
    }),
    grant({
      subject: { kind: "user", name: "bob" },
      effect: "deny",
      resource: { kind: "vault", pattern: "erp" },
    }),
    grant({
      subject: { kind: "user", name: "bob" },
      resource: { kind: "vault", pattern: "billing" },
    }),
    accessAdmin("root"),
  ];
}

Deno.test("resumeRunVaultScope: a resumer refused a vault refuses it to the resumed run", async () => {
  const ctx = {
    authMode: "token" as const,
    policySnapshotLoader: { decisionService: service(crossUserGrants()) },
  };
  const alone = resumeRunVaultScope(ctx, ALICE_RUN);
  assert(alone);
  assertEquals((await alone.access.decide("erp", "read", "get")).allowed, true);
  const byBob = resumeRunVaultScope(ctx, ALICE_RUN, sessionOf("bob"));
  assert(byBob);
  assertEquals(
    (await byBob.access.decide("erp", "read", "get")).allowed,
    false,
  );
});

Deno.test("resumeRunVaultScope: a resumer allowed a vault the run is not allowed does not lift the run's limit", async () => {
  const scope = resumeRunVaultScope(
    {
      authMode: "token",
      policySnapshotLoader: { decisionService: service(crossUserGrants()) },
    },
    ALICE_RUN,
    sessionOf("bob"),
  );
  assert(scope);
  assertEquals(
    (await scope.access.decide("billing", "read", "get")).allowed,
    false,
  );
});

Deno.test("resumeRunVaultScope: an access admin resuming keeps exactly the run's scope", async () => {
  const scope = resumeRunVaultScope(
    {
      authMode: "token",
      policySnapshotLoader: { decisionService: service(crossUserGrants()) },
    },
    ALICE_RUN,
    sessionOf("root"),
  );
  assert(scope);
  assertEquals((await scope.access.decide("erp", "read", "get")).allowed, true);
  assertEquals(
    (await scope.access.decide("billing", "read", "get")).allowed,
    false,
  );
});

Deno.test("resumeRunVaultScope: a run resumed by someone else still records its own principal", () => {
  const scope = resumeRunVaultScope(
    {
      authMode: "token",
      policySnapshotLoader: { decisionService: service(crossUserGrants()) },
    },
    ALICE_RUN,
    sessionOf("bob"),
  );
  assert(scope);
  assertEquals(scope.access.triggeringPrincipal?.id, "alice");
});

Deno.test("resumeRunVaultScope: a run that recorded no principal records none for the resumer either", () => {
  const scope = resumeRunVaultScope(
    {
      authMode: "token",
      policySnapshotLoader: { decisionService: service(crossUserGrants()) },
    },
    { id: "run-1", initiatedBy: "user:alice" },
    sessionOf("bob"),
  );
  assert(scope);
  assertEquals(scope.access.triggeringPrincipal, undefined);
});

Deno.test("resumeRunVaultScope: no scope with a resumer when authorization is off", () => {
  assertEquals(
    resumeRunVaultScope({ authMode: "none" }, ALICE_RUN, sessionOf("bob")),
    undefined,
  );
});

Deno.test("resumeRunVaultScope: a refusal is audited once, under the principal whose grants refused it", async () => {
  for (
    const [vault, refusedBy] of [["erp", "bob"], ["billing", "alice"]] as const
  ) {
    const { events, emitter } = recorder();
    const scope = resumeRunVaultScope(
      {
        authMode: "token",
        policySnapshotLoader: { decisionService: service(crossUserGrants()) },
        auditEmitter: emitter,
      },
      ALICE_RUN,
      sessionOf("bob"),
    );
    assert(scope);
    await assertRejects(
      () =>
        runWithVaultAccess(
          scope.access,
          () => scope.access.check(vault, "read", "get", "k"),
        ),
      VaultAccessDeniedError,
    );
    assertEquals(events.length, 1);
    assertEquals(events[0].principalId, refusedBy);
    assertStringIncludes(events[0].detail ?? "", "run=run-1");
  }
});

Deno.test("resumeRunVaultScope: a resume of a token-triggered run revalidates the token and keeps the recorded memberships", async () => {
  const scopeFor = (record: ServerToken) =>
    resumeRunVaultScope({
      authMode: "token",
      policySnapshotLoader: {
        decisionService: service([
          grant({ subject: { kind: "idp-group", name: "ci" } }),
        ]),
      },
      readTokenRecord: () => Promise.resolve(record),
    }, {
      id: "run-1",
      initiatedBy: "user:bot",
      triggeringPrincipal: {
        kind: "user",
        id: "bot",
        tokenBinding: binding,
        membership: { localGroups: [], idpGroups: ["ci"], collectives: [] },
      },
    });

  const active = scopeFor(tokenRecord());
  assert(active);
  assertEquals(
    (await active.access.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
  assertEquals(
    (await active.access.decide("erp", "read", "get")).allowed,
    false,
  );

  const revoked = scopeFor(tokenRecord({ state: "revoked" }));
  assert(revoked);
  assertEquals(
    (await revoked.access.decide("roomcontrol", "read", "get")).allowed,
    false,
  );

  // Expired but not yet collected: the run was authorized when it started,
  // so expiry alone does not cut it off.
  const expired = scopeFor(
    tokenRecord({ expiresAt: "2000-01-01T00:00:00.000Z" }),
  );
  assert(expired);
  assertEquals(
    (await expired.access.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: a vault grant scoped to verbs allows only those verbs in a run", () => {
  const svc = service([
    grant({
      actions: ["read", "write"],
      resource: { kind: "vault", pattern: "outputs" },
      methods: ["put", "get"],
    }),
  ]);
  const allowed = (action: "read" | "write", method: RunVaultMethod) =>
    decideRunVaultAccess(svc, user(), "outputs", action, method, "k").allowed;
  assertEquals(allowed("write", "put"), true);
  assertEquals(allowed("read", "get"), true);
  assertEquals(allowed("write", "delete"), false);
  assertEquals(allowed("write", "annotate"), false);
  assertEquals(allowed("write", "edit"), false);
  assertEquals(allowed("read", "list-keys"), false);
  assertEquals(allowed("read", "describe"), false);
});

Deno.test("decideRunVaultAccess: a put-only vault grant does not let a run set a refresh hook", () => {
  const svc = service([
    grant({
      actions: ["write"],
      resource: { kind: "vault", pattern: "outputs" },
      methods: ["put"],
    }),
  ]);
  const refreshHook = decideRunVaultAccess(
    svc,
    user(),
    "outputs",
    "write",
    "edit",
    "k",
  );
  assertEquals(refreshHook.allowed, false);
  assertEquals(refreshHook.rule, "vault-scoped");
});

Deno.test("decideRunVaultAccess: a vault deny scoped to a verb refuses that verb and leaves the rest", () => {
  const svc = service([
    grant({
      effect: "deny",
      actions: ["write"],
      resource: { kind: "vault", pattern: "outputs" },
      methods: ["delete"],
    }),
  ]);
  assertEquals(
    decideRunVaultAccess(svc, user(), "outputs", "write", "delete").allowed,
    false,
  );
  assertEquals(
    decideRunVaultAccess(svc, user(), "outputs", "write", "put").allowed,
    true,
  );
});

Deno.test("decideRunVaultAccess: with keyUnknown a key-conditioned allow scoped to another verb does not defer the refusal", () => {
  const svc = service([
    grant({
      actions: ["write"],
      resource: { kind: "vault", pattern: "outputs" },
      methods: ["delete"],
      condition: 'key == "x"',
    }),
  ]);
  const put = decideRunVaultAccess(
    svc,
    user(),
    "outputs",
    "write",
    "put",
    undefined,
    { keyUnknown: true },
  );
  assertEquals(put.allowed, false);
  assertEquals(put.rule, "vault-scoped");
  const del = decideRunVaultAccess(
    svc,
    user(),
    "outputs",
    "write",
    "delete",
    undefined,
    { keyUnknown: true },
  );
  assertEquals(del.rule, "key-undetermined");
});

Deno.test("createRunVaultScope: a refusal names the client captured with the principal", async () => {
  const { events, emitter } = recorder();
  const scope = createRunVaultScope({
    authMode: "token",
    policySnapshotLoader: { decisionService: service([grant()]) },
    auditEmitter: emitter,
    instanceId: "i-1",
  }, {
    source: "session",
    principal: { kind: "user", id: "bot" },
    idpGroups: ["eng"],
    collectives: [],
    client: "integration:ops-slack",
  });
  assert(scope);
  await assertRejects(
    () =>
      runWithVaultAccess(
        scope.access,
        () => scope.access.check("erp", "read", "get", "k"),
      ),
    VaultAccessDeniedError,
  );
  assertEquals(events[0].client, "integration:ops-slack");
});

Deno.test("resumeRunVaultScope: a resume's refusal names the client the run recorded", async () => {
  const { events, emitter } = recorder();
  const scope = resumeRunVaultScope({
    authMode: "token",
    policySnapshotLoader: { decisionService: service([grant()]) },
    auditEmitter: emitter,
    instanceId: "i-1",
  }, {
    id: "run-1",
    initiatedBy: "user:bot",
    client: "direct:cli",
    triggeringPrincipal: {
      kind: "user",
      id: "bot",
      membership: { localGroups: [], idpGroups: [], collectives: [] },
    },
  });
  assert(scope);
  await assertRejects(
    () =>
      runWithVaultAccess(
        scope.access,
        () => scope.access.check("erp", "read", "get", "k"),
      ),
    VaultAccessDeniedError,
  );
  assertEquals(events[0].client, "direct:cli");
});

Deno.test("decideRunVaultAccess: a run reads no client, so a client deny stops a request and not a run", () => {
  const scoped = service([
    grant({
      effect: "deny",
      actions: ["read"],
      resource: { kind: "vault", pattern: "prod" },
      condition: 'client == "integration:slack"',
    }),
  ]);
  const decision = decideRunVaultAccess(scoped, user(), "prod", "read", "get");
  assertEquals(decision.allowed, true);
});

Deno.test("createRunVaultScope: a run started through an integration uses the vault its client is denied", async () => {
  const deps = {
    authMode: "token" as const,
    policySnapshotLoader: {
      decisionService: service([
        grant({
          effect: "deny",
          actions: ["read"],
          resource: { kind: "vault", pattern: "prod" },
          condition: 'client == "integration:slack"',
        }),
      ]),
    },
  };
  const scope = createRunVaultScope(deps, {
    source: "session",
    principal: { kind: "user", id: "bot" },
    idpGroups: [],
    collectives: [],
    client: "integration:slack",
  });
  assertEquals(
    (await scope!.access.policies[0].decide("prod", "read", "get")).allowed,
    true,
  );
});

const delegationBinding = {
  name: "delegation:0b9f6f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
  createdAt: "2026-01-01T00:00:00.000Z",
  principalId: "user:bot",
};

Deno.test("ServeRunVaultPolicy: a run bound to a delegation is checked against it, never a token record, and fails closed once it ends", async () => {
  let standing: string | undefined = "user:bot";
  let reads = 0;
  let now = 1_000;
  const policy = new ServeRunVaultPolicy({
    authMode: "oauth",
    policySnapshotLoader: {
      decisionService: service([
        grant({ subject: { kind: "user", name: "bot" } }),
      ]),
    },
    readTokenRecord: () => {
      reads++;
      return Promise.reject(new Error("no server token"));
    },
    delegationPrincipal: () => standing,
    now: () => now,
    tokenTtlMs: 1,
  }, {
    source: "persisted",
    principal: { kind: "user", id: "bot" },
    tokenBinding: delegationBinding,
    idpGroups: [],
    collectives: [],
  });
  assertEquals(policy.triggeringPrincipal?.tokenBinding, delegationBinding);
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
  // a token rotation changes nothing the binding names
  now += 10;
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
  standing = undefined;
  now += 10;
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    false,
  );
  standing = "user:someone-else";
  now += 10;
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    false,
  );
  assertEquals(reads, 0);
});

Deno.test("ServeRunVaultPolicy: without a delegation lookup a delegation binding fails closed, as on an older node", async () => {
  const policy = new ServeRunVaultPolicy({
    authMode: "oauth",
    policySnapshotLoader: {
      decisionService: service([
        grant({ subject: { kind: "user", name: "bot" } }),
      ]),
    },
    readTokenRecord: () => Promise.reject(new Error("no server token")),
  }, {
    source: "persisted",
    principal: { kind: "user", id: "bot" },
    tokenBinding: delegationBinding,
    idpGroups: [],
    collectives: [],
  });
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    false,
  );
});

function admitting(admitted: () => boolean): TokenAdmissionChecker {
  const result = () => ({ admitted: admitted(), reason: "test" });
  return {
    serverToken: () => Promise.resolve(result()),
    delegation: () => result(),
  };
}

Deno.test("ServeRunVaultPolicy: a token-bound run loses vault access while its person is not admitted", async () => {
  let admitted = true;
  let now = 1_000;
  const policy = new ServeRunVaultPolicy({
    authMode: "oauth",
    policySnapshotLoader: {
      decisionService: service([
        grant({ subject: { kind: "user", name: "bot" } }),
      ]),
    },
    readTokenRecord: () => Promise.resolve(tokenRecord({})),
    admission: admitting(() => admitted),
    now: () => now,
    tokenTtlMs: 1,
  }, {
    source: "token",
    principal: { kind: "user", id: "bot" },
    tokenBinding: binding,
    idpGroups: [],
    collectives: [],
  });
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
  admitted = false;
  now += 10;
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    false,
  );
  admitted = true;
  now += 10;
  assertEquals(
    (await policy.decide("roomcontrol", "read", "get")).allowed,
    true,
  );
});

Deno.test("runVaultScopeContext: a delegation whose person is not admitted has no principal", () => {
  let admitted = true;
  const ctx = {
    authConfig: { mode: "oauth" },
    policySnapshotLoader: null,
    repoContext: {},
    delegationDirectory: {
      standingOf: () => ({ kind: "standing" }),
      recordOf: () => ({ person: { sub: "bot", collectives: [] } }),
    },
    tokenAdmission: admitting(() => admitted),
  } as unknown as ConnectionContext;
  const scope = runVaultScopeContext(ctx);
  assertEquals(scope.delegationPrincipal?.("d-1"), "user:bot");
  admitted = false;
  assertEquals(scope.delegationPrincipal?.("d-1"), undefined);
});

Deno.test("ServeRunVaultPolicy: a minted token's run is judged with the memberships it borrows, so a collective deny refuses it", async () => {
  const policy = new ServeRunVaultPolicy({
    authMode: "oauth",
    policySnapshotLoader: {
      decisionService: service([
        grant({ subject: { kind: "user", name: "bot" } }),
        grant({
          id: "deny-acme",
          effect: "deny",
          subject: { kind: "collective", name: "acme" },
        }),
      ]),
    },
    readTokenRecord: () => Promise.resolve(tokenRecord()),
    tokenMemberships: () =>
      Promise.resolve({ collectives: ["acme"], groups: [] }),
  }, {
    source: "token",
    principal: { kind: "user", id: "bot" },
    tokenBinding: binding,
    idpGroups: [],
    collectives: [],
  });
  const decision = await policy.decide("roomcontrol", "read", "get");
  assertEquals(decision.allowed, false);
});

Deno.test("captureRunPrincipal: a run from an agent's connection has no principal to act as, so its scope refuses", () => {
  const socket = {} as WebSocket;
  const alice = { kind: "user" as const, id: "alice" };
  assertEquals(captureRunPrincipal(socket, alice)?.source, "session");
  setConnectionAgent(socket, "helper");
  assertEquals(captureRunPrincipal(socket, alice), {
    source: "missing",
    label: "the agent helper",
  });
  assertEquals(captureRunPrincipal(socket, null)?.source, "missing");
});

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

/**
 * run vault operations are judged against the triggering principal's current
 * grants: reserved vaults need admin on access:*, a vault deny refuses, a vault
 * allow scopes the principal; data grants play no part
 */

import {
  type ActingAgent,
  actingAgentOf,
} from "../domain/agents/running_agents.ts";
import { currentConfinement } from "../domain/models/caller_access.ts";
import type { DefinitionApprovals } from "../domain/vaults/run_scope_ports.ts";
import { definitionApprovals } from "./admin_defined_types.ts";
import type { CallerAccessPort } from "../domain/vaults/run_scope_ports.ts";
import {
  memberMembershipIndexFor,
  tokenMemberships,
} from "./member_membership_index.ts";
import type { TokenAdmissionChecker } from "./token_admission.ts";
import { delegationOfSessionName } from "./delegated_token_auth.ts";
import type { AccessPrincipal } from "../domain/access/access_decision_service.ts";
import { ActionSchema } from "../domain/access/action.ts";
import type { GrantBasedAccessDecisionService } from "../domain/access/grant_based_access_decision_service.ts";
import {
  type Principal,
  principalToString,
} from "../domain/access/principal.ts";
import type { AuthMode } from "../domain/access/serve_auth_config.ts";
import type { ServerToken } from "../domain/models/access/server_token_model.ts";
import type { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import { buildAuditEvent } from "../domain/serve_audit/audit_event_builder.ts";
import { resolveActorIdentity } from "../domain/serve_audit/actor_identity.ts";
import { isReservedVaultName } from "../domain/vaults/vault_name.ts";
import { conditionReferencesField } from "../domain/access/policy_snapshot_loader.ts";
import { resourceSelectorMatches } from "../domain/access/resource_selector.ts";
import {
  type RunTriggeringPrincipal,
  RunVaultAccess,
  type RunVaultAccessOptions,
  type RunVaultMethod,
  type VaultAccessDecision,
  type VaultAccessDenial,
  type VaultAction,
  type VaultDecideOptions,
  type VaultPrincipalPolicy,
} from "../domain/vaults/run_vault_access.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  type AccessCaller,
  accessCallerOf,
  captureDecisionSubject,
  type ConnectionContext,
  getConnectionAgent,
  getConnectionClient,
  getConnectionCollectives,
  getConnectionDelegation,
  getConnectionGroups,
  getConnectionLoginIdentity,
  vaultKindResource,
} from "./handlers/shared.ts";
import { readServerTokenRecord } from "./token_auth.ts";
import { displayPrincipal } from "./known_usernames.ts";
import {
  ServeRunStepPolicy,
  type StepRules,
} from "./run_step_access_policy.ts";
import {
  type StepAccessDenial,
  stepTargetLabel,
} from "../domain/vaults/run_step_access.ts";

const logger = getSwampLogger(["serve", "run-vault-access"]);

export const TOKEN_REVALIDATION_TTL_MS = 30_000;

export type RunVaultRule =
  | "reserved"
  | "no-vault-grants"
  | "membership-unavailable"
  | "vault-deny"
  | "access-admin"
  | "vault-allow"
  | "vault-scoped"
  | "key-undetermined"
  | "unscoped";

export interface RunVaultDecision extends VaultAccessDecision {
  readonly rule: RunVaultRule;
  readonly restricted: boolean;
}

export type RunVaultDecisionService =
  & Pick<
    GrantBasedAccessDecisionService,
    "decide" | "hasAnyGrantForKind" | "snapshot"
  >
  & Partial<Pick<GrantBasedAccessDecisionService, "rememberedMembershipsOf">>;

function isAccessAdmin(
  service: RunVaultDecisionService,
  principal: AccessPrincipal,
): boolean {
  return service.decide(principal, "admin", {
    kind: "access",
    name: "*",
    fields: {},
  })?.effect === "allow";
}

/**
 * whether a keyless refusal could change once the key is known: a deny, or a
 * scoping allow for this action and vault, conditioned on `key`. An allow for
 * another action never defers it.
 */
function refusalDependsOnKey(
  service: RunVaultDecisionService,
  principal: AccessPrincipal,
  vaultName: string,
  action: VaultAction,
  method: RunVaultMethod | undefined,
  refusal: RunVaultDecision,
): boolean {
  const snapshot = service.snapshot;
  const principalKey = principalToString(principal.principal);
  const subjects = [
    principalKey,
    ...snapshot.groupsForPrincipal(principalKey).map((g) => `group:${g}`),
    ...principal.groups.map((g) => `idp-group:${g}`),
    ...principal.collectives.map((c) => `collective:${c}`),
  ];
  // remembered memberships can only refuse, so only a vault deny reads them
  if (refusal.rule === "vault-deny") {
    const remembered = service.rememberedMembershipsOf?.(principal);
    for (const g of remembered?.groups ?? []) subjects.push(`idp-group:${g}`);
    for (const c of remembered?.collectives ?? []) {
      subjects.push(`collective:${c}`);
    }
  }
  return snapshot.grantsForSubjects(subjects).some((grant) =>
    grant.resource.kind === "vault" &&
    grant.condition !== undefined &&
    (refusal.rule === "vault-deny"
      ? grant.id === refusal.grantId
      : grant.effect === "allow" && grant.actions.includes(action) &&
        (!grant.methods?.length ||
          (method !== undefined && grant.methods.includes(method)))) &&
    resourceSelectorMatches(grant.resource, vaultName) &&
    conditionReferencesField(grant.condition, "vault", "key")
  );
}

/**
 * a null principal (resumed run with no recorded inputs, or a revoked token) is
 * refused every operation once the policy holds any vault grant
 */
export function decideRunVaultAccess(
  service: RunVaultDecisionService,
  principal: AccessPrincipal | null,
  vaultName: string,
  action: VaultAction,
  method: RunVaultMethod | undefined,
  secretKey?: string,
  options?: VaultDecideOptions,
): RunVaultDecision {
  const decision = decideKnownKey(
    service,
    principal,
    vaultName,
    action,
    method,
    secretKey,
  );
  if (
    options?.keyUnknown === true && !decision.allowed && principal !== null &&
    (decision.rule === "vault-deny" || decision.rule === "vault-scoped") &&
    refusalDependsOnKey(
      service,
      principal,
      vaultName,
      action,
      method,
      decision,
    )
  ) {
    return {
      allowed: false,
      undetermined: true,
      rule: "key-undetermined",
      restricted: decision.restricted,
      reason:
        `a vault:${vaultName} grant has a condition on the secret key, which is not known yet`,
    };
  }
  return decision;
}

function decideKnownKey(
  service: RunVaultDecisionService,
  principal: AccessPrincipal | null,
  vaultName: string,
  action: VaultAction,
  method: RunVaultMethod | undefined,
  secretKey?: string,
): RunVaultDecision {
  const admin = principal !== null && isAccessAdmin(service, principal);
  if (isReservedVaultName(vaultName) && !admin) {
    const reason =
      `'${vaultName}' is a reserved vault, usable by a serve run only for an access admin`;
    return {
      allowed: false,
      rule: "reserved",
      restricted: false,
      notByApproval: reason,
      reason,
    };
  }
  if (!service.snapshot.hasGrantOfKind("vault")) {
    return {
      allowed: true,
      rule: "no-vault-grants",
      restricted: false,
      byDefault: !admin,
      reason: "the policy holds no vault grant",
    };
  }
  if (principal === null) {
    return {
      allowed: false,
      rule: "membership-unavailable",
      restricted: true,
      reason:
        "the run's triggering principal and memberships are unavailable, so its vault access cannot be decided",
    };
  }
  const decision = service.decide(
    principal,
    action,
    vaultKindResource(vaultName, secretKey, method),
  );
  if (decision?.effect === "deny") {
    return {
      allowed: false,
      rule: "vault-deny",
      restricted: false,
      grantId: decision.grantId,
      reason:
        `denied by grant ${decision.grantId}; remove or narrow grant ${decision.grantId} to allow it`,
    };
  }
  if (admin) {
    return {
      allowed: true,
      rule: "access-admin",
      restricted: false,
      reason: "the principal is an access admin",
    };
  }
  const scoped = ActionSchema.options.some((a) =>
    service.hasAnyGrantForKind(principal, a, "vault")
  );
  if (scoped) {
    return decision?.effect === "allow"
      ? {
        allowed: true,
        rule: "vault-allow",
        restricted: true,
        grantId: decision.grantId,
        reason: `allowed by grant ${decision.grantId}`,
      }
      : {
        allowed: false,
        rule: "vault-scoped",
        restricted: true,
        reason:
          `the principal holds vault grants and none allows ${action} on vault:${vaultName}; add a vault:${vaultName} allow grant for ${action} to this principal`,
      };
  }
  return {
    allowed: true,
    rule: "unscoped",
    restricted: false,
    byDefault: true,
    reason: "no vault grant applies to the principal",
  };
}

/** where a live request came from; no resume records it */
export type RunOrigin = Pick<AccessCaller, "sourceIp" | "loginIdentity">;

export type RunPrincipalInputs =
  | {
    readonly source: "token";
    readonly principal: Principal;
    readonly tokenBinding: NonNullable<RunTriggeringPrincipal["tokenBinding"]>;
    readonly idpGroups: readonly string[];
    readonly collectives: readonly string[];
    readonly client?: string;
    readonly origin?: RunOrigin;
  }
  | {
    /**
     * An OAuth session, a service principal (local groups only) or a
     * resumed run's recorded memberships: used as captured.
     */
    readonly source: "session" | "service" | "persisted";
    readonly principal: Principal;
    readonly tokenBinding?: RunTriggeringPrincipal["tokenBinding"];
    readonly idpGroups: readonly string[];
    readonly collectives: readonly string[];
    readonly client?: string;
    readonly origin?: RunOrigin;
  }
  | {
    readonly source: "missing";
    readonly label: string;
  };

export interface RunVaultPolicyDeps {
  readonly authMode: AuthMode;
  readonly policySnapshotLoader?: {
    readonly decisionService: RunVaultDecisionService;
  };
  readonly readTokenRecord?: (name: string) => Promise<ServerToken>;
  /** absent: a token record's own lists stand */
  readonly tokenMemberships?: (
    record: ServerToken,
  ) => Promise<{ collectives: readonly string[]; groups: readonly string[] }>;
  /**
   * a run bound to a delegation is checked against the delegation, never a
   * token record, so rotating its tokens does not cut the run off
   */
  readonly delegationPrincipal?: (id: string) => string | undefined;
  /** null or absent: no admission check, as outside OAuth mode */
  readonly admission?: TokenAdmissionChecker | null;
  readonly now?: () => number;
  readonly tokenTtlMs?: number;
}

export class ServeRunVaultPolicy implements VaultPrincipalPolicy {
  readonly principal: string;
  readonly triggeringPrincipal?: RunTriggeringPrincipal;
  readonly #deps: RunVaultPolicyDeps;
  readonly #inputs: RunPrincipalInputs;
  #tokenCheck?: { at: number; principal: Promise<AccessPrincipal | null> };
  #loggedUnavailable = false;

  constructor(deps: RunVaultPolicyDeps, inputs: RunPrincipalInputs) {
    this.#deps = deps;
    this.#inputs = inputs;
    if (inputs.source === "missing") {
      this.principal = inputs.label;
      return;
    }
    this.principal = principalToString(inputs.principal);
    const service = deps.policySnapshotLoader?.decisionService;
    this.triggeringPrincipal = {
      kind: inputs.principal.kind,
      id: inputs.principal.id,
      // Only a server-token session's binding is recorded, so a resume
      // re-checks the token exactly when a live run does; an OAuth session's
      // short-lived login token is never re-checked.
      ...(inputs.tokenBinding &&
          (inputs.source === "token" || inputs.source === "persisted")
        ? { tokenBinding: { ...inputs.tokenBinding } }
        : {}),
      membership: {
        localGroups: [
          ...(service?.snapshot.groupsForPrincipal(this.principal) ?? []),
        ],
        idpGroups: [...inputs.idpGroups],
        collectives: [...inputs.collectives],
      },
    };
  }

  async decide(
    vaultName: string,
    action: VaultAction,
    method: RunVaultMethod,
    secretKey?: string,
    options?: VaultDecideOptions,
  ): Promise<VaultAccessDecision> {
    const service = this.#deps.policySnapshotLoader?.decisionService;
    if (!service) {
      const reason = "no policy snapshot is loaded";
      return { allowed: false, reason, notByApproval: reason };
    }
    const principal = await this.#accessPrincipal();
    const decision = decideRunVaultAccess(
      service,
      principal,
      vaultName,
      action,
      method,
      secretKey,
      options,
    );
    if (
      decision.rule === "membership-unavailable" && !this.#loggedUnavailable
    ) {
      this.#loggedUnavailable = true;
      logger.warn(
        "Refusing every vault operation of a run by {principal}: {reason}",
        { principal: this.principal, reason: this.#unavailableReason() },
      );
    }
    return principal === null
      ? { ...decision, notByApproval: this.#unavailableReason() }
      : decision;
  }

  /** null once the run's principal is unknown or its token no longer valid */
  accessPrincipal(): Promise<AccessPrincipal | null> {
    return this.#accessPrincipal();
  }

  get unavailableReason(): string {
    return this.#unavailableReason();
  }

  #unavailableReason(): string {
    return this.#inputs.source === "missing"
      ? "the run recorded no triggering principal (started on an older release or saved by an older replica)"
      : "its server token is no longer valid";
  }

  #accessPrincipal(): Promise<AccessPrincipal | null> {
    const inputs = this.#inputs;
    if (inputs.source === "missing") return Promise.resolve(null);
    // A live token session and a resumed run that recorded a token both
    // revalidate the token record; any other source is used as captured.
    if (
      inputs.source !== "token" &&
      !(inputs.source === "persisted" && inputs.tokenBinding)
    ) {
      return Promise.resolve({
        principal: inputs.principal,
        groups: inputs.idpGroups,
        collectives: inputs.collectives,
        client: undefined,
        delegation: undefined,
        agent: undefined,
      });
    }
    const now = (this.#deps.now ?? Date.now)();
    const ttl = this.#deps.tokenTtlMs ?? TOKEN_REVALIDATION_TTL_MS;
    if (this.#tokenCheck && now - this.#tokenCheck.at < ttl) {
      return this.#tokenCheck.principal;
    }
    const principal = this.#revalidateToken(inputs);
    this.#tokenCheck = { at: now, principal };
    return principal;
  }

  /**
   * null unless the bound token still exists, is not revoked and is the same
   * mint for the same principal. Expiry alone does not cut off a run authorized
   * at start; token GC refuses it after the grace period.
   */
  async #revalidateToken(
    inputs: Exclude<RunPrincipalInputs, { source: "missing" }>,
  ): Promise<AccessPrincipal | null> {
    const read = this.#deps.readTokenRecord;
    const binding = inputs.tokenBinding;
    if (!read || !binding) return null;
    const delegationId = delegationOfSessionName(binding.name);
    if (delegationId !== undefined) {
      const standing = this.#deps.delegationPrincipal?.(delegationId);
      if (
        standing === undefined || standing !== binding.principalId ||
        standing !== principalToString(inputs.principal)
      ) return null;
      return {
        principal: inputs.principal,
        groups: inputs.idpGroups,
        collectives: inputs.collectives,
        client: undefined,
        delegation: undefined,
        agent: undefined,
      };
    }
    let record: ServerToken;
    try {
      record = await read(binding.name);
    } catch {
      return null;
    }
    if (
      record.state !== "active" ||
      record.createdAt !== binding.createdAt ||
      record.principalId !== binding.principalId ||
      record.principalId !== principalToString(inputs.principal)
    ) {
      return null;
    }
    if (
      this.#deps.admission &&
      !(await this.#deps.admission.serverToken(record)).admitted
    ) {
      return null;
    }
    if (inputs.source === "token") {
      const memberships = this.#deps.tokenMemberships
        ? await this.#deps.tokenMemberships(record)
        : { collectives: record.collectives, groups: record.groups };
      return {
        principal: inputs.principal,
        groups: memberships.groups,
        collectives: memberships.collectives,
        client: undefined,
        delegation: undefined,
        agent: undefined,
      };
    }
    return {
      principal: inputs.principal,
      groups: inputs.idpGroups,
      collectives: inputs.collectives,
      client: undefined,
      delegation: undefined,
      agent: undefined,
    };
  }
}

export interface RunPerson {
  readonly inputs: RunPrincipalInputs;
  /** null once they are unknown or their token is no longer valid */
  readonly standing: () => Promise<AccessPrincipal | null>;
}

export type RunCallerAccess = (
  starter: RunPerson,
  runId: () => string | undefined,
  /** someone else who asked for the run to go on */
  resumer?: RunPerson,
) => CallerAccessPort;

export interface RunVaultScopeContext extends RunVaultPolicyDeps {
  /** absent: no method of a run may act as its caller */
  readonly runCallerAccess?: RunCallerAccess;
  /** absent: no definition that needs an admin's approval runs */
  readonly definitionApprovals?: DefinitionApprovals;
  /** absent: a run's steps are never judged */
  readonly stepRules?: () => StepRules;
  readonly auditEmitter?: AuditEmitter;
  readonly instanceId?: string;
  readonly resolvedUserNames?: Readonly<Record<string, string>>;
}

export function runVaultScopeContext(
  ctx: Pick<
    ConnectionContext,
    | "authConfig"
    | "policySnapshotLoader"
    | "repoContext"
    | "auditEmitter"
    | "instanceId"
    | "resolvedUserNames"
    | "delegationDirectory"
    | "tokenAdmission"
    | "runCallerAccess"
    | "controlPlaneStore"
  >,
): RunVaultScopeContext {
  const authConfig = ctx.authConfig;
  return {
    authMode: ctx.authConfig.mode,
    // the live config a reload writes to
    stepRules: () => ({
      stepsRequireExplicitGrant: authConfig.stepsRequireExplicitGrant,
      restrictedModelTypes: authConfig.restrictedModelTypes,
    }),
    policySnapshotLoader: ctx.policySnapshotLoader,
    runCallerAccess: ctx.runCallerAccess,
    definitionApprovals: definitionApprovals(ctx),
    readTokenRecord: (name) => readServerTokenRecord(ctx.repoContext, name),
    tokenMemberships: (record) =>
      tokenMemberships(record, memberMembershipIndexFor(ctx.repoContext)),
    admission: ctx.tokenAdmission ?? null,
    delegationPrincipal: (id) => {
      const directory = ctx.delegationDirectory;
      if (directory?.standingOf(id).kind !== "standing") return undefined;
      const person = directory.recordOf(id)?.person;
      if (person === undefined) return undefined;
      if (
        ctx.tokenAdmission && !ctx.tokenAdmission.delegation(person).admitted
      ) {
        return undefined;
      }
      return `user:${person.sub}`;
    },
    auditEmitter: ctx.auditEmitter,
    instanceId: ctx.instanceId,
    resolvedUserNames: ctx.resolvedUserNames,
  };
}

export function captureRunPrincipal(
  socket: WebSocket,
  principal: Principal | null,
): RunPrincipalInputs | null {
  // a run's record names no agent, so its steps would act with the caller's
  // rights; a missing principal is refused, where null would go unchecked
  const agent = getConnectionAgent(socket);
  if (agent !== undefined) {
    return { source: "missing", label: `the agent ${agent}` };
  }
  if (!principal) return null;
  const idpGroups = [...getConnectionGroups(socket)];
  const collectives = [...getConnectionCollectives(socket)];
  const token = captureDecisionSubject(socket, principal).token;
  const client = getConnectionClient(socket);
  const { sourceIp, loginIdentity } = accessCallerOf(socket, principal);
  const origin = { sourceIp, loginIdentity };
  // a delegated session names the person from swamp-club, yet its binding is
  // recorded so every later use of the run re-checks the delegation
  if (
    token &&
    (getConnectionLoginIdentity(socket) === undefined ||
      getConnectionDelegation(socket) !== undefined)
  ) {
    return {
      source: "token",
      principal,
      tokenBinding: token,
      idpGroups,
      collectives,
      origin,
      ...(client !== undefined ? { client } : {}),
    };
  }
  return {
    source: "session",
    origin,
    principal,
    ...(token ? { tokenBinding: token } : {}),
    idpGroups,
    collectives,
    ...(client !== undefined ? { client } : {}),
  };
}

export function requestRunVaultScope(
  ctx: Parameters<typeof runVaultScopeContext>[0],
  socket: WebSocket,
  principal: Principal | null,
  runId?: string,
): ServeRunVaultScope | undefined {
  const inputs = captureRunPrincipal(socket, principal);
  if (!inputs) return undefined;
  return createRunVaultScope(runVaultScopeContext(ctx), inputs, runId);
}

export interface ServeRunVaultScope {
  readonly access: RunVaultAccess;
  runId?: string;
}

export function createRunVaultScope(
  ctx: RunVaultScopeContext,
  inputs: RunPrincipalInputs,
  runId?: string,
): ServeRunVaultScope | undefined {
  if (ctx.authMode === "none" || !ctx.policySnapshotLoader) return undefined;
  const policy = new ServeRunVaultPolicy(ctx, inputs);
  const scope: { access?: RunVaultAccess; runId?: string } = { runId };
  scope.access = RunVaultAccess.create({
    policy,
    onDenied: (denial) =>
      emitRunVaultDenial(ctx, inputs, policy.principal, denial, scope.runId),
    definitionApprovals: ctx.definitionApprovals,
    callerAccess: ctx.runCallerAccess?.(
      { inputs, standing: () => policy.accessPrincipal() },
      () => scope.runId,
    ),
    ...runStepPolicy(ctx, policy, inputs, () => scope.runId),
  });
  return scope as ServeRunVaultScope;
}

export function serviceRunVaultScope(
  ctx: RunVaultScopeContext,
  service: Principal,
): ServeRunVaultScope | undefined {
  return createRunVaultScope(ctx, {
    source: "service",
    principal: service,
    idpGroups: [],
    collectives: [],
  });
}

/**
 * a revoked token or no recorded principal refuses every vault operation once
 * the policy holds a vault grant; a caller's resume must also be allowed by the
 * resumer's own grants
 */
export function resumeRunVaultScope(
  ctx: RunVaultScopeContext,
  run: {
    readonly id: string;
    readonly initiatedBy?: string;
    readonly client?: string;
    readonly triggeringPrincipal?: RunTriggeringPrincipal;
  },
  resumer?: RunPrincipalInputs,
): ServeRunVaultScope | undefined {
  const recorded = run.triggeringPrincipal;
  const runInputs: RunPrincipalInputs = recorded
    ? {
      source: "persisted",
      principal: { kind: recorded.kind, id: recorded.id },
      ...(recorded.tokenBinding ? { tokenBinding: recorded.tokenBinding } : {}),
      idpGroups: recorded.membership.idpGroups,
      collectives: recorded.membership.collectives,
      ...(run.client !== undefined ? { client: run.client } : {}),
    }
    : {
      source: "missing",
      label: run.initiatedBy ?? "an unrecorded principal",
    };
  if (!resumer) return createRunVaultScope(ctx, runInputs, run.id);
  if (ctx.authMode === "none" || !ctx.policySnapshotLoader) return undefined;
  // the run's policy first: a child run started here records the run's principal
  const runPolicy = new ServeRunVaultPolicy(ctx, runInputs);
  const resumerPolicy = new ServeRunVaultPolicy(ctx, resumer);
  // never a principal to record, so a run that recorded none gives its child none
  const narrowing: VaultPrincipalPolicy = {
    principal: resumerPolicy.principal,
    decide: (...args) => resumerPolicy.decide(...args),
  };
  const runId = () => scope.runId;
  const scope: { access?: RunVaultAccess; runId?: string } = { runId: run.id };
  const starter: RunPerson = {
    inputs: runInputs,
    standing: () => runPolicy.accessPrincipal(),
  };
  const resumedBy: RunPerson = {
    inputs: resumer,
    standing: () => resumerPolicy.accessPrincipal(),
  };
  const samePerson = resumerPolicy.principal === runPolicy.principal;
  scope.access = RunVaultAccess.create({
    policy: runPolicy,
    // one audit event, under the principal whose grants refused
    onDenied: (denial) => {
      const byResumer = denial.principal === resumerPolicy.principal &&
        denial.principal !== runPolicy.principal;
      emitRunVaultDenial(
        ctx,
        byResumer ? resumer : runInputs,
        byResumer ? resumerPolicy.principal : runPolicy.principal,
        denial,
        scope.runId,
      );
    },
    definitionApprovals: ctx.definitionApprovals,
    // one person's rights are never lent to another who resumes their run
    callerAccess: ctx.runCallerAccess?.(
      samePerson ? resumedBy : starter,
      runId,
      samePerson ? undefined : resumedBy,
    ),
    ...runStepPolicy(ctx, runPolicy, runInputs, runId),
  }).narrowedBy(
    RunVaultAccess.create({
      policy: narrowing,
      ...runStepPolicy(ctx, resumerPolicy, resumer, runId),
    }),
  );
  return scope as ServeRunVaultScope;
}

function runStepPolicy(
  ctx: RunVaultScopeContext,
  principalOf: ServeRunVaultPolicy,
  inputs: RunPrincipalInputs,
  runId: () => string | undefined,
): Pick<RunVaultAccessOptions, "stepPolicy" | "onStepDenied"> {
  if (!ctx.stepRules) return {};
  return {
    stepPolicy: new ServeRunStepPolicy(
      {
        policySnapshotLoader: ctx.policySnapshotLoader,
        stepRules: ctx.stepRules,
      },
      principalOf,
    ),
    onStepDenied: (denial) =>
      emitRunStepDenial(ctx, inputs, principalOf.principal, denial, runId()),
  };
}

function actingNow(): Partial<ActingAgent> {
  const key = currentConfinement()?.agent;
  return key === undefined ? {} : actingAgentOf(key);
}

/** audit must never break a run, so a failure is logged and dropped */
export function emitRunStepDenial(
  ctx: Pick<
    RunVaultScopeContext,
    "auditEmitter" | "instanceId" | "resolvedUserNames"
  >,
  inputs: RunPrincipalInputs,
  principalLabel: string,
  denial: StepAccessDenial,
  runId: string | undefined,
): void {
  if (!ctx.auditEmitter) return;
  const principal = inputs.source === "missing" ? undefined : inputs.principal;
  const target = denial.target;
  const action = target.kind === "workflow"
    ? "workflow.run"
    : "model.method.run";
  const resourceKind = target.kind === "workflow" ? "workflow" : "model";
  const required = denial.required ??
    { action: "run", kind: resourceKind, name: target.name };
  const detail = [
    runId !== undefined ? `run=${runId}` : undefined,
    `step=${stepTargetLabel(target)}`,
    `reason=${denial.reason}`,
  ].filter((part): part is string => part !== undefined).join(" ");
  try {
    ctx.auditEmitter.emit(buildAuditEvent({
      instanceId: ctx.instanceId ?? "unknown",
      category: "execution",
      stage: "response",
      outcome: "denied",
      action,
      resourceKind,
      resourceName: target.name,
      principalKind: principal?.kind ?? "unknown",
      principalId: principal?.id ?? principalLabel,
      initiatedBy: principal
        ? displayPrincipal(principal, ctx.resolvedUserNames)
        : principalLabel,
      actor: resolveActorIdentity(
        principal ?? null,
        ctx.resolvedUserNames,
        undefined,
      ),
      client: inputs.source === "missing" ? undefined : inputs.client,
      ...actingNow(),
      sourceIp: "127.0.0.1",
      requestId: runId ?? crypto.randomUUID(),
      detail,
      decision: {
        action: required.action,
        resourceKind: required.kind,
        resourceName: required.name,
        effect: "deny",
        grantId: denial.grantId ?? null,
        principalGroups: inputs.source === "missing" ? [] : [
          ...inputs.idpGroups,
        ],
      },
    }));
  } catch (error) {
    logger.warn("Failed to emit run step denial audit event: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** audit must never break a run, so a failure is logged and dropped */
export function emitRunVaultDenial(
  ctx: Pick<
    RunVaultScopeContext,
    "auditEmitter" | "instanceId" | "resolvedUserNames"
  >,
  inputs: RunPrincipalInputs,
  principalLabel: string,
  denial: VaultAccessDenial,
  runId: string | undefined,
): void {
  if (!ctx.auditEmitter) return;
  const principal = inputs.source === "missing" ? undefined : inputs.principal;
  const detail = [
    runId !== undefined ? `run=${runId}` : undefined,
    denial.workflow !== undefined ? `workflow=${denial.workflow}` : undefined,
    `reason=${denial.reason}`,
  ].filter((part): part is string => part !== undefined).join(" ");
  try {
    ctx.auditEmitter.emit(buildAuditEvent({
      instanceId: ctx.instanceId ?? "unknown",
      category: "secrets",
      stage: "response",
      outcome: "denied",
      action: `vault.${denial.action}`,
      resourceKind: "vault",
      resourceName: denial.vaultName,
      principalKind: principal?.kind ?? "unknown",
      principalId: principal?.id ?? principalLabel,
      initiatedBy: principal
        ? displayPrincipal(principal, ctx.resolvedUserNames)
        : principalLabel,
      actor: resolveActorIdentity(
        principal ?? null,
        ctx.resolvedUserNames,
        undefined,
      ),
      client: inputs.source === "missing" ? undefined : inputs.client,
      ...actingNow(),
      // As emitSystemAuditEvent and trigger denials: loopback, random id.
      sourceIp: "127.0.0.1",
      requestId: runId ?? crypto.randomUUID(),
      detail,
      decision: {
        action: denial.action,
        resourceKind: "vault",
        resourceName: denial.vaultName,
        effect: "deny",
        grantId: denial.grantId ?? null,
        principalGroups: inputs.source === "missing" ? [] : [
          ...inputs.idpGroups,
        ],
      },
    }));
  } catch (error) {
    logger.warn("Failed to emit run vault denial audit event: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

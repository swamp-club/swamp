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

import type {
  AccessDecision,
  AccessResource,
} from "../domain/access/access_decision_service.ts";
import type { PolicySnapshotLoader } from "../domain/access/policy_snapshot_loader.ts";
import type { Principal } from "../domain/access/principal.ts";
import type { AuthMode } from "../domain/access/serve_auth_config.ts";
import type { Action } from "../domain/access/action.ts";
import type { DefinitionLookupResult } from "../domain/models/model_lookup.ts";
import {
  behaviorRunResource,
  methodRunCheck,
} from "./handlers/method_run_authorization.ts";
import { isAdminOnlyModelType } from "./handlers/shared.ts";
import type { WorkflowRepository } from "../domain/workflows/repositories.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import type { Workflow } from "../domain/workflows/workflow.ts";
import { createWorkflowId } from "../domain/workflows/workflow_id.ts";
import { workflowAccessFields } from "./handlers/workflow_handlers.ts";

const logger = getSwampLogger(["serve", "trigger-authorizer"]);

export interface TriggerAuthorization {
  readonly allowed: boolean;
  /**
   * the configured value itself: execution resolves it name-first then by id,
   * as the authorizer did, so it reaches the decided workflow; running the
   * resolved name could reach a different workflow that shadows it
   */
  readonly workflowIdOrName: string;
  readonly workflowId?: string;
  readonly resource: AccessResource;
  readonly decision: AccessDecision | null;
  readonly reason?: string;
}

/**
 * Decides whether a service principal may run a workflow. Never throws: an
 * internal failure is a denial carrying its reason.
 */
export type TriggerAuthorizer = (
  principal: Principal,
  workflowIdOrName: string,
) => Promise<TriggerAuthorization>;

export interface TriggerAuthorizerDeps {
  readonly authMode: AuthMode;
  readonly policySnapshotLoader?: Pick<PolicySnapshotLoader, "decisionService">;
  readonly workflowRepo: WorkflowRepository;
}

/**
 * follows the WebSocket path's rules without a socket: a service principal has
 * no collectives or IdP groups, and its local groups still resolve in the
 * decision service
 */
export function createTriggerAuthorizer(
  deps: TriggerAuthorizerDeps,
): TriggerAuthorizer {
  return async (principal, configured) => {
    // a workflow that does not exist is decided on the configured value and
    // fails in execution as before; a lookup that throws refuses, since
    // deciding without the name and tags would skip denies written against them
    let workflow: Workflow | null = null;
    let lookupError: string | undefined;
    try {
      workflow = await deps.workflowRepo.findByName(configured) ??
        await deps.workflowRepo.findById(createWorkflowId(configured));
    } catch (error) {
      lookupError = error instanceof Error ? error.message : String(error);
    }
    // Resolved in the same order execution uses (findByName, then findById).
    const workflowIdOrName = configured;
    const workflowId = workflow?.id;
    const resource: AccessResource = {
      kind: "workflow",
      name: workflow?.name ?? configured,
      fields: workflow
        ? workflowAccessFields({ name: workflow.name, tags: workflow.tags })
        : { name: configured },
    };
    const outcome = decideServiceRun(
      deps,
      principal,
      "run",
      resource,
      lookupError,
    );
    if (outcome.failure?.stage === "lookup") {
      logger.error(
        "Looking up {workflow} failed, refusing the run: {error}",
        { workflow: configured, error: outcome.failure.message },
      );
    } else if (outcome.failure?.stage === "decide") {
      logger.error(
        "Authorizing {workflow} failed, refusing the run: {error}",
        { workflow: workflowIdOrName, error: outcome.failure.message },
      );
    }
    return {
      allowed: outcome.allowed,
      workflowIdOrName,
      workflowId,
      resource,
      decision: outcome.decision,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    };
  };
}

/**
 * for a workflow already resolved by id and authorized name, so the run reaches
 * exactly the workflow decided
 */
export function authorizeServiceWorkflowRun(
  deps: Pick<TriggerAuthorizerDeps, "authMode" | "policySnapshotLoader">,
  principal: Principal,
  workflow: Workflow,
): TriggerAuthorization {
  const resource: AccessResource = {
    kind: "workflow",
    name: workflow.name,
    fields: workflowAccessFields({ name: workflow.name, tags: workflow.tags }),
  };
  const outcome = decideServiceRun(deps, principal, "run", resource, undefined);
  if (outcome.failure?.stage === "decide") {
    logger.error(
      "Authorizing {workflow} failed, refusing the run: {error}",
      { workflow: workflow.name, error: outcome.failure.message },
    );
  }
  return {
    allowed: outcome.allowed,
    workflowIdOrName: workflow.id,
    workflowId: workflow.id,
    resource,
    decision: outcome.decision,
    ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
  };
}

interface ServiceRunOutcome {
  readonly allowed: boolean;
  readonly decision: AccessDecision | null;
  readonly reason?: string;
  readonly failure?: { stage: "lookup" | "decide"; message: string };
}

// the one decision a service-started run gets, for a workflow or a behavior:
// authMode none allows, a lookup error refuses, and otherwise current policy
// decides, falling back to admin on access as a person's request does
function decideServiceRun(
  deps: Pick<TriggerAuthorizerDeps, "authMode" | "policySnapshotLoader">,
  principal: Principal,
  action: Action,
  resource: AccessResource,
  lookupError: string | undefined,
): ServiceRunOutcome {
  const refuse = (
    reason: string,
    decision: AccessDecision | null,
    failure?: ServiceRunOutcome["failure"],
  ): ServiceRunOutcome => ({
    allowed: false,
    decision,
    reason,
    ...(failure === undefined ? {} : { failure }),
  });
  if (deps.authMode === "none") return { allowed: true, decision: null };
  if (lookupError !== undefined) {
    return refuse(`authorization_error: ${lookupError}`, null, {
      stage: "lookup",
      message: lookupError,
    });
  }
  const loader = deps.policySnapshotLoader;
  if (!loader) {
    return refuse(
      "authorization is enabled but no policy snapshot is loaded",
      null,
    );
  }
  try {
    const accessPrincipal = {
      principal,
      collectives: [],
      groups: [],
      client: undefined,
      delegation: undefined,
      agent: undefined,
    };
    const decision = loader.decisionService.decide(
      accessPrincipal,
      action,
      resource,
    );
    if (decision) {
      return decision.effect === "allow"
        ? { allowed: true, decision }
        : refuse(`denied by grant ${decision.grantId}`, decision);
    }
    const admin = loader.decisionService.decide(
      accessPrincipal,
      "admin",
      { kind: "access", name: "*", fields: {} },
    );
    return admin?.effect === "allow"
      ? { allowed: true, decision: admin }
      : refuse("no grant allows it", null);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return refuse(`authorization_error: ${message}`, null, {
      stage: "decide",
      message,
    });
  }
}

export interface BehaviorRunAuthorization {
  readonly allowed: boolean;
  readonly behaviorIdOrName: string;
  readonly behaviorId?: string;
  readonly action: Action;
  readonly resource: AccessResource;
  readonly decision: AccessDecision | null;
  readonly reason?: string;
}

/**
 * Decides whether a service principal may run a behavior's method. Never
 * throws: an internal failure is a denial carrying its reason.
 */
export type BehaviorRunAuthorizer = (
  principal: Principal,
  behaviorIdOrName: string,
  methodName: string,
) => Promise<BehaviorRunAuthorization>;

export interface BehaviorRunAuthorizerDeps {
  readonly authMode: AuthMode;
  readonly policySnapshotLoader?: Pick<PolicySnapshotLoader, "decisionService">;
  readonly findBehavior: (
    idOrName: string,
  ) => Promise<DefinitionLookupResult | null>;
  readonly restrictedModelTypes: readonly string[];
}

/**
 * judges the run on the action and resource a person running the method
 * through serve is judged on, from the same functions, so the two never differ
 */
export function createBehaviorRunAuthorizer(
  deps: BehaviorRunAuthorizerDeps,
): BehaviorRunAuthorizer {
  return async (principal, behaviorIdOrName, methodName) => {
    let definition: DefinitionLookupResult | null = null;
    let lookupError: string | undefined;
    try {
      definition = await deps.findBehavior(behaviorIdOrName);
    } catch (error) {
      lookupError = error instanceof Error ? error.message : String(error);
    }
    const check = methodRunCheck(
      behaviorRunResource(definition, behaviorIdOrName, methodName),
      isAdminOnlyModelType(
        undefined,
        definition?.type.normalized,
        deps.restrictedModelTypes,
      ),
    );
    const outcome = decideServiceRun(
      deps,
      principal,
      check.action,
      check.resource,
      lookupError,
    );
    if (outcome.failure?.stage === "lookup") {
      logger.error(
        "Looking up behavior {behavior} failed, refusing the run: {error}",
        { behavior: behaviorIdOrName, error: outcome.failure.message },
      );
    } else if (outcome.failure?.stage === "decide") {
      logger.error(
        "Authorizing behavior {behavior} failed, refusing the run: {error}",
        { behavior: behaviorIdOrName, error: outcome.failure.message },
      );
    }
    return {
      allowed: outcome.allowed,
      behaviorIdOrName,
      ...(definition ? { behaviorId: definition.definition.id } : {}),
      action: check.action,
      resource: check.resource,
      decision: outcome.decision,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    };
  };
}

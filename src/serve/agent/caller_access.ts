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
  Ceiling,
  CEILING_FORMAT_VERSION,
} from "../../domain/access/ceiling.ts";
import {
  type AccessPrincipal,
  adminFallbackDecision,
} from "../../domain/access/access_decision_service.ts";
import {
  type Principal,
  principalToString,
} from "../../domain/access/principal.ts";
import type { RunningAgents } from "../../domain/agents/running_agents.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import { UserError } from "../../domain/errors.ts";
import type {
  CallerAccess,
  CallerAccessPort,
} from "../../domain/models/caller_access.ts";
import { RunVaultAccess } from "../../domain/vaults/run_vault_access.ts";
import {
  servedLatestRunResolver,
  servedModelResolver,
} from "../handlers/data_handlers.ts";
import {
  type ConnectionContext,
  resourceDecider,
  setConnectionAgent,
} from "../handlers/shared.ts";
import { canonicalResources } from "../handlers/resource_resolution.ts";
import { delegationOfSessionName } from "../delegated_token_auth.ts";
import type { HttpCaller } from "../http_caller_auth.ts";
import { createCallerReplySocket } from "../http_request_route.ts";
import type { ServerRequestType } from "../request_dispatch.ts";
import {
  type RunStepPolicyDeps,
  ServeRunStepPolicy,
  type StepDecisionService,
} from "../run_step_access_policy.ts";
import type { RunCallerAccess } from "../run_vault_access_policy.ts";
import { createAgentRequester } from "./agent_request.ts";

/**
 * An admin holds no run grant, so their right to run a tool is the admin
 * fallback, within the ceiling. Only here: a request never gets it for a run
 */
function toolRunDecisions(
  ctx: ConnectionContext,
  ceiling: Ceiling,
): RunStepPolicyDeps["policySnapshotLoader"] {
  const loader = ctx.policySnapshotLoader;
  if (!loader) return undefined;
  return {
    get decisionService(): StepDecisionService {
      const service = loader.decisionService;
      return {
        decide: (principal, action, resource) => {
          const decision = service.decide(principal, action, resource);
          return decision === null && action === "run" &&
              ceiling.allows(action, resource)
            ? adminFallbackDecision(service, { ...principal, agent: undefined })
            : decision;
        },
      };
    },
  };
}

/** context.asCaller under serve: every decision is serve's own, made at the call */
export function runCallerAccess(ctx: ConnectionContext): RunCallerAccess {
  return (inputs, standing) =>
    callerAccessPort(ctx, async () => {
      const now = await standing();
      if (inputs.source === "missing" || now === null) {
        throw unavailable(
          "whoever started this run is not known, or their token is no longer valid",
        );
      }
      const { principal, tokenBinding, client, origin } = inputs;
      return {
        principal,
        caller: {
          access: {
            principal,
            collectives: now.collectives,
            groups: now.groups,
            sourceIp: "",
            ...origin,
            client,
            // an app's own limits hold, and an app with no delegation is refused
            delegation: tokenBinding &&
              delegationOfSessionName(tokenBinding.name),
            agent: undefined,
          },
          principal: principalToString(principal),
          ...(tokenBinding === undefined ? {} : { token: tokenBinding }),
        },
      };
    });
}

function unavailable(reason: string): UserError {
  return new UserError(
    `context.asCaller is not available: ${reason}`,
    "caller_access_unavailable",
  );
}

interface Starter {
  readonly caller: HttpCaller;
  readonly principal: Principal;
}

export function callerAccessPort(
  ctx: ConnectionContext,
  starter: () => Promise<Starter>,
): CallerAccessPort {
  return {
    open: async ({ behavior, ceiling, signal }) => {
      const running = ctx.runningAgents;
      if (ctx.authConfig.mode === "none" || running === undefined) {
        throw unavailable("this serve has no authentication");
      }
      const parsed = Ceiling.parse({
        version: CEILING_FORMAT_VERSION,
        ceiling,
      });
      const { caller, principal } = await starter();
      return openAccess(ctx, running, caller, principal, {
        behavior,
        ceiling: parsed,
        signal,
      });
    },
  };
}

function openAccess(
  ctx: ConnectionContext,
  running: RunningAgents,
  caller: HttpCaller,
  principal: Principal,
  { behavior, ceiling, signal }: {
    readonly behavior: { readonly name: string; readonly version: number };
    readonly ceiling: Ceiling;
    readonly signal: AbortSignal;
  },
): CallerAccess {
  const sourceIp = caller.access.sourceIp ?? "";
  // refuses a caller that is itself held to a method's ceiling
  const agent = running.start({ ...behavior, ceiling }, crypto.randomUUID());
  let request;
  try {
    request = createAgentRequester({ ctx }, {
      agent: agent.key,
      caller,
      sourceIp,
      signal,
    });
  } catch (error) {
    agent.release();
    throw error;
  }
  const { reply, socket } = createCallerReplySocket(caller, sourceIp);
  setConnectionAgent(socket, agent.key);
  const readable = resourceDecider(socket, principal, "read", ctx);
  const canonical = canonicalResources(ctx, signal);
  const mayRead = async (record: DataRecord) =>
    (await canonical.dataOwners(record)).every(readable);
  const accessPrincipal: AccessPrincipal = {
    principal,
    collectives: caller.access.collectives,
    groups: [...caller.access.groups],
    client: caller.access.client,
    delegation: caller.access.delegation,
    agent: agent.key,
  };
  const requestId = crypto.randomUUID();
  return {
    request: (type, payload) => request(type as ServerRequestType, payload),
    mayRead,
    query: (predicate, select) =>
      ctx.repoContext.dataQueryService.query(predicate, {
        loadAttributes: true,
        ...(select === undefined ? {} : { select }),
        include: mayRead,
        latestRunResolver: servedLatestRunResolver(
          socket,
          requestId,
          principal,
          ctx,
        ),
        modelResolver: servedModelResolver(socket, requestId, principal, ctx),
      }),
    runScope: RunVaultAccess.create({
      stepPolicy: new ServeRunStepPolicy({
        policySnapshotLoader: toolRunDecisions(ctx, ceiling),
        stepRules: () => ({
          // a call made for the caller is held to them whatever the setting
          stepsRequireExplicitGrant: true,
          restrictedModelTypes: ctx.authConfig.restrictedModelTypes,
        }),
      }, {
        principal: caller.principal,
        unavailableReason: "",
        accessPrincipal: () => Promise.resolve(accessPrincipal),
      }),
    }),
    close: () => {
      agent.release();
      reply.close();
    },
  };
}

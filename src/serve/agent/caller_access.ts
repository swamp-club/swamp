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

import { resolveActorIdentity } from "../../domain/serve_audit/actor_identity.ts";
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
import {
  actingAgentOf,
  type RunningAgents,
} from "../../domain/agents/running_agents.ts";
import { buildAuditEvent } from "../../domain/serve_audit/audit_event_builder.ts";
import { UserError } from "../../domain/errors.ts";
import type {
  CallerAccess,
  CallerAccessPort,
  DataOwner,
} from "../../domain/vaults/run_scope_ports.ts";
import { RunVaultAccess } from "../../domain/vaults/run_vault_access.ts";
import {
  servedLatestRunResolver,
  servedModelResolver,
} from "../handlers/data_handlers.ts";
import {
  type ConnectionContext,
  resolveDisplayPrincipal,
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
import {
  emitRunStepDenial,
  type RunCallerAccess,
  type RunPerson,
  type RunPrincipalInputs,
} from "../run_vault_access_policy.ts";
import { type AgentRequester, createAgentRequester } from "./agent_request.ts";
import { AgentToolSession } from "./tool_session.ts";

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
  return (starter, runId, resumer) =>
    callerAccessPort(ctx, async () => {
      const caller = await callerNow(
        starter,
        "nothing recorded says who started this run",
        "the token this run was started with is no longer valid. Start the run again",
      );
      const second = resumer && await callerNow(
        resumer,
        "whoever resumed this run cannot be identified",
        "the token this run was resumed with is no longer valid. Resume the run again",
      );
      return {
        ...caller,
        alsoHeldTo: second &&
          accessPrincipalOf(second.principal, second.caller),
      };
    }, runId);
}

async function callerNow(
  { inputs, standing }: RunPerson,
  unidentified: string,
  ended: string,
): Promise<Pick<Starter, "caller" | "principal">> {
  if (inputs.source === "missing") throw unavailable(unidentified);
  const now = await standing();
  if (now === null) throw unavailable(ended);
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
        delegation: tokenBinding && delegationOfSessionName(tokenBinding.name),
        agent: undefined,
      },
      principal: principalToString(principal),
      ...(tokenBinding === undefined ? {} : { token: tokenBinding }),
    },
  };
}

function unavailable(reason: string): UserError {
  return new UserError(
    `context.asCaller is not available: ${reason}`,
    "caller_access_unavailable",
  );
}

function accessPrincipalOf(
  principal: Principal,
  { access }: HttpCaller,
): AccessPrincipal {
  return {
    principal,
    collectives: access.collectives,
    groups: [...access.groups],
    client: access.client,
    delegation: access.delegation,
    agent: access.agent,
  };
}

interface Starter {
  readonly caller: HttpCaller;
  readonly principal: Principal;
  /** someone else who asked for the run to go on */
  readonly alsoHeldTo?: AccessPrincipal;
}

export function callerAccessPort(
  ctx: ConnectionContext,
  starter: () => Promise<Starter>,
  runId: () => string | undefined = () => undefined,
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
      const { caller, principal, alsoHeldTo } = await starter();
      return openAccess(ctx, running, caller, principal, {
        alsoHeldTo,
        behavior,
        ceiling: parsed,
        signal,
        runId: runId() ?? crypto.randomUUID(),
        standing: starter,
      });
    },
  };
}

function openAccess(
  ctx: ConnectionContext,
  running: RunningAgents,
  caller: HttpCaller,
  principal: Principal,
  { behavior, ceiling, alsoHeldTo, signal, runId, standing }: {
    readonly behavior: { readonly name: string; readonly version: number };
    readonly ceiling: Ceiling;
    readonly alsoHeldTo?: AccessPrincipal;
    readonly signal: AbortSignal;
    readonly runId: string;
    readonly standing: () => Promise<unknown>;
  },
): CallerAccess {
  const sourceIp = caller.access.sourceIp ?? "";
  const agent = running.start({ ...behavior, ceiling, alsoHeldTo }, runId);
  let request;
  let connection;
  try {
    // refuses a caller that is itself held to a method's ceiling
    request = createAgentRequester({ ctx }, {
      agent: agent.key,
      caller,
      sourceIp,
      signal,
    });
    connection = createCallerReplySocket(caller, sourceIp);
    setConnectionAgent(connection.socket, agent.key);
  } catch (error) {
    agent.release();
    throw error;
  }
  const { reply, socket } = connection;
  const readable = resourceDecider(socket, principal, "read", ctx);
  const canonical = canonicalResources(ctx, signal);
  const mayRead = async (owner: DataOwner) => {
    await standing();
    return (await canonical.dataOwners(owner)).every(readable);
  };
  const accessPrincipal: AccessPrincipal = {
    ...accessPrincipalOf(principal, caller),
    agent: agent.key,
  };
  const requestId = crypto.randomUUID();
  const send: AgentRequester = async (type, payload) => {
    try {
      await standing();
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return { ok: false, code: error.code ?? "", message: error.message };
    }
    return await request(type, payload);
  };
  const session = new AgentToolSession(send);
  const starter: RunPrincipalInputs = {
    source: "session",
    principal,
    idpGroups: caller.access.groups,
    collectives: caller.access.collectives,
    client: caller.access.client,
  };
  return {
    agent: agent.key,
    ran: (target, succeeded) => {
      ctx.auditEmitter?.emit(buildAuditEvent({
        instanceId: ctx.instanceId ?? "unknown",
        category: "execution",
        stage: "response",
        outcome: succeeded ? "success" : "failure",
        action: "model.method.run",
        resourceKind: "model",
        resourceName: target.definition,
        principalKind: principal.kind,
        principalId: principal.id,
        initiatedBy: resolveDisplayPrincipal(principal, ctx),
        actor: resolveActorIdentity(
          principal,
          ctx.resolvedUserNames,
          caller.access.loginIdentity,
        ),
        client: caller.access.client,
        ...actingAgentOf(agent.key),
        sourceIp,
        requestId: runId,
        methodName: target.method,
      }));
    },
    request: (type, payload) => send(type as ServerRequestType, payload),
    tools: () => session.definitions(),
    callTool: async (name, args) => {
      const { ok, text, truncated } = await session.call(name, args);
      return { ok, text, truncated };
    },
    mayRead,
    query: async (predicate, select) => {
      await standing();
      return await ctx.repoContext.dataQueryService.query(predicate, {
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
      });
    },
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
        unavailableReason: "their token is no longer valid",
        accessPrincipal: async () => {
          try {
            await standing();
          } catch (error) {
            if (error instanceof UserError) return null;
            throw error;
          }
          return accessPrincipal;
        },
      }),
      onStepDenied: (denial) =>
        emitRunStepDenial(ctx, starter, caller.principal, denial, runId),
    }),
    close: () => {
      agent.release();
      reply.close();
    },
  };
}

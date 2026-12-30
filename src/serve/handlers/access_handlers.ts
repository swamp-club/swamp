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
  createIntegrationListDeps,
  integrationList,
} from "../../libswamp/access/integration_list.ts";
import {
  createDelegationListDeps,
  delegationList,
  type DelegationListInput,
  delegationView,
} from "../../libswamp/access/delegation_list.ts";
import {
  type DelegationEndData,
  OPERATOR_END_CAUSE,
} from "../../libswamp/access/delegation_end.ts";
import { endLocally } from "../delegation_link_service.ts";
import { join } from "@std/path";
import { ACCESS_DATA_SUBDIRS } from "../access_data_poller.ts";
import { isCustomDatastoreConfig } from "../../domain/datastore/datastore_config.ts";
import type {
  AccessCanIPayload,
  AccessCheckPayload,
  AccessDelegationEndPayload,
  AccessDelegationListPayload,
  AccessGrantListPayload,
  AccessGroupIdpEntry,
  AccessGroupListPayload,
  AccessReloadFileResult,
  AccessTokenMintPayload,
  AccessTokenRevealPayload,
  AccessTokenRevokePayload,
  AccessTokenRotatePayload,
  AccessVerdict,
  RunVaultAccessReport,
} from "../protocol.ts";
import {
  collectErrors,
  type GrantFileError,
  readGrantFiles,
} from "../../domain/access/grant_file.ts";
import {
  readGrantsDirSource,
  readGrantsFileSource,
} from "../../domain/access/grant_file_loader.ts";
import { GRANTS_FILE_SOURCE_NAME } from "../../domain/access/grant_source.ts";
import {
  type ParsedGrantSource,
  resolveGrantFileUsernames,
  unresolvableUsernames,
} from "../../domain/access/grant_username_resolution.ts";
import { reconcileAllFileGrants } from "../../domain/access/grant_file_reconciler.ts";
import { createGrantWriteTracking } from "../grant_write_tracking.ts";
import { validateGrantCondition } from "../../infrastructure/cel/grant_condition_environment.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { stageWritesThenPush } from "../stage_writes_then_push.ts";
import { runInRootUnitOfWork } from "../../infrastructure/persistence/repo_unit_of_work.ts";
import {
  type Grant,
  GRANT_MODEL_TYPE,
  GrantSchema,
} from "../../domain/models/access/grant_model.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import {
  type Group,
  GROUP_MODEL_TYPE,
  GroupSchema,
} from "../../domain/models/access/group_model.ts";
import {
  parsePrincipal,
  type Principal,
  principalToString,
} from "../../domain/access/principal.ts";
import {
  type Action,
  ACTION_LIST,
  ActionSchema,
} from "../../domain/access/action.ts";
import {
  explainedForAction,
  TOKEN_LIST_RESOURCE,
} from "../../domain/access/access_resources.ts";
import type { GrantBasedAccessDecisionService } from "../../domain/access/grant_based_access_decision_service.ts";
import { decideRunVaultAccess } from "../run_vault_access_policy.ts";
import {
  RUN_VAULT_METHODS,
  type RunVaultMethod,
} from "../../domain/vaults/run_vault_access.ts";
import {
  parseResourceSelector,
  type ResourceKind,
} from "../../domain/access/resource_selector.ts";
import type {
  AccessDecision,
  AccessPrincipal,
  AccessResource,
} from "../../domain/access/access_decision_service.ts";
import { adminFallbackDecision } from "../../domain/access/access_decision_service.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import { TOKEN_SECRETS_VAULT_NAME } from "../../domain/vaults/control_plane_vault_provider.ts";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import {
  serverTokenLockName,
  withServerTokenLock,
} from "../../infrastructure/persistence/server_token_lock.ts";
import {
  authorizeOrReject,
  type ConnectionContext,
  getConnectionAgent,
  getConnectionClient,
  getConnectionCollectives,
  getConnectionDelegation,
  getConnectionGroups,
  handlerLibSwampContext,
  pushChangedToRemote,
  resolveDisplayPrincipal,
  sanitizeErrorForClient,
  send,
  sendError,
  terminateTokenSessions,
  TOKEN_REVOKED_REASON,
  TOKEN_ROTATED_REASON,
  wouldAuthorize,
} from "./shared.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { isUnreadableContentError } from "../../domain/datastore/unreadable_content.ts";
import {
  readServerTokenRecord,
  readServerTokenRecordOf,
} from "../token_auth.ts";

import { consumeStream, withDefaults } from "../../libswamp/stream.ts";
import { explainedAccessResource } from "../../libswamp/access/explained_resource.ts";
import {
  createServerTokenCreateDeps,
  serverTokenCreate,
} from "../../libswamp/access/token_create.ts";
import {
  createServerTokenListDeps,
  serverTokenList,
} from "../../libswamp/access/token_list.ts";
import {
  createServerTokenRevealDeps,
  serverTokenReveal,
  type ServerTokenRevealData,
} from "../../libswamp/access/token_reveal.ts";
import {
  createServerTokenRevokeDeps,
  serverTokenRevoke,
  type ServerTokenRevokeData,
} from "../../libswamp/access/token_revoke.ts";
import {
  createServerTokenRotateDeps,
  serverTokenRotate,
  type ServerTokenRotateData,
} from "../../libswamp/access/token_rotate.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import {
  SERVER_TOKEN_MODEL_TYPE,
  ServerTokenSchema,
} from "../../domain/models/access/server_token_model.ts";
import {
  pushBoundOf,
  pushNamespace,
} from "../../infrastructure/persistence/push_paths.ts";
import type { SwampError } from "../../libswamp/errors.ts";
import { VaultService } from "../../domain/vaults/vault_service.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";
import { runFileSink } from "../../infrastructure/logging/run_file_sink.ts";

const rotateLogger = getSwampLogger(["serve", "access", "rotate"]);
const revokeLogger = getSwampLogger(["serve", "access", "revoke"]);
const runVaultLogger = getSwampLogger(["serve", "access", "run-vault"]);
const listLogger = getSwampLogger(["serve", "access", "list"]);
const revealLogger = getSwampLogger(["serve", "access", "reveal"]);

export async function handleAccessGrantList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
  payload?: AccessGrantListPayload,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "read", {
      kind: "access",
      name: "grant",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    await modelRegistry.ensureLoaded();
    const [canonicalItems, orphanedItems] = await Promise.all([
      ctx.repoContext.unifiedDataRepo.findAllForType(GRANT_MODEL_TYPE),
      ctx.repoContext.unifiedDataRepo.findAllForType(
        ModelType.create(`@${GRANT_MODEL_TYPE.normalized}`),
      ).catch(() => []),
    ]);
    const dataItems = [...canonicalItems, ...orphanedItems];

    let results: { grant: Grant; instanceName: string }[] = [];
    for (const { data, modelType, modelId } of dataItems) {
      if (data.isRenamed || data.isDeleted) continue;
      let content: Uint8Array | null;
      try {
        content = await ctx.repoContext.unifiedDataRepo.getContent(
          modelType,
          modelId,
          data.name,
        );
      } catch (error) {
        // one record the datastore could not materialise is left out of the
        // listing rather than failing it
        if (!isUnreadableContentError(error)) throw error;
        listLogger.warn(
          "Skipping unreadable {kind} record {dataName}: {error}",
          {
            kind: modelType.normalized,
            dataName: data.name,
            error: (error as Error).message,
          },
        );
        continue;
      }
      if (!content) continue;
      let attrs: Record<string, unknown>;
      try {
        attrs = JSON.parse(new TextDecoder().decode(content)) as Record<
          string,
          unknown
        >;
      } catch {
        continue;
      }
      const parsed = GrantSchema.safeParse(attrs);
      if (parsed.success && parsed.data.state === "active") {
        results.push({
          grant: parsed.data,
          instanceName: data.tags["modelName"] ?? "",
        });
      }
    }

    if (payload?.subject) {
      results = results.filter((r) =>
        `${r.grant.subject.kind}:${r.grant.subject.name}` === payload.subject
      );
    }
    if (payload?.resource) {
      const sel = parseResourceSelector(payload.resource);
      results = results.filter((r) =>
        r.grant.resource.kind === sel.kind &&
        r.grant.resource.pattern === sel.pattern
      );
    }

    const subjectDisplayNames: Record<string, string> = {};
    const unresolvedSubs = new Set<string>();

    for (const r of results) {
      if (r.grant.subject.kind !== "user") continue;
      const sub = r.grant.subject.name;
      if (ctx.resolvedUserNames?.[sub]) {
        subjectDisplayNames[sub] = ctx.resolvedUserNames[sub];
      } else {
        unresolvedSubs.add(sub);
      }
    }

    if (unresolvedSubs.size > 0) {
      const libCtx = handlerLibSwampContext(ctx);
      // display names only, so tokens of every namespace count
      const { query } = createServerTokenListDeps(ctx.repoContext);
      await consumeStream(
        serverTokenList(libCtx, { query }),
        withDefaults({
          completed: (e) => {
            for (const token of e.data.tokens) {
              const tokenSub = token.principalId.startsWith("user:")
                ? token.principalId.slice(5)
                : token.principalId;
              // `access token mint` without --email stores the principal itself
              // as principalEmail; that is no display name and the renderer
              // would print it as user:user:<sub>
              const isPrincipalItself =
                token.principalEmail === token.principalId ||
                token.principalEmail === tokenSub;
              if (
                !isPrincipalItself &&
                unresolvedSubs.has(tokenSub) &&
                !subjectDisplayNames[tokenSub]
              ) {
                subjectDisplayNames[tokenSub] = token.principalEmail;
              }
            }
          },
        }),
      );
    }

    send(socket, {
      type: "access.grant.list",
      id: requestId,
      payload: {
        grants: results.map((r) => ({
          ...r.grant,
          instanceName: r.instanceName,
        })) as unknown as Record<string, unknown>[],
        ...(Object.keys(subjectDisplayNames).length > 0
          ? { subjectDisplayNames }
          : {}),
      },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "access_grant_list_failed", message);
  }
}

export async function handleAccessGroupList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
  payload?: AccessGroupListPayload,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "read", {
      kind: "access",
      name: "group",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    await modelRegistry.ensureLoaded();
    const [canonicalGroupItems, orphanedGroupItems] = await Promise.all([
      ctx.repoContext.unifiedDataRepo.findAllForType(GROUP_MODEL_TYPE),
      ctx.repoContext.unifiedDataRepo.findAllForType(
        ModelType.create(`@${GROUP_MODEL_TYPE.normalized}`),
      ).catch(() => []),
    ]);
    const dataItems = [...canonicalGroupItems, ...orphanedGroupItems];

    let groups: Group[] = [];
    for (const { data, modelType, modelId } of dataItems) {
      if (data.isRenamed || data.isDeleted) continue;
      let content: Uint8Array | null;
      try {
        content = await ctx.repoContext.unifiedDataRepo.getContent(
          modelType,
          modelId,
          data.name,
        );
      } catch (error) {
        // one record the datastore could not materialise is left out of the
        // listing rather than failing it
        if (!isUnreadableContentError(error)) throw error;
        listLogger.warn(
          "Skipping unreadable {kind} record {dataName}: {error}",
          {
            kind: modelType.normalized,
            dataName: data.name,
            error: (error as Error).message,
          },
        );
        continue;
      }
      if (!content) continue;
      let attrs: Record<string, unknown>;
      try {
        attrs = JSON.parse(new TextDecoder().decode(content)) as Record<
          string,
          unknown
        >;
      } catch {
        continue;
      }
      const parsed = GroupSchema.safeParse(attrs);
      if (parsed.success) {
        groups.push(parsed.data);
      }
    }

    if (payload?.name) {
      groups = groups.filter((g) => g.name === payload.name);
    }

    send(socket, {
      type: "access.group.list",
      id: requestId,
      payload: {
        groups: groups as unknown as Record<string, unknown>[],
      },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "access_group_list_failed", message);
  }
}

export async function handleAccessGroupListIdp(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "read", {
      kind: "access",
      name: "group",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    const TOKEN_DATA_NAME = "token-main";
    const records = await ctx.repoContext.dataQueryService.query(
      `modelType == "${SERVER_TOKEN_MODEL_TYPE.normalized}" && ` +
        `name == "${TOKEN_DATA_NAME}"`,
      { loadAttributes: true },
    );

    const nowMs = Date.now();
    const groupMap = new Map<
      string,
      { activeTokenCount: number; lastSeenAt: string }
    >();

    for (const record of records as DataRecord[]) {
      const parsed = ServerTokenSchema.safeParse(record.attributes);
      if (!parsed.success) continue;
      const token = parsed.data;

      if (token.state !== "active") continue;
      if (Date.parse(token.expiresAt) <= nowMs) continue;

      const tokenLastSeen = token.lastUsedAt ?? token.createdAt;

      for (const group of token.groups) {
        const existing = groupMap.get(group);
        if (existing) {
          existing.activeTokenCount += 1;
          if (tokenLastSeen > existing.lastSeenAt) {
            existing.lastSeenAt = tokenLastSeen;
          }
        } else {
          groupMap.set(group, {
            activeTokenCount: 1,
            lastSeenAt: tokenLastSeen,
          });
        }
      }
    }

    const groups: AccessGroupIdpEntry[] = [...groupMap.entries()]
      .map(([name, info]) => ({
        name,
        activeTokenCount: info.activeTokenCount,
        lastSeenAt: info.lastSeenAt,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    send(socket, {
      type: "access.group.list-idp",
      id: requestId,
      payload: { groups },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "access_group_list_idp_failed", message);
  }
}

export async function handleAccessCheck(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: AccessCheckPayload,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    if (!ctx.policySnapshotLoader) {
      sendError(
        socket,
        requestId,
        "access_not_configured",
        "Access control is not configured on this server",
      );
      return;
    }

    const targetPrincipal = parsePrincipal(payload.subject);
    const actionResult = ActionSchema.safeParse(payload.action);
    if (!actionResult.success) {
      sendError(
        socket,
        requestId,
        "invalid_action",
        `Invalid action "${payload.action}": must be one of ${ACTION_LIST}`,
      );
      return;
    }

    const resource = parseResourceSelector(payload.resource);
    const isSelfCheck = principal !== null &&
      principal.kind === targetPrincipal.kind &&
      principal.id === targetPrincipal.id;
    // the caller's own memberships come from its session; for another subject
    // the server knows none, so only memberships the request simulates are used
    const simulatedCollectives = stringList(payload.collectives);
    const simulatedGroups = stringList(payload.groups);
    const collectives = isSelfCheck
      ? getConnectionCollectives(socket)
      : simulatedCollectives ?? [];
    const groups = isSelfCheck
      ? getConnectionGroups(socket)
      : simulatedGroups ?? [];
    // a service principal has no memberships to omit
    const omittedMemberships = isSelfCheck ||
        targetPrincipal.kind === "service"
      ? []
      : [
        ...(simulatedGroups === undefined ? ["IdP-group"] : []),
        ...(simulatedCollectives === undefined ? ["collective"] : []),
      ];
    const service = ctx.policySnapshotLoader.decisionService;
    const explained = await explainedResource(
      ctx,
      resource.kind,
      resource.pattern,
      payload.method ? { methodName: payload.method } : {},
    );
    const targetAccessPrincipal = {
      principal: targetPrincipal,
      collectives,
      groups,
      // another subject is explained as direct: a request cannot name a client
      client: isSelfCheck ? getConnectionClient(socket) : undefined,
      delegation: isSelfCheck ? getConnectionDelegation(socket) : undefined,
      agent: isSelfCheck ? getConnectionAgent(socket) : undefined,
    };
    const decisions = service.explain(
      targetAccessPrincipal,
      actionResult.data,
      explainedForAction(explained, actionResult.data),
    );
    const runVaultAccess = runVaultAccessReport(
      service,
      targetAccessPrincipal,
      actionResult.data,
      resource.pattern,
      explained,
      omittedMemberships,
    );

    send(socket, {
      type: "access.check",
      id: requestId,
      payload: {
        subject: payload.subject,
        action: payload.action,
        resource: payload.resource,
        collectives: [...collectives],
        groups: [...groups],
        decisions: decisions as unknown as Record<string, unknown>[],
        ...(payload.method ? { method: payload.method } : {}),
        approveRequiresExplicitGrant: !service.runImpliesApprove,
        signalRequiresExplicitGrant: !service.runImpliesSignal,
        tagRequiresExplicitGrant: !service.writeImpliesTag,
        ...(runVaultAccess ? { runVaultAccess } : {}),
      },
    });
    return;
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "access_check_failed", message);
    return;
  }
}

/** as the CLI reads them: the first decides, unless a condition is still open */
export function verdictOf(decisions: readonly AccessDecision[]): AccessVerdict {
  const first = decisions[0];
  if (first === undefined || first.effect === "deny") return "no";
  const open = first.dependsOn !== undefined ||
    decisions.some((d) => d.effect === "deny" && d.dependsOn !== undefined);
  return open ? "depends" : "yes";
}

function strictest(verdicts: readonly AccessVerdict[]): AccessVerdict {
  if (verdicts.includes("no")) return "no";
  return verdicts.includes("depends") ? "depends" : "yes";
}

export async function handleAccessCanI(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: AccessCanIPayload,
  principal: Principal | null,
): Promise<void> {
  if (!principal) {
    sendError(
      socket,
      requestId,
      "unauthorized",
      "can-i requires an authenticated connection — use --token or swamp auth server-login",
    );
    return;
  }

  try {
    if (!ctx.policySnapshotLoader) {
      sendError(
        socket,
        requestId,
        "access_not_configured",
        "Access control is not configured on this server",
      );
      return;
    }

    const snapshot = ctx.policySnapshotLoader.snapshot;
    const collectives = getConnectionCollectives(socket);
    const groups = getConnectionGroups(socket);
    const accessPrincipal = {
      principal,
      collectives,
      groups,
      client: getConnectionClient(socket),
      delegation: getConnectionDelegation(socket),
      agent: undefined,
    };
    const agent = getConnectionAgent(socket);
    if (agent !== undefined && !(payload.action && payload.resource)) {
      sendError(
        socket,
        requestId,
        "invalid_request",
        "An agent asks about one action on one resource; it is never given a list of grants",
      );
      return;
    }
    const principalStr = principalToString(principal);

    if (payload.action && payload.resource) {
      const actionResult = ActionSchema.safeParse(payload.action);
      if (!actionResult.success) {
        sendError(
          socket,
          requestId,
          "invalid_action",
          `Invalid action "${payload.action}": must be one of ${ACTION_LIST}`,
        );
        return;
      }

      const resource = parseResourceSelector(payload.resource);
      const fields: Record<string, unknown> = {};
      if (payload.method) {
        fields.methodName = payload.method;
      }
      const service = ctx.policySnapshotLoader.decisionService;
      const explained = await explainedResource(
        ctx,
        resource.kind,
        resource.pattern,
        fields,
      );
      const asked = explainedForAction(explained, actionResult.data);
      const decisions = service.explain(
        accessPrincipal,
        actionResult.data,
        asked,
      );
      if (agent !== undefined) {
        const second = service.alsoHeldTo(agent);
        const people = [
          decisions,
          ...(second
            ? [service.explain(second, actionResult.data, asked)]
            : []),
        ];
        const callerMay = strictest(people.map(verdictOf));
        const own = service.explain(
          { ...accessPrincipal, agent },
          actionResult.data,
          asked,
        );
        send(socket, {
          type: "access.can-i",
          id: requestId,
          payload: {
            action: actionResult.data,
            resource: payload.resource,
            ...(payload.method ? { method: payload.method } : {}),
            callerMay,
            agentMay: strictest([callerMay, verdictOf(own)]),
          },
        });
        return;
      }
      const runVaultAccess = runVaultAccessReport(
        service,
        accessPrincipal,
        actionResult.data,
        resource.pattern,
        explained,
      );

      send(socket, {
        type: "access.can-i",
        id: requestId,
        payload: {
          principal: principalStr,
          ...(payload.method ? { method: payload.method } : {}),
          decisions: decisions.map((d) => ({
            action: payload.action!,
            resource: payload.resource!,
            effect: d.effect,
            grantId: d.grantId,
            via: `${d.subject.kind}:${d.subject.name}`,
            ...(d.condition ? { condition: d.condition } : {}),
            ...(d.impliedBy ? { impliedBy: d.impliedBy } : {}),
            ...(d.dependsOn ? { dependsOn: d.dependsOn } : {}),
            ...(d.adminFallback ? { adminFallback: d.adminFallback } : {}),
          })),
          approveRequiresExplicitGrant: !service.runImpliesApprove,
          signalRequiresExplicitGrant: !service.runImpliesSignal,
          tagRequiresExplicitGrant: !service.writeImpliesTag,
          ...(runVaultAccess ? { runVaultAccess } : {}),
        },
      });
    } else {
      const subjects: string[] = [principalStr];
      const localGroups = snapshot.groupsForPrincipal(principalStr);
      for (const groupName of localGroups) {
        subjects.push(`group:${groupName}`);
      }
      for (const group of groups) {
        subjects.push(`idp-group:${group}`);
      }
      for (const collective of collectives) {
        subjects.push(`collective:${collective}`);
      }

      const grants = snapshot.grantsForSubjects(subjects);
      const service = ctx.policySnapshotLoader.decisionService;
      send(socket, {
        type: "access.can-i",
        id: requestId,
        payload: {
          principal: principalStr,
          approveRequiresExplicitGrant: !service.runImpliesApprove,
          signalRequiresExplicitGrant: !service.runImpliesSignal,
          tagRequiresExplicitGrant: !service.writeImpliesTag,
          decisions: grants.flatMap((g) =>
            service.actionsCoveredBy(g).filter(({ action: a }) =>
              service.grantUsableThroughClient(accessPrincipal, g, a)
            ).map(({ action: a, impliedBy }) => ({
              action: a,
              resource: `${g.resource.kind}:${g.resource.pattern}`,
              effect: g.effect,
              grantId: g.id,
              via: `${g.subject.kind}:${g.subject.name}`,
              ...(g.condition ? { condition: g.condition } : {}),
              ...(g.methods && g.methods.length > 0
                ? { methods: g.methods }
                : {}),
              ...(impliedBy ? { impliedBy } : {}),
            }))
          ),
          ...(adminFallbackDecision(service, accessPrincipal)
            ? { adminFallback: true }
            : {}),
        },
      });
    }
    return;
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "access_can_i_failed", message);
    return;
  }
}

function formatGrantFileErrors(errors: GrantFileError[]): string[] {
  return errors.map((e) => {
    const loc = e.entryIndex !== undefined
      ? `${e.filename} entry ${e.entryIndex + 1}`
      : e.filename;
    return `${loc}: ${e.message}`;
  });
}

export async function handleAccessReload(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  const logger = getSwampLogger(["access", "reload"]);
  const who = principal ? `${principal.kind}:${principal.id}` : "anonymous";
  logger.info`Access policy reload requested by ${who}`;

  try {
    if (!ctx.policySnapshotLoader) {
      sendError(
        socket,
        requestId,
        "access_not_configured",
        "Access control is not configured on this server",
      );
      return;
    }

    const grantsDir = join(ctx.repoDir, "grants");
    const fileResults = await readGrantFiles(grantsDir, validateGrantCondition);
    const allErrors = collectErrors(fileResults);

    if (allErrors.length > 0) {
      send(socket, {
        type: "access.reload",
        id: requestId,
        payload: {
          success: false,
          grantCount: 0,
          groupCount: 0,
          errors: formatGrantFileErrors(allErrors),
        },
      });
      return;
    }

    const parsed = new Map<string, ParsedGrantSource>();
    for (const [filename, result] of fileResults) {
      parsed.set(filename, { filename, entries: result.entries });
    }

    if (ctx.grantsFile) {
      const load = await readGrantsFileSource(ctx.grantsFile, {
        validateCondition: validateGrantCondition,
      });
      if (load.status !== "loaded") {
        logger
          .error`Failed to read external grants file ${ctx.grantsFile}: ${load.cause}`;
        allErrors.push({
          filename: "external-grants-file",
          message: "Failed to read external grants file",
        });
      } else if (load.file.result !== null) {
        if (load.file.result.errors.length > 0) {
          for (const e of load.file.result.errors) {
            allErrors.push({ ...e, filename: "external-grants-file" });
          }
        } else {
          parsed.set(GRANTS_FILE_SOURCE_NAME, {
            filename: "external-grants-file",
            entries: load.file.result.entries,
          });
        }
      }

      if (allErrors.length > 0) {
        send(socket, {
          type: "access.reload",
          id: requestId,
          payload: {
            success: false,
            grantCount: 0,
            groupCount: 0,
            errors: formatGrantFileErrors(allErrors),
          },
        });
        return;
      }
    }

    if (ctx.grantsDir) {
      const load = await readGrantsDirSource(ctx.grantsDir, {
        validateCondition: validateGrantCondition,
      });
      if (load.status === "missing" || load.status === "unreadable") {
        logger
          .error`Failed to read external grants directory ${ctx.grantsDir}: ${load.cause}`;
        allErrors.push({
          filename: "external-grants-dir",
          message: "Failed to read external grants directory",
        });
      } else if (load.status === "loaded") {
        for (const file of load.files) {
          if (file.readError !== undefined) {
            logger
              .error`Failed to read external grants dir file ${file.path}: ${file.readError}`;
            allErrors.push({
              filename: file.path,
              message: `Failed to read: ${file.readError}`,
            });
          } else if (file.result !== null) {
            if (file.result.errors.length > 0) {
              for (const e of file.result.errors) allErrors.push(e);
            } else {
              parsed.set(file.sourceName, {
                filename: file.path,
                entries: file.result.entries,
              });
            }
          }
        }
      }

      if (allErrors.length > 0) {
        send(socket, {
          type: "access.reload",
          id: requestId,
          payload: {
            success: false,
            grantCount: 0,
            groupCount: 0,
            errors: formatGrantFileErrors(allErrors),
          },
        });
        return;
      }
    }

    // every source loaded, or the reload stopped above, so this resolve may
    // forget the pins of names no file names any more
    const resolution = await resolveGrantFileUsernames(
      parsed,
      ctx.grantUsernameResolver ??
        unresolvableUsernames("username subjects are not resolved here"),
      { complete: true },
    );
    const validEntries = new Map<
      string,
      import("../../domain/access/grant_file.ts").GrantFileEntry[]
    >();
    for (const [source, resolved] of resolution.sources) {
      for (const error of resolved.errors) allErrors.push(error);
      validEntries.set(source, resolved.entries);
    }
    if (allErrors.length > 0) {
      send(socket, {
        type: "access.reload",
        id: requestId,
        payload: {
          success: false,
          grantCount: 0,
          groupCount: 0,
          errors: formatGrantFileErrors(allErrors),
        },
      });
      return;
    }
    if (ctx.resolvedUserNames) {
      Object.assign(ctx.resolvedUserNames, resolution.usernamesBySub);
    }

    const autoDefRepo = new YamlDefinitionRepository(
      ctx.repoDir,
      ctx.repoContext.eventBus,
      ctx.repoContext.autoDefinitionsDir,
      false,
      ctx.repoContext.markDirty,
    );
    // re-mark written paths just before the push: repositories mark each path
    // before writing it, and a push landing in between takes the path as a
    // delete and clears the mark. The sync gate keeps run pushes out.
    const grantWrites = createGrantWriteTracking(
      ctx.repoContext.definitionRepo,
      autoDefRepo,
      ctx.repoContext.unifiedDataRepo,
      ctx.repoContext.eventBus,
    );

    // reconcile writes run in a root unit with no push so their marks stage
    // into it; the push below opens its own root once this one has ended
    const reconcileResult = await runInRootUnitOfWork(
      ctx.repoContext,
      { flush: undefined },
      () => reconcileAllFileGrants(validEntries, grantWrites.fileGrantStore),
    );
    const writtenPaths = grantWrites.takeWrittenPaths();

    const fileResultList: AccessReloadFileResult[] = [];
    for (const [filename, perFile] of reconcileResult.perFile) {
      const entries = validEntries.get(filename);
      fileResultList.push({
        filename,
        entryCount: entries?.length ?? 0,
        created: perFile.created,
        revoked: perFile.revoked,
        reactivated: perFile.reactivated,
        unchanged: perFile.unchanged,
      });
    }

    if (ctx.syncService) {
      const namespace = isCustomDatastoreConfig(ctx.datastoreConfig)
        ? ctx.datastoreConfig.namespace
        : undefined;
      try {
        // per path, not bare: a bare markDirty() makes every reload's push a
        // walk of the whole cache; a reload that changed nothing marks nothing
        // and still pushes
        const syncService = ctx.syncService;
        await stageWritesThenPush(ctx.repoContext, writtenPaths, {
          flush: () =>
            pushNamespace(
              syncService,
              namespace,
              pushBoundOf(ctx.datastoreConfig),
            ),
        });
      } catch (error) {
        logger
          .warn`Remote access data push failed, proceeding with local reload: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
      try {
        const pulled = await ctx.syncService.pullChanged({
          subdirs: [...ACCESS_DATA_SUBDIRS],
          namespace,
        });
        if (typeof pulled === "number" && pulled > 0) {
          logger
            .info`Pulled ${pulled} access data file(s) from remote datastore`;
          ctx.repoContext.catalogStore.invalidate();
        }
      } catch (error) {
        logger
          .warn`Remote access data pull failed, proceeding with local reload: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }

    const snapshotResult = await ctx.policySnapshotLoader.loadWithCounts();

    logger
      .info`Access policy reload completed: ${snapshotResult.grantCount} grant(s), ${snapshotResult.groupCount} group(s) (requested by ${who})`;

    send(socket, {
      type: "access.reload",
      id: requestId,
      payload: {
        success: true,
        grantCount: snapshotResult.grantCount,
        groupCount: snapshotResult.groupCount,
        filesProcessed: reconcileResult.filesProcessed,
        fileResults: fileResultList.length > 0 ? fileResultList : undefined,
      },
    });
  } catch (error) {
    logger.error`Access policy reload failed (requested by ${who}): ${error}`;
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "access_reload_failed", message);
  }
}

export async function handleAccessIntegrationList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  try {
    let result: Record<string, unknown> | undefined;
    await consumeStream(
      integrationList(
        handlerLibSwampContext(ctx),
        createIntegrationListDeps(ctx.repoContext.dataQueryService),
      ),
      withDefaults({
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new Error(e.error.message);
        },
      }),
    );
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    send(socket, {
      type: "access.integration.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    sendError(
      socket,
      requestId,
      "access_integration_list_failed",
      sanitizeErrorForClient(error),
    );
  }
}

const DELEGATION_RESOURCE = { kind: "access", name: "*", fields: {} } as const;

export async function handleAccessDelegationList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: AccessDelegationListPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      DELEGATION_RESOURCE,
      ctx,
    ).allowed
  ) return;

  try {
    let result: Record<string, unknown> | undefined;
    await consumeStream(
      delegationList(
        handlerLibSwampContext(ctx),
        createDelegationListDeps(ctx.repoContext.dataQueryService),
        payload as DelegationListInput,
      ),
      withDefaults({
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new Error(e.error.message);
        },
      }),
    );
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    send(socket, {
      type: "access.delegation.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    sendError(
      socket,
      requestId,
      "access_delegation_list_failed",
      sanitizeErrorForClient(error),
    );
  }
}

/**
 * not cancellable: the store's write is published or rolled back as one, and
 * the leader's link service tells swamp-club afterwards
 */
export async function handleAccessDelegationEnd(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: AccessDelegationEndPayload,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "admin",
      DELEGATION_RESOURCE,
      ctx,
    ).allowed
  ) return;
  const store = ctx.delegationStore;
  if (store === undefined) {
    sendError(
      socket,
      requestId,
      "delegations_unavailable",
      "This server does not hold delegations; send the request to the leader",
    );
    return;
  }
  try {
    const nowMs = Date.now();
    const outcome = await endLocally(
      store,
      payload.id,
      OPERATOR_END_CAUSE,
      nowMs,
      ctx.delegationAudit,
    );
    if (outcome === null) {
      sendError(
        socket,
        requestId,
        "delegation_not_found",
        `Delegation '${payload.id}' does not exist`,
      );
      return;
    }
    const data: DelegationEndData = {
      delegation: delegationView(outcome.record),
      alreadyEnded: !outcome.changed,
    };
    send(socket, {
      type: "access.delegation.end",
      id: requestId,
      payload: { data: data as unknown as Record<string, unknown> },
    });
  } catch (error) {
    sendError(
      socket,
      requestId,
      "access_delegation_end_failed",
      sanitizeErrorForClient(error),
    );
  }
}

export async function handleAccessTokenList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      TOKEN_LIST_RESOURCE,
      ctx,
    ).allowed
  ) return;

  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createServerTokenListDeps(ctx.repoContext);

    let result: Record<string, unknown> | undefined;
    await consumeStream(
      serverTokenList(libCtx, deps),
      withDefaults({
        completed: (e) => {
          result = e.data as unknown as Record<string, unknown>;
        },
        error: (e) => {
          throw new Error(e.error.message);
        },
      }),
    );

    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }

    send(socket, {
      type: "access.token.list",
      id: requestId,
      payload: { data: result ?? {} },
    });
  } catch (error) {
    const message = sanitizeErrorForClient(error);
    sendError(socket, requestId, "access_token_list_failed", message);
  }
}

export async function handleAccessTokenReveal(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: AccessTokenRevealPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  // registered until nothing more is logged here, so a failed send that
  // echoes the reply is masked too
  let redactorHandle: string | undefined;
  try {
    const libCtx = handlerLibSwampContext(ctx);
    const deps = createServerTokenRevealDeps(
      ctx.repoContext,
      await VaultService.fromRepository(ctx.repoDir, {
        vaultsDir: ctx.vaultsDir,
      }),
    );

    let revealed: ServerTokenRevealData | undefined;
    let refusal: SwampError | undefined;
    await consumeStream(
      serverTokenReveal(libCtx, deps, payload.name, {
        refuseLoginTokens: true,
      }),
      withDefaults({
        completed: (e) => {
          revealed = e.data;
        },
        error: (e) => {
          refusal = e.error;
        },
      }),
    );

    if (revealed !== undefined) {
      const redactor = new SecretRedactor();
      redactor.addSecret(revealed.token);
      redactor.addSecret(revealed.token.slice(revealed.name.length + 1));
      redactorHandle = runFileSink.registerRedactor(redactor);
    }
    if (controller.signal.aborted) {
      sendError(socket, requestId, "cancelled", "Operation was cancelled");
      return;
    }
    if (refusal !== undefined) {
      sendError(
        socket,
        requestId,
        refusal.code,
        sanitizeErrorForClient(new Error(refusal.message)),
      );
      return;
    }
    if (revealed === undefined) {
      sendError(
        socket,
        requestId,
        "access_token_reveal_failed",
        `Revealing token '${payload.name}' ended without completing`,
      );
      return;
    }
    send(socket, {
      type: "access.token.reveal",
      id: requestId,
      payload: { data: revealed as unknown as Record<string, unknown> },
    });
  } catch (error) {
    revealLogger.warn`Revealing token ${payload.name} failed: ${error}`;
    try {
      sendError(
        socket,
        requestId,
        "access_token_reveal_failed",
        sanitizeErrorForClient(error),
      );
    } catch (sendFailure) {
      revealLogger
        .warn`Could not report the failed reveal of ${payload.name}: ${sendFailure}`;
    }
  } finally {
    runFileSink.unregisterRedactor(redactorHandle);
  }
}

/**
 * called around the sync gate because a replica must never wait on a
 * distributed lock while holding the gate; a caller about to be refused takes
 * no lock, so only an admin can make serve create or wait on one
 */
export async function withServerTokenWriteLock(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
  tokenIdOrName: string,
  fn: () => Promise<void>,
): Promise<void> {
  const admin = wouldAuthorize(socket, principal, "admin", {
    kind: "access",
    name: "*",
    fields: {},
  }, ctx);
  if (!admin) return await fn();

  // until the handler starts nothing has replied, so a failure to resolve or
  // take the lock is answered here; once started it replies to its own failures
  let started = false;
  try {
    // rotate and revoke accept a definition id; lock the name it resolves to so
    // they exclude the same token's writers by name
    const tokenName = await serverTokenLockName(
      ctx.repoContext.definitionRepo,
      tokenIdOrName,
    );
    await withServerTokenLock(ctx.datastoreConfig, tokenName, () => {
      started = true;
      return fn();
    });
  } catch (error) {
    if (started) throw error;
    if (error instanceof LockTimeoutError) {
      // the code and details serve's other lock timeouts carry, so a client
      // retries this one the same way
      sendError(socket, requestId, "lock_timeout", error.message, {
        retryable: true,
        exceptionType: "LockTimeoutError",
      });
      return;
    }
    sendError(
      socket,
      requestId,
      "access_token_lock_failed",
      sanitizeErrorForClient(error),
    );
  }
}

/**
 * a failed pull fails the request: writing over a stale record is what the lock
 * exists to prevent
 */
async function pullBeforeTokenWrite(ctx: ConnectionContext): Promise<void> {
  if (!ctx.syncService) return;
  const namespace = isCustomDatastoreConfig(ctx.datastoreConfig)
    ? ctx.datastoreConfig.namespace
    : undefined;
  const pulled = await ctx.syncService.pullChanged({ namespace });
  if (pulled !== 0) ctx.repoContext.catalogStore.invalidate();
}

/** undefined, which ends every session of the name, when it cannot be read */
async function mintTimeOf(
  ctx: ConnectionContext,
  token: Pick<ServerTokenRevokeData, "name" | "definitionId">,
): Promise<string | undefined> {
  try {
    return (await readServerTokenRecordOf(ctx.repoContext, token.definitionId))
      ?.createdAt;
  } catch (error) {
    revokeLogger.warn(
      "Could not read revoked token {name}; closing all sessions of the name: {error}",
      {
        name: token.name,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return undefined;
  }
}

export async function handleAccessTokenRevoke(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: AccessTokenRevokePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        await pullBeforeTokenWrite(ctx);
        const libCtx = handlerLibSwampContext(ctx);
        const deps = await createServerTokenRevokeDeps(
          libCtx,
          ctx.repoDir,
          ctx.repoContext,
        );

        let result: ServerTokenRevokeData | undefined;
        await consumeStream(
          serverTokenRevoke(libCtx, deps, { name: payload.name }),
          withDefaults({
            completed: (e) => {
              result = e.data;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          }),
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
        } else {
          send(socket, {
            type: "access.token.revoke",
            id: requestId,
            payload: { data: { ...result } },
          });
        }

        if (result === undefined) return;
        // a shadowed token ends only the sessions of its own mint
        const onlyCreatedAt = result.resolution === "shadowed"
          ? await mintTimeOf(ctx, result)
          : undefined;

        // the revoke is persisted even if the request was cancelled, so the
        // sessions end; runs after the reply so a caller revoking their own
        // token still gets it
        terminateTokenSessions(result.name, {
          onlyCreatedAt,
          code: 4003,
          reason: TOKEN_REVOKED_REASON,
          cause: "revoked",
          initiatedBy: initiatorOf(principal, ctx),
          client: getConnectionClient(socket),
          requestId,
          audit: { emitter: ctx.auditEmitter, instanceId: ctx.instanceId },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "access_token_revoke_failed", message);
      }
    },
  );
}

export async function handleAccessTokenRotate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: AccessTokenRotatePayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        await pullBeforeTokenWrite(ctx);
        const libCtx = handlerLibSwampContext(ctx);
        const deps = await createServerTokenRotateDeps(
          libCtx,
          ctx.repoDir,
          ctx.repoContext,
        );

        let result: ServerTokenRotateData | undefined;
        await consumeStream(
          serverTokenRotate(libCtx, deps, {
            name: payload.name,
            durationMs: payload.durationMs,
          }),
          withDefaults({
            completed: (e) => {
              result = e.data;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          }),
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
        } else {
          send(socket, {
            type: "access.token.rotate",
            id: requestId,
            payload: { data: { ...result } },
          });
        }

        // the rotation is persisted even if the request was cancelled
        await terminateRotatedSessions(
          result?.name ?? payload.name,
          ctx,
          requestId,
          principal,
          getConnectionClient(socket),
        );
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "access_token_rotate_failed", message);
      }
    },
  );
}

function initiatorOf(
  principal: Principal | null,
  ctx: ConnectionContext,
): string {
  return principal ? resolveDisplayPrincipal(principal, ctx) : "system";
}

/**
 * sessions opened with the replacement are kept by excluding the new mint's
 * createdAt; if the new record cannot be read every session of the name closes,
 * since a holder of the new credential can reconnect
 */
async function terminateRotatedSessions(
  name: string,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
  client: string | undefined,
): Promise<void> {
  let newMint: string | undefined;
  try {
    newMint = (await readServerTokenRecord(ctx.repoContext, name)).createdAt;
  } catch (error) {
    rotateLogger.warn(
      "Could not read rotated token {name}; closing all of its sessions: {error}",
      { name, error: error instanceof Error ? error.message : String(error) },
    );
  }
  terminateTokenSessions(name, {
    exceptCreatedAt: newMint,
    code: 4003,
    reason: TOKEN_ROTATED_REASON,
    cause: "rotated",
    initiatedBy: initiatorOf(principal, ctx),
    client,
    requestId,
    audit: { emitter: ctx.auditEmitter, instanceId: ctx.instanceId },
  });
}

export async function handleAccessTokenMint(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: AccessTokenMintPayload,
  controller: AbortController,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(socket, requestId, principal, "admin", {
      kind: "access",
      name: "*",
      fields: {},
    }, ctx).allowed
  ) return;

  await runInRootUnitOfWork(
    ctx.repoContext,
    { flush: () => pushChangedToRemote(ctx) },
    async () => {
      try {
        await pullBeforeTokenWrite(ctx);
        const libCtx = handlerLibSwampContext(ctx);
        const deps = await createServerTokenCreateDeps(
          libCtx,
          ctx.repoDir,
          ctx.repoContext,
        );

        let result: Record<string, unknown> | undefined;
        await consumeStream(
          serverTokenCreate(libCtx, deps, {
            name: payload.name,
            principalId: payload.principalId,
            principalEmail: payload.principalEmail,
            durationMs: payload.durationMs,
            // serve always registers the control-plane vault at boot, so name
            // it explicitly; leaving it unset makes resolveVaultName count
            // _token-secrets alongside any user vault and fail with Multiple
            // vaults
            vaultName: TOKEN_SECRETS_VAULT_NAME,
          }),
          withDefaults({
            completed: (e) => {
              result = e.data as unknown as Record<string, unknown>;
            },
            error: (e) => {
              throw new Error(e.error.message);
            },
          }),
        );

        if (controller.signal.aborted) {
          sendError(socket, requestId, "cancelled", "Operation was cancelled");
          return;
        }

        send(socket, {
          type: "access.token.mint",
          id: requestId,
          payload: { data: result ?? {} },
        });
      } catch (error) {
        const message = sanitizeErrorForClient(error);
        sendError(socket, requestId, "access_token_mint_failed", message);
      }
    },
  );
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === "string");
}

function runVaultMethodOf(
  explained: AccessResource,
): RunVaultMethod | undefined {
  const method = explained.fields.methodName;
  return RUN_VAULT_METHODS.find((m) => m === method);
}

/**
 * reported beside the request decision so one check answers both; a wildcard,
 * another kind or another action has none. omittedMemberships names memberships
 * the decision was made without
 */
function runVaultAccessReport(
  service: GrantBasedAccessDecisionService,
  principal: AccessPrincipal,
  action: Action,
  pattern: string,
  explained: AccessResource,
  omittedMemberships: readonly string[] = [],
): RunVaultAccessReport | undefined {
  if (explained.kind !== "vault" || pattern.includes("*")) return undefined;
  if (action !== "read" && action !== "write") return undefined;
  let decision;
  try {
    decision = decideRunVaultAccess(
      service,
      // a run's own decisions read no client
      { ...principal, client: undefined },
      explained.name,
      action,
      runVaultMethodOf(explained),
    );
  } catch (error) {
    // the run-time line is extra; failing to compute it must not cost the
    // caller the request decision
    runVaultLogger.warn("Could not decide the run-time vault access: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
  return {
    vault: explained.name,
    action,
    allowed: decision.allowed,
    restricted: decision.restricted,
    rule: decision.rule,
    reason: omittedMemberships.length > 0
      ? `${decision.reason} (${
        omittedMemberships.join(" and ")
      } memberships are not included: the server knows them only for the caller's own session)`
      : decision.reason,
    ...(decision.grantId !== undefined ? { grantId: decision.grantId } : {}),
    ...(principal.principal.kind === "service"
      ? { triggerScope: "every scheduled or webhook run" }
      : {}),
  };
}

function explainedResource(
  ctx: ConnectionContext,
  kind: ResourceKind,
  pattern: string,
  extraFields: Record<string, unknown>,
): Promise<AccessResource> {
  return explainedAccessResource(ctx.repoContext, kind, pattern, extraFields);
}

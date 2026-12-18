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

import type { AccessResource } from "../../domain/access/access_decision_service.ts";
import type { Action } from "../../domain/access/action.ts";
import type { Principal } from "../../domain/access/principal.ts";
import type { FederationAdminEvent } from "../../libswamp/serve/federation_admin.ts";
import { hubLinkGet } from "../../libswamp/serve/hub_link_get.ts";
import { memberGet } from "../../libswamp/serve/member_get.ts";
import { memberList } from "../../libswamp/serve/member_list.ts";
import { memberRemove } from "../../libswamp/serve/member_remove.ts";
import { memberTokenCreate } from "../../libswamp/serve/member_token_create.ts";
import { memberTokenList } from "../../libswamp/serve/member_token_list.ts";
import { memberTokenRevoke } from "../../libswamp/serve/member_token_revoke.ts";
import { shareGet, type ShareGetData } from "../../libswamp/serve/share_get.ts";
import { shareList } from "../../libswamp/serve/share_list.ts";
import { SERVE_SHARE_MODEL_TYPE } from "../../domain/models/serve/serve_share_names.ts";
import { MemberName } from "../../domain/serve/member_name.ts";
import { contentPieces } from "../data_get_parts.ts";
import type {
  FederationNamePayload,
  FederationShareGetInPartsPayload,
  FederationShareListPayload,
  FederationTokenCreatePayload,
  ServerMessage,
} from "../protocol.ts";
import { canonicalResources } from "./resource_resolution.ts";
import {
  authorizeOrReject,
  type ConnectionContext,
  handlerLibSwampContext,
  recordAuditedResource,
  sanitizeErrorForClient,
  send,
  sendError,
} from "./shared.ts";

/** one resource for the whole roster, so a grant can name who runs federation without `access:*` */
export const FEDERATION_RESOURCE: AccessResource = {
  kind: "access",
  name: "swamp/federation",
  fields: {},
};

type FederationReply = Extract<
  ServerMessage,
  { type: `federation.${string}` }
>;

type Hub = NonNullable<ConnectionContext["federationHub"]>;

interface AnswerOptions<T> {
  /** runs after the federation check and before the request; false when it has already replied */
  readonly admit?: (hub: Hub) => Promise<boolean>;
  /** replaces the single reply, for a request that answers in parts */
  readonly respond?: (data: T) => void;
}

async function answer<T, R extends FederationReply>(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
  action: Action,
  type: R["type"],
  run: (deps: { admin: Hub }) => AsyncGenerator<FederationAdminEvent<T>>,
  reply: (data: T) => R["payload"],
  options: AnswerOptions<T> = {},
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      action,
      FEDERATION_RESOURCE,
      ctx,
    ).allowed
  ) return;
  const hub = ctx.federationHub;
  if (hub === undefined) {
    sendError(
      socket,
      requestId,
      "unsupported_operation",
      "This server is not a federation hub",
    );
    return;
  }
  try {
    if (options.admit !== undefined && !(await options.admit(hub))) return;
    for await (const event of run({ admin: hub })) {
      if (event.kind === "error") {
        sendError(
          socket,
          requestId,
          event.error.code,
          sanitizeErrorForClient(new Error(event.error.message)),
        );
        return;
      }
      if (event.kind === "completed") {
        if (options.respond !== undefined) {
          options.respond(event.data);
          return;
        }
        send(socket, {
          type,
          id: requestId,
          payload: reply(event.data),
        } as FederationReply);
        return;
      }
    }
  } catch (error) {
    sendError(
      socket,
      requestId,
      "federation_request_failed",
      sanitizeErrorForClient(error),
    );
  }
}

export function handleFederationMemberList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
): Promise<void> {
  return answer(
    socket,
    ctx,
    requestId,
    principal,
    "read",
    "federation.member.list",
    (deps) => memberList(handlerLibSwampContext(ctx), deps),
    (data) => ({ members: data.members, now: data.now }),
  );
}

export function handleFederationMemberGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: FederationNamePayload,
  principal: Principal | null,
): Promise<void> {
  return answer(
    socket,
    ctx,
    requestId,
    principal,
    "read",
    "federation.member.get",
    (deps) =>
      memberGet(handlerLibSwampContext(ctx), deps, { name: payload.name }),
    (data) => ({ member: data.member, now: data.now }),
  );
}

/** the hub's own write opens its root unit of work, so this runs outside one */
export function handleFederationMemberRemove(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: FederationNamePayload,
  principal: Principal | null,
): Promise<void> {
  return answer(
    socket,
    ctx,
    requestId,
    principal,
    "admin",
    "federation.member.remove",
    (deps) =>
      memberRemove(handlerLibSwampContext(ctx), deps, { name: payload.name }),
    (data) => ({ member: data.member }),
  );
}

export function handleFederationTokenCreate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: FederationTokenCreatePayload,
  principal: Principal | null,
): Promise<void> {
  return answer(
    socket,
    ctx,
    requestId,
    principal,
    "admin",
    "federation.token.create",
    (deps) =>
      memberTokenCreate(handlerLibSwampContext(ctx), deps, {
        name: payload.name,
        durationMs: payload.durationMs,
      }),
    (data) => ({ token: data.token, joinToken: data.joinToken }),
  );
}

export function handleFederationTokenList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
): Promise<void> {
  return answer(
    socket,
    ctx,
    requestId,
    principal,
    "admin",
    "federation.token.list",
    (deps) => memberTokenList(handlerLibSwampContext(ctx), deps),
    (data) => ({ tokens: data.tokens }),
  );
}

export function handleFederationTokenRevoke(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: FederationNamePayload,
  principal: Principal | null,
): Promise<void> {
  return answer(
    socket,
    ctx,
    requestId,
    principal,
    "admin",
    "federation.token.revoke",
    (deps) =>
      memberTokenRevoke(handlerLibSwampContext(ctx), deps, {
        name: payload.name,
      }),
    (data) => ({ token: data.token }),
  );
}

function sharesKept(socket: WebSocket, requestId: string, hub: Hub): boolean {
  if (hub.sharesEnabled) return true;
  sendError(
    socket,
    requestId,
    "unsupported_operation",
    "This hub keeps no shares; federation shares are experimental and need SWAMP_EXPERIMENTAL_FEDERATION_SHARE=1",
  );
  return false;
}

/** tags only, so read on access:swamp/federation is enough; no document is read */
export function handleFederationShareList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: FederationShareListPayload | undefined,
  principal: Principal | null,
): Promise<void> {
  return answer(
    socket,
    ctx,
    requestId,
    principal,
    "read",
    "federation.share.list",
    (deps) =>
      shareList(handlerLibSwampContext(ctx), { shares: deps.admin }, {
        member: payload?.member,
      }),
    (data) => ({ shares: data.shares }),
    { admit: (hub) => Promise.resolve(sharesKept(socket, requestId, hub)) },
  );
}

/**
 * a document is the member's data, so reading one also needs data read on the
 * member's swamp/serve-share definition, looked up by that type: a global
 * lookup by name would find its swamp/serve-member definition instead
 */
async function mayReadShares(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
  member: string,
): Promise<boolean> {
  // an invalid name reads nothing; shareGet refuses it with invalid_name
  if (MemberName.problem(member) !== undefined) return true;
  const definition = await ctx.repoContext.definitionRepo.findByName(
    SERVE_SHARE_MODEL_TYPE,
    member,
  );
  if (definition === null) {
    sendError(
      socket,
      requestId,
      "not_found",
      `No shares are stored for member '${member}'; swamp serve member share list shows the stored shares`,
    );
    return false;
  }
  const owners = await canonicalResources(ctx).dataOwners({
    modelType: SERVE_SHARE_MODEL_TYPE.normalized,
    modelId: definition.id,
    modelName: definition.name,
  });
  for (const owner of owners) {
    if (
      !authorizeOrReject(socket, requestId, principal, "read", owner, ctx)
        .allowed
    ) return false;
  }
  return true;
}

function sendShareInParts(
  socket: WebSocket,
  requestId: string,
  data: ShareGetData,
): void {
  const text = JSON.stringify(data.record.document) ?? "null";
  let documentParts = 0;
  for (const piece of contentPieces(text)) {
    send(socket, {
      type: "federation.share.get.part",
      id: requestId,
      payload: { content: piece },
    });
    documentParts++;
  }
  // emptied, not removed, so the key keeps its place in the printed reply
  send(socket, {
    type: "federation.share.get",
    id: requestId,
    payload: {
      ...data,
      record: { ...data.record, document: null },
      documentParts,
      documentLength: text.length,
    },
  });
}

export function handleFederationShareGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: FederationShareGetInPartsPayload,
  principal: Principal | null,
): Promise<void> {
  return answer(
    socket,
    ctx,
    requestId,
    principal,
    "read",
    "federation.share.get",
    (deps) =>
      shareGet(handlerLibSwampContext(ctx), { shares: deps.admin }, {
        member: payload.member,
        instance: payload.instance,
        share: payload.share,
        version: payload.version,
      }),
    (data) => data,
    {
      admit: async (hub) =>
        sharesKept(socket, requestId, hub) &&
        await mayReadShares(socket, ctx, requestId, principal, payload.member),
      respond: (data) => {
        recordAuditedResource(
          socket,
          requestId,
          "data",
          `${data.record.memberName} ${data.record.share}`,
          ctx,
        );
        if (payload.inParts === true) {
          sendShareInParts(socket, requestId, data);
          return;
        }
        send(socket, {
          type: "federation.share.get",
          id: requestId,
          payload: data,
        });
      },
    },
  );
}

/** a member's link to its hub; read on access:swamp/federation, never a secret */
export async function handleFederationLinkGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
): Promise<void> {
  if (
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      "read",
      FEDERATION_RESOURCE,
      ctx,
    ).allowed
  ) return;
  const member = ctx.federationMember;
  if (member === undefined) {
    sendError(
      socket,
      requestId,
      "unsupported_operation",
      "This server is not a federation member",
    );
    return;
  }
  try {
    for await (
      const event of hubLinkGet(handlerLibSwampContext(ctx), {
        links: member.links,
        configuredHubUrl: member.configuredHubUrl,
        joinTokenFileSet: member.joinTokenFileSet,
      })
    ) {
      if (event.kind === "error") {
        sendError(
          socket,
          requestId,
          event.error.code,
          sanitizeErrorForClient(new Error(event.error.message)),
        );
        return;
      }
      if (event.kind === "completed") {
        send(socket, {
          type: "federation.link.get",
          id: requestId,
          payload: { link: event.data },
        });
        return;
      }
    }
  } catch (error) {
    sendError(
      socket,
      requestId,
      "federation_request_failed",
      sanitizeErrorForClient(error),
    );
  }
}

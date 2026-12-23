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

import type { Action } from "../../domain/access/action.ts";
import type { AccessResource } from "../../domain/access/access_decision_service.ts";
import {
  workspaceAccessResource,
  workspaceLogAccessResource,
} from "../../domain/access/access_resources.ts";
import { isIntegrationClient } from "../../domain/access/client.ts";
import {
  type Principal,
  principalToString,
} from "../../domain/access/principal.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { hostedWorkspaceCreate } from "../../libswamp/hosted_workspace/create.ts";
import { hostedWorkspaceDelete } from "../../libswamp/hosted_workspace/delete.ts";
import {
  type HostedWorkspaceCaller,
  OPERATOR_WORKSPACE_CODE,
} from "../../libswamp/hosted_workspace/deps.ts";
import { hostedWorkspaceGet } from "../../libswamp/hosted_workspace/get.ts";
import { hostedWorkspaceList } from "../../libswamp/hosted_workspace/list.ts";
import {
  hostedWorkspaceLog,
  type HostedWorkspaceLogFollow,
  type HostedWorkspaceLogRead,
} from "../../libswamp/hosted_workspace/log.ts";
import { hostedWorkspaceResume } from "../../libswamp/hosted_workspace/resume.ts";
import { hostedWorkspaceSuspend } from "../../libswamp/hosted_workspace/suspend.ts";
import type { SwampError } from "../../libswamp/errors.ts";
import type { HostRootWorkspaces } from "../host_root_workspaces.ts";
import {
  LOG_FOLLOW_ENDED_CODE,
  LOG_FOLLOW_LIMIT_CODE,
  NOT_A_HOST_ROOT_CODE,
  SIGN_IN_NOT_OFFERED_CODE,
  SIGN_IN_REFUSED_FOR_CREDENTIAL_CODE,
  SIGN_IN_REFUSED_FOR_INTEGRATION_CODE,
  SIGN_IN_REFUSED_FOR_PRINCIPAL_CODE,
  type WorkspaceLogFollowEndReason,
  type WorkspaceLogPayload,
  type WorkspaceNamePayload,
} from "../protocol.ts";

export {
  NOT_A_HOST_ROOT_CODE,
  SIGN_IN_NOT_OFFERED_CODE,
  SIGN_IN_REFUSED_FOR_CREDENTIAL_CODE,
  SIGN_IN_REFUSED_FOR_INTEGRATION_CODE,
  SIGN_IN_REFUSED_FOR_PRINCIPAL_CODE,
};
import {
  accessCallerOf,
  auditDenial,
  authorizeOrReject,
  type ConnectionContext,
  getConnectionTokenExpiresAt,
  handlerLibSwampContext,
  isRootAdmin,
  sanitizeErrorForClient,
  send,
  sendError,
  wouldAuthorize,
} from "./shared.ts";

export const TOO_MANY_SIGN_IN_CODES_CODE = "too_many_sign_in_codes";

export const LOG_FOLLOW_POLL_MS = 1000;
export const MAX_LOG_FOLLOWS_PER_CONNECTION = 4;
// past this the caller reads more slowly than the log is written
export const LOG_FOLLOW_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

const logFollows = new WeakMap<WebSocket, number>();

export interface WorkspaceLogFollowRun {
  run(): Promise<void>;
  /** frees the follow's place when it will never run */
  drop(): void;
}

type ServiceEvent<D> =
  | { kind: "completed"; data: D }
  | { kind: "error"; error: SwampError };

/**
 * a request naming a workspace needs its action on workspace:<name>, or on the
 * resource it names, which the root's admins pass with no grant; list needs
 * nothing
 */
function admitted(
  socket: WebSocket,
  requestId: string,
  principal: Principal | null,
  ctx: ConnectionContext,
  need:
    | {
      readonly action: Action;
      readonly name: string;
      readonly resource?: AccessResource;
    }
    | "list",
): HostRootWorkspaces | undefined {
  if (
    need !== "list" &&
    !authorizeOrReject(
      socket,
      requestId,
      principal,
      need.action,
      need.resource ?? workspaceAccessResource(need.name),
      ctx,
    ).allowed
  ) return undefined;
  if (ctx.hostedWorkspaces === undefined) {
    sendError(
      socket,
      requestId,
      NOT_A_HOST_ROOT_CODE,
      "This serve answers no workspace requests: only the root of a swamp serve host does.",
    );
    return undefined;
  }
  return ctx.hostedWorkspaces;
}

async function* tapErrors<D>(
  events: AsyncIterable<ServiceEvent<D>>,
  onError: (error: SwampError) => void,
): AsyncIterable<ServiceEvent<D>> {
  for await (const event of events) {
    if (event.kind === "error") onError(event.error);
    yield event;
  }
}

/** the services' messages name no host path, so they reach the caller as given */
async function outcome<D>(
  socket: WebSocket,
  requestId: string,
  events: AsyncIterable<ServiceEvent<D>>,
): Promise<D | undefined> {
  try {
    for await (const event of events) {
      if (event.kind === "completed") return event.data;
      sendError(socket, requestId, event.error.code, event.error.message);
      return undefined;
    }
  } catch (error) {
    sendError(socket, requestId, "host_error", sanitizeErrorForClient(error));
    return undefined;
  }
  sendError(
    socket,
    requestId,
    "host_error",
    "The host could not complete the request.",
  );
  return undefined;
}

function callerOf(
  principal: Principal | null,
  ctx: ConnectionContext,
): HostedWorkspaceCaller {
  // none mode has no principal; the audit log names the caller the same way
  if (principal === null) return { principal: "anonymous", username: null };
  const names = ctx.resolvedUserNames ?? {};
  const username = ctx.authConfig.mode === "oauth" &&
      principal.kind === "user" && Object.hasOwn(names, principal.id)
    ? names[principal.id]
    : null;
  return { principal: principalToString(principal), username };
}

export async function handleWorkspaceCreate(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkspaceNamePayload,
  principal: Principal | null,
): Promise<void> {
  const root = admitted(socket, requestId, principal, ctx, {
    action: "write",
    name: payload.name,
  });
  if (root === undefined) return;
  const data = await outcome(
    socket,
    requestId,
    hostedWorkspaceCreate(handlerLibSwampContext(ctx), root.services, {
      name: payload.name,
      caller: callerOf(principal, ctx),
      access: root.rootAccess(),
    }),
  );
  if (data === undefined) return;
  send(socket, {
    type: "workspace.create",
    id: requestId,
    payload: { data: { ...data } },
  });
}

export async function handleWorkspaceList(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
): Promise<void> {
  const root = admitted(socket, requestId, principal, ctx, "list");
  if (root === undefined) return;
  // the caller's own reach, which a refused request would tell it anyway
  const actionCaller = root.console
    ? {
      rootAdmin: isRootAdmin(socket, principal, ctx),
      adminOn: (name: string) =>
        wouldAuthorize(
          socket,
          principal,
          "admin",
          workspaceAccessResource(name),
          ctx,
        ),
      mayApprove: (name: string) => mayApprove(socket, principal, name, ctx),
    }
    : undefined;
  const data = await outcome(
    socket,
    requestId,
    hostedWorkspaceList(handlerLibSwampContext(ctx), root.services, {
      caller: actionCaller,
    }),
  );
  if (data === undefined) return;
  const caller = accessCallerOf(socket, principal);
  // a caller under a ceiling sees only the workspaces it could get
  const ceilinged = isIntegrationClient(caller.client) ||
    caller.delegation !== undefined;
  const workspaces = ceilinged
    ? data.workspaces.filter((summary) =>
      wouldAuthorize(
        socket,
        principal,
        "read",
        workspaceAccessResource(summary.name),
        ctx,
      )
    )
    : data.workspaces;
  // must match the checks audit.query and access.grant.list make
  const consoleViews = root.console
    ? {
      activity: wouldAuthorize(socket, principal, "admin", {
        kind: "access",
        name: "audit",
        fields: {},
      }, ctx),
      access: wouldAuthorize(socket, principal, "read", {
        kind: "access",
        name: "grant",
        fields: {},
      }, ctx),
    }
    : undefined;
  send(socket, {
    type: "workspace.list",
    id: requestId,
    payload: {
      data: {
        workspaces: workspaces.map((summary) => ({ ...summary })),
        ...(consoleViews === undefined ? {} : { consoleViews }),
      },
    },
  });
}

/**
 * whoever approves a code owns the OAuth client it makes, so an app or a
 * delegation is never given one, whatever its ceiling allows
 */
function mayApprove(
  socket: WebSocket,
  principal: Principal | null,
  name: string,
  ctx: ConnectionContext,
): boolean {
  const caller = accessCallerOf(socket, principal);
  if (isIntegrationClient(caller.client) || caller.delegation !== undefined) {
    return false;
  }
  const resource = workspaceAccessResource(name);
  return wouldAuthorize(socket, principal, "admin", resource, ctx) &&
    // get, which gives the code, needs read, and admin does not imply it
    wouldAuthorize(socket, principal, "read", resource, ctx);
}

// null for a subject serve has not learned a username for
function creatorNameOf(
  creator: string | null,
  ctx: ConnectionContext,
): string | null {
  if (ctx.authConfig.mode !== "oauth" || creator === null) return null;
  if (!creator.startsWith("user:")) return null;
  const names = ctx.resolvedUserNames ?? {};
  const subject = creator.slice("user:".length);
  return Object.hasOwn(names, subject) ? names[subject] : null;
}

export async function handleWorkspaceGet(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkspaceNamePayload,
  principal: Principal | null,
): Promise<void> {
  const root = admitted(socket, requestId, principal, ctx, {
    action: "read",
    name: payload.name,
  });
  if (root === undefined) return;
  const data = await outcome(
    socket,
    requestId,
    hostedWorkspaceGet(handlerLibSwampContext(ctx), root.services, {
      name: payload.name,
      rootAdmin: root.console && isRootAdmin(socket, principal, ctx),
      ...(root.console && mayApprove(socket, principal, payload.name, ctx)
        ? { approver: { rootProvider: root.rootAccess().oauthProvider } }
        : {}),
    }),
  );
  if (data === undefined) return;
  send(socket, {
    type: "workspace.get",
    id: requestId,
    payload: {
      data: data.creator === undefined
        ? { ...data }
        : { ...data, creatorName: creatorNameOf(data.creator, ctx) },
    },
  });
}

type ChangeType = "workspace.suspend" | "workspace.resume" | "workspace.delete";

/** suspend, resume and delete each write the wanted file and answer alike */
export async function handleWorkspaceChange(
  type: ChangeType,
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkspaceNamePayload,
  principal: Principal | null,
): Promise<void> {
  const root = admitted(socket, requestId, principal, ctx, {
    action: "admin",
    name: payload.name,
  });
  if (root === undefined) return;
  const libCtx = handlerLibSwampContext(ctx);
  // a grant on workspace:<pattern> does not reach a repo the host's user registered
  const rootAdmin = type === "workspace.delete"
    ? false
    : isRootAdmin(socket, principal, ctx);
  const events = type === "workspace.delete"
    ? hostedWorkspaceDelete(libCtx, root.services, { name: payload.name })
    : (type === "workspace.suspend"
      ? hostedWorkspaceSuspend
      : hostedWorkspaceResume)(libCtx, root.services, {
        name: payload.name,
        rootAdmin,
      });
  const data = await outcome(
    socket,
    requestId,
    tapErrors(events, (error) => {
      if (
        error.code === OPERATOR_WORKSPACE_CODE &&
        type !== "workspace.delete" && !rootAdmin
      ) {
        auditDenial(
          socket,
          ctx,
          requestId,
          principal,
          "admin",
          workspaceAccessResource(payload.name),
          OPERATOR_WORKSPACE_CODE,
        );
      }
    }),
  );
  if (data === undefined) return;
  send(socket, { type, id: requestId, payload: { data: { ...data } } });
}

// the workspace applies its own admission lists when it redeems the code
export async function handleWorkspaceSignIn(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkspaceNamePayload,
  principal: Principal | null,
): Promise<void> {
  const root = ctx.hostedWorkspaces;
  if (root === undefined) {
    sendError(
      socket,
      requestId,
      NOT_A_HOST_ROOT_CODE,
      "This serve issues no sign-in codes: only the root of a swamp serve host does.",
    );
    return;
  }
  if (ctx.authConfig.mode === "none" || principal === null) {
    sendError(
      socket,
      requestId,
      SIGN_IN_NOT_OFFERED_CODE,
      "This host's workspaces need no sign-in: its root runs with no authentication.",
    );
    return;
  }
  const caller = accessCallerOf(socket, principal);
  // a workspace token would not carry the caller's ceiling
  if (isIntegrationClient(caller.client) || caller.delegation !== undefined) {
    sendError(
      socket,
      requestId,
      SIGN_IN_REFUSED_FOR_INTEGRATION_CODE,
      "A caller acting through an integration or a delegation cannot sign in to a workspace.",
    );
    return;
  }
  // a worker's root credential must not reach into every workspace
  if (principal.kind !== "user") {
    sendError(
      socket,
      requestId,
      SIGN_IN_REFUSED_FOR_PRINCIPAL_CODE,
      "Only a person signs in to a workspace through the root.",
    );
    return;
  }
  const tokenExpiresAt = getConnectionTokenExpiresAt(socket);
  if (tokenExpiresAt === undefined) {
    sendError(
      socket,
      requestId,
      SIGN_IN_REFUSED_FOR_CREDENTIAL_CODE,
      "Sign in to the root with a server token, then ask again.",
    );
    return;
  }
  // never looked up, so a caller cannot probe which workspaces exist
  let workspace: string;
  try {
    workspace = parseWorkspaceName(payload.name);
  } catch (error) {
    sendError(
      socket,
      requestId,
      "user_error",
      error instanceof Error ? error.message : String(error),
    );
    return;
  }
  const issued = await root.signInCodes.issue(workspace, {
    principal: principalToString(principal),
    username: callerOf(principal, ctx).username ??
      caller.loginIdentity?.username ?? null,
    email: caller.loginIdentity?.email ?? null,
    collectives: caller.collectives,
    groups: caller.groups,
    expiresAt: tokenExpiresAt,
  });
  if (!issued.ok) {
    sendError(
      socket,
      requestId,
      TOO_MANY_SIGN_IN_CODES_CODE,
      issued.reason === "principal_limit"
        ? "You hold too many unused sign-in codes. Wait a minute, then ask again."
        : "The root holds too many unused sign-in codes. Wait a minute, then ask again.",
    );
    return;
  }
  send(socket, {
    type: "workspace.sign-in",
    id: requestId,
    payload: {
      data: {
        name: workspace,
        code: issued.code,
        expiresAt: issued.expiresAt,
      },
    },
  });
}

/** answers the tail; with follow, returns the follow for the caller to run once the request is audited */
export async function handleWorkspaceLog(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  payload: WorkspaceLogPayload,
  principal: Principal | null,
  signal: AbortSignal,
  options: { readonly pollMs?: number } = {},
): Promise<WorkspaceLogFollowRun | undefined> {
  const root = admitted(socket, requestId, principal, ctx, {
    action: "read",
    name: payload.name,
    resource: workspaceLogAccessResource(payload.name),
  });
  if (root === undefined) return undefined;
  if (!root.console) {
    sendError(
      socket,
      requestId,
      NOT_A_HOST_ROOT_CODE,
      "This serve reads no workspace log: only the root of a swamp serve host whose page is the host console does.",
    );
    return undefined;
  }
  const following = payload.follow === true;
  let release = () => {};
  if (following) {
    const held = logFollows.get(socket) ?? 0;
    if (held >= MAX_LOG_FOLLOWS_PER_CONNECTION) {
      sendError(
        socket,
        requestId,
        LOG_FOLLOW_LIMIT_CODE,
        `A connection follows at most ${MAX_LOG_FOLLOWS_PER_CONNECTION} logs at once. Cancel one, then ask again.`,
      );
      return undefined;
    }
    logFollows.set(socket, held + 1);
    let released = false;
    release = () => {
      if (released) return;
      released = true;
      logFollows.set(socket, Math.max(0, (logFollows.get(socket) ?? 1) - 1));
    };
    signal.addEventListener("abort", release, { once: true });
  }
  const read = await outcome(
    socket,
    requestId,
    hostedWorkspaceLog(handlerLibSwampContext(ctx), root.services, {
      name: payload.name,
      lines: payload.lines,
    }),
  );
  if (read === undefined) {
    release();
    return undefined;
  }
  send(socket, {
    type: "workspace.log",
    id: requestId,
    payload: { data: { ...read.data, following } },
  });
  if (!following) return undefined;
  return {
    run: async () => {
      try {
        await followLog(socket, ctx, requestId, principal, read, signal, {
          pollMs: options.pollMs ?? LOG_FOLLOW_POLL_MS,
        });
      } finally {
        release();
      }
    },
    drop: release,
  };
}

async function followLog(
  socket: WebSocket,
  ctx: ConnectionContext,
  requestId: string,
  principal: Principal | null,
  read: HostedWorkspaceLogRead,
  signal: AbortSignal,
  options: { readonly pollMs: number },
): Promise<void> {
  const name = read.data.name;
  const resource = workspaceLogAccessResource(name);
  const end = (reason: WorkspaceLogFollowEndReason, message: string) =>
    sendError(socket, requestId, LOG_FOLLOW_ENDED_CODE, message, { reason });
  let follow: HostedWorkspaceLogFollow;
  try {
    follow = await read.follow();
  } catch (error) {
    sendError(socket, requestId, "host_error", sanitizeErrorForClient(error));
    return;
  }
  while (await pause(options.pollMs, signal)) {
    if (socket.readyState !== WebSocket.OPEN) return;
    const expiresAt = getConnectionTokenExpiresAt(socket);
    if (expiresAt !== undefined && Date.parse(expiresAt) <= Date.now()) {
      end(
        "session_ended",
        "The sign-in that opened this follow has expired. Sign in again, then ask again.",
      );
      return;
    }
    // grants are decided per request, so a follow decides again before each send
    if (!wouldAuthorize(socket, principal, "read", resource, ctx)) {
      auditDenial(
        socket,
        ctx,
        requestId,
        principal,
        "read",
        resource,
        LOG_FOLLOW_ENDED_CODE,
      );
      end("access", `You may no longer read the log of workspace ${name}.`);
      return;
    }
    let batch;
    let ended;
    try {
      batch = await follow.poll();
      // after the poll, so lines read as the owner changed are never sent
      ended = await follow.check();
    } catch (error) {
      sendError(socket, requestId, "host_error", sanitizeErrorForClient(error));
      return;
    }
    if (ended !== null) {
      end(
        ended,
        ended === "deleted"
          ? `Workspace ${name} was deleted.`
          : `Workspace ${name} now serves another folder.`,
      );
      return;
    }
    if (signal.aborted) return;
    if (batch.lines.length === 0 && batch.skipped === 0) continue;
    if (socket.bufferedAmount > LOG_FOLLOW_MAX_BUFFERED_BYTES) {
      end(
        "lagged",
        "This connection reads the log more slowly than the workspace writes it. Ask again.",
      );
      return;
    }
    send(socket, {
      type: "workspace.log",
      id: requestId,
      payload: { data: { name, ...batch, following: true } },
    });
  }
}

/** false once the signal aborts */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (value: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

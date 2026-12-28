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

import type { AuditEmitter } from "../domain/serve_audit/audit_emitter.ts";
import type {
  ActorIdentity,
  AuditCategory,
} from "../domain/serve_audit/audit_event.ts";
import { buildAuditEvent } from "../domain/serve_audit/audit_event_builder.ts";
import type { ActingAgent } from "../domain/agents/running_agents.ts";
import type { Principal } from "../domain/access/principal.ts";
import {
  clearRequestErrored,
  resolveDisplayPrincipal,
  takeAuditedDetail,
  takeAuditedResource,
  wasRequestErrored,
} from "./handlers/shared.ts";

export interface AuditedOptions {
  readonly emitter: AuditEmitter | undefined;
  readonly instanceId: string;
  readonly category: AuditCategory;
  readonly action: string;
  readonly resourceKind: string;
  readonly resourceName: string;
  readonly principal: Principal | null;
  readonly sourceIp: string;
  readonly requestId: string;
  readonly methodName?: string;
  readonly resolvedUserNames?: Record<string, string>;
  readonly actor?: ActorIdentity;
  readonly client?: string;
  readonly agent?: ActingAgent;
  readonly socket?: WebSocket;
}

export function audited(
  handler: Promise<void>,
  options: AuditedOptions,
): Promise<void> {
  if (!options.emitter) return handler;

  const principalKind = options.principal?.kind ?? "anonymous";
  const principalId = options.principal?.id ?? "anonymous";
  const initiatedBy = options.principal
    ? resolveDisplayPrincipal(options.principal, {
      resolvedUserNames: options.resolvedUserNames,
    })
    : "ghost";

  // the resolved name a handler recorded replaces the identifier the client
  // sent
  const resourceName = (): string =>
    (options.socket
      ? takeAuditedResource(
        options.socket,
        options.requestId,
        options.resourceKind,
      )
      : undefined) ?? options.resourceName;

  return handler.then(() => {
    const errored = options.socket
      ? wasRequestErrored(options.socket, options.requestId)
      : false;
    if (errored && options.socket) {
      clearRequestErrored(options.socket, options.requestId);
    }
    options.emitter!.emit(buildAuditEvent({
      instanceId: options.instanceId,
      category: options.category,
      stage: "response",
      outcome: errored ? "failure" : "success",
      action: options.action,
      resourceKind: options.resourceKind,
      resourceName: resourceName(),
      principalKind,
      principalId,
      initiatedBy,
      actor: options.actor,
      client: options.client,
      ...options.agent,
      sourceIp: options.sourceIp,
      requestId: options.requestId,
      methodName: options.methodName,
      detail: errored
        ? "handler sent error response"
        : options.socket
        ? takeAuditedDetail(options.socket, options.requestId)
        : undefined,
    }));
  }, (error: unknown) => {
    if (options.socket) {
      clearRequestErrored(options.socket, options.requestId);
    }
    options.emitter!.emit(buildAuditEvent({
      instanceId: options.instanceId,
      category: options.category,
      stage: "response",
      outcome: "failure",
      action: options.action,
      resourceKind: options.resourceKind,
      resourceName: resourceName(),
      principalKind,
      principalId,
      initiatedBy,
      actor: options.actor,
      client: options.client,
      ...options.agent,
      sourceIp: options.sourceIp,
      requestId: options.requestId,
      methodName: options.methodName,
      detail: error instanceof Error ? error.message : String(error),
    }));
    throw error;
  });
}

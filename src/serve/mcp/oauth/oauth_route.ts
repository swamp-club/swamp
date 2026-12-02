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

import type { McpOAuthClientPolicy } from "../../../domain/access/mcp_oauth_client_policy.ts";
import { integrationClient } from "../../../domain/access/client.ts";
import type { Integration } from "../../../domain/models/access/integration_model.ts";
import type { DelegationRecord } from "../../../domain/models/access/delegation_model.ts";
import type { AuditEmitter } from "../../../domain/serve_audit/audit_emitter.ts";
import { buildAuditEvent } from "../../../domain/serve_audit/audit_event_builder.ts";
import { getSwampLogger } from "../../../infrastructure/logging/logger.ts";
import type { DelegationRouteDeps } from "../../delegation_routes.ts";
import { ClientMetadataFetcher } from "./client_metadata_document.ts";
import {
  McpOAuthIntegrations,
  type McpOAuthIntegrationStore,
} from "./mcp_oauth_integrations.ts";
import {
  type BaseUrlPolicy,
  type ServeBase,
  serveBaseOf,
} from "./oauth_metadata.ts";
import { type ClientRefusal, McpOAuthServer } from "./oauth_server.ts";

const logger = getSwampLogger(["serve", "mcp", "oauth"]);

export interface McpOAuthRouteDeps {
  /** mcp on and auth mode oauth, read per request */
  readonly enabled: () => boolean;
  readonly policy: () => McpOAuthClientPolicy;
  readonly baseUrl: () => BaseUrlPolicy;
  readonly links: DelegationRouteDeps;
  readonly integrationStore: McpOAuthIntegrationStore;
  readonly advance?: (id: string) => Promise<DelegationRecord | null>;
  readonly audit?: {
    readonly emitter?: Pick<AuditEmitter, "emit">;
    readonly instanceId?: string;
  };
  readonly fetch?: typeof fetch;
}

export interface McpOAuthRoute {
  /** null for a path OAuth does not answer */
  handle(
    req: Request,
    sourceIp: string,
    context?: { readonly fromTeamPeer?: boolean },
  ): Promise<Response | null>;
  /** what /mcp binds tokens to and names in its 401; null when sign-in is off */
  base(req: Request): ServeBase | null;
  /** the leader narrows; a follower takes the records by replication */
  applyPolicy(): Promise<void>;
}

export function createMcpOAuthRoute(deps: McpOAuthRouteDeps): McpOAuthRoute {
  const integrations = new McpOAuthIntegrations({
    store: deps.integrationStore,
    standingOf: (id) => deps.links.integrations.standingOf(id),
    now: deps.links.now,
    onCreated: (integration) => auditCreated(deps.audit, integration),
    onNarrowed: (integration) => auditNarrowed(deps.audit, integration),
  });
  const server = new McpOAuthServer({
    enabled: deps.enabled,
    policy: deps.policy,
    baseUrl: deps.baseUrl,
    fetcher: new ClientMetadataFetcher(
      deps.fetch !== undefined ? { fetch: deps.fetch } : {},
    ),
    integrations,
    links: deps.links,
    ...(deps.advance !== undefined ? { advance: deps.advance } : {}),
    onClientRefused: (refusal) => auditRefused(deps.audit, refusal),
  });
  return {
    handle: (req, sourceIp, context) => server.handle(req, sourceIp, context),
    base: (req) => deps.enabled() ? serveBaseOf(req, deps.baseUrl()) : null,
    applyPolicy: async () => {
      if (deps.links.followerGate?.role === "follower") return;
      await integrations.applyPolicy(deps.policy());
    },
  };
}

function auditNarrowed(
  audit: McpOAuthRouteDeps["audit"],
  integration: Integration,
): void {
  logger.warn(
    "Narrowed integration {id} to its MCP allowlist entry {entry}; its existing sign-ins are narrowed at their next request",
    { id: integration.id, entry: integration.mcpOAuthEntry ?? "" },
  );
  if (audit?.emitter === undefined) return;
  try {
    audit.emitter.emit(buildAuditEvent({
      instanceId: audit.instanceId ?? "unknown",
      category: "auth",
      stage: "response",
      outcome: "success",
      action: "integration.mcp_narrowed",
      resourceKind: "integration",
      resourceName: integration.id,
      principalKind: "integration",
      principalId: integration.id,
      initiatedBy: "serve",
      client: integrationClient(integration.id),
      sourceIp: "server",
      requestId: crypto.randomUUID(),
      detail:
        `entry=${integration.mcpOAuthEntry} ceiling=${integration.ceilingDigest} previous=${integration.previousCeilingDigest}`,
    }));
  } catch (error) {
    logger.warn("Failed to emit an integration audit event: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function auditCreated(
  audit: McpOAuthRouteDeps["audit"],
  integration: Integration,
): void {
  logger.info("Created integration {id} for MCP client {entry}", {
    id: integration.id,
    entry: integration.mcpOAuthEntry ?? "",
  });
  if (audit?.emitter === undefined) return;
  try {
    audit.emitter.emit(buildAuditEvent({
      instanceId: audit.instanceId ?? "unknown",
      category: "auth",
      stage: "response",
      outcome: "success",
      action: "integration.mcp_created",
      resourceKind: "integration",
      resourceName: integration.id,
      principalKind: "integration",
      principalId: integration.id,
      initiatedBy: "serve",
      client: integrationClient(integration.id),
      sourceIp: "server",
      requestId: crypto.randomUUID(),
      detail:
        `entry=${integration.mcpOAuthEntry} ceiling=${integration.ceilingDigest}`,
    }));
  } catch (error) {
    logger.warn("Failed to emit an integration audit event: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// a lone surrogate would make encodeURIComponent throw and lose the event
function detailValue(value: string): string {
  return encodeURIComponent(value.toWellFormed());
}

function auditRefused(
  audit: McpOAuthRouteDeps["audit"],
  refusal: ClientRefusal,
): void {
  if (audit?.emitter === undefined) return;
  try {
    audit.emitter.emit(buildAuditEvent({
      instanceId: audit.instanceId ?? "unknown",
      category: "auth",
      stage: "response",
      outcome: "denied",
      action: `mcp_oauth.${refusal.stage}_refused`,
      resourceKind: "integration",
      resourceName: "mcp-oauth",
      principalKind: "anonymous",
      principalId: "anonymous",
      initiatedBy: "anonymous",
      sourceIp: refusal.sourceIp,
      requestId: crypto.randomUUID(),
      // values are caller text, so encoded: none can add a pair to the list
      detail: [
        `reason=${detailValue(refusal.reason)}`,
        ...(refusal.clientId
          ? [`client_id=${detailValue(refusal.clientId)}`]
          : []),
        ...refusal.redirectUris.map((r) => `redirect_uri=${detailValue(r)}`),
      ].join(" "),
    }));
  } catch (error) {
    logger.warn("Failed to emit an MCP sign-in refusal audit event: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

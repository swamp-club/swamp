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

import { validateWebSocketOrigin } from "../origin.ts";
import type { HttpCaller } from "../http_caller_auth.ts";

export interface McpOriginPolicy {
  readonly bindHost: string;
  readonly tlsEnabled: boolean;
  readonly trustedHosts?: readonly string[];
}

/**
 * The WebSocket's rule: a browser origin must be loopback, the TLS host or a
 * trusted host, and Host is checked off loopback. A page that passes still
 * needs the bearer token, since /mcp takes no cookie.
 */
export function mcpOriginRefusal(
  req: Request,
  policy: McpOriginPolicy,
): { response: Response; reason: string } | null {
  const check = validateWebSocketOrigin(
    req.headers.get("origin"),
    req.headers.get("host"),
    policy.bindHost,
    policy.tlsEnabled,
    policy.trustedHosts,
  );
  if (check.allowed) return null;
  return {
    reason: check.reason ?? "untrusted origin",
    response: Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Forbidden: untrusted origin" },
      },
      { status: 403 },
    ),
  };
}

/** every 401 /mcp answers passes through here; OAuth discovery extends it */
export function withMcpChallenge(response: Response): Response {
  if (response.status !== 401) return response;
  const headers = new Headers(response.headers);
  headers.set("www-authenticate", "Bearer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** MCP acts for people; a worker's or service's token is not one */
export function mcpCallerRefusal(caller: HttpCaller): Response | null {
  if (caller.access.principal?.kind === "user") return null;
  return Response.json(
    { code: "forbidden", message: "Forbidden: /mcp answers user tokens only" },
    { status: 403 },
  );
}

/** what serve's read authorizer decides on, client and delegation included */
export interface McpReadPrincipal {
  readonly ok: true;
  readonly principalId: string;
  readonly collectives: readonly string[];
  readonly groups: readonly string[];
  readonly client?: string;
  readonly delegation?: string;
}

export function mcpReadPrincipal(caller: HttpCaller): McpReadPrincipal {
  return {
    ok: true,
    principalId: caller.principal,
    collectives: caller.access.collectives,
    groups: caller.access.groups,
    ...(caller.access.client !== undefined && { client: caller.access.client }),
    ...(caller.access.delegation !== undefined &&
      { delegation: caller.access.delegation }),
  };
}

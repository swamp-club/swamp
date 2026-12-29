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

import type { McpOAuthClientPolicy } from "../../domain/access/mcp_oauth_client_policy.ts";
import { isLoopbackHost } from "../../domain/serve/loopback.ts";

export const MCP_REFUSED_WITHOUT_AUTH =
  "MCP is refused with --auth-mode none, which checks no token; set --auth-mode token or oauth, or turn mcp off";

export function mcpSettingRefusal(
  mcp: boolean,
  authMode: string,
): string | null {
  return mcp && authMode === "none" ? MCP_REFUSED_WITHOUT_AUTH : null;
}

export const MCP_OAUTH_HOST_WARNING =
  "MCP clients can sign in only at a host listed in --trusted-hosts (or a loopback name when serve listens on loopback), since serve names itself after the request's Host; add the public hostname to --trusted-hosts, with --trust-proxy behind a proxy or tunnel";

/** OAuth sign-in for MCP is offered only at a trusted host */
export function mcpOAuthHostWarning(options: {
  readonly mcp: boolean;
  readonly authMode: string;
  readonly trustedHosts?: string;
  readonly bindHost: string;
  readonly trustProxy: boolean;
}): string | null {
  if (!options.mcp || options.authMode !== "oauth") return null;
  if ((options.trustedHosts ?? "").trim() !== "") return null;
  // as serveBaseOf: a loopback Host names the issuer on a loopback bind, but a
  // trusted proxy names it through X-Forwarded-Host, which must be trusted
  if (isLoopbackHost(options.bindHost) && !options.trustProxy) return null;
  return MCP_OAUTH_HOST_WARNING;
}

export const MCP_OAUTH_NO_CLIENTS_WARNING =
  'No app can sign in to /mcp: mcp-oauth.clients in serve.yaml lists none. Add each app members use, such as "- builtin: claude", then run swamp serve reload';

/** what the MCP client allowlist lets in that the operator should know */
export function mcpOAuthClientWarnings(options: {
  readonly mcp: boolean;
  readonly authMode: string;
  readonly policy: McpOAuthClientPolicy;
}): string[] {
  if (!options.mcp || options.authMode !== "oauth") return [];
  if (options.policy.entries.length === 0) {
    return [MCP_OAUTH_NO_CLIENTS_WARNING];
  }
  return options.policy.wildcardPatterns().map(({ entry, pattern }) =>
    `mcp-oauth.clients entry "${entry}" allows "${pattern}": its * stands for any value there, which can name another tenant's app; list the exact URLs instead`
  );
}

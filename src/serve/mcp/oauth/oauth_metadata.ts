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

import { MCP_PATH } from "../../protocol.ts";
import { hostIsTrusted } from "../../origin.ts";
import { isLoopbackHost } from "../../../domain/serve/loopback.ts";

export const PROTECTED_RESOURCE_METADATA_PATH =
  "/.well-known/oauth-protected-resource";
export const AUTHORIZATION_SERVER_METADATA_PATH =
  "/.well-known/oauth-authorization-server";
export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const OAUTH_CONSENT_RETURN_PATH = "/oauth/consent/return";
export const OAUTH_TOKEN_PATH = "/oauth/token";
export const OAUTH_REGISTER_PATH = "/oauth/register";
export const OAUTH_REVOKE_PATH = "/oauth/revoke";

export const MCP_OAUTH_SCOPE = "mcp";

/** a follower forwards without the caller's Host, so it names the issuer here */
export const OAUTH_ISSUER_HEADER = "x-swamp-oauth-issuer";

export interface BaseUrlPolicy {
  readonly trustProxy: boolean;
  readonly tlsEnabled: boolean;
  /** where serve listens: a loopback bind lets loopback names sign in */
  readonly bindHost: string;
  readonly trustedHosts?: readonly string[];
}

/**
 * the issuer every document, redirect and token names; null under a path
 * prefix, where OAuth sign-in is not offered
 */
export interface ServeBase {
  readonly issuer: string;
  readonly resource: string;
}

function firstForwarded(req: Request, name: string): string | null {
  const value = req.headers.get(name)?.split(",")[0]?.trim();
  return value && value.length > 0 ? value : null;
}

export function serveBaseOf(
  req: Request,
  policy: BaseUrlPolicy,
): ServeBase | null {
  if (policy.trustProxy && firstForwarded(req, "x-forwarded-prefix") !== null) {
    return null;
  }
  const forwardedProto = policy.trustProxy
    ? firstForwarded(req, "x-forwarded-proto")?.toLowerCase() ?? null
    : null;
  if (
    forwardedProto !== null && forwardedProto !== "http" &&
    forwardedProto !== "https"
  ) return null;
  const protocol = forwardedProto ?? (policy.tlsEnabled ? "https" : "http");
  // HTTP/2 carries the authority in :authority, which Deno exposes through
  // Request.url instead of a Host header
  const authority =
    (policy.trustProxy ? firstForwarded(req, "x-forwarded-host") : null) ??
      req.headers.get("host") ?? new URL(req.url).host;
  let url: URL;
  try {
    url = new URL(`${protocol}://${authority}`);
  } catch {
    return null;
  }
  if (
    url.username !== "" || url.password !== "" || url.pathname !== "/" ||
    url.search !== "" || url.host !== authority.toLowerCase()
  ) return null;
  // the issuer becomes swamp-club's return address, so a caller's Host must
  // never pick it: only a trusted host, or loopback on a loopback-bound serve
  const trusted = hostIsTrusted(url.host, policy.trustedHosts ?? []) ||
    (isLoopbackHost(url.hostname) && isLoopbackHost(policy.bindHost));
  if (!trusted) return null;
  return { issuer: url.origin, resource: `${url.origin}${MCP_PATH}` };
}

/** honoured only on a forward a team peer token vouches for */
export function forwardedServeBase(req: Request): ServeBase | null {
  const issuer = req.headers.get(OAUTH_ISSUER_HEADER);
  if (issuer === null) return null;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return null;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.origin !== issuer
  ) return null;
  return { issuer, resource: `${issuer}${MCP_PATH}` };
}

export function protectedResourceMetadata(base: ServeBase) {
  return {
    resource: base.resource,
    authorization_servers: [base.issuer],
    scopes_supported: [MCP_OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "swamp serve",
  };
}

export function authorizationServerMetadata(base: ServeBase) {
  return {
    issuer: base.issuer,
    authorization_endpoint: `${base.issuer}${OAUTH_AUTHORIZE_PATH}`,
    token_endpoint: `${base.issuer}${OAUTH_TOKEN_PATH}`,
    registration_endpoint: `${base.issuer}${OAUTH_REGISTER_PATH}`,
    revocation_endpoint: `${base.issuer}${OAUTH_REVOKE_PATH}`,
    scopes_supported: [MCP_OAUTH_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [
      "none",
      "client_secret_basic",
      "client_secret_post",
    ],
    revocation_endpoint_auth_methods_supported: [
      "none",
      "client_secret_basic",
      "client_secret_post",
    ],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

export function resourceMetadataChallenge(base: ServeBase): string {
  return `Bearer resource_metadata="${base.issuer}${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}", scope="${MCP_OAUTH_SCOPE}"`;
}

/** every request header serveBaseOf and forwardedServeBase read */
const METADATA_VARY = [
  "host",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-prefix",
  OAUTH_ISSUER_HEADER,
].join(", ");

export function metadataResponse(body: unknown): Response {
  // the issuer comes from the request's host, so no shared cache may hand one
  // host's document to another; private holds even where Vary is ignored
  return Response.json(body, {
    headers: {
      "cache-control": "private, max-age=300",
      vary: METADATA_VARY,
    },
  });
}

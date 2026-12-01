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
  type McpOAuthClientEntry,
  type McpOAuthClientPolicy,
  redirectMatchesRegistered,
} from "../../../domain/access/mcp_oauth_client_policy.ts";
import { delegatedSecretHash } from "../../../domain/access/delegated_token.ts";
import { timingSafeEqual } from "../../../domain/crypto/timing_safe_equal.ts";
import type { ClientMetadataFetcher } from "./client_metadata_document.ts";

export type ClientKind = "metadata_document" | "registered" | "preregistered";

export interface ResolvedClient {
  readonly clientId: string;
  readonly kind: ClientKind;
  readonly entry: McpOAuthClientEntry;
  readonly confidential: boolean;
  readonly allowsRedirect: (redirect: string) => boolean;
}

export type ClientResolution =
  | { readonly ok: true; readonly client: ResolvedClient }
  | { readonly ok: false; readonly reason: string };

const REGISTERED_CLIENT_ID =
  /^([a-z0-9][a-z0-9-]{0,47})\.([A-Za-z0-9_-]{22,64})$/;

const NOT_LISTED =
  "this app is not on the serve's MCP client allowlist; ask the operator to add it under mcp-oauth.clients";

/** a dynamically registered client's id names its entry; nothing is stored */
export function registeredClientId(entry: McpOAuthClientEntry): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const random = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${entry.name}.${random}`;
}

/** pre-registered first (its id may hold a dot), then a document, then a registration */
export async function resolveClient(
  clientId: string,
  policy: McpOAuthClientPolicy,
  fetcher: ClientMetadataFetcher,
  options: { readonly fetchDocument?: boolean } = {},
): Promise<ClientResolution> {
  if (clientId.length === 0 || clientId.length > 512) {
    return { ok: false, reason: "client_id is missing" };
  }
  const pre = policy.entryForPreRegistered(clientId);
  if (pre !== undefined) {
    return {
      ok: true,
      client: {
        clientId,
        kind: "preregistered",
        entry: pre,
        confidential: pre.preRegistered?.secretHash !== undefined,
        allowsRedirect: (r) => policy.allowsRedirect(pre, r),
      },
    };
  }
  if (clientId.startsWith("https://")) {
    const entry = policy.entryForMetadataDocument(clientId);
    if (entry === undefined) return { ok: false, reason: NOT_LISTED };
    if (options.fetchDocument === false) {
      return {
        ok: true,
        client: {
          clientId,
          kind: "metadata_document",
          entry,
          confidential: false,
          allowsRedirect: () => false,
        },
      };
    }
    const fetched = await fetcher.get(clientId);
    if (!fetched.ok) return { ok: false, reason: fetched.reason };
    const listed = fetched.document.redirectUris;
    return {
      ok: true,
      client: {
        clientId,
        kind: "metadata_document",
        entry,
        confidential: false,
        allowsRedirect: (r) =>
          listed.some((registered) => redirectMatchesRegistered(registered, r)),
      },
    };
  }
  const match = REGISTERED_CLIENT_ID.exec(clientId);
  const entry = match === null ? undefined : policy.entryNamed(match[1]!);
  // a pre-registered entry's client id is its only door: a registered id
  // naming it would skip the secret the operator configured
  if (
    entry === undefined || entry.redirectUris.length === 0 ||
    entry.preRegistered !== undefined
  ) {
    return { ok: false, reason: NOT_LISTED };
  }
  return {
    ok: true,
    client: {
      clientId,
      kind: "registered",
      entry,
      confidential: false,
      allowsRedirect: (r) => policy.allowsRedirect(entry, r),
    },
  };
}

export async function clientSecretMatches(
  client: ResolvedClient,
  presented: string | undefined,
): Promise<boolean> {
  const hash = client.entry.preRegistered?.secretHash;
  if (!client.confidential || hash === undefined) return true;
  if (presented === undefined || presented.length === 0) return false;
  return timingSafeEqual(hash, await delegatedSecretHash(presented));
}

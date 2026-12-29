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

import { Ceiling } from "./ceiling.ts";
import { isLoopbackHost } from "../serve/loopback.ts";

export const MCP_OAUTH_ENTRY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

const SECRET_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const MAX_DISPLAY_NAME_LENGTH = 80;
const MAX_PATTERNS_PER_ENTRY = 20;
const MAX_ENTRIES = 50;
const MAX_URL_LENGTH = 512;

export interface McpOAuthPreRegistered {
  readonly clientId: string;
  /** set for a confidential client; its secret is never in config */
  readonly secretHash?: string;
}

export interface McpOAuthClientEntry {
  readonly name: string;
  readonly displayName: string;
  /** what dynamic registration and a pre-registered client may redirect to */
  readonly redirectUris: readonly string[];
  /** client ID metadata document URLs; their redirects come from the document */
  readonly clientIds: readonly string[];
  readonly preRegistered?: McpOAuthPreRegistered;
  readonly ceiling?: Ceiling;
}

export const DEFAULT_MCP_OAUTH_CEILING_DOCUMENT = {
  version: 1,
  ceiling: [{
    resource: "workflow:*",
    actions: ["approve", "read", "run", "signal"],
  }],
} as const;

const LOOPBACK_REDIRECTS = ["http://localhost/**", "http://127.0.0.1/**"];

const BUILT_IN_ENTRIES: readonly McpOAuthClientEntry[] = [
  {
    name: "claude",
    displayName: "Claude",
    redirectUris: [
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
    ],
    clientIds: ["https://claude.ai/oauth/mcp-oauth-client-metadata"],
  },
  {
    name: "claude-code",
    displayName: "Claude Code",
    redirectUris: [],
    clientIds: ["https://claude.ai/oauth/claude-code-client-metadata"],
  },
  {
    name: "codex",
    displayName: "Codex",
    redirectUris: [],
    clientIds: ["https://chatgpt.com/oauth/codex/client.json"],
  },
  {
    name: "antigravity",
    displayName: "Google Antigravity",
    redirectUris: [],
    clientIds: ["https://antigravity.google/oauth/client-metadata.json"],
  },
  // the callback-ID forms serve only servers without RFC 9207 iss, which serve
  // always sends; an operator lists those redirects one by one
  {
    name: "chatgpt",
    displayName: "ChatGPT",
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    clientIds: ["https://chatgpt.com/oauth/client.json"],
  },
  // the path segment names the tenant the code goes to, so only listed ones
  {
    name: "gemini",
    displayName: "Gemini",
    redirectUris: [],
    clientIds: [],
  },
  {
    name: "local",
    displayName: "A local MCP client",
    redirectUris: LOOPBACK_REDIRECTS,
    clientIds: [],
  },
];

export const BUILT_IN_MCP_OAUTH_CLIENT_NAMES = BUILT_IN_ENTRIES.map((e) =>
  e.name
);

interface TenantRedirects {
  readonly host: string;
  readonly prefixes: readonly (readonly string[])[];
  readonly required: boolean;
  readonly example: string;
  readonly documentFor?: (id: string) => string;
}

const TENANT_REDIRECTS: Readonly<Record<string, TenantRedirects>> = {
  chatgpt: {
    host: "chatgpt.com",
    prefixes: [["connector", "oauth"]],
    required: false,
    example: "https://chatgpt.com/connector/oauth/<id>",
    documentFor: (id) => `https://chatgpt.com/oauth/${id}/client.json`,
  },
  gemini: {
    host: "oauth-redirect.googleusercontent.com",
    prefixes: [["r"], ["a"]],
    required: true,
    example: "https://oauth-redirect.googleusercontent.com/r/<id>",
  },
};

const TENANT_ID_PATTERN = /^[A-Za-z0-9._~-]{1,200}$/;

/** the integration an allowlist entry's sign-ins are held to */
export function mcpOAuthIntegrationId(entryName: string): string {
  return `mcp-${entryName}`;
}

interface ParsedUrl {
  readonly protocol: string;
  readonly hostname: string;
  readonly port: string;
  readonly segments: readonly string[];
  readonly search: string;
}

function parseAbsolute(value: string): ParsedUrl | null {
  if (value.length > MAX_URL_LENGTH || value.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  // an encoded slash hides a path step from segment matching
  if (/%2f|%5c/i.test(url.pathname)) return null;
  return {
    protocol: url.protocol,
    hostname: url.hostname.toLowerCase(),
    port: url.port,
    segments: url.pathname.split("/"),
    search: url.search,
  };
}

function isLoopbackHttp(url: ParsedUrl): boolean {
  return url.protocol === "http:" && isLoopbackHost(url.hostname);
}

/**
 * `*` stands for one non-empty path segment and a final `**` for one or more;
 * a loopback http pattern matches any port (RFC 8252), every other part must
 * be equal
 */
export function urlMatchesPattern(pattern: string, value: string): boolean {
  const p = parseAbsolute(pattern);
  const v = parseAbsolute(value);
  if (p === null || v === null) return false;
  if (p.protocol !== v.protocol || p.hostname !== v.hostname) return false;
  if (!isLoopbackHttp(p) && p.port !== v.port) return false;
  if (p.search !== v.search) return false;
  const rest = p.segments.at(-1) === "**";
  const fixed = rest ? p.segments.slice(0, -1) : p.segments;
  if (
    rest
      ? v.segments.length <= fixed.length
      : v.segments.length !== fixed.length
  ) return false;
  const tail = v.segments.slice(fixed.length);
  if (tail.some((segment) => segment.length === 0)) return false;
  return fixed.every((segment, i) =>
    segment === "*" ? v.segments[i]!.length > 0 : segment === v.segments[i]
  );
}

/** a document's redirect_uris are exact, save the port of a loopback one */
export function redirectMatchesRegistered(
  registered: string,
  presented: string,
): boolean {
  if (registered === presented) return true;
  const r = parseAbsolute(registered);
  const p = parseAbsolute(presented);
  if (r === null || p === null || !isLoopbackHttp(r)) return false;
  return r.protocol === p.protocol && r.hostname === p.hostname &&
    r.search === p.search && r.segments.join("/") === p.segments.join("/");
}

function isExactPattern(pattern: string): boolean {
  return !pattern.includes("*");
}

export class McpOAuthClientPolicy {
  private constructor(
    readonly entries: readonly McpOAuthClientEntry[],
    readonly defaultCeiling: Ceiling,
  ) {}

  /** the `mcp-oauth` block of serve.yaml; throws a message naming the key */
  static parse(raw: unknown): McpOAuthClientPolicy {
    // no list allows no app: the operator names every one
    if (raw === undefined || raw === null) {
      return new McpOAuthClientPolicy(
        [],
        Ceiling.parse(DEFAULT_MCP_OAUTH_CEILING_DOCUMENT),
      );
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("mcp-oauth: expected a mapping");
    }
    const obj = raw as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (key !== "clients" && key !== "default-ceiling") {
        throw new Error(`mcp-oauth: unknown key "${key}"`);
      }
    }
    const defaultCeiling = obj["default-ceiling"] === undefined
      ? Ceiling.parse(DEFAULT_MCP_OAUTH_CEILING_DOCUMENT)
      : parseMcpCeiling(
        obj["default-ceiling"],
        "mcp-oauth.default-ceiling",
      );
    if (obj.clients === undefined) {
      return new McpOAuthClientPolicy([], defaultCeiling);
    }
    if (!Array.isArray(obj.clients)) {
      throw new Error("mcp-oauth.clients: expected a list");
    }
    if (obj.clients.length > MAX_ENTRIES) {
      throw new Error(`mcp-oauth.clients: more than ${MAX_ENTRIES} entries`);
    }
    const entries = obj.clients.map((item, i) =>
      parseEntry(item, `mcp-oauth.clients[${i}]`)
    );
    const names = new Set<string>();
    const clientIds = new Set<string>();
    for (const entry of entries) {
      if (names.has(entry.name)) {
        throw new Error(`mcp-oauth.clients: "${entry.name}" is listed twice`);
      }
      names.add(entry.name);
      const id = entry.preRegistered?.clientId;
      if (id !== undefined) {
        if (clientIds.has(id)) {
          throw new Error(
            `mcp-oauth.clients: client-id "${id}" is listed twice`,
          );
        }
        clientIds.add(id);
      }
    }
    return new McpOAuthClientPolicy(entries, defaultCeiling);
  }

  entryNamed(name: string): McpOAuthClientEntry | undefined {
    return this.entries.find((e) => e.name === name);
  }

  ceilingOf(entry: McpOAuthClientEntry): Ceiling {
    return entry.ceiling ?? this.defaultCeiling;
  }

  /** an exact URL outranks a pattern, then the earlier entry wins */
  entryForMetadataDocument(url: string): McpOAuthClientEntry | undefined {
    const exact = this.entries.find((e) =>
      e.clientIds.some((p) => isExactPattern(p) && p === url)
    );
    return exact ??
      this.entries.find((e) =>
        e.clientIds.some((p) => urlMatchesPattern(p, url))
      );
  }

  entryForPreRegistered(clientId: string): McpOAuthClientEntry | undefined {
    return this.entries.find((e) => e.preRegistered?.clientId === clientId);
  }

  entryForRedirects(
    redirects: readonly string[],
  ): McpOAuthClientEntry | undefined {
    if (redirects.length === 0) return undefined;
    // a pre-registered entry's client id is its only door
    return this.entries.find((e) =>
      e.redirectUris.length > 0 && e.preRegistered === undefined &&
      redirects.every((r) =>
        e.redirectUris.some((p) => urlMatchesPattern(p, r))
      )
    );
  }

  allowsRedirect(entry: McpOAuthClientEntry, redirect: string): boolean {
    return entry.redirectUris.some((p) => urlMatchesPattern(p, redirect));
  }

  /**
   * whether a sign-in made through this client and redirect is still allowed,
   * resolving the client as sign-in does; a document's own redirects can't be
   * re-read here, so a document client needs only its URL still listed
   */
  admitsSignIn(
    integrationId: string,
    oauth: { readonly clientId: string; readonly redirectUri: string },
  ): boolean {
    const pre = this.entryForPreRegistered(oauth.clientId);
    if (pre !== undefined) {
      return mcpOAuthIntegrationId(pre.name) === integrationId &&
        this.allowsRedirect(pre, oauth.redirectUri);
    }
    if (oauth.clientId.startsWith("https://")) {
      const entry = this.entryForMetadataDocument(oauth.clientId);
      return entry !== undefined &&
        mcpOAuthIntegrationId(entry.name) === integrationId;
    }
    const entry = this.entries.find((e) =>
      mcpOAuthIntegrationId(e.name) === integrationId
    );
    return entry !== undefined && entry.preRegistered === undefined &&
      oauth.clientId.startsWith(`${entry.name}.`) &&
      this.allowsRedirect(entry, oauth.redirectUri);
  }

  /** an operator's pattern with * outside a loopback redirect, by entry */
  wildcardPatterns(): readonly {
    readonly entry: string;
    readonly pattern: string;
  }[] {
    const found: { entry: string; pattern: string }[] = [];
    for (const entry of this.entries) {
      for (const pattern of [...entry.redirectUris, ...entry.clientIds]) {
        if (!pattern.includes("*")) continue;
        const url = parseAbsolute(pattern);
        if (url !== null && isLoopbackHttp(url)) continue;
        found.push({ entry: entry.name, pattern });
      }
    }
    return found;
  }
}

function parseMcpCeiling(raw: unknown, subject: string): Ceiling {
  let ceiling: Ceiling;
  try {
    ceiling = Ceiling.parse(raw);
  } catch (error) {
    throw new Error(
      `${subject}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const other = ceiling.toDocument().ceiling.find((entry) =>
    !entry.resource.startsWith("workflow:") &&
    !entry.resource.startsWith("data:") &&
    !entry.resource.startsWith("model:")
  );
  if (other !== undefined) {
    throw new Error(
      `${subject}: only workflow:, data: and behavior: entries are allowed, not "${other.resource}"`,
    );
  }
  return ceiling;
}

function stringList(raw: unknown, subject: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
    throw new Error(`${subject}: expected a list of strings`);
  }
  if (raw.length > MAX_PATTERNS_PER_ENTRY) {
    throw new Error(`${subject}: more than ${MAX_PATTERNS_PER_ENTRY} entries`);
  }
  return raw as string[];
}

function validateRedirectPattern(pattern: string, subject: string): void {
  const url = parseAbsolute(pattern);
  if (url === null) {
    throw new Error(`${subject}: "${pattern}" is not an absolute URL`);
  }
  if (url.protocol !== "https:" && !isLoopbackHttp(url)) {
    throw new Error(
      `${subject}: "${pattern}" must be https, or http on a loopback host`,
    );
  }
  if (url.hostname.includes("*")) {
    throw new Error(`${subject}: "${pattern}" has a wildcard in its host`);
  }
  if (url.segments.slice(0, -1).includes("**")) {
    throw new Error(
      `${subject}: "${pattern}" may use ** only as its last segment`,
    );
  }
}

function withTenantRedirects(
  builtIn: McpOAuthClientEntry,
  tenant: TenantRedirects,
  raw: unknown,
  subject: string,
): McpOAuthClientEntry {
  const key = `${subject}.redirect-uris`;
  const listed = stringList(raw, key);
  if (listed.length === 0 && tenant.required) {
    throw new Error(
      `${subject}: builtin ${builtIn.name} needs redirect-uris, the exact redirect URLs ${builtIn.displayName} shows, such as ${tenant.example}`,
    );
  }
  const documents: string[] = [];
  for (const redirect of listed) {
    const id = tenantIdOf(redirect, tenant);
    if (id === null) {
      throw new Error(
        `${key}: "${redirect}" must be an exact URL of the form ${tenant.example}, with no *`,
      );
    }
    if (tenant.documentFor !== undefined) {
      const document = tenant.documentFor(id);
      const owner = BUILT_IN_ENTRIES.find((e) =>
        e.clientIds.includes(document)
      );
      if (owner !== undefined) {
        throw new Error(
          `${key}: "${redirect}" would claim ${owner.displayName}'s document ${document}`,
        );
      }
      documents.push(document);
    }
  }
  return {
    ...builtIn,
    redirectUris: [...builtIn.redirectUris, ...listed],
    clientIds: [...builtIn.clientIds, ...documents],
  };
}

function tenantIdOf(redirect: string, tenant: TenantRedirects): string | null {
  const url = parseAbsolute(redirect);
  if (
    url === null || url.protocol !== "https:" || url.hostname !== tenant.host ||
    url.port !== "" || url.search !== ""
  ) return null;
  const path = url.segments.slice(1);
  const id = path.at(-1) ?? "";
  const prefix = path.slice(0, -1);
  const known = tenant.prefixes.some((p) =>
    p.length === prefix.length && p.every((s, i) => s === prefix[i])
  );
  return known && TENANT_ID_PATTERN.test(id) ? id : null;
}

function validateClientIdUrl(pattern: string, subject: string): void {
  const url = parseAbsolute(pattern);
  if (url === null || url.protocol !== "https:") {
    throw new Error(`${subject}: "${pattern}" must be an https URL`);
  }
  if (url.hostname.includes("*")) {
    throw new Error(`${subject}: "${pattern}" has a wildcard in its host`);
  }
  if (url.segments.join("/") === "") {
    throw new Error(`${subject}: "${pattern}" needs a path`);
  }
}

const ENTRY_KEYS = new Set([
  "name",
  "display-name",
  "redirect-uris",
  "client-ids",
  "client-id",
  "client-secret-hash",
  "ceiling",
]);

function parseEntry(raw: unknown, subject: string): McpOAuthClientEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${subject}: expected a mapping`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.builtin !== undefined) {
    const builtIn = BUILT_IN_ENTRIES.find((e) => e.name === obj.builtin);
    if (builtIn === undefined) {
      throw new Error(
        `${subject}: builtin must be one of ${
          BUILT_IN_MCP_OAUTH_CLIENT_NAMES.join(", ")
        }`,
      );
    }
    const tenant = TENANT_REDIRECTS[builtIn.name];
    const others = Object.keys(obj).filter((key) =>
      key !== "builtin" && !(tenant !== undefined && key === "redirect-uris")
    );
    if (others.length > 0) {
      throw new Error(
        tenant === undefined
          ? `${subject}: builtin takes no other keys; only ${
            Object.keys(TENANT_REDIRECTS).join(" and ")
          } take redirect-uris`
          : `${subject}: builtin ${builtIn.name} takes only redirect-uris`,
      );
    }
    return tenant === undefined
      ? builtIn
      : withTenantRedirects(builtIn, tenant, obj["redirect-uris"], subject);
  }
  for (const key of Object.keys(obj)) {
    if (!ENTRY_KEYS.has(key)) {
      throw new Error(`${subject}: unknown key "${key}"`);
    }
  }
  const name = obj.name;
  if (typeof name !== "string" || !MCP_OAUTH_ENTRY_NAME_PATTERN.test(name)) {
    throw new Error(
      `${subject}.name: lowercase letters, digits and hyphens, at most 48 characters`,
    );
  }
  const displayName = obj["display-name"] ?? name;
  if (
    typeof displayName !== "string" || displayName.trim() === "" ||
    displayName.length > MAX_DISPLAY_NAME_LENGTH
  ) {
    throw new Error(
      `${subject}.display-name: a string of at most ${MAX_DISPLAY_NAME_LENGTH} characters`,
    );
  }
  const redirectUris = stringList(
    obj["redirect-uris"],
    `${subject}.redirect-uris`,
  );
  for (const p of redirectUris) {
    validateRedirectPattern(p, `${subject}.redirect-uris`);
  }
  const clientIds = stringList(obj["client-ids"], `${subject}.client-ids`);
  for (const p of clientIds) validateClientIdUrl(p, `${subject}.client-ids`);
  let preRegistered: McpOAuthPreRegistered | undefined;
  if (obj["client-id"] !== undefined) {
    const clientId = obj["client-id"];
    if (
      typeof clientId !== "string" || !/^[\x21-\x7e]{1,200}$/.test(clientId) ||
      clientId.startsWith("https://")
    ) {
      throw new Error(
        `${subject}.client-id: printable characters without spaces, not a URL`,
      );
    }
    const secretHash = obj["client-secret-hash"];
    if (
      secretHash !== undefined &&
      (typeof secretHash !== "string" || !SECRET_HASH_PATTERN.test(secretHash))
    ) {
      throw new Error(
        `${subject}.client-secret-hash: expected sha256: and 64 lowercase hex digits`,
      );
    }
    if (redirectUris.length === 0) {
      throw new Error(`${subject}: client-id needs redirect-uris`);
    }
    preRegistered = {
      clientId,
      ...(secretHash !== undefined ? { secretHash: secretHash as string } : {}),
    };
  } else if (obj["client-secret-hash"] !== undefined) {
    throw new Error(`${subject}: client-secret-hash needs client-id`);
  }
  if (redirectUris.length === 0 && clientIds.length === 0) {
    throw new Error(`${subject}: needs redirect-uris or client-ids`);
  }
  return {
    name,
    displayName: displayName.trim(),
    redirectUris,
    clientIds,
    ...(preRegistered !== undefined ? { preRegistered } : {}),
    ...(obj.ceiling !== undefined
      ? { ceiling: parseMcpCeiling(obj.ceiling, `${subject}.ceiling`) }
      : {}),
  };
}

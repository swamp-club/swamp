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
    clientIds: [
      "https://chatgpt.com/oauth/codex/client.json",
      "https://chatgpt.com/oauth/codex/*/client.json",
    ],
  },
  {
    name: "chatgpt",
    displayName: "ChatGPT",
    redirectUris: [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com/connector/oauth/*",
    ],
    clientIds: [
      "https://chatgpt.com/oauth/client.json",
      "https://chatgpt.com/oauth/*/client.json",
    ],
  },
  {
    name: "gemini",
    displayName: "Gemini",
    redirectUris: [
      "https://oauth-redirect.googleusercontent.com/r/*",
      "https://oauth-redirect.googleusercontent.com/a/*",
    ],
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

  static builtIn(): McpOAuthClientPolicy {
    return new McpOAuthClientPolicy(
      BUILT_IN_ENTRIES,
      Ceiling.parse(DEFAULT_MCP_OAUTH_CEILING_DOCUMENT),
    );
  }

  /** the `mcp-oauth` block of serve.yaml; throws a message naming the key */
  static parse(raw: unknown): McpOAuthClientPolicy {
    if (raw === undefined || raw === null) {
      return McpOAuthClientPolicy.builtIn();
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
      : parseWorkflowCeiling(
        obj["default-ceiling"],
        "mcp-oauth.default-ceiling",
      );
    if (obj.clients === undefined) {
      return new McpOAuthClientPolicy(BUILT_IN_ENTRIES, defaultCeiling);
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

  /** whether an entry here holds an MCP sign-in's integration */
  holdsIntegration(integrationId: string): boolean {
    return this.entries.some((e) =>
      mcpOAuthIntegrationId(e.name) === integrationId
    );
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
}

function parseWorkflowCeiling(raw: unknown, subject: string): Ceiling {
  let ceiling: Ceiling;
  try {
    ceiling = Ceiling.parse(raw);
  } catch (error) {
    throw new Error(
      `${subject}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const other = ceiling.toDocument().ceiling.find((entry) =>
    !entry.resource.startsWith("workflow:")
  );
  if (other !== undefined) {
    throw new Error(
      `${subject}: only workflow: entries are allowed, not "${other.resource}"`,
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
    if (Object.keys(obj).length !== 1) {
      throw new Error(`${subject}: builtin takes no other keys`);
    }
    const builtIn = BUILT_IN_ENTRIES.find((e) => e.name === obj.builtin);
    if (builtIn === undefined) {
      throw new Error(
        `${subject}: builtin must be one of ${
          BUILT_IN_MCP_OAUTH_CLIENT_NAMES.join(", ")
        }`,
      );
    }
    return builtIn;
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
      ? { ceiling: parseWorkflowCeiling(obj.ceiling, `${subject}.ceiling`) }
      : {}),
  };
}

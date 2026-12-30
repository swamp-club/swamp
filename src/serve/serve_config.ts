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
  type EventSourceConfigEntry,
  validateEventSources,
} from "./event_sources/event_source_config.ts";
import { AUDIT_SINK_TYPE_PATTERN } from "../domain/serve_audit/audit_sink_type_registry.ts";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import { dirname, join, resolve } from "@std/path";
import { Cron } from "croner";
import {
  type ScheduleCatchUp,
  ScheduleCatchUpSchema,
} from "../domain/workflows/schedule_catch_up.ts";
import {
  isValidScheduleTimeZone,
  SCHEDULE_TIME_ZONE_MESSAGE,
} from "../domain/workflows/schedule_time_zone.ts";
import { atomicWriteTextFile } from "../infrastructure/persistence/atomic_write.ts";
import { markErrorPaths, UserError } from "../domain/errors.ts";
import { McpOAuthClientPolicy } from "../domain/access/mcp_oauth_client_policy.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  resolveSecret,
  type VaultSecretResolver,
  type WebhookEndpoint,
} from "./webhook.ts";
import {
  isExtensionWebhookScheme,
  WEBHOOK_SCHEMES,
  type WebhookScheme,
} from "./webhook_verifiers.ts";
import type { VerifierConfig } from "./webhook_verifiers.ts";
import { SERVE_ENV_MAP } from "./serve_env_map.ts";
import { TOKEN_SECRETS_VAULT_NAME } from "../domain/vaults/control_plane_vault_provider.ts";
import type { TokenSecretsKeyRef } from "../domain/vaults/token_secrets_key.ts";
import { FILTER_KEYS, validateSinkFilter } from "../domain/serve_audit/mod.ts";
import { MemberName } from "../domain/serve/member_name.ts";
import {
  MAX_SHARES_PER_CHECK_IN,
  ShareName,
} from "../domain/serve/share_name.ts";
import { isLoopbackHost } from "../domain/serve/loopback.ts";
import { findClosestMatch } from "../domain/string_distance.ts";
import { DEFAULT_TRUSTED_PROXY_HOPS } from "./client_address.ts";

/** the path is marked so telemetry removes it exactly */
function configError(path: string, message: string): UserError {
  return markErrorPaths(new UserError(message), [path]);
}

/**
 * YAML reads an unquoted `0` or `3600` as a number, so a number gets a quoting
 * hint
 */
function stringTypeMessage(name: string, path: string, value: unknown): string {
  const message =
    `Invalid ${name} in ${path}: expected string, got ${typeof value}`;
  return typeof value === "number"
    ? `${message}; quote the value, e.g. "${value}"`
    : message;
}

function yamlTypeName(value: unknown): string {
  return Array.isArray(value) ? "array" : typeof value;
}

function validateStringList(name: string, value: unknown, path: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!Array.isArray(value)) {
    throw configError(
      path,
      `Invalid ${name} in ${path}: expected array of strings, got ${
        yamlTypeName(value)
      }`,
    );
  }
  value.forEach((entry, index) => {
    if (typeof entry !== "string") {
      throw configError(
        path,
        stringTypeMessage(`${name}[${index}]`, path, entry),
      );
    }
  });
}

const logger = getSwampLogger(["serve", "config"]);

export const DEFAULT_WEBHOOK_ROUTES_DIR = "webhook-routes";

export interface WebhookConfigEntry {
  readonly route: string;
  readonly workflow: string;
  readonly secret: string;
  readonly scheme?: string;
  readonly header?: string;
  readonly prefix?: string;
  readonly config?: Record<string, unknown>;
  /** a route whose secret or scheme fails is skipped instead of failing serve */
  readonly optional?: boolean;
  /** refuse a delivery whose signed body this route already accepted */
  readonly "reject-repeats"?: boolean;
}

export interface TriggerOverrideEntry {
  readonly schedule?: string;
  readonly timezone?: string;
  readonly inputs?: Record<string, unknown>;
  readonly catchUp?: ScheduleCatchUp;
}

export interface FederationConfig {
  readonly role?: "hub";
  /** set only with role hub */
  readonly name?: string;
  /** normalised without a trailing slash */
  readonly hub?: string;
  /** resolved against the repository */
  readonly "join-token-file"?: string;
  /** a member's share names */
  readonly share?: readonly string[];
}

export type ServeConfigVersion = 1 | 2;

export interface ServeConfigFile {
  version?: ServeConfigVersion;
  federation?: FederationConfig;
  port?: number;
  host?: string;
  auth?: {
    mode?: string;
    admins?: string[];
    "allowed-collectives"?: string[];
    "allowed-users"?: string[];
    "oauth-provider"?: string;
    "oauth-client-id"?: string;
    "oauth-client-name"?: string;
    "groups-field"?: string;
    "restricted-model-types"?: string[];
    "restricted-commands"?: string[];
    "group-refresh-interval"?: string;
    "dashboard-idle-timeout"?: string;
    "approve-requires-explicit-grant"?: boolean;
    "signal-requires-explicit-grant"?: boolean;
    "tag-requires-explicit-grant"?: boolean;
    "steps-require-explicit-grant"?: boolean;
    "keep-oauth-client-in-vault"?: boolean;
  };
  tls?: {
    "cert-file"?: string;
    "key-file"?: string;
    "ca-cert"?: string;
  };
  webhooks?: WebhookConfigEntry[];
  triggers?: Record<string, TriggerOverrideEntry>;
  schedule?: boolean;
  "lifecycle-timers"?: boolean;
  "lifecycle-triggers"?: boolean;
  "event-sources"?: EventSourceConfigEntry[];
  "event-sources-enabled"?: boolean;
  "hot-reload"?: boolean;
  "detach-runs"?: boolean;
  "trust-proxy"?: boolean;
  "trusted-proxy-hops"?: number;
  "trusted-hosts"?: string[];
  "dispatch-env-allow"?: string[];
  "reserved-worker-labels"?: string[];
  "grants-file"?: string;
  address?: string;
  "advertise-address"?: string;
  "allow-cleartext-advertise"?: boolean;
  "grants-dir"?: string;
  "webhook-routes-dir"?: string;
  "webhook-routes-poll"?: string;
  "grant-reload"?: string;
  "ws-idle-timeout"?: string;
  "queue-timeout"?: string;
  "verify-on-enroll"?: boolean;
  "heartbeat-interval"?: string;
  "stale-ttl"?: string;
  "reconciliation-interval"?: string;
  "max-concurrent-runs"?: number;
  "min-workers"?: number;
  "max-concurrent-scheduled-runs"?: number;
  "max-concurrent-webhook-runs"?: number;
  "max-concurrent-signal-runs"?: number;
  "max-runs-per-principal"?: number;
  "max-run-duration"?: string;
  "hydration-timeout"?: string;
  "shutdown-drain-timeout"?: string;
  "shutdown-listener-grace"?: string;
  "datastore-poll-interval"?: string;
  "continuation-sweep-interval"?: string;
  "max-signal-wait-timeout"?: string;
  "token-gc-interval"?: string;
  "token-gc-grace-period"?: string;
  "enable-internal-api"?: boolean;
  mcp?: boolean;
  "mcp-oauth"?: unknown;
  "remote-only"?: boolean;
  "reuse-port"?: boolean;
  dashboard?: boolean;
  "auto-resume"?: boolean;
  "restart-on-heap-pressure"?: boolean;
  audit?: {
    stores?: AuditStoreConfigEntry[];
    "batch-size"?: number;
    "flush-interval"?: string;
    "fail-open"?: boolean;
    policy?: {
      "default-level"?: string;
      rules?: Array<{
        category?: string;
        action?: string;
        tier?: string;
        level: string;
      }>;
    };
    wal?: {
      directory?: string;
      "max-size"?: string;
    };
    hmac?: {
      vault?: string;
      key?: string;
      enabled?: boolean;
    };
    sinks?: Array<Record<string, unknown>>;
    alerts?: Array<Record<string, unknown>>;
  };
  "token-secrets"?: {
    vault?: string;
    key?: string;
  };
}

export interface AuditStoreConfigEntry {
  readonly target: string;
  readonly type?: string;
  readonly config?: Record<string, unknown>;
  readonly retention?: {
    readonly days: number;
  };
}

export interface AuditConfig {
  readonly stores: readonly AuditStoreConfigEntry[];
  readonly batchSize: number;
  readonly flushIntervalMs: number;
  readonly failOpen: boolean;
  readonly walDir: string;
  readonly walMaxBytes: number;
  readonly policyDefaultLevel: string;
  readonly policyRules: readonly {
    readonly category?: string;
    readonly action?: string;
    readonly tier?: string;
    readonly level: string;
    readonly hmac?: boolean;
  }[];
  readonly hmacVault: string;
  readonly hmacKey: string;
  readonly hmacEnabled: boolean;
  readonly sinks: readonly AuditSinkConfigEntry[];
  readonly alerts: readonly AlertRuleConfigEntry[];
}

export type ExtensionAuditSinkType = `@${string}/${string}`;

function isExtensionAuditSinkType(
  value: string,
): value is ExtensionAuditSinkType {
  return AUDIT_SINK_TYPE_PATTERN.test(value);
}

export interface AuditSinkConfigEntry {
  readonly type: "webhook" | "syslog" | ExtensionAuditSinkType;
  readonly config: Record<string, unknown>;
}

export interface AlertRuleConfigEntry {
  readonly name: string;
  readonly description?: string;
  readonly match: {
    readonly category?: string;
    readonly action?: string;
    readonly outcome?: string;
    readonly principal?: string;
  };
  readonly threshold: {
    readonly count: number;
    readonly "window-seconds": number;
  };
  readonly action: {
    readonly type: "webhook" | "log";
    readonly url?: string;
  };
}

const KNOWN_TOP_LEVEL_KEYS = new Set([
  "port",
  "host",
  "auth",
  "tls",
  "webhooks",
  "triggers",
  "schedule",
  "lifecycle-timers",
  "lifecycle-triggers",
  "event-sources",
  "event-sources-enabled",
  "hot-reload",
  "detach-runs",
  "trust-proxy",
  "trusted-proxy-hops",
  "trusted-hosts",
  "dispatch-env-allow",
  "reserved-worker-labels",
  "grants-file",
  "grants-dir",
  "webhook-routes-dir",
  "webhook-routes-poll",
  "grant-reload",
  "address",
  "advertise-address",
  "allow-cleartext-advertise",
  "ws-idle-timeout",
  "queue-timeout",
  "verify-on-enroll",
  "heartbeat-interval",
  "stale-ttl",
  "reconciliation-interval",
  "max-concurrent-runs",
  "min-workers",
  "max-concurrent-scheduled-runs",
  "max-concurrent-webhook-runs",
  "max-concurrent-signal-runs",
  "max-runs-per-principal",
  "max-run-duration",
  "hydration-timeout",
  "shutdown-drain-timeout",
  "shutdown-listener-grace",
  "datastore-poll-interval",
  "continuation-sweep-interval",
  "max-signal-wait-timeout",
  "token-gc-interval",
  "token-gc-grace-period",
  "enable-internal-api",
  "mcp",
  "mcp-oauth",
  "remote-only",
  "reuse-port",
  "dashboard",
  "auto-resume",
  "restart-on-heap-pressure",
  "audit",
  "token-secrets",
]);

// version 1 reads its own version key; federation stays unknown there
const KNOWN_V1_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  ...KNOWN_TOP_LEVEL_KEYS,
  "version",
]);

const KNOWN_V2_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  ...KNOWN_V1_TOP_LEVEL_KEYS,
  "federation",
]);

const KNOWN_TOKEN_SECRETS_KEYS = new Set(["vault", "key"]);

const KNOWN_AUTH_KEYS = new Set([
  "mode",
  "admins",
  "allowed-collectives",
  "allowed-users",
  "oauth-provider",
  "oauth-client-id",
  "oauth-client-name",
  "groups-field",
  "restricted-model-types",
  "restricted-commands",
  "group-refresh-interval",
  "dashboard-idle-timeout",
  "approve-requires-explicit-grant",
  "signal-requires-explicit-grant",
  "tag-requires-explicit-grant",
  "steps-require-explicit-grant",
  "keep-oauth-client-in-vault",
]);

const KNOWN_TLS_KEYS = new Set([
  "cert-file",
  "key-file",
  "ca-cert",
]);

const DEFAULT_CONFIG_PATH = ".swamp/serve.yaml";

// a relative serve path resolves against the repository directory, whether from
// a flag, env var or serve.yaml, so the same config reads the same files
// wherever serve starts
export function resolveServePath(
  repoDir: string,
  configuredPath: string,
): string {
  return resolve(repoDir, configuredPath);
}

function readServeConfigMapping(
  configPath: string | undefined,
  repoDir: string,
): { path: string; raw: Record<string, unknown> } | null {
  const path = configPath === undefined
    ? join(repoDir, DEFAULT_CONFIG_PATH)
    : resolveServePath(repoDir, configPath);
  const isExplicit = configPath !== undefined;

  let content: string;
  try {
    content = Deno.readTextFileSync(path);
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) {
      if (isExplicit) {
        throw configError(path, `Serve config file not found: ${path}`);
      }
      return null;
    }
    throw configError(
      path,
      `Failed to read serve config file ${path}: ${cause}`,
    );
  }

  const raw = parseServeConfigMapping(content, path);
  return raw === null ? null : { path, raw };
}

function parseServeConfigMapping(
  content: string,
  path: string,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch (cause) {
    throw configError(
      path,
      `Invalid YAML in serve config file ${path}: ${cause}`,
    );
  }

  if (parsed === null || parsed === undefined) {
    return null;
  }

  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError(
      path,
      `Serve config file ${path} must be a YAML mapping, got ${
        Array.isArray(parsed) ? "array" : typeof parsed
      }`,
    );
  }

  return parsed as Record<string, unknown>;
}

export function loadServeConfig(
  configPath: string | undefined,
  repoDir: string,
): ServeConfigFile | null {
  const read = readServeConfigMapping(configPath, repoDir);
  if (read === null) return null;
  const { path, raw } = read;
  const version = readConfigVersion(raw.version, path);
  validateServeConfigMapping(
    raw,
    path,
    repoDir,
    version,
    version === 2 ? "reject" : "warn",
  );
  logger.info`Loaded serve config from ${path}`;
  return raw as unknown as ServeConfigFile;
}

function validateServeConfigMapping(
  raw: Record<string, unknown>,
  path: string,
  repoDir: string,
  version: ServeConfigVersion,
  policy: UnknownKeyPolicy,
): void {
  checkUnknownKeys(
    raw,
    version === 2 ? KNOWN_V2_TOP_LEVEL_KEYS : KNOWN_V1_TOP_LEVEL_KEYS,
    path,
    "",
    policy,
  );
  if (raw.auth && typeof raw.auth === "object" && !Array.isArray(raw.auth)) {
    checkUnknownKeys(
      raw.auth as Record<string, unknown>,
      KNOWN_AUTH_KEYS,
      path,
      "auth.",
      policy,
    );
  }
  if (raw.tls && typeof raw.tls === "object" && !Array.isArray(raw.tls)) {
    checkUnknownKeys(
      raw.tls as Record<string, unknown>,
      KNOWN_TLS_KEYS,
      path,
      "tls.",
      policy,
    );
  }

  const tokenSecrets = raw["token-secrets"];
  if (
    tokenSecrets && typeof tokenSecrets === "object" &&
    !Array.isArray(tokenSecrets)
  ) {
    checkUnknownKeys(
      tokenSecrets as Record<string, unknown>,
      KNOWN_TOKEN_SECRETS_KEYS,
      path,
      "token-secrets.",
      policy,
    );
  }

  validateConfigValues(raw, path, policy);

  if (version === 2 && raw.federation !== undefined) {
    if (policy instanceof UnknownKeyCollector) {
      // version 1 only warned about this block, so its errors are refusals here
      try {
        raw.federation = validateFederationConfig(
          raw.federation,
          path,
          repoDir,
          policy,
        );
      } catch {
        policy.refusals.push({ key: "federation" });
      }
    } else {
      raw.federation = validateFederationConfig(
        raw.federation,
        path,
        repoDir,
        policy === "warn" ? "reject" : policy,
      );
    }
  }
}

export interface Version2Refusal {
  /** the full key path, e.g. auth.mod */
  readonly key: string;
  /** the known key it most resembles, when one is close */
  readonly suggestion?: string;
}

export interface Version2Readiness {
  readonly path: string;
  readonly version: ServeConfigVersion;
  readonly ready: boolean;
  readonly refusals: readonly Version2Refusal[];
}

/** an error version 1 also raises still throws; null means there is no file */
export function serveConfigVersion2Readiness(
  configPath: string | undefined,
  repoDir: string,
): Version2Readiness | null {
  const read = readServeConfigMapping(configPath, repoDir);
  if (read === null) return null;
  return version2ReadinessOf(read.raw, read.path, repoDir);
}

/** the same report for text in hand, so a caller judges exactly what it edits */
export function serveConfigTextVersion2Readiness(
  text: string,
  path: string,
  repoDir: string,
): Version2Readiness | null {
  const raw = parseServeConfigMapping(text, path);
  return raw === null ? null : version2ReadinessOf(raw, path, repoDir);
}

function version2ReadinessOf(
  raw: Record<string, unknown>,
  path: string,
  repoDir: string,
): Version2Readiness {
  const version = readConfigVersion(raw.version, path);
  if (version === 2) {
    validateServeConfigMapping(raw, path, repoDir, 2, "reject");
    return { path, version, ready: true, refusals: [] };
  }
  const collector = new UnknownKeyCollector();
  validateServeConfigMapping({ ...raw }, path, repoDir, 2, collector);
  return {
    path,
    version,
    ready: collector.refusals.length === 0,
    refusals: collector.refusals,
  };
}

export class UnknownKeyCollector {
  readonly refusals: Version2Refusal[] = [];

  add(key: string, known: ReadonlySet<string>): void {
    const leaf = key.slice(key.lastIndexOf(".") + 1);
    const suggestion = findClosestMatch(leaf, [...known]);
    const prefix = key.slice(0, key.length - leaf.length);
    this.refusals.push(
      suggestion === undefined
        ? { key }
        : { key, suggestion: prefix + suggestion },
    );
  }
}

export type UnknownKeyPolicy = "warn" | "reject" | UnknownKeyCollector;

function checkUnknownKeys(
  obj: Record<string, unknown>,
  known: ReadonlySet<string>,
  path: string,
  prefix: string,
  policy: UnknownKeyPolicy,
): void {
  for (const key of Object.keys(obj)) {
    if (known.has(key)) continue;
    if (policy instanceof UnknownKeyCollector) {
      policy.add(`${prefix}${key}`, known);
      continue;
    }
    if (policy === "reject") {
      throw configError(
        path,
        `Unknown key ${prefix}${key} in serve config file ${path} (version 2 refuses unknown keys)`,
      );
    }
    logger.warn(
      "Unknown key {key} in serve config file {path} — ignoring",
      { key: `${prefix}${key}`, path },
    );
  }
}

const NEWEST_CONFIG_VERSION = 2;

function readConfigVersion(value: unknown, path: string): ServeConfigVersion {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw configError(
      path,
      `Invalid version in ${path}: expected 1 or 2, got ${
        JSON.stringify(value)
      }`,
    );
  }
  if (value > NEWEST_CONFIG_VERSION) {
    throw configError(
      path,
      `serve.yaml version ${value} needs a newer swamp`,
    );
  }
  return value as ServeConfigVersion;
}

const KNOWN_FEDERATION_KEYS = new Set([
  "role",
  "name",
  "hub",
  "join-token-file",
  "share",
]);

export const DEFAULT_HUB_NAME = "hub";

export function hubName(federation: FederationConfig): string {
  return federation.name ?? DEFAULT_HUB_NAME;
}

function validateFederationConfig(
  value: unknown,
  path: string,
  repoDir: string,
  policy: "reject" | UnknownKeyCollector,
): FederationConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw configError(
      path,
      `Invalid federation in ${path}: expected mapping, got ${
        yamlTypeName(value)
      }`,
    );
  }
  const obj = value as Record<string, unknown>;
  checkUnknownKeys(obj, KNOWN_FEDERATION_KEYS, path, "federation.", policy);
  const hasRole = obj.role !== undefined;
  const hasHub = obj.hub !== undefined;
  if (hasRole === hasHub) {
    throw configError(
      path,
      `Invalid federation in ${path}: set exactly one of role: hub or hub: <url>`,
    );
  }
  if (hasRole) {
    if (obj.role !== "hub") {
      throw configError(
        path,
        `Invalid federation.role in ${path}: the only role is hub`,
      );
    }
    if (obj["join-token-file"] !== undefined) {
      throw configError(
        path,
        `Invalid federation.join-token-file in ${path}: a hub joins no hub`,
      );
    }
    if (obj.share !== undefined) {
      throw configError(
        path,
        `Invalid federation.share in ${path}: only a member shares with its hub`,
      );
    }
    if (obj.name === undefined) return { role: "hub" };
    const problem = MemberName.problem(obj.name);
    if (problem !== undefined) {
      throw configError(
        path,
        `Invalid federation.name in ${path}: ${problem}`,
      );
    }
    return { role: "hub", name: obj.name as string };
  }
  if (obj.name !== undefined) {
    throw configError(
      path,
      `Invalid federation.name in ${path}: only a hub names itself in serve.yaml`,
    );
  }
  const hub = validateHubUrl(obj.hub, path);
  const share = obj.share === undefined
    ? undefined
    : validateShareList(obj.share, path);
  const shareField = share === undefined ? {} : { share };
  const tokenFile = obj["join-token-file"];
  if (tokenFile === undefined) return { hub, ...shareField };
  if (typeof tokenFile !== "string" || tokenFile === "") {
    throw configError(
      path,
      `Invalid federation.join-token-file in ${path}: expected a path`,
    );
  }
  return {
    hub,
    "join-token-file": resolveServePath(repoDir, tokenFile),
    ...shareField,
  };
}

// an entry is named by its index, never echoed: it is text the operator wrote
function validateShareList(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) {
    throw configError(
      path,
      `Invalid federation.share in ${path}: expected a list of share names, got ${
        yamlTypeName(value)
      }`,
    );
  }
  if (value.length > MAX_SHARES_PER_CHECK_IN) {
    throw configError(
      path,
      `Invalid federation.share in ${path}: at most ${MAX_SHARES_PER_CHECK_IN} shares`,
    );
  }
  const names = new Set<string>();
  value.forEach((entry, index) => {
    const problem = ShareName.problem(entry);
    if (problem !== undefined) {
      throw configError(
        path,
        `Invalid federation.share[${index}] in ${path}: ${problem}`,
      );
    }
    if (names.has(entry as string)) {
      throw configError(
        path,
        `Invalid federation.share[${index}] in ${path}: listed twice`,
      );
    }
    names.add(entry as string);
  });
  return [...names];
}

// the value is never echoed: it may carry credentials
export function validateHubUrl(
  value: unknown,
  path: string,
  subject = `federation.hub in ${path}`,
): string {
  if (typeof value !== "string") {
    throw configError(
      path,
      `Invalid ${subject}: expected a URL string, got ${yamlTypeName(value)}`,
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw configError(
      path,
      `Invalid ${subject}: not a URL`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw configError(
      path,
      `Invalid ${subject}: credentials are not allowed in the URL`,
    );
  }
  if (url.search !== "" || value.includes("?")) {
    throw configError(
      path,
      `Invalid ${subject}: a query string is not allowed`,
    );
  }
  if (url.hash !== "" || value.includes("#")) {
    throw configError(
      path,
      `Invalid ${subject}: a fragment is not allowed`,
    );
  }
  const loopback = isLoopbackHost(url.hostname);
  if (
    url.protocol !== "https:" && !(url.protocol === "http:" && loopback)
  ) {
    throw configError(
      path,
      `Invalid ${subject}: expected https://, or http:// to a loopback host`,
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function validateConfigValues(
  raw: Record<string, unknown>,
  path: string,
  policy: UnknownKeyPolicy,
): void {
  if (raw.port !== undefined) {
    if (typeof raw.port !== "number" || !Number.isInteger(raw.port)) {
      throw configError(
        path,
        `Invalid port in ${path}: expected integer, got ${
          JSON.stringify(raw.port)
        }`,
      );
    }
    if (raw.port < 1 || raw.port > 65535) {
      throw configError(
        path,
        `Invalid port in ${path}: must be between 1 and 65535, got ${raw.port}`,
      );
    }
  }

  if (raw.host !== undefined && typeof raw.host !== "string") {
    throw configError(
      path,
      `Invalid host in ${path}: expected string, got ${typeof raw.host}`,
    );
  }

  for (
    const key of [
      "lifecycle-timers",
      "lifecycle-triggers",
      "event-sources-enabled",
    ] as const
  ) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
      throw configError(
        path,
        `Invalid ${key} in ${path}: expected boolean, got ${typeof raw[key]}`,
      );
    }
  }

  validateEventSources(raw["event-sources"], {
    refused: (message) => configError(path, `${message} (in ${path})`),
    checkKeys: (value, known, prefix) =>
      checkUnknownKeys(value, known, path, prefix, policy),
  });

  if (raw.schedule !== undefined && typeof raw.schedule !== "boolean") {
    throw configError(
      path,
      `Invalid schedule in ${path}: expected boolean, got ${typeof raw
        .schedule}`,
    );
  }

  if (
    raw["hot-reload"] !== undefined && typeof raw["hot-reload"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid hot-reload in ${path}: expected boolean, got ${typeof raw[
        "hot-reload"
      ]}`,
    );
  }

  if (
    raw["detach-runs"] !== undefined && typeof raw["detach-runs"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid detach-runs in ${path}: expected boolean, got ${typeof raw[
        "detach-runs"
      ]}`,
    );
  }

  if (
    raw["trust-proxy"] !== undefined && typeof raw["trust-proxy"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid trust-proxy in ${path}: expected boolean, got ${typeof raw[
        "trust-proxy"
      ]}`,
    );
  }

  if (
    raw["allow-cleartext-advertise"] !== undefined &&
    typeof raw["allow-cleartext-advertise"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid allow-cleartext-advertise in ${path}: expected boolean, got ${typeof raw[
        "allow-cleartext-advertise"
      ]}`,
    );
  }

  const trustedProxyHops = raw["trusted-proxy-hops"];
  if (
    trustedProxyHops !== undefined &&
    (typeof trustedProxyHops !== "number" ||
      !Number.isInteger(trustedProxyHops) || trustedProxyHops < 1)
  ) {
    throw configError(
      path,
      `Invalid trusted-proxy-hops in ${path}: expected an integer of at least 1, got ${
        JSON.stringify(trustedProxyHops)
      }`,
    );
  }

  if (
    raw["verify-on-enroll"] !== undefined &&
    typeof raw["verify-on-enroll"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid verify-on-enroll in ${path}: expected boolean, got ${typeof raw[
        "verify-on-enroll"
      ]}`,
    );
  }

  if (
    raw["remote-only"] !== undefined &&
    typeof raw["remote-only"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid remote-only in ${path}: expected boolean, got ${typeof raw[
        "remote-only"
      ]}`,
    );
  }

  if (
    raw["reuse-port"] !== undefined &&
    typeof raw["reuse-port"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid reuse-port in ${path}: expected boolean, got ${typeof raw[
        "reuse-port"
      ]}`,
    );
  }

  if (raw.mcp !== undefined && typeof raw.mcp !== "boolean") {
    throw configError(
      path,
      `Invalid mcp in ${path}: expected boolean, got ${typeof raw.mcp}`,
    );
  }

  if (raw["mcp-oauth"] !== undefined) {
    try {
      McpOAuthClientPolicy.parse(raw["mcp-oauth"]);
    } catch (error) {
      throw configError(
        path,
        `Invalid ${
          error instanceof Error ? error.message : String(error)
        } in ${path}`,
      );
    }
  }

  if (
    raw["auto-resume"] !== undefined &&
    typeof raw["auto-resume"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid auto-resume in ${path}: expected boolean, got ${typeof raw[
        "auto-resume"
      ]}`,
    );
  }

  if (
    raw["restart-on-heap-pressure"] !== undefined &&
    typeof raw["restart-on-heap-pressure"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid restart-on-heap-pressure in ${path}: expected boolean, got ${typeof raw[
        "restart-on-heap-pressure"
      ]}`,
    );
  }

  const stringFields: [string, unknown][] = [
    ["grants-file", raw["grants-file"]],
    ["address", raw["address"]],
    ["advertise-address", raw["advertise-address"]],
    ["grants-dir", raw["grants-dir"]],
    ["webhook-routes-dir", raw["webhook-routes-dir"]],
    ["webhook-routes-poll", raw["webhook-routes-poll"]],
    ["grant-reload", raw["grant-reload"]],
    ["ws-idle-timeout", raw["ws-idle-timeout"]],
    ["queue-timeout", raw["queue-timeout"]],
    ["heartbeat-interval", raw["heartbeat-interval"]],
    ["stale-ttl", raw["stale-ttl"]],
    ["reconciliation-interval", raw["reconciliation-interval"]],
    ["hydration-timeout", raw["hydration-timeout"]],
    ["shutdown-drain-timeout", raw["shutdown-drain-timeout"]],
    ["shutdown-listener-grace", raw["shutdown-listener-grace"]],
    ["datastore-poll-interval", raw["datastore-poll-interval"]],
    ["continuation-sweep-interval", raw["continuation-sweep-interval"]],
    ["max-signal-wait-timeout", raw["max-signal-wait-timeout"]],
    ["token-gc-interval", raw["token-gc-interval"]],
    ["token-gc-grace-period", raw["token-gc-grace-period"]],
  ];
  for (const [name, value] of stringFields) {
    if (value !== undefined && typeof value !== "string") {
      throw configError(
        path,
        stringTypeMessage(name, path, value),
      );
    }
  }

  for (const name of ["auth", "tls"]) {
    const value = raw[name];
    if (
      value !== undefined && value !== null &&
      (typeof value !== "object" || Array.isArray(value))
    ) {
      throw configError(
        path,
        `Invalid ${name} in ${path}: expected mapping, got ${
          yamlTypeName(value)
        }`,
      );
    }
  }

  if (raw.auth && typeof raw.auth === "object" && !Array.isArray(raw.auth)) {
    const authObj = raw.auth as Record<string, unknown>;
    for (
      const name of [
        "admins",
        "allowed-collectives",
        "allowed-users",
        "restricted-model-types",
        "restricted-commands",
      ]
    ) {
      validateStringList(`auth.${name}`, authObj[name], path);
    }
    const authStringFields: [string, unknown][] = [
      ["auth.mode", authObj.mode],
      ["auth.oauth-provider", authObj["oauth-provider"]],
      ["auth.oauth-client-id", authObj["oauth-client-id"]],
      ["auth.oauth-client-name", authObj["oauth-client-name"]],
      ["auth.groups-field", authObj["groups-field"]],
      ["auth.group-refresh-interval", authObj["group-refresh-interval"]],
      ["auth.dashboard-idle-timeout", authObj["dashboard-idle-timeout"]],
    ];
    for (const [name, value] of authStringFields) {
      if (value !== undefined && typeof value !== "string") {
        throw configError(
          path,
          stringTypeMessage(name, path, value),
        );
      }
    }
    for (
      const name of [
        "approve-requires-explicit-grant",
        "signal-requires-explicit-grant",
        "tag-requires-explicit-grant",
        "steps-require-explicit-grant",
        "keep-oauth-client-in-vault",
      ]
    ) {
      const value = authObj[name];
      if (value !== undefined && typeof value !== "boolean") {
        throw configError(
          path,
          `Invalid auth.${name} in ${path}: expected boolean, got ${typeof value}`,
        );
      }
    }
  }

  if (raw.tls && typeof raw.tls === "object" && !Array.isArray(raw.tls)) {
    const tlsObj = raw.tls as Record<string, unknown>;
    const tlsStringFields: [string, unknown][] = [
      ["tls.cert-file", tlsObj["cert-file"]],
      ["tls.key-file", tlsObj["key-file"]],
      ["tls.ca-cert", tlsObj["ca-cert"]],
    ];
    for (const [name, value] of tlsStringFields) {
      if (value !== undefined && typeof value !== "string") {
        throw configError(
          path,
          stringTypeMessage(name, path, value),
        );
      }
    }
  }

  if (raw.triggers !== undefined) {
    if (
      typeof raw.triggers !== "object" || raw.triggers === null ||
      Array.isArray(raw.triggers)
    ) {
      throw configError(
        path,
        `Invalid triggers in ${path}: expected mapping of workflow name to trigger override`,
      );
    }
    const triggersObj = raw.triggers as Record<string, unknown>;
    for (const [name, entry] of Object.entries(triggersObj)) {
      validateTriggerOverrideEntry(entry, path, name, policy);
    }
  }

  validateWebhookEntries(
    raw.webhooks,
    path,
    policy === "warn" ? "ignore" : policy,
  );

  validateStringList("trusted-hosts", raw["trusted-hosts"], path);

  if (raw["dispatch-env-allow"] !== undefined) {
    const allow = raw["dispatch-env-allow"];
    if (
      !Array.isArray(allow) ||
      !allow.every((name) =>
        typeof name === "string" && name.trim() !== "" && !name.includes(",")
      )
    ) {
      throw configError(
        path,
        `Invalid dispatch-env-allow in ${path}: expected array of environment variable names`,
      );
    }
  }

  if (raw["reserved-worker-labels"] !== undefined) {
    const keys = raw["reserved-worker-labels"];
    if (
      !Array.isArray(keys) ||
      !keys.every((key) =>
        typeof key === "string" && key.trim() !== "" && !key.includes(",") &&
        !key.includes("=")
      )
    ) {
      throw configError(
        path,
        `Invalid reserved-worker-labels in ${path}: expected array of label keys`,
      );
    }
  }

  if (raw.audit !== undefined) {
    validateAuditConfig(raw.audit, path, policy);
  }

  if (raw["token-secrets"] !== undefined) {
    validateTokenSecretsConfig(raw["token-secrets"], path);
  }
}

export function validateTokenSecretsConfig(value: unknown, path: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw configError(
      path,
      `Invalid token-secrets in ${path}: expected mapping with vault and key`,
    );
  }
  const block = value as Record<string, unknown>;
  for (const field of ["vault", "key"] as const) {
    const fieldValue = block[field];
    // Values are used exactly as written, so surrounding whitespace is an
    // error rather than trimmed: the checks below see what the lookup sees.
    if (
      typeof fieldValue !== "string" || fieldValue.length === 0 ||
      fieldValue.trim() !== fieldValue
    ) {
      throw configError(
        path,
        `Invalid token-secrets.${field} in ${path}: expected a non-empty ` +
          "string without surrounding whitespace",
      );
    }
  }
  if (block.vault === TOKEN_SECRETS_VAULT_NAME) {
    throw configError(
      path,
      `Invalid token-secrets.vault in ${path}: the key cannot be stored in ` +
        `${TOKEN_SECRETS_VAULT_NAME}, the vault it encrypts. Name a vault ` +
        "whose storage is outside the datastore.",
    );
  }
}

/** serve reads it once at startup; changing it needs a restart */
export function parseTokenSecretsKeyConfig(
  config: ServeConfigFile | null,
  path: string,
): TokenSecretsKeyRef | undefined {
  const block = config?.["token-secrets"];
  if (block === undefined) return undefined;
  validateTokenSecretsConfig(block, path);
  return { vault: block.vault!, key: block.key! };
}

const KNOWN_WEBHOOK_ENTRY_KEYS = new Set([
  "route",
  "workflow",
  "secret",
  "scheme",
  "header",
  "prefix",
  "config",
  "optional",
  "reject-repeats",
]);

/** version 1 does not check webhook entry keys, so the default ignores them */
export type WebhookEntryKeyPolicy = "ignore" | "reject" | UnknownKeyCollector;

export function validateWebhookEntries(
  value: unknown,
  path: string,
  unknownKeys: WebhookEntryKeyPolicy = "ignore",
): readonly WebhookConfigEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw configError(
      path,
      `Invalid webhooks in ${path}: expected array, got ${typeof value}`,
    );
  }
  for (let i = 0; i < value.length; i++) {
    validateWebhookEntry(
      value[i],
      path,
      `webhook at index ${i} in ${path}`,
    );
    if (unknownKeys !== "ignore") {
      checkUnknownKeys(
        value[i] as Record<string, unknown>,
        KNOWN_WEBHOOK_ENTRY_KEYS,
        path,
        `webhooks[${i}].`,
        unknownKeys,
      );
    }
  }
  return value as WebhookConfigEntry[];
}

/** label names the entry in errors, e.g. "webhook at index 0 in serve.yaml" */
export function validateWebhookEntry(
  entry: unknown,
  path: string,
  label: string,
): void {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw configError(
      path,
      `Invalid ${label}: expected object`,
    );
  }
  const obj = entry as Record<string, unknown>;
  if (typeof obj.route !== "string" || !obj.route) {
    throw configError(
      path,
      `Invalid ${label}: route is required and must be a string`,
    );
  }
  if (!obj.route.startsWith("/")) {
    throw configError(
      path,
      `Invalid ${label}: route must start with '/', got '${obj.route}'`,
    );
  }
  if (typeof obj.workflow !== "string" || !obj.workflow) {
    throw configError(
      path,
      `Invalid ${label}: workflow is required and must be a string`,
    );
  }
  if (typeof obj.secret !== "string" || !obj.secret) {
    throw configError(
      path,
      `Invalid ${label}: secret is required and must be a string`,
    );
  }
  if (obj.scheme !== undefined) {
    if (
      typeof obj.scheme !== "string" ||
      !((WEBHOOK_SCHEMES as readonly string[]).includes(obj.scheme) ||
        isExtensionWebhookScheme(obj.scheme.toLowerCase()))
    ) {
      throw configError(
        path,
        `Invalid ${label}: scheme must be one of ${
          WEBHOOK_SCHEMES.join(", ")
        } or a webhook extension type (@collective/name), got '${obj.scheme}'`,
      );
    }
    if (obj.scheme === "generic" && typeof obj.header !== "string") {
      throw configError(
        path,
        `Invalid ${label}: generic scheme requires a header name`,
      );
    }
  }
  if (
    obj.config !== undefined &&
    (typeof obj.config !== "object" || obj.config === null ||
      Array.isArray(obj.config))
  ) {
    throw configError(
      path,
      `Invalid ${label}: config must be an object`,
    );
  }
  if (
    obj.config !== undefined &&
    !(typeof obj.scheme === "string" &&
      isExtensionWebhookScheme(obj.scheme.toLowerCase()))
  ) {
    throw configError(
      path,
      `Invalid ${label}: config is only supported for webhook extension schemes`,
    );
  }
  if (obj.optional !== undefined && typeof obj.optional !== "boolean") {
    throw configError(
      path,
      `Invalid ${label}: optional must be true or false`,
    );
  }
  if (
    obj["reject-repeats"] !== undefined &&
    typeof obj["reject-repeats"] !== "boolean"
  ) {
    throw configError(
      path,
      `Invalid ${label}: reject-repeats must be true or false`,
    );
  }
}

const KNOWN_TRIGGER_OVERRIDE_KEYS = new Set([
  "schedule",
  "timezone",
  "inputs",
  "catchUp",
]);

export function validateTriggerOverrideEntry(
  entry: unknown,
  path: string,
  workflowName: string,
  unknownKeys: UnknownKeyPolicy = "warn",
): void {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw configError(
      path,
      `Invalid trigger override for '${workflowName}' in ${path}: expected object with optional 'schedule', 'timezone', 'inputs' and 'catchUp'`,
    );
  }
  const obj = entry as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_TRIGGER_OVERRIDE_KEYS.has(key)) {
      if (unknownKeys instanceof UnknownKeyCollector) {
        unknownKeys.add(
          `triggers.${workflowName}.${key}`,
          KNOWN_TRIGGER_OVERRIDE_KEYS,
        );
        continue;
      }
      if (unknownKeys === "reject") {
        throw configError(
          path,
          `Unknown key triggers.${workflowName}.${key} in serve config file ${path} (version 2 refuses unknown keys)`,
        );
      }
      logger.warn(
        "Unknown key {key} in trigger override for {workflow} in {path} — ignoring",
        { key, workflow: workflowName, path },
      );
    }
  }
  if (obj.schedule !== undefined) {
    if (typeof obj.schedule !== "string") {
      throw configError(
        path,
        `Invalid trigger override for '${workflowName}' in ${path}: schedule must be a string, got ${typeof obj
          .schedule}`,
      );
    }
    try {
      const cron = new Cron(obj.schedule);
      cron.stop();
    } catch {
      throw configError(
        path,
        `Invalid trigger override for '${workflowName}' in ${path}: invalid cron expression '${obj.schedule}'`,
      );
    }
  }
  if (obj.timezone !== undefined) {
    if (
      typeof obj.timezone !== "string" ||
      !isValidScheduleTimeZone(obj.timezone)
    ) {
      throw configError(
        path,
        `Invalid trigger override for '${workflowName}' in ${path}: timezone ${SCHEDULE_TIME_ZONE_MESSAGE}`,
      );
    }
    // a zone belongs to the schedule it was written for
    if (obj.schedule === undefined) {
      throw configError(
        path,
        `Invalid trigger override for '${workflowName}' in ${path}: timezone requires 'schedule' in the same override`,
      );
    }
  }
  if (obj.inputs !== undefined) {
    if (
      typeof obj.inputs !== "object" || obj.inputs === null ||
      Array.isArray(obj.inputs)
    ) {
      throw configError(
        path,
        `Invalid trigger override for '${workflowName}' in ${path}: inputs must be a mapping`,
      );
    }
  }
  if (obj.catchUp !== undefined) {
    const parsed = ScheduleCatchUpSchema.safeParse(obj.catchUp);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `.${issue.path.join(".")}` : "";
      throw configError(
        path,
        `Invalid trigger override for '${workflowName}' in ${path}: catchUp${where}: ${
          issue?.message ?? "invalid"
        }`,
      );
    }
    // as on a workflow trigger; it also keeps the file loadable by an older
    // serve, which ignores catchUp but refuses an override with nothing else
    if (obj.schedule === undefined) {
      throw configError(
        path,
        `Invalid trigger override for '${workflowName}' in ${path}: catchUp requires 'schedule' in the same override`,
      );
    }
  }
  if (obj.schedule === undefined && obj.inputs === undefined) {
    throw configError(
      path,
      `Invalid trigger override for '${workflowName}' in ${path}: must specify at least 'schedule' or 'inputs'`,
    );
  }
}

export async function parseWebhookConfig(
  entry: WebhookConfigEntry,
  vault?: VaultSecretResolver,
): Promise<WebhookEndpoint> {
  const secret = await resolveSecret(entry.secret, vault);
  const extensionScheme = entry.scheme?.toLowerCase() ?? "";
  const scheme = (entry.scheme ?? "github") as WebhookScheme;

  let verifier: VerifierConfig;
  if (isExtensionWebhookScheme(extensionScheme)) {
    verifier = { scheme: extensionScheme, config: entry.config ?? {} };
  } else if (scheme === "generic") {
    verifier = {
      scheme: "generic",
      header: entry.header!,
      prefix: entry.prefix ?? "",
    };
  } else {
    verifier = { scheme };
  }

  return {
    route: entry.route,
    workflowIdOrName: entry.workflow,
    secret,
    verifier,
    ...(entry["reject-repeats"] === true ? { rejectRepeats: true } : {}),
  };
}

export function parseExplicitFlags(args: readonly string[]): Set<string> {
  const flags = new Set<string>();
  for (const arg of args) {
    if (!arg.startsWith("--")) continue;

    let flagName: string;
    const eqIndex = arg.indexOf("=");
    if (eqIndex !== -1) {
      flagName = arg.slice(2, eqIndex);
    } else {
      flagName = arg.slice(2);
    }

    if (flagName.startsWith("no-")) {
      flags.add(flagName.slice(3));
      flags.add(flagName);
    }

    flags.add(flagName);
  }
  return flags;
}

function kebabToCamel(s: string): string {
  return s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

export type EnvLookup = (name: string) => string | undefined;

export interface MergedServeOptions {
  port: number;
  host: string;
  schedule: boolean;
  lifecycleTimers: boolean;
  lifecycleTriggers: boolean;
  eventSourcesEnabled: boolean;
  /** config may hold a secret, so only shownEventSource leaves the process */
  eventSources?: readonly EventSourceConfigEntry[];
  certFile?: string;
  keyFile?: string;
  caCert?: string;
  grantsFile?: string;
  grantsDir?: string;
  /** relative paths resolve against the repository */
  webhookRoutesDir: string;
  /** a duration; unset or "off" leaves the routes directory unpolled */
  webhookRoutesPoll?: string;
  grantReload: string;
  address?: string;
  advertiseAddress?: string;
  allowCleartextAdvertise: boolean;
  webhook?: string[];
  webhookConfigs?: WebhookConfigEntry[];
  authMode: string;
  admins?: string;
  allowedCollectives?: string;
  allowedUsers?: string;
  oauthProvider?: string;
  oauthClientId?: string;
  oauthClientName?: string;
  groupsField?: string;
  restrictedModelTypes?: string;
  restrictedCommands?: string;
  groupRefreshInterval?: string;
  dashboardIdleTimeout?: string;
  approveRequiresExplicitGrant: boolean;
  signalRequiresExplicitGrant: boolean;
  tagRequiresExplicitGrant: boolean;
  stepsRequireExplicitGrant: boolean;
  keepOauthClientInVault: boolean;
  trustProxy: boolean;
  trustedProxyHops: number;
  wsIdleTimeout?: string;
  queueTimeout?: string;
  verifyOnEnroll: boolean;
  trustedHosts?: string;
  dispatchEnvAllow?: string;
  reservedWorkerLabels?: string;
  detachRuns: boolean;
  heartbeatInterval?: string;
  staleTtl?: string;
  reconciliationInterval?: string;
  hotReload: boolean;
  triggerOverrides?: Record<string, TriggerOverrideEntry>;
  maxConcurrentRuns?: number;
  minWorkers?: number;
  maxConcurrentScheduledRuns?: number;
  maxConcurrentWebhookRuns?: number;
  maxConcurrentSignalRuns?: number;
  maxRunsPerPrincipal?: number;
  maxRunDuration?: string;
  hydrationTimeout?: string;
  shutdownDrainTimeout?: string;
  shutdownListenerGrace?: string;
  datastorePollInterval?: string;
  continuationSweepInterval?: string;
  maxSignalWaitTimeout?: string;
  tokenGcInterval?: string;
  tokenGcGracePeriod?: string;
  enableInternalApi: boolean;
  mcp: boolean;
  /** serve.yaml only, already validated; McpOAuthClientPolicy.parse reads it */
  mcpOAuth?: unknown;
  remoteOnly: boolean;
  reusePort: boolean;
  dashboard: boolean;
  autoResume: boolean;
  restartOnHeapPressure: boolean;
  /** set only by a version 2 file */
  federation?: FederationConfig;
}

// resolved once on the merged options so the certificate serve reads and the
// one it reports are the same path; an empty value means TLS is off and is left
// alone
export function resolveServeTlsPaths(
  repoDir: string,
  merged: MergedServeOptions,
): MergedServeOptions {
  return {
    ...merged,
    certFile: merged.certFile
      ? resolveServePath(repoDir, merged.certFile)
      : merged.certFile,
    keyFile: merged.keyFile
      ? resolveServePath(repoDir, merged.keyFile)
      : merged.keyFile,
    caCert: merged.caCert
      ? resolveServePath(repoDir, merged.caCert)
      : merged.caCert,
  };
}

// the refusals leave the value out: a secret may sit in the wrong variable, and
// an error's first line goes to telemetry
function parseBooleanEnv(name: string, raw: string): boolean | undefined {
  switch (raw.trim().toLowerCase()) {
    case "":
      return undefined;
    case "true":
    case "1":
      return true;
    case "false":
    case "0":
    case "no":
    case "off":
      return false;
    default:
      throw new UserError(
        `Invalid ${name} environment variable: expected true or false`,
      );
  }
}

function parseNumberEnv(name: string, raw: string): number | undefined {
  if (raw.trim() === "") return undefined;
  const value = Number(raw);
  if (isNaN(value)) {
    throw new UserError(
      `Invalid ${name} environment variable: expected a number`,
    );
  }
  return value;
}

export function mergeServeOptions(
  config: ServeConfigFile | null,
  cliOptions: Record<string, unknown>,
  explicitFlags: ReadonlySet<string>,
  envLookup: EnvLookup = (name) => Deno.env.get(name),
): MergedServeOptions {
  function resolveString(
    flagName: string,
    cliValue: string | undefined,
    configValue: string | undefined,
    defaultValue: string | undefined,
  ): string | undefined {
    if (explicitFlags.has(flagName)) {
      return cliValue;
    }

    const envVarName = SERVE_ENV_MAP[kebabToCamel(flagName)];
    if (envVarName) {
      const envValue = envLookup(envVarName);
      if (envValue !== undefined) {
        return envValue;
      }
    }

    if (configValue !== undefined) {
      return configValue;
    }

    return defaultValue;
  }

  function resolveNumber(
    flagName: string,
    cliValue: number,
    configValue: number | undefined,
    defaultValue: number,
  ): number {
    if (explicitFlags.has(flagName)) {
      return cliValue;
    }

    if (configValue !== undefined) {
      return configValue;
    }

    return defaultValue;
  }

  function resolveOptionalNumber(
    flagName: string,
    cliValue: number | undefined,
    configValue: number | undefined,
  ): number | undefined {
    if (explicitFlags.has(flagName)) {
      return cliValue;
    }

    const envVarName = SERVE_ENV_MAP[kebabToCamel(flagName)];
    if (envVarName) {
      const envValue = envLookup(envVarName);
      if (envValue !== undefined) {
        const parsed = parseNumberEnv(envVarName, envValue);
        if (parsed !== undefined) return parsed;
      }
    }

    if (configValue !== undefined) {
      return configValue;
    }

    return undefined;
  }

  function resolveBoolean(
    flagName: string,
    cliValue: boolean,
    configValue: boolean | undefined,
    defaultValue: boolean,
  ): boolean {
    if (explicitFlags.has(flagName)) {
      return cliValue;
    }

    const envVarName = SERVE_ENV_MAP[kebabToCamel(flagName)];
    if (envVarName) {
      const envValue = envLookup(envVarName);
      if (envValue !== undefined) {
        const parsed = parseBooleanEnv(envVarName, envValue);
        if (parsed !== undefined) return parsed;
      }
    }

    if (configValue !== undefined) {
      return configValue;
    }

    return defaultValue;
  }

  const port = resolveNumber(
    "port",
    cliOptions.port as number,
    config?.port,
    9090,
  );

  const host = resolveString(
    "host",
    cliOptions.host as string | undefined,
    config?.host,
    "127.0.0.1",
  ) ?? "127.0.0.1";

  const schedule = resolveBoolean(
    "schedule",
    cliOptions.schedule as boolean,
    config?.schedule,
    true,
  );

  const lifecycleTimers = resolveBoolean(
    "lifecycle-timers",
    cliOptions.lifecycleTimers as boolean,
    config?.["lifecycle-timers"],
    true,
  );

  const lifecycleTriggers = resolveBoolean(
    "lifecycle-triggers",
    cliOptions.lifecycleTriggers as boolean,
    config?.["lifecycle-triggers"],
    true,
  );

  const eventSourcesEnabled = resolveBoolean(
    "event-sources",
    cliOptions.eventSources as boolean,
    config?.["event-sources-enabled"],
    true,
  );

  const certFile = resolveString(
    "cert-file",
    cliOptions.certFile as string | undefined,
    config?.tls?.["cert-file"],
    undefined,
  );

  const keyFile = resolveString(
    "key-file",
    cliOptions.keyFile as string | undefined,
    config?.tls?.["key-file"],
    undefined,
  );

  const caCert = resolveString(
    "ca-cert",
    cliOptions.caCert as string | undefined,
    config?.tls?.["ca-cert"],
    undefined,
  );

  const grantsFile = resolveString(
    "grants-file",
    cliOptions.grantsFile as string | undefined,
    config?.["grants-file"],
    undefined,
  );

  const address = resolveString(
    "address",
    cliOptions.address as string | undefined,
    config?.address,
    undefined,
  );

  const advertiseAddress = resolveString(
    "advertise-address",
    cliOptions.advertiseAddress as string | undefined,
    config?.["advertise-address"],
    undefined,
  );

  const allowCleartextAdvertise = resolveBoolean(
    "allow-cleartext-advertise",
    cliOptions.allowCleartextAdvertise as boolean,
    config?.["allow-cleartext-advertise"],
    false,
  );

  const grantsDir = resolveString(
    "grants-dir",
    cliOptions.grantsDir as string | undefined,
    config?.["grants-dir"],
    undefined,
  );

  const webhookRoutesDir = resolveString(
    "webhook-routes-dir",
    cliOptions.webhookRoutesDir as string | undefined,
    config?.["webhook-routes-dir"],
    undefined,
  ) || DEFAULT_WEBHOOK_ROUTES_DIR;

  const webhookRoutesPoll = resolveString(
    "webhook-routes-poll",
    cliOptions.webhookRoutesPoll as string | undefined,
    config?.["webhook-routes-poll"],
    undefined,
  ) || undefined;

  const grantReload = resolveString(
    "grant-reload",
    cliOptions.grantReload as string | undefined,
    config?.["grant-reload"],
    "manual",
  ) ?? "manual";

  const authMode = resolveString(
    "auth-mode",
    cliOptions.authMode as string | undefined,
    config?.auth?.mode,
    "none",
  ) ?? "none";

  const admins = resolveString(
    "admins",
    cliOptions.admins as string | undefined,
    config?.auth?.admins?.join(","),
    undefined,
  );

  const allowedCollectives = resolveString(
    "allowed-collectives",
    cliOptions.allowedCollectives as string | undefined,
    config?.auth?.["allowed-collectives"]?.join(","),
    undefined,
  );

  const allowedUsers = resolveString(
    "allowed-users",
    cliOptions.allowedUsers as string | undefined,
    config?.auth?.["allowed-users"]?.join(","),
    undefined,
  );

  const oauthProvider = resolveString(
    "oauth-provider",
    cliOptions.oauthProvider as string | undefined,
    config?.auth?.["oauth-provider"],
    undefined,
  );

  // A blank SWAMP_OAUTH_CLIENT_ID (a template rendering an unset variable) must
  // not erase the configured id: serve would then register a new client.
  const oauthClientId = resolveString(
    "oauth-client-id",
    cliOptions.oauthClientId as string | undefined,
    config?.auth?.["oauth-client-id"],
    undefined,
  )?.trim() || config?.auth?.["oauth-client-id"]?.trim() || undefined;

  const oauthClientName = resolveString(
    "oauth-client-name",
    cliOptions.oauthClientName as string | undefined,
    config?.auth?.["oauth-client-name"],
    undefined,
  );

  const groupsField = resolveString(
    "groups-field",
    cliOptions.groupsField as string | undefined,
    config?.auth?.["groups-field"],
    undefined,
  );

  const restrictedModelTypes = resolveString(
    "restricted-model-types",
    cliOptions.restrictedModelTypes as string | undefined,
    config?.auth?.["restricted-model-types"]?.join(","),
    undefined,
  );

  const restrictedCommands = resolveString(
    "restricted-commands",
    cliOptions.restrictedCommands as string | undefined,
    config?.auth?.["restricted-commands"]?.join(","),
    undefined,
  );

  const groupRefreshInterval = resolveString(
    "group-refresh-interval",
    cliOptions.groupRefreshInterval as string | undefined,
    config?.auth?.["group-refresh-interval"],
    undefined,
  );

  const dashboardIdleTimeout = resolveString(
    "dashboard-idle-timeout",
    cliOptions.dashboardIdleTimeout as string | undefined,
    config?.auth?.["dashboard-idle-timeout"],
    undefined,
  );

  const trustProxy = resolveBoolean(
    "trust-proxy",
    cliOptions.trustProxy as boolean,
    config?.["trust-proxy"],
    false,
  );

  const trustedProxyHops = resolveNumber(
    "trusted-proxy-hops",
    cliOptions.trustedProxyHops as number,
    config?.["trusted-proxy-hops"],
    DEFAULT_TRUSTED_PROXY_HOPS,
  );

  const wsIdleTimeout = resolveString(
    "ws-idle-timeout",
    cliOptions.wsIdleTimeout as string | undefined,
    config?.["ws-idle-timeout"],
    undefined,
  );

  const queueTimeout = resolveString(
    "queue-timeout",
    cliOptions.queueTimeout as string | undefined,
    config?.["queue-timeout"],
    undefined,
  );

  const verifyOnEnroll = resolveBoolean(
    "verify-on-enroll",
    cliOptions.verifyOnEnroll as boolean,
    config?.["verify-on-enroll"],
    false,
  );

  const trustedHosts = resolveString(
    "trusted-hosts",
    cliOptions.trustedHosts as string | undefined,
    config?.["trusted-hosts"]?.join(","),
    undefined,
  );

  const dispatchEnvAllow = resolveString(
    "dispatch-env-allow",
    cliOptions.dispatchEnvAllow as string | undefined,
    config?.["dispatch-env-allow"]?.join(","),
    undefined,
  );

  const reservedWorkerLabels = resolveString(
    "reserved-worker-labels",
    cliOptions.reservedWorkerLabels as string | undefined,
    config?.["reserved-worker-labels"]?.join(","),
    undefined,
  );

  const detachRuns = resolveBoolean(
    "detach-runs",
    cliOptions.detachRuns as boolean,
    config?.["detach-runs"],
    false,
  );

  const heartbeatInterval = resolveString(
    "heartbeat-interval",
    cliOptions.heartbeatInterval as string | undefined,
    config?.["heartbeat-interval"],
    undefined,
  );

  const staleTtl = resolveString(
    "stale-ttl",
    cliOptions.staleTtl as string | undefined,
    config?.["stale-ttl"],
    undefined,
  );

  const reconciliationInterval = resolveString(
    "reconciliation-interval",
    cliOptions.reconciliationInterval as string | undefined,
    config?.["reconciliation-interval"],
    undefined,
  );

  const hotReload = resolveBoolean(
    "hot-reload",
    cliOptions.hotReload as boolean,
    config?.["hot-reload"],
    false,
  );

  const maxConcurrentRuns = resolveOptionalNumber(
    "max-concurrent-runs",
    cliOptions.maxConcurrentRuns as number | undefined,
    config?.["max-concurrent-runs"],
  );

  const minWorkers = resolveOptionalNumber(
    "min-workers",
    cliOptions.minWorkers as number | undefined,
    config?.["min-workers"],
  );

  const maxConcurrentScheduledRuns = resolveOptionalNumber(
    "max-concurrent-scheduled-runs",
    cliOptions.maxConcurrentScheduledRuns as number | undefined,
    config?.["max-concurrent-scheduled-runs"],
  );

  const maxConcurrentWebhookRuns = resolveOptionalNumber(
    "max-concurrent-webhook-runs",
    cliOptions.maxConcurrentWebhookRuns as number | undefined,
    config?.["max-concurrent-webhook-runs"],
  );

  const maxConcurrentSignalRuns = resolveOptionalNumber(
    "max-concurrent-signal-runs",
    cliOptions.maxConcurrentSignalRuns as number | undefined,
    config?.["max-concurrent-signal-runs"],
  );

  const maxRunsPerPrincipal = resolveOptionalNumber(
    "max-runs-per-principal",
    cliOptions.maxRunsPerPrincipal as number | undefined,
    config?.["max-runs-per-principal"],
  );

  const maxRunDuration = resolveString(
    "max-run-duration",
    cliOptions.maxRunDuration as string | undefined,
    config?.["max-run-duration"],
    undefined,
  );

  const hydrationTimeout = resolveString(
    "hydration-timeout",
    cliOptions.hydrationTimeout as string | undefined,
    config?.["hydration-timeout"],
    undefined,
  );

  const shutdownDrainTimeout = resolveString(
    "shutdown-drain-timeout",
    cliOptions.shutdownDrainTimeout as string | undefined,
    config?.["shutdown-drain-timeout"],
    undefined,
  );

  const shutdownListenerGrace = resolveString(
    "shutdown-listener-grace",
    cliOptions.shutdownListenerGrace as string | undefined,
    config?.["shutdown-listener-grace"],
    undefined,
  );

  const datastorePollInterval = resolveString(
    "datastore-poll-interval",
    cliOptions.datastorePollInterval as string | undefined,
    config?.["datastore-poll-interval"],
    undefined,
  );

  const continuationSweepInterval = resolveString(
    "continuation-sweep-interval",
    cliOptions.continuationSweepInterval as string | undefined,
    config?.["continuation-sweep-interval"],
    undefined,
  );

  const maxSignalWaitTimeout = resolveString(
    "max-signal-wait-timeout",
    cliOptions.maxSignalWaitTimeout as string | undefined,
    config?.["max-signal-wait-timeout"],
    undefined,
  );

  const tokenGcInterval = resolveString(
    "token-gc-interval",
    cliOptions.tokenGcInterval as string | undefined,
    config?.["token-gc-interval"],
    undefined,
  );

  const tokenGcGracePeriod = resolveString(
    "token-gc-grace-period",
    cliOptions.tokenGcGracePeriod as string | undefined,
    config?.["token-gc-grace-period"],
    undefined,
  );

  const enableInternalApi = resolveBoolean(
    "enable-internal-api",
    cliOptions.enableInternalApi as boolean,
    config?.["enable-internal-api"],
    false,
  );

  const mcp = resolveBoolean(
    "mcp",
    cliOptions.mcp as boolean,
    config?.mcp,
    false,
  );

  const remoteOnly = resolveBoolean(
    "remote-only",
    cliOptions.remoteOnly as boolean,
    config?.["remote-only"],
    false,
  );

  const reusePort = resolveBoolean(
    "reuse-port",
    cliOptions.reusePort as boolean,
    config?.["reuse-port"],
    false,
  );

  const autoResume = resolveBoolean(
    "auto-resume",
    cliOptions.autoResume as boolean,
    config?.["auto-resume"],
    false,
  );

  const restartOnHeapPressure = resolveBoolean(
    "restart-on-heap-pressure",
    cliOptions.restartOnHeapPressure as boolean,
    config?.["restart-on-heap-pressure"],
    false,
  );

  const keepOauthClientInVault = resolveBoolean(
    "keep-oauth-client-in-vault",
    cliOptions.keepOauthClientInVault as boolean,
    config?.auth?.["keep-oauth-client-in-vault"],
    false,
  );

  const approveRequiresExplicitGrant = resolveBoolean(
    "approve-requires-explicit-grant",
    cliOptions.approveRequiresExplicitGrant as boolean,
    config?.auth?.["approve-requires-explicit-grant"],
    false,
  );

  const signalRequiresExplicitGrant = resolveBoolean(
    "signal-requires-explicit-grant",
    cliOptions.signalRequiresExplicitGrant as boolean,
    config?.auth?.["signal-requires-explicit-grant"],
    false,
  );

  const tagRequiresExplicitGrant = resolveBoolean(
    "tag-requires-explicit-grant",
    cliOptions.tagRequiresExplicitGrant as boolean,
    config?.auth?.["tag-requires-explicit-grant"],
    false,
  );

  const stepsRequireExplicitGrant = resolveBoolean(
    "steps-require-explicit-grant",
    cliOptions.stepsRequireExplicitGrant as boolean,
    config?.auth?.["steps-require-explicit-grant"],
    false,
  );

  const dashboard = resolveBoolean(
    "dashboard",
    cliOptions.dashboard as boolean,
    config?.dashboard,
    false,
  );

  // Webhooks: CLI --webhook flags replace config file webhooks entirely.
  // Config-file webhooks are passed as raw entries — secret resolution
  // (which may need async vault access) happens later at startup.
  let webhook: string[] | undefined;
  let webhookConfigs: WebhookConfigEntry[] | undefined;

  if (explicitFlags.has("webhook")) {
    webhook = cliOptions.webhook as string[] | undefined;
  } else if (config?.webhooks && config.webhooks.length > 0) {
    webhookConfigs = config.webhooks;
  }

  const triggerOverrides: Record<string, TriggerOverrideEntry> | undefined =
    config?.triggers && Object.keys(config.triggers).length > 0
      ? config.triggers
      : undefined;

  const federation = config?.version === 2 ? config.federation : undefined;

  return {
    port,
    host,
    schedule,
    lifecycleTimers,
    lifecycleTriggers,
    eventSourcesEnabled,
    ...(config?.["event-sources"]?.length
      ? { eventSources: config["event-sources"] }
      : {}),
    certFile,
    keyFile,
    grantsFile,
    grantsDir,
    webhookRoutesDir,
    ...(webhookRoutesPoll !== undefined ? { webhookRoutesPoll } : {}),
    grantReload,
    ...(address !== undefined ? { address } : {}),
    ...(advertiseAddress !== undefined ? { advertiseAddress } : {}),
    allowCleartextAdvertise,
    ...(caCert ? { caCert } : {}),
    webhook,
    webhookConfigs,
    authMode,
    admins,
    allowedCollectives,
    allowedUsers,
    oauthProvider,
    oauthClientId,
    oauthClientName,
    groupsField,
    restrictedModelTypes,
    restrictedCommands,
    groupRefreshInterval,
    dashboardIdleTimeout,
    approveRequiresExplicitGrant,
    signalRequiresExplicitGrant,
    tagRequiresExplicitGrant,
    stepsRequireExplicitGrant,
    keepOauthClientInVault,
    trustProxy,
    trustedProxyHops,
    wsIdleTimeout,
    queueTimeout,
    verifyOnEnroll,
    trustedHosts,
    dispatchEnvAllow,
    reservedWorkerLabels,
    detachRuns,
    heartbeatInterval,
    staleTtl,
    reconciliationInterval,
    hotReload,
    triggerOverrides,
    maxConcurrentRuns,
    minWorkers,
    maxConcurrentScheduledRuns,
    maxConcurrentWebhookRuns,
    maxConcurrentSignalRuns,
    maxRunsPerPrincipal,
    maxRunDuration,
    hydrationTimeout,
    shutdownDrainTimeout,
    shutdownListenerGrace,
    datastorePollInterval,
    continuationSweepInterval,
    maxSignalWaitTimeout,
    tokenGcInterval,
    tokenGcGracePeriod,
    enableInternalApi,
    mcp,
    ...(config?.["mcp-oauth"] !== undefined
      ? { mcpOAuth: config["mcp-oauth"] }
      : {}),
    remoteOnly,
    reusePort,
    dashboard,
    autoResume,
    restartOnHeapPressure,
    ...(federation !== undefined ? { federation } : {}),
  };
}

export const SERVE_CONFIG_PATH = DEFAULT_CONFIG_PATH;

export async function readServeConfigFile(
  repoDir: string,
  configPath?: string,
): Promise<ServeConfigFile | null> {
  const path = configPath ?? join(repoDir, DEFAULT_CONFIG_PATH);
  let content: string;
  try {
    content = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }
    throw configError(
      path,
      `Failed to read serve config file ${path}: ${error}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch (cause) {
    throw configError(
      path,
      `Invalid YAML in serve config file ${path}: ${cause}`,
    );
  }

  if (parsed === null || parsed === undefined) {
    return null;
  }

  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError(
      path,
      `Serve config file ${path} must be a YAML mapping, got ${
        Array.isArray(parsed) ? "array" : typeof parsed
      }`,
    );
  }

  return parsed as ServeConfigFile;
}

/**
 * written through its real path so the atomic rename replaces a symlink's
 * target, not the symlink; an existing file keeps its permission bits so a 0600
 * file holding webhook secrets stays private
 */
export async function writeServeConfigFile(
  repoDir: string,
  config: ServeConfigFile,
  configPath?: string,
): Promise<void> {
  const path = configPath ?? join(repoDir, DEFAULT_CONFIG_PATH);
  let target = path;
  if (configPath !== undefined) {
    try {
      target = await Deno.realPath(configPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  await writeServeConfigText(
    target,
    stringifyYaml(config as unknown as Record<string, unknown>),
  );
}

/** an existing file keeps its permission bits, so a 0600 file holding webhook secrets stays private */
export async function writeServeConfigText(
  target: string,
  content: string,
): Promise<void> {
  let mode: number | undefined;
  try {
    mode = (await Deno.stat(target)).mode ?? undefined;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  await Deno.mkdir(dirname(target), { recursive: true });
  await atomicWriteTextFile(
    target,
    content,
    mode === undefined ? undefined : { mode: mode & 0o777 },
  );
}

const KNOWN_AUDIT_KEYS = new Set([
  "stores",
  "sinks",
  "alerts",
  "batch-size",
  "flush-interval",
  "fail-open",
  "policy",
  "wal",
  "hmac",
]);

const KNOWN_AUDIT_STORE_KEYS = new Set([
  "target",
  "type",
  "config",
  "retention",
]);
const KNOWN_AUDIT_RETENTION_KEYS = new Set(["days"]);
const KNOWN_AUDIT_POLICY_KEYS = new Set(["default-level", "rules"]);
const KNOWN_AUDIT_POLICY_RULE_KEYS = new Set([
  "category",
  "action",
  "tier",
  "level",
  "hmac",
]);
const KNOWN_AUDIT_WAL_KEYS = new Set(["directory", "max-size"]);
const KNOWN_AUDIT_ALERT_KEYS = new Set([
  "name",
  "description",
  "match",
  "threshold",
  "action",
]);
const KNOWN_AUDIT_ALERT_MATCH_KEYS = new Set([
  "category",
  "action",
  "outcome",
  "principal",
]);
const KNOWN_AUDIT_ALERT_THRESHOLD_KEYS = new Set(["count", "window-seconds"]);
const KNOWN_AUDIT_ALERT_ACTION_KEYS = new Set(["type", "url"]);
const KNOWN_AUDIT_SINK_AUTH_KEYS = new Set([
  "type",
  "token",
  "value",
  "password",
  "header-name",
]);
const KNOWN_AUDIT_SINK_BATCH_KEYS = new Set(["size", "interval-ms"]);
const KNOWN_AUDIT_SINK_RETRY_KEYS = new Set(["max-attempts", "backoff-ms"]);
const KNOWN_AUDIT_SINK_FILTER_KEYS: ReadonlySet<string> = new Set(FILTER_KEYS);

// never acts under "warn", so it adds no version 1 warnings; non-mappings are skipped
function rejectUnknownKeys(
  value: unknown,
  known: ReadonlySet<string>,
  path: string,
  prefix: string,
  policy: UnknownKeyPolicy,
): void {
  if (policy === "warn") return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return;
  }
  checkUnknownKeys(
    value as Record<string, unknown>,
    known,
    path,
    prefix,
    policy,
  );
}

// RFC 5424 HOSTNAME; anything else would shift or split the message header
const SYSLOG_HOSTNAME = /^[\x21-\x7e]{1,255}$/;

function validateAuditConfig(
  audit: unknown,
  path: string,
  policy: UnknownKeyPolicy,
): void {
  if (typeof audit !== "object" || audit === null || Array.isArray(audit)) {
    throw configError(path, `Invalid audit in ${path}: expected mapping`);
  }
  const obj = audit as Record<string, unknown>;
  checkUnknownKeys(obj, KNOWN_AUDIT_KEYS, path, "audit.", policy);

  if (obj.stores !== undefined) {
    if (!Array.isArray(obj.stores)) {
      throw configError(
        path,
        `Invalid audit.stores in ${path}: expected array, got ${typeof obj
          .stores}`,
      );
    }
    for (let i = 0; i < obj.stores.length; i++) {
      const entry = obj.stores[i];
      if (
        typeof entry !== "object" || entry === null || Array.isArray(entry)
      ) {
        throw configError(
          path,
          `Invalid audit store at index ${i} in ${path}: expected object`,
        );
      }
      const storeObj = entry as Record<string, unknown>;
      rejectUnknownKeys(
        storeObj,
        KNOWN_AUDIT_STORE_KEYS,
        path,
        `audit.stores[${i}].`,
        policy,
      );
      if (typeof storeObj.target !== "string" || !storeObj.target) {
        throw configError(
          path,
          `Invalid audit store at index ${i} in ${path}: target is required and must be a string`,
        );
      }
      if (storeObj.type !== undefined && typeof storeObj.type !== "string") {
        throw configError(
          path,
          `Invalid audit store at index ${i} in ${path}: type must be a string`,
        );
      }
      if (
        storeObj.config !== undefined &&
        (typeof storeObj.config !== "object" || storeObj.config === null ||
          Array.isArray(storeObj.config))
      ) {
        throw configError(
          path,
          `Invalid audit store at index ${i} in ${path}: config must be an object`,
        );
      }
      if (
        (storeObj.type !== undefined) !== (storeObj.config !== undefined)
      ) {
        throw configError(
          path,
          `Invalid audit store at index ${i} in ${path}: type and config must both be present for a dedicated audit store`,
        );
      }
      if (storeObj.retention !== undefined) {
        if (
          typeof storeObj.retention !== "object" ||
          storeObj.retention === null ||
          Array.isArray(storeObj.retention)
        ) {
          throw configError(
            path,
            `Invalid audit store at index ${i} in ${path}: retention must be an object`,
          );
        }
        const retention = storeObj.retention as Record<string, unknown>;
        rejectUnknownKeys(
          retention,
          KNOWN_AUDIT_RETENTION_KEYS,
          path,
          `audit.stores[${i}].retention.`,
          policy,
        );
        if (
          typeof retention.days !== "number" ||
          !Number.isInteger(retention.days) ||
          retention.days < 1
        ) {
          throw configError(
            path,
            `Invalid audit store at index ${i} in ${path}: retention.days must be a positive integer`,
          );
        }
      }
    }
  }

  if (obj["fail-open"] !== undefined) {
    if (typeof obj["fail-open"] !== "boolean") {
      throw configError(
        path,
        `Invalid audit.fail-open in ${path}: expected boolean`,
      );
    }
  }

  if (obj.policy !== undefined) {
    if (
      typeof obj.policy !== "object" || obj.policy === null ||
      Array.isArray(obj.policy)
    ) {
      throw configError(
        path,
        `Invalid audit.policy in ${path}: expected mapping`,
      );
    }
    const policyBlock = obj.policy as Record<string, unknown>;
    rejectUnknownKeys(
      policyBlock,
      KNOWN_AUDIT_POLICY_KEYS,
      path,
      "audit.policy.",
      policy,
    );
    const validLevels = new Set([
      "none",
      "metadata",
      "request",
      "requestResponse",
    ]);
    if (
      policyBlock["default-level"] !== undefined &&
      (typeof policyBlock["default-level"] !== "string" ||
        !validLevels.has(policyBlock["default-level"]))
    ) {
      throw configError(
        path,
        `Invalid audit.policy.default-level in ${path}: expected one of none, metadata, request, requestResponse`,
      );
    }
    if (policyBlock.rules !== undefined) {
      if (!Array.isArray(policyBlock.rules)) {
        throw configError(
          path,
          `Invalid audit.policy.rules in ${path}: expected array`,
        );
      }
      const validTiers = new Set(["management", "data"]);
      for (let i = 0; i < policyBlock.rules.length; i++) {
        const rule = policyBlock.rules[i] as Record<string, unknown>;
        if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
          throw configError(
            path,
            `Invalid audit.policy.rules[${i}] in ${path}: expected object`,
          );
        }
        rejectUnknownKeys(
          rule,
          KNOWN_AUDIT_POLICY_RULE_KEYS,
          path,
          `audit.policy.rules[${i}].`,
          policy,
        );
        if (
          typeof rule.level !== "string" || !validLevels.has(rule.level)
        ) {
          throw configError(
            path,
            `Invalid audit.policy.rules[${i}].level in ${path}: expected one of none, metadata, request, requestResponse`,
          );
        }
        if (
          rule.category !== undefined && typeof rule.category !== "string"
        ) {
          throw configError(
            path,
            `Invalid audit.policy.rules[${i}].category in ${path}: expected string`,
          );
        }
        if (rule.action !== undefined && typeof rule.action !== "string") {
          throw configError(
            path,
            `Invalid audit.policy.rules[${i}].action in ${path}: expected string`,
          );
        }
        if (
          rule.tier !== undefined &&
          (typeof rule.tier !== "string" || !validTiers.has(rule.tier))
        ) {
          throw configError(
            path,
            `Invalid audit.policy.rules[${i}].tier in ${path}: expected one of management, data`,
          );
        }
        if (rule.hmac !== undefined && typeof rule.hmac !== "boolean") {
          throw configError(
            path,
            `Invalid audit.policy.rules[${i}].hmac in ${path}: expected boolean`,
          );
        }
      }
    }
  }

  if (obj.wal !== undefined) {
    if (
      typeof obj.wal !== "object" || obj.wal === null ||
      Array.isArray(obj.wal)
    ) {
      throw configError(path, `Invalid audit.wal in ${path}: expected mapping`);
    }
    const wal = obj.wal as Record<string, unknown>;
    rejectUnknownKeys(wal, KNOWN_AUDIT_WAL_KEYS, path, "audit.wal.", policy);
    if (wal.directory !== undefined && typeof wal.directory !== "string") {
      throw configError(
        path,
        `Invalid audit.wal.directory in ${path}: expected string`,
      );
    }
    if (wal["max-size"] !== undefined) {
      if (typeof wal["max-size"] !== "string") {
        throw configError(
          path,
          `Invalid audit.wal.max-size in ${path}: expected string (e.g. "100MB", "1GB")`,
        );
      }
      if (parseByteSize(wal["max-size"]) === null) {
        throw configError(
          path,
          `Invalid audit.wal.max-size in ${path}: expected format like "100MB" or "1GB", got "${
            wal["max-size"]
          }"`,
        );
      }
    }
  }

  if (obj["batch-size"] !== undefined) {
    if (
      typeof obj["batch-size"] !== "number" ||
      !Number.isInteger(obj["batch-size"]) ||
      obj["batch-size"] < 1
    ) {
      throw configError(
        path,
        `Invalid audit.batch-size in ${path}: expected positive integer`,
      );
    }
  }

  if (obj["flush-interval"] !== undefined) {
    if (typeof obj["flush-interval"] !== "string") {
      throw configError(
        path,
        `Invalid audit.flush-interval in ${path}: expected string (e.g. "5s", "10s"), got ${typeof obj[
          "flush-interval"
        ]}`,
      );
    }
    const parsed = parseDuration(obj["flush-interval"] as string);
    if (parsed === null) {
      throw configError(
        path,
        `Invalid audit.flush-interval in ${path}: expected format like "5s", "100ms", or "1m", got "${
          obj["flush-interval"]
        }"`,
      );
    }
    if (parsed <= 0) {
      throw configError(
        path,
        `Invalid audit.flush-interval in ${path}: must be positive, got "${
          obj["flush-interval"]
        }"`,
      );
    }
  }

  if (obj.hmac !== undefined) {
    if (
      typeof obj.hmac !== "object" || obj.hmac === null ||
      Array.isArray(obj.hmac)
    ) {
      throw configError(
        path,
        `Invalid audit.hmac in ${path}: expected mapping`,
      );
    }
    const hmac = obj.hmac as Record<string, unknown>;
    const knownHmacKeys = new Set(["vault", "key", "enabled"]);
    checkUnknownKeys(hmac, knownHmacKeys, path, "audit.hmac.", policy);
    if (hmac.vault !== undefined && typeof hmac.vault !== "string") {
      throw configError(
        path,
        `Invalid audit.hmac.vault in ${path}: expected string`,
      );
    }
    if (hmac.key !== undefined && typeof hmac.key !== "string") {
      throw configError(
        path,
        `Invalid audit.hmac.key in ${path}: expected string`,
      );
    }
    if (hmac.enabled !== undefined && typeof hmac.enabled !== "boolean") {
      throw configError(
        path,
        `Invalid audit.hmac.enabled in ${path}: expected boolean`,
      );
    }
  }

  if (obj.sinks !== undefined) {
    if (!Array.isArray(obj.sinks)) {
      throw configError(path, `Invalid audit.sinks in ${path}: expected array`);
    }
    const validSinkTypes = new Set(["webhook", "syslog"]);
    const knownWebhookKeys = new Set([
      "type",
      "url",
      "format",
      "auth",
      "batch",
      "retry",
      "filter",
      "max-pending",
    ]);
    const knownExtensionSinkKeys = new Set(["type", "config", "filter"]);
    const knownSyslogKeys = new Set([
      "type",
      "host",
      "port",
      "transport",
      "filter",
      "ca-cert",
      "hostname",
    ]);
    for (let i = 0; i < obj.sinks.length; i++) {
      const sink = obj.sinks[i];
      if (typeof sink !== "object" || sink === null || Array.isArray(sink)) {
        throw configError(
          path,
          `Invalid audit.sinks[${i}] in ${path}: expected object`,
        );
      }
      const s = sink as Record<string, unknown>;
      if (
        typeof s.type !== "string" ||
        !(validSinkTypes.has(s.type) || isExtensionAuditSinkType(s.type))
      ) {
        throw configError(
          path,
          `Invalid audit.sinks[${i}].type in ${path}: expected webhook, syslog, or an audit sink extension type (@collective/name)`,
        );
      }
      if (isExtensionAuditSinkType(s.type)) {
        checkUnknownKeys(
          s,
          knownExtensionSinkKeys,
          path,
          `audit.sinks[${i}].`,
          policy,
        );
        if (
          s.config !== undefined &&
          (typeof s.config !== "object" || s.config === null ||
            Array.isArray(s.config))
        ) {
          throw configError(
            path,
            `Invalid audit.sinks[${i}].config in ${path}: expected a mapping`,
          );
        }
      }
      if (s.type === "webhook") {
        checkUnknownKeys(
          s,
          knownWebhookKeys,
          path,
          `audit.sinks[${i}].`,
          policy,
        );
      } else if (s.type === "syslog") {
        checkUnknownKeys(
          s,
          knownSyslogKeys,
          path,
          `audit.sinks[${i}].`,
          policy,
        );
      }
      if (s.type === "webhook") {
        if (typeof s.url !== "string") {
          throw configError(
            path,
            `Invalid audit.sinks[${i}].url in ${path}: webhook sink requires a url`,
          );
        }
        try {
          new URL(s.url);
        } catch {
          throw configError(
            path,
            `Invalid audit.sinks[${i}].url in ${path}: "${s.url}" is not a valid URL`,
          );
        }
      }
      if (s.type === "webhook") {
        for (
          const [key, known] of [
            ["auth", KNOWN_AUDIT_SINK_AUTH_KEYS],
            ["batch", KNOWN_AUDIT_SINK_BATCH_KEYS],
            ["retry", KNOWN_AUDIT_SINK_RETRY_KEYS],
          ] as const
        ) {
          rejectUnknownKeys(
            s[key],
            known,
            path,
            `audit.sinks[${i}].${key}.`,
            policy,
          );
        }
      }
      rejectUnknownKeys(
        s.filter,
        KNOWN_AUDIT_SINK_FILTER_KEYS,
        path,
        `audit.sinks[${i}].filter.`,
        policy,
      );
      for (const problem of validateSinkFilter(s)) {
        logger.warn(
          "Audit sink entry {entry} in serve config file {path}: {problem}. The sink still filters as written",
          { entry: `audit.sinks[${i}]`, path, problem },
        );
      }
      if (s.type === "syslog") {
        if (typeof s.host !== "string") {
          throw configError(
            path,
            `Invalid audit.sinks[${i}].host in ${path}: syslog sink requires a host`,
          );
        }
        if (typeof s.port !== "number" || !Number.isInteger(s.port)) {
          throw configError(
            path,
            `Invalid audit.sinks[${i}].port in ${path}: syslog sink requires an integer port`,
          );
        }
        if (s.hostname !== undefined) {
          if (typeof s.hostname !== "string") {
            throw configError(
              path,
              stringTypeMessage(
                `audit.sinks[${i}].hostname`,
                path,
                s.hostname,
              ),
            );
          }
          if (!SYSLOG_HOSTNAME.test(s.hostname)) {
            throw configError(
              path,
              `Invalid audit.sinks[${i}].hostname in ${path}: expected 1 to 255 printable ASCII characters without spaces`,
            );
          }
        }
      }
    }
  }

  if (obj.alerts !== undefined) {
    if (!Array.isArray(obj.alerts)) {
      throw configError(
        path,
        `Invalid audit.alerts in ${path}: expected array`,
      );
    }
    for (let i = 0; i < obj.alerts.length; i++) {
      const alert = obj.alerts[i];
      if (typeof alert !== "object" || alert === null || Array.isArray(alert)) {
        throw configError(
          path,
          `Invalid audit.alerts[${i}] in ${path}: expected object`,
        );
      }
      const a = alert as Record<string, unknown>;
      rejectUnknownKeys(
        a,
        KNOWN_AUDIT_ALERT_KEYS,
        path,
        `audit.alerts[${i}].`,
        policy,
      );
      if (typeof a.name !== "string" || a.name.length === 0) {
        throw configError(
          path,
          `Invalid audit.alerts[${i}].name in ${path}: required string`,
        );
      }
      if (typeof a.match !== "object" || a.match === null) {
        throw configError(
          path,
          `Invalid audit.alerts[${i}].match in ${path}: required object`,
        );
      }
      rejectUnknownKeys(
        a.match,
        KNOWN_AUDIT_ALERT_MATCH_KEYS,
        path,
        `audit.alerts[${i}].match.`,
        policy,
      );
      if (typeof a.threshold !== "object" || a.threshold === null) {
        throw configError(
          path,
          `Invalid audit.alerts[${i}].threshold in ${path}: required object`,
        );
      }
      const threshold = a.threshold as Record<string, unknown>;
      rejectUnknownKeys(
        threshold,
        KNOWN_AUDIT_ALERT_THRESHOLD_KEYS,
        path,
        `audit.alerts[${i}].threshold.`,
        policy,
      );
      if (
        typeof threshold.count !== "number" ||
        !Number.isInteger(threshold.count) || threshold.count <= 0
      ) {
        throw configError(
          path,
          `Invalid audit.alerts[${i}].threshold.count in ${path}: expected positive integer`,
        );
      }
      if (
        typeof threshold["window-seconds"] !== "number" ||
        threshold["window-seconds"] <= 0
      ) {
        throw configError(
          path,
          `Invalid audit.alerts[${i}].threshold.window-seconds in ${path}: expected positive number`,
        );
      }
      if (typeof a.action !== "object" || a.action === null) {
        throw configError(
          path,
          `Invalid audit.alerts[${i}].action in ${path}: required object`,
        );
      }
      const action = a.action as Record<string, unknown>;
      rejectUnknownKeys(
        action,
        KNOWN_AUDIT_ALERT_ACTION_KEYS,
        path,
        `audit.alerts[${i}].action.`,
        policy,
      );
      if (action.type !== "webhook" && action.type !== "log") {
        throw configError(
          path,
          `Invalid audit.alerts[${i}].action.type in ${path}: expected one of webhook, log`,
        );
      }
      if (action.type === "webhook") {
        if (typeof action.url !== "string") {
          throw configError(
            path,
            `Invalid audit.alerts[${i}].action.url in ${path}: webhook action requires a url`,
          );
        }
        try {
          new URL(action.url);
        } catch {
          throw configError(
            path,
            `Invalid audit.alerts[${i}].action.url in ${path}: "${action.url}" is not a valid URL`,
          );
        }
      }
    }
  }
}

export function parseAuditConfig(
  config: ServeConfigFile | null,
): AuditConfig | null {
  if (!config?.audit) return null;
  const audit = config.audit;
  if (!audit.stores || audit.stores.length === 0) return null;

  let flushIntervalMs = 5_000;
  if (audit["flush-interval"]) {
    const parsed = parseDuration(audit["flush-interval"]);
    if (parsed !== null) flushIntervalMs = parsed;
  }

  let walMaxBytes = 100 * 1024 * 1024;
  if (audit.wal?.["max-size"]) {
    const parsed = parseByteSize(audit.wal["max-size"]);
    if (parsed !== null) walMaxBytes = parsed;
  }

  const sinks: AuditSinkConfigEntry[] = [];
  if (audit.sinks) {
    for (const raw of audit.sinks) {
      const type = raw.type as string;
      if (
        type === "webhook" || type === "syslog" ||
        isExtensionAuditSinkType(type)
      ) {
        sinks.push({ type, config: raw });
      }
    }
  }

  const alerts: AlertRuleConfigEntry[] = [];
  if (audit.alerts) {
    for (const raw of audit.alerts) {
      const r = raw as Record<string, unknown>;
      const match = r.match as Record<string, unknown>;
      const threshold = r.threshold as Record<string, unknown>;
      const action = r.action as Record<string, unknown>;
      alerts.push({
        name: r.name as string,
        description: r.description as string | undefined,
        match: {
          category: match.category as string | undefined,
          action: match.action as string | undefined,
          outcome: match.outcome as string | undefined,
          principal: match.principal as string | undefined,
        },
        threshold: {
          count: threshold.count as number,
          "window-seconds": threshold["window-seconds"] as number,
        },
        action: {
          type: action.type as "webhook" | "log",
          url: action.url as string | undefined,
        },
      });
    }
  }

  return {
    stores: audit.stores,
    batchSize: audit["batch-size"] ?? 100,
    flushIntervalMs,
    failOpen: audit["fail-open"] ?? true,
    walDir: audit.wal?.directory ?? ".swamp/audit-wal",
    walMaxBytes,
    policyDefaultLevel: audit.policy?.["default-level"] ?? "metadata",
    policyRules: audit.policy?.rules ?? [],
    hmacVault: audit.hmac?.vault ?? "_audit",
    hmacKey: audit.hmac?.key ?? "hmac-key",
    hmacEnabled: audit.hmac?.enabled ?? false,
    sinks,
    alerts,
  };
}

function parseDuration(value: string): number | null {
  const match = value.match(/^(\d+)(ms|s|m)$/);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  switch (match[2]) {
    case "ms":
      return num;
    case "s":
      return num * 1_000;
    case "m":
      return num * 60_000;
    default:
      return null;
  }
}

function parseByteSize(value: string): number | null {
  const match = value.match(/^(\d+)(KB|MB|GB)$/i);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  switch (match[2].toUpperCase()) {
    case "KB":
      return num * 1024;
    case "MB":
      return num * 1024 * 1024;
    case "GB":
      return num * 1024 * 1024 * 1024;
    default:
      return null;
  }
}

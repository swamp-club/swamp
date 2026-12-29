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

import { UserError } from "../../domain/errors.ts";
import { normalizeOwnerAddress } from "../../domain/datastore_v3/datastore_owner.ts";
import { SIGNAL_WAIT_MAX_TIMEOUT_SECONDS } from "../../domain/workflows/signal_wait.ts";
import {
  MAX_TIMER_DELAY_MS,
  parseTimeout,
  parseTimerDuration,
} from "../duration_parser.ts";
import {
  buildServeAuthConfig,
  type ServeAuthConfig,
} from "../../domain/access/serve_auth_config.ts";
import { resolveWebhooksDir } from "../resolve_webhooks_dir.ts";
import {
  DEFAULT_TOKEN_GC_GRACE_PERIOD_MS,
  DEFAULT_TOKEN_GC_INTERVAL_MS,
} from "../../serve/server_token_gc_service.ts";
import { parseDispatchEnvAllow } from "../../domain/remote/environment_snapshot.ts";
import { CLUB_API_KEY_FILE_FLAG } from "../../infrastructure/persistence/api_key_source.ts";
import {
  loadServeConfig,
  type MergedServeOptions,
  mergeServeOptions,
  parseExplicitFlags,
} from "../../serve/serve_config.ts";
import {
  OAUTH_CLIENT_SECRET_FILE_ENV,
  OAUTH_CLIENT_SECRET_FILE_FLAG,
} from "../../serve/oauth_client_secret_source.ts";
import { OAUTH_CLIENT_SECRET_ENV } from "../../domain/auth/auth_credentials.ts";
import { SERVE_ENV_MAP } from "../../serve/serve_env_map.ts";
import {
  DASHBOARD_SESSION_IDLE_MS,
  DASHBOARD_SESSION_MAX_MS,
} from "../../serve/dashboard_session_store.ts";
import { join, resolve } from "@std/path";
import type { RepoMarkerData } from "../../infrastructure/persistence/repo_marker_repository.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../../infrastructure/persistence/paths.ts";
import { SHUTDOWN_AFTER_DRAIN_MAX_MS } from "../../serve/shutdown_deadline.ts";
import { LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS } from "../../infrastructure/daemon/launchd_job.ts";
import { WINDOWS_SERVE_STOP_TIMEOUT_SECONDS } from "../../infrastructure/daemon/windows_stop_timeouts.ts";
import { DEFAULT_CONTINUATION_SWEEP_INTERVAL_MS } from "../../serve/continuation_sweep_service.ts";
import {
  cleartextTeamRefusal,
  normalizeAdvertiseAddress,
} from "../../domain/datastore_v3/serve_leader.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export const RECONCILIATION_JITTER_MS = 500;

export function parseReservedWorkerLabels(
  raw: string | undefined,
): readonly string[] {
  const keys = parseDispatchEnvAllow(raw) ?? [];
  const malformed = keys.find((key) => key.includes("="));
  if (malformed !== undefined) {
    throw new UserError(
      `Invalid reserved-worker-labels key '${malformed}': give label keys only, without '=value'`,
    );
  }
  return keys;
}

export function assertOffLoopbackSecurity(
  host: string,
  tlsEnabled: boolean,
  authMode: string,
): void {
  if (LOOPBACK_HOSTS.has(host)) return;

  if (!tlsEnabled) {
    throw new UserError(
      "Off-loopback binding requires TLS — provide --cert-file and --key-file, or bind to 127.0.0.1",
    );
  }
  if (authMode === "none") {
    throw new UserError(
      "Off-loopback binding requires authentication — set --auth-mode token or --auth-mode oauth, or bind to 127.0.0.1",
    );
  }
}

/**
 * pins both data and config dirs: pinning only SWAMP_HOME would move the config
 * dir and hide the login credentials, crash-looping token and oauth daemons
 */
export function buildServeDaemonEnv(): Record<string, string> {
  return {
    SWAMP_HOME: resolve(getSwampDataDir()),
    SWAMP_CONFIG_DIR: resolve(getSwampConfigDir()),
  };
}

/** where extension code lives; a webhook routes directory may sit in none */
export function webhookRouteExtensionDirs(
  repoDir: string,
  marker: RepoMarkerData | null,
): string[] {
  return [
    resolve(repoDir, resolveWebhooksDir(marker)),
    join(repoDir, "extensions"),
    join(repoDir, ".swamp"),
  ];
}

export function collectServeExtraArgs(options: AnyOptions): string[] {
  const args: string[] = [];
  if (options.config) {
    args.push("--config", options.config as string);
  }
  if (options.schedule === false) {
    args.push("--no-schedule");
  }
  if (options.grantsFile) {
    args.push("--grants-file", options.grantsFile as string);
  }
  if (options.address) {
    args.push("--address", options.address as string);
  }
  if (options.advertiseAddress) {
    args.push("--advertise-address", options.advertiseAddress as string);
  }
  if (options.caCert) {
    args.push("--ca-cert", options.caCert as string);
  }
  if (options.grantsDir) {
    args.push("--grants-dir", options.grantsDir as string);
  }
  if (options.webhookRoutesDir) {
    args.push("--webhook-routes-dir", options.webhookRoutesDir as string);
  }
  if (options.webhookRoutesPoll) {
    args.push("--webhook-routes-poll", options.webhookRoutesPoll as string);
  }
  if (options.grantReload && options.grantReload !== "manual") {
    args.push("--grant-reload", options.grantReload as string);
  }
  const webhooks = options.webhook as string[] | undefined;
  if (webhooks) {
    for (const spec of webhooks) {
      args.push("--webhook", spec);
    }
  }
  if (options.authMode && options.authMode !== "none") {
    args.push("--auth-mode", options.authMode as string);
  }
  if (options.admins) {
    args.push("--admins", options.admins as string);
  }
  if (options.allowedCollectives) {
    args.push("--allowed-collectives", options.allowedCollectives as string);
  }
  if (options.allowedUsers) {
    args.push("--allowed-users", options.allowedUsers as string);
  }
  if (options.oauthProvider) {
    args.push("--oauth-provider", options.oauthProvider as string);
  }
  if (options.oauthClientId) {
    args.push("--oauth-client-id", options.oauthClientId as string);
  }
  if (options.oauthClientName) {
    args.push("--oauth-client-name", options.oauthClientName as string);
  }
  if (options.clubApiKeyFile) {
    // The daemon runs from the repo directory, so a path relative to the
    // shell that ran `daemon enable` must be made absolute here.
    args.push(
      CLUB_API_KEY_FILE_FLAG,
      resolve(options.clubApiKeyFile as string),
    );
  }
  if (options.oauthClientSecretFile) {
    args.push(
      OAUTH_CLIENT_SECRET_FILE_FLAG,
      resolve(options.oauthClientSecretFile as string),
    );
  }
  if (options.groupsField) {
    args.push("--groups-field", options.groupsField as string);
  }
  if (options.restrictedModelTypes) {
    args.push(
      "--restricted-model-types",
      options.restrictedModelTypes as string,
    );
  }
  if (options.restrictedCommands) {
    args.push(
      "--restricted-commands",
      options.restrictedCommands as string,
    );
  }
  if (options.approveRequiresExplicitGrant) {
    args.push("--approve-requires-explicit-grant");
  }
  if (options.signalRequiresExplicitGrant) {
    args.push("--signal-requires-explicit-grant");
  }
  if (options.tagRequiresExplicitGrant) {
    args.push("--tag-requires-explicit-grant");
  }
  if (options.stepsRequireExplicitGrant) {
    args.push("--steps-require-explicit-grant");
  }
  if (options.keepOauthClientInVault) {
    args.push("--keep-oauth-client-in-vault");
  }
  if (options.groupRefreshInterval) {
    args.push(
      "--group-refresh-interval",
      options.groupRefreshInterval as string,
    );
  }
  if (options.dashboardIdleTimeout) {
    args.push(
      "--dashboard-idle-timeout",
      options.dashboardIdleTimeout as string,
    );
  }
  if (options.trustProxy) {
    args.push("--trust-proxy");
  }
  if (options.allowCleartextAdvertise) {
    args.push("--allow-cleartext-advertise");
  }
  if (options.trustedProxyHops !== undefined) {
    args.push("--trusted-proxy-hops", String(options.trustedProxyHops));
  }
  if (options.wsIdleTimeout) {
    args.push("--ws-idle-timeout", options.wsIdleTimeout as string);
  }
  if (options.queueTimeout) {
    args.push("--queue-timeout", options.queueTimeout as string);
  }
  if (options.verifyOnEnroll) {
    args.push("--verify-on-enroll");
  }
  if (options.trustedHosts) {
    args.push("--trusted-hosts", options.trustedHosts as string);
  }
  if (options.dispatchEnvAllow) {
    args.push("--dispatch-env-allow", options.dispatchEnvAllow as string);
  }
  if (options.reservedWorkerLabels) {
    args.push(
      "--reserved-worker-labels",
      options.reservedWorkerLabels as string,
    );
  }
  if (options.heartbeatInterval) {
    args.push("--heartbeat-interval", options.heartbeatInterval as string);
  }
  if (options.staleTtl) {
    args.push("--stale-ttl", options.staleTtl as string);
  }
  if (options.reconciliationInterval) {
    args.push(
      "--reconciliation-interval",
      options.reconciliationInterval as string,
    );
  }
  if (options.hydrationTimeout) {
    args.push("--hydration-timeout", options.hydrationTimeout as string);
  }
  if (options.shutdownDrainTimeout) {
    args.push(
      "--shutdown-drain-timeout",
      options.shutdownDrainTimeout as string,
    );
  }
  if (options.shutdownListenerGrace) {
    args.push(
      "--shutdown-listener-grace",
      options.shutdownListenerGrace as string,
    );
  }
  if (options.datastorePollInterval) {
    args.push(
      "--datastore-poll-interval",
      options.datastorePollInterval as string,
    );
  }
  if (options.continuationSweepInterval) {
    args.push(
      "--continuation-sweep-interval",
      options.continuationSweepInterval as string,
    );
  }
  if (options.maxSignalWaitTimeout) {
    args.push(
      "--max-signal-wait-timeout",
      options.maxSignalWaitTimeout as string,
    );
  }
  if (options.tokenGcInterval) {
    args.push("--token-gc-interval", options.tokenGcInterval as string);
  }
  if (options.tokenGcGracePeriod) {
    args.push(
      "--token-gc-grace-period",
      options.tokenGcGracePeriod as string,
    );
  }
  if (options.remoteOnly) {
    args.push("--remote-only");
  }
  if (options.reusePort) {
    args.push("--reuse-port");
  }
  if (options.maxConcurrentRuns !== undefined) {
    args.push(
      "--max-concurrent-runs",
      String(options.maxConcurrentRuns),
    );
  }
  if (options.minWorkers !== undefined) {
    args.push("--min-workers", String(options.minWorkers));
  }
  if (options.maxConcurrentScheduledRuns !== undefined) {
    args.push(
      "--max-concurrent-scheduled-runs",
      String(options.maxConcurrentScheduledRuns),
    );
  }
  if (options.maxConcurrentWebhookRuns !== undefined) {
    args.push(
      "--max-concurrent-webhook-runs",
      String(options.maxConcurrentWebhookRuns),
    );
  }
  if (options.maxConcurrentSignalRuns !== undefined) {
    args.push(
      "--max-concurrent-signal-runs",
      String(options.maxConcurrentSignalRuns),
    );
  }
  if (options.maxRunsPerPrincipal !== undefined) {
    args.push(
      "--max-runs-per-principal",
      String(options.maxRunsPerPrincipal),
    );
  }
  if (options.maxRunDuration) {
    args.push("--max-run-duration", options.maxRunDuration as string);
  }
  if (options.hotReload) {
    args.push("--hot-reload");
  }
  if (options.enableInternalApi) {
    args.push("--enable-internal-api");
  }
  if (options.mcp) {
    args.push("--mcp");
  }
  if (options.dashboard) {
    args.push("--dashboard");
  }
  if (options.autoResume) {
    args.push("--auto-resume");
  }
  if (options.restartOnHeapPressure) {
    args.push("--restart-on-heap-pressure");
  }
  return args;
}

export function validateServeDaemonArgs(
  options: AnyOptions,
  repoDir: string,
  unitEnv: Readonly<Record<string, string>>,
): ServeStartupSettings {
  const unitArgs = [
    "--repo-dir",
    repoDir,
    "--port",
    String(options.port),
    "--host",
    options.host as string,
  ];
  if (options.certFile) {
    unitArgs.push("--cert-file", options.certFile as string);
  }
  if (options.keyFile) {
    unitArgs.push("--key-file", options.keyFile as string);
  }
  for (const arg of collectServeExtraArgs(options)) {
    unitArgs.push(arg);
  }

  const configFile = loadServeConfig(
    options.config as string | undefined,
    repoDir,
  );
  const merged = mergeServeOptions(
    configFile,
    options,
    parseExplicitFlags(unitArgs),
    (name) => unitEnv[name],
  );
  const settings = resolveServeStartupSettings(merged);
  // Judged on the id alone: the secret file may not be mounted until boot.
  if (
    settings.authConfig.mode === "oauth" && options.oauthClientSecretFile &&
    !settings.authConfig.oauthClientId
  ) {
    throw new UserError(
      `${OAUTH_CLIENT_SECRET_FILE_FLAG} was given without a client id, so the daemon would fail on every start. ` +
        "Set --oauth-client-id, or auth.oauth-client-id in serve.yaml, to the client the secret belongs to " +
        `(${SERVE_ENV_MAP.oauthClientId} in this shell is not passed to the service).`,
    );
  }
  return settings;
}

export interface DaemonOAuthFlagOptions {
  readonly oauthClientId?: unknown;
  readonly oauthClientSecretFile?: unknown;
}

const DAEMON_OAUTH_ENV_FLAGS: ReadonlyArray<{
  readonly env: string;
  readonly option: keyof DaemonOAuthFlagOptions;
  readonly sources: string;
}> = [
  {
    env: SERVE_ENV_MAP.oauthClientId,
    option: "oauthClientId",
    sources: "--oauth-client-id or auth.oauth-client-id in serve.yaml",
  },
  {
    env: OAUTH_CLIENT_SECRET_FILE_ENV,
    option: "oauthClientSecretFile",
    sources: OAUTH_CLIENT_SECRET_FILE_FLAG,
  },
  {
    env: OAUTH_CLIENT_SECRET_ENV,
    option: "oauthClientSecretFile",
    sources: OAUTH_CLIENT_SECRET_FILE_FLAG,
  },
];

// a lost client id registers a stray client and a lost secret fails every start
export function daemonOAuthEnvWarnings(
  lookupEnv: (name: string) => string | undefined,
  options: DaemonOAuthFlagOptions,
  authConfig: ServeAuthConfig,
): string[] {
  if (authConfig.mode !== "oauth") return [];
  const warnings: string[] = [];
  for (const { env, option, sources } of DAEMON_OAUTH_ENV_FLAGS) {
    const value = lookupEnv(env)?.trim();
    if (!value || options[option]) continue;
    // serve.yaml names the same client, so the daemon loses nothing
    if (option === "oauthClientId" && value === authConfig.oauthClientId) {
      continue;
    }
    warnings.push(
      `${env} is set in this shell but is not passed to the daemon, which takes this setting only from ${sources}.`,
    );
  }
  return warnings;
}

const STOP_LIMITS: Partial<
  Record<typeof Deno.build.os, { seconds: number; killer: string }>
> = {
  darwin: {
    seconds: LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS,
    killer: "launchd kills",
  },
  windows: {
    seconds: WINDOWS_SERVE_STOP_TIMEOUT_SECONDS,
    killer: "the Windows daemon supervisor ends",
  },
};

/** A stop launchd or the Windows supervisor cuts short loses the runs still draining. */
export function daemonStopTimeoutWarnings(
  shutdownDrainTimeoutMs: number,
  os: typeof Deno.build.os,
): string[] {
  const limit = STOP_LIMITS[os];
  if (limit === undefined) return [];
  const limitMs = limit.seconds * 1000;
  const longestDrainMs = limitMs - SHUTDOWN_AFTER_DRAIN_MAX_MS;
  if (shutdownDrainTimeoutMs <= longestDrainMs) return [];
  return [
    `The shutdown drain timeout is ${
      shutdownDrainTimeoutMs / 1000
    } s, but ${limit.killer} a stopping daemon after ${limit.seconds} s, ` +
    `so runs still draining may be cut off. Set --shutdown-drain-timeout, or its key in serve.yaml, to ${
      longestDrainMs / 1000
    } s or less.`,
  ];
}

const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 30_000;

const DEFAULT_SHUTDOWN_LISTENER_GRACE_MS = 1_000;

// with reuse-port the kernel stops handing this process connections only once
// it stops listening, and no load balancer needs time to notice
export function parseShutdownListenerGrace(
  raw: string | undefined,
  reusePort: boolean,
): number {
  if (raw === undefined) {
    return reusePort ? 0 : DEFAULT_SHUTDOWN_LISTENER_GRACE_MS;
  }
  if (/^0+(ms|mo|[smhdwy])?$/i.test(raw.trim())) return 0;
  return parseTimerDuration(raw, "--shutdown-listener-grace");
}

export function parseShutdownDrainTimeout(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  if (/^0+(ms|mo|[smhdwy])?$/i.test(raw.trim())) return 0;
  return parseTimerDuration(raw, "--shutdown-drain-timeout");
}

export function parseDatastorePollInterval(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  if (/^\d+ms$/i.test(raw.trim())) {
    throw new UserError(
      `--datastore-poll-interval must be in whole seconds or larger units (minimum 1s, e.g. 1s, 30s, 1m); got ${raw}`,
    );
  }
  return parseTimerDuration(raw, "--datastore-poll-interval");
}

export function parseWebhookRoutesPoll(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || raw.trim().toLowerCase() === "off") return undefined;
  if (/^\d+ms$/i.test(raw.trim())) {
    throw new UserError(
      `--webhook-routes-poll must be off or whole seconds or larger units (minimum 1s, e.g. 10s, 30s, 1m); got ${raw}`,
    );
  }
  return parseTimerDuration(raw, "--webhook-routes-poll");
}

const DEFAULT_GROUP_REFRESH_MS = 4 * 60 * 60 * 1000;

const MIN_DASHBOARD_IDLE_MS = 60 * 60 * 1000;

export function parseDashboardIdleTimeout(raw: string | undefined): number {
  if (raw === undefined) return DASHBOARD_SESSION_IDLE_MS;
  const outOfRange = new UserError(
    `--dashboard-idle-timeout must be between 1h and 30d; got ${raw}`,
  );
  let ms: number;
  try {
    ms = parseTimeout(raw, "--dashboard-idle-timeout");
  } catch (error) {
    // zero parses as a duration but is refused as not positive; name the range instead
    if (/^\s*0+[a-z]*\s*$/i.test(raw)) throw outOfRange;
    throw error;
  }
  if (ms < MIN_DASHBOARD_IDLE_MS || ms > DASHBOARD_SESSION_MAX_MS) {
    throw outOfRange;
  }
  return ms;
}

export function parseContinuationSweepInterval(
  raw: string | undefined,
): number {
  if (raw === undefined) return DEFAULT_CONTINUATION_SWEEP_INTERVAL_MS;
  if (/^0+(s|m|h)?$/i.test(raw.trim())) return 0;
  if (/^\d+ms$/i.test(raw.trim())) {
    throw new UserError(
      `--continuation-sweep-interval must be in whole seconds or larger units (minimum 1s, e.g. 1s, 30s, 1m), or 0 to disable; got ${raw}`,
    );
  }
  return parseTimerDuration(raw, "--continuation-sweep-interval");
}

export function parseMaxSignalWaitTimeout(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  const seconds = parseTimeout(raw, "--max-signal-wait-timeout") / 1000;
  if (seconds > SIGNAL_WAIT_MAX_TIMEOUT_SECONDS) {
    throw new UserError(
      `--max-signal-wait-timeout (${raw}) is more than the one year (${SIGNAL_WAIT_MAX_TIMEOUT_SECONDS}s) any wait may ask for`,
    );
  }
  return seconds;
}

export interface TokenGcSettings {
  readonly intervalMs: number;
  readonly gracePeriodMs: number;
}

export function parseTokenGcSettings(
  interval: string | undefined,
  gracePeriod: string | undefined,
): TokenGcSettings {
  return {
    intervalMs: interval === undefined
      ? DEFAULT_TOKEN_GC_INTERVAL_MS
      : parseTokenGcDuration(interval, "--token-gc-interval", true),
    gracePeriodMs: gracePeriod === undefined
      ? DEFAULT_TOKEN_GC_GRACE_PERIOD_MS
      : parseTokenGcDuration(gracePeriod, "--token-gc-grace-period", false),
  };
}

function parseTokenGcDuration(
  raw: string,
  flagName: string,
  drivesTimer: boolean,
): number {
  const trimmed = raw.trim();
  if (/^0+(ms|mo|[smhdwy])?$/i.test(trimmed)) return 0;
  if (/^\d+ms$/i.test(trimmed)) {
    throw new UserError(
      `${flagName} must be in whole seconds or larger units (e.g. 30s, 1h); got ${raw}`,
    );
  }
  return drivesTimer
    ? parseTimerDuration(raw, flagName)
    : parseTimeout(raw, flagName);
}

export interface ServeStartupSettings {
  authConfig: ServeAuthConfig;
  /**
   * address clients reach this serve at; serve writes a claimed v3 datastore
   * only when it is the owner's
   */
  ownerAddress?: string;
  /**
   * this node's address as its team's other nodes reach it; the leader record
   * names it so followers can forward
   */
  advertiseAddress?: string;
  tlsEnabled: boolean;
  wsIdleTimeoutSeconds?: number;
  queueTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  staleTtlMs?: number;
  reconciliationIntervalMs?: number;
  shutdownDrainTimeoutMs: number;
  shutdownListenerGraceMs: number;
  hydrationTimeoutMs: number;
  datastorePollIntervalMs?: number;
  webhookRoutesPollMs?: number;
  continuationSweepIntervalMs: number;
  maxSignalWaitTimeoutSeconds?: number;
  tokenGcSettings: TokenGcSettings;
  /** 0 when group refresh is off */
  groupRefreshMs: number;
  dashboardIdleMs: number;
  dispatchEnvAllow?: readonly string[];
  reservedWorkerLabels: readonly string[];
  maxConcurrentRuns?: number;
  minWorkers?: number;
  maxConcurrentScheduledRuns?: number;
  maxConcurrentWebhookRuns?: number;
  maxConcurrentSignalRuns?: number;
  maxRunsPerPrincipal?: number;
  maxRunDurationMs?: number;
  grantReloadMode: "manual" | "auto";
}

export function resolveServeStartupSettings(
  merged: MergedServeOptions,
): ServeStartupSettings {
  const { certFile, keyFile } = merged;
  if ((certFile && !keyFile) || (!certFile && keyFile)) {
    throw new UserError(
      "Both --cert-file and --key-file must be provided together for TLS",
    );
  }
  const tlsEnabled = Boolean(certFile && keyFile);
  if (
    !Number.isInteger(merged.trustedProxyHops) || merged.trustedProxyHops < 1
  ) {
    throw new UserError(
      `--trusted-proxy-hops must be an integer of at least 1, got ${merged.trustedProxyHops}`,
    );
  }
  if (merged.trustedProxyHops > 1 && !merged.trustProxy) {
    throw new UserError(
      "--trusted-proxy-hops counts the proxies --trust-proxy trusts; set trust-proxy as well, or remove trusted-proxy-hops",
    );
  }
  const ownerAddress = merged.address === undefined
    ? undefined
    : normalizeOwnerAddress(merged.address);
  const advertiseAddress = merged.advertiseAddress === undefined
    ? undefined
    : normalizeAdvertiseAddress(merged.advertiseAddress);
  // an advertise address declares a team: refused before the repository opens
  const cleartextRefusal = cleartextTeamRefusal({
    ...(advertiseAddress !== undefined ? { publishes: advertiseAddress } : {}),
    teamMode: advertiseAddress !== undefined,
    allowCleartext: merged.allowCleartextAdvertise,
  });
  if (cleartextRefusal !== undefined) throw new UserError(cleartextRefusal);

  const wsIdleTimeoutRaw = merged.wsIdleTimeout;
  let wsIdleTimeoutSeconds: number | undefined;
  if (wsIdleTimeoutRaw !== undefined) {
    if (wsIdleTimeoutRaw === "0") {
      wsIdleTimeoutSeconds = 0;
    } else {
      wsIdleTimeoutSeconds = Math.round(
        parseTimeout(wsIdleTimeoutRaw) / 1000,
      );
    }
  }

  const queueTimeoutRaw = merged.queueTimeout;
  let queueTimeoutMs: number | undefined;
  if (queueTimeoutRaw !== undefined) {
    const normalized = queueTimeoutRaw.trim().replace(/^0[smhdw].*$/i, "0");
    queueTimeoutMs = normalized === "0"
      ? 0
      : parseTimeout(queueTimeoutRaw, "--queue-timeout");
  }

  const heartbeatIntervalMs = merged.heartbeatInterval !== undefined
    ? parseTimerDuration(merged.heartbeatInterval, "--heartbeat-interval")
    : undefined;

  const staleTtlMs = merged.staleTtl !== undefined
    ? parseTimeout(merged.staleTtl, "--stale-ttl")
    : undefined;

  const reconciliationIntervalMs = merged.reconciliationInterval !== undefined
    ? parseTimerDuration(
      merged.reconciliationInterval,
      "--reconciliation-interval",
      MAX_TIMER_DELAY_MS - RECONCILIATION_JITTER_MS,
    )
    : undefined;

  const shutdownDrainTimeoutMs = parseShutdownDrainTimeout(
    merged.shutdownDrainTimeout,
  );
  const shutdownListenerGraceMs = parseShutdownListenerGrace(
    merged.shutdownListenerGrace,
    merged.reusePort,
  );

  const hydrationTimeoutMs = merged.hydrationTimeout !== undefined
    ? parseTimerDuration(merged.hydrationTimeout, "--hydration-timeout")
    : 60_000;

  const datastorePollIntervalMs = parseDatastorePollInterval(
    merged.datastorePollInterval,
  );

  const webhookRoutesPollMs = parseWebhookRoutesPoll(merged.webhookRoutesPoll);

  const continuationSweepIntervalMs = parseContinuationSweepInterval(
    merged.continuationSweepInterval,
  );

  const maxSignalWaitTimeoutSeconds = parseMaxSignalWaitTimeout(
    merged.maxSignalWaitTimeout,
  );

  const tokenGcSettings = parseTokenGcSettings(
    merged.tokenGcInterval,
    merged.tokenGcGracePeriod,
  );

  const dispatchEnvAllow = parseDispatchEnvAllow(merged.dispatchEnvAllow);
  const reservedWorkerLabels = parseReservedWorkerLabels(
    merged.reservedWorkerLabels,
  );

  let groupRefreshMs = DEFAULT_GROUP_REFRESH_MS;
  if (merged.groupRefreshInterval !== undefined) {
    const normalized = merged.groupRefreshInterval.trim().replace(
      /^0[smhdw].*$/i,
      "0",
    );
    groupRefreshMs = normalized === "0" ? 0 : parseTimerDuration(
      merged.groupRefreshInterval,
      "--group-refresh-interval",
    );
  }

  const dashboardIdleMs = parseDashboardIdleTimeout(
    merged.dashboardIdleTimeout,
  );

  const maxConcurrentRuns = merged.maxConcurrentRuns;
  if (
    maxConcurrentRuns !== undefined &&
    (!Number.isInteger(maxConcurrentRuns) || maxConcurrentRuns < 1)
  ) {
    throw new UserError(
      `--max-concurrent-runs must be a positive integer, got ${maxConcurrentRuns}`,
    );
  }
  const minWorkers = merged.minWorkers;
  if (
    minWorkers !== undefined &&
    (!Number.isInteger(minWorkers) || minWorkers < 1)
  ) {
    throw new UserError(
      `--min-workers must be a positive integer, got ${minWorkers}`,
    );
  }
  const maxConcurrentScheduledRuns = merged.maxConcurrentScheduledRuns;
  if (
    maxConcurrentScheduledRuns !== undefined &&
    (!Number.isInteger(maxConcurrentScheduledRuns) ||
      maxConcurrentScheduledRuns < 1)
  ) {
    throw new UserError(
      `--max-concurrent-scheduled-runs must be a positive integer, got ${maxConcurrentScheduledRuns}`,
    );
  }
  const maxConcurrentWebhookRuns = merged.maxConcurrentWebhookRuns;
  if (
    maxConcurrentWebhookRuns !== undefined &&
    (!Number.isInteger(maxConcurrentWebhookRuns) ||
      maxConcurrentWebhookRuns < 1)
  ) {
    throw new UserError(
      `--max-concurrent-webhook-runs must be a positive integer, got ${maxConcurrentWebhookRuns}`,
    );
  }
  const maxConcurrentSignalRuns = merged.maxConcurrentSignalRuns;
  if (
    maxConcurrentSignalRuns !== undefined &&
    (!Number.isInteger(maxConcurrentSignalRuns) ||
      maxConcurrentSignalRuns < 1)
  ) {
    throw new UserError(
      `--max-concurrent-signal-runs must be a positive integer, got ${maxConcurrentSignalRuns}`,
    );
  }
  const maxRunsPerPrincipal = merged.maxRunsPerPrincipal;
  if (
    maxRunsPerPrincipal !== undefined &&
    (!Number.isInteger(maxRunsPerPrincipal) || maxRunsPerPrincipal < 1)
  ) {
    throw new UserError(
      `--max-runs-per-principal must be a positive integer, got ${maxRunsPerPrincipal}`,
    );
  }
  const maxRunDurationMs = merged.maxRunDuration !== undefined
    ? parseTimerDuration(String(merged.maxRunDuration), "--max-run-duration")
    : undefined;

  const authConfig = buildServeAuthConfig({
    authMode: merged.authMode,
    admins: merged.admins,
    allowedCollectives: merged.allowedCollectives,
    allowedUsers: merged.allowedUsers,
    oauthProvider: merged.oauthProvider,
    oauthClientId: merged.oauthClientId,
    groupsField: merged.groupsField,
    restrictedModelTypes: merged.restrictedModelTypes,
    restrictedCommands: merged.restrictedCommands,
    approveRequiresExplicitGrant: merged.approveRequiresExplicitGrant,
    signalRequiresExplicitGrant: merged.signalRequiresExplicitGrant,
    tagRequiresExplicitGrant: merged.tagRequiresExplicitGrant,
    stepsRequireExplicitGrant: merged.stepsRequireExplicitGrant,
  });

  assertOffLoopbackSecurity(merged.host, tlsEnabled, authConfig.mode);

  const grantReloadMode = merged.grantReload;
  if (grantReloadMode !== "manual" && grantReloadMode !== "auto") {
    throw new UserError(
      `Invalid --grant-reload value "${grantReloadMode}": must be "manual" or "auto"`,
    );
  }

  return {
    authConfig,
    tlsEnabled,
    ...(ownerAddress !== undefined ? { ownerAddress } : {}),
    ...(advertiseAddress !== undefined ? { advertiseAddress } : {}),
    wsIdleTimeoutSeconds,
    queueTimeoutMs,
    heartbeatIntervalMs,
    staleTtlMs,
    reconciliationIntervalMs,
    shutdownDrainTimeoutMs,
    shutdownListenerGraceMs,
    hydrationTimeoutMs,
    datastorePollIntervalMs,
    ...(webhookRoutesPollMs !== undefined ? { webhookRoutesPollMs } : {}),
    continuationSweepIntervalMs,
    maxSignalWaitTimeoutSeconds,
    tokenGcSettings,
    groupRefreshMs,
    dashboardIdleMs,
    ...(dispatchEnvAllow !== undefined ? { dispatchEnvAllow } : {}),
    reservedWorkerLabels,
    maxConcurrentRuns,
    minWorkers,
    maxConcurrentScheduledRuns,
    maxConcurrentWebhookRuns,
    maxConcurrentSignalRuns,
    maxRunsPerPrincipal,
    maxRunDurationMs,
    grantReloadMode,
  };
}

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
  type MergedServeOptions,
  mergeServeOptions,
  type ServeConfigFile,
} from "./serve_config.ts";
import { SERVE_ENV_MAP } from "./serve_env_map.ts";

export type SettingReloadClass =
  | "applied"
  | "restart"
  | "startup-only";

export interface SettingCatalogueEntry {
  /** the setting's name as an operator writes it in serve.yaml */
  readonly setting: string;
  /** the command-line flag that pins it, when there is one */
  readonly flag?: string;
  readonly reloadClass: SettingReloadClass;
  /** for restart: why a running process cannot take the change */
  readonly reason?: string;
}

interface AppliedEntry extends SettingCatalogueEntry {
  readonly reloadClass: "applied";
}

const NEW_PROCESS = "restart serve to change it; it needs a new process";
const NOT_YET = "not applied by reload yet; restart serve to change it";
const LIVENESS =
  "restart serve to change it; every instance judges its peers' liveness by it";

/**
 * Every MergedServeOptions key and how reload treats it. Keyed by the
 * merged option name so the type checker refuses a key that is not one.
 */
export const SETTING_CATALOGUE = {
  port: restart("port", "port", `${NEW_PROCESS}: the listener is bound to it`),
  host: restart("host", "host", `${NEW_PROCESS}: the listener is bound to it`),
  certFile: restart(
    "tls.cert-file",
    "cert-file",
    `${NEW_PROCESS}: the listener holds the certificate`,
  ),
  keyFile: restart(
    "tls.key-file",
    "key-file",
    `${NEW_PROCESS}: the listener holds the key`,
  ),
  caCert: restart(
    "tls.ca-cert",
    "ca-cert",
    `${NEW_PROCESS}: TLS connections are set up with it`,
  ),
  reusePort: restart(
    "reuse-port",
    "reuse-port",
    `${NEW_PROCESS}: the listener is bound with it`,
  ),
  address: restart(
    "address",
    "address",
    `${NEW_PROCESS}: it names this serve in the datastore`,
  ),
  advertiseAddress: restart(
    "advertise-address",
    "advertise-address",
    `${NEW_PROCESS}: peers learned it at startup`,
  ),
  allowCleartextAdvertise: restart(
    "allow-cleartext-advertise",
    "allow-cleartext-advertise",
    `${NEW_PROCESS}: it is checked at startup`,
  ),
  authMode: restart(
    "auth.mode",
    "auth-mode",
    `${NEW_PROCESS}: the auth mode decides which services run`,
  ),
  oauthProvider: restart(
    "auth.oauth-provider",
    "oauth-provider",
    `${NEW_PROCESS}: serve registered its OAuth client with it`,
  ),
  oauthClientId: restart(
    "auth.oauth-client-id",
    "oauth-client-id",
    `${NEW_PROCESS}: issued tokens belong to this client`,
  ),
  oauthClientName: restart(
    "auth.oauth-client-name",
    "oauth-client-name",
    `${NEW_PROCESS}: serve registered its OAuth client with it`,
  ),
  keepOauthClientInVault: restart(
    "auth.keep-oauth-client-in-vault",
    "keep-oauth-client-in-vault",
    `${NEW_PROCESS}: the OAuth client is set up with it`,
  ),
  lifecycleTimers: restart(
    "lifecycle-timers",
    "lifecycle-timers",
    `${NEW_PROCESS}: the timer service is built at startup or not at all`,
  ),
  lifecycleTriggers: restart(
    "lifecycle-triggers",
    "lifecycle-triggers",
    `${NEW_PROCESS}: the trigger service is built at startup or not at all`,
  ),
  hotReload: restart(
    "hot-reload",
    "hot-reload",
    `${NEW_PROCESS}: the signal handler is installed at startup`,
  ),
  federation: restart(
    "federation",
    undefined,
    `${NEW_PROCESS}: the federation role, hub and name are read once at startup`,
  ),
  // removals apply; an addition reports itself as needing a restart
  admins: applied("auth.admins", "admins"),
  allowedCollectives: applied(
    "auth.allowed-collectives",
    "allowed-collectives",
  ),
  allowedUsers: applied("auth.allowed-users", "allowed-users"),
  groupsField: applied("auth.groups-field", "groups-field"),
  restrictedModelTypes: applied(
    "auth.restricted-model-types",
    "restricted-model-types",
  ),
  restrictedCommands: applied(
    "auth.restricted-commands",
    "restricted-commands",
  ),
  groupRefreshInterval: applied(
    "auth.group-refresh-interval",
    "group-refresh-interval",
  ),
  dashboardIdleTimeout: applied(
    "auth.dashboard-idle-timeout",
    "dashboard-idle-timeout",
  ),
  approveRequiresExplicitGrant: applied(
    "auth.approve-requires-explicit-grant",
    "approve-requires-explicit-grant",
  ),
  signalRequiresExplicitGrant: applied(
    "auth.signal-requires-explicit-grant",
    "signal-requires-explicit-grant",
  ),
  tagRequiresExplicitGrant: applied(
    "auth.tag-requires-explicit-grant",
    "tag-requires-explicit-grant",
  ),
  stepsRequireExplicitGrant: applied(
    "auth.steps-require-explicit-grant",
    "steps-require-explicit-grant",
  ),
  schedule: applied("schedule", "schedule"),
  grantsFile: applied("grants-file", "grants-file"),
  grantsDir: applied("grants-dir", "grants-dir"),
  grantReload: applied("grant-reload", "grant-reload"),
  webhookRoutesDir: applied("webhook-routes-dir", "webhook-routes-dir"),
  webhookRoutesPoll: applied("webhook-routes-poll", "webhook-routes-poll"),
  trustProxy: applied("trust-proxy", "trust-proxy"),
  trustedProxyHops: applied("trusted-proxy-hops", "trusted-proxy-hops"),
  trustedHosts: applied("trusted-hosts", "trusted-hosts"),
  verifyOnEnroll: applied("verify-on-enroll", "verify-on-enroll"),
  dispatchEnvAllow: applied("dispatch-env-allow", "dispatch-env-allow"),
  // applied, a worker enrolled before a key was reserved would keep it
  reservedWorkerLabels: restart(
    "reserved-worker-labels",
    "reserved-worker-labels",
    "restart serve to change it; every worker then re-enrolls under the new keys",
  ),
  heartbeatInterval: restart(
    "heartbeat-interval",
    "heartbeat-interval",
    LIVENESS,
  ),
  staleTtl: restart("stale-ttl", "stale-ttl", LIVENESS),
  reconciliationInterval: applied(
    "reconciliation-interval",
    "reconciliation-interval",
  ),
  datastorePollInterval: applied(
    "datastore-poll-interval",
    "datastore-poll-interval",
  ),
  continuationSweepInterval: applied(
    "continuation-sweep-interval",
    "continuation-sweep-interval",
  ),
  tokenGcInterval: applied("token-gc-interval", "token-gc-interval"),
  tokenGcGracePeriod: applied("token-gc-grace-period", "token-gc-grace-period"),
  maxConcurrentScheduledRuns: applied(
    "max-concurrent-scheduled-runs",
    "max-concurrent-scheduled-runs",
  ),
  maxConcurrentWebhookRuns: applied(
    "max-concurrent-webhook-runs",
    "max-concurrent-webhook-runs",
  ),
  maxConcurrentSignalRuns: applied(
    "max-concurrent-signal-runs",
    "max-concurrent-signal-runs",
  ),
  remoteOnly: restart(
    "remote-only",
    "remote-only",
    "restart serve to change it; every step of a running run reads it",
  ),
  shutdownListenerGrace: applied(
    "shutdown-listener-grace",
    "shutdown-listener-grace",
  ),
  dashboard: applied("dashboard", "dashboard"),
  enableInternalApi: applied("enable-internal-api", "enable-internal-api"),
  mcp: applied("mcp", "mcp"),
  mcpOAuth: applied("mcp-oauth"),
  autoResume: applied("auto-resume", "auto-resume"),
  restartOnHeapPressure: applied(
    "restart-on-heap-pressure",
    "restart-on-heap-pressure",
  ),
  wsIdleTimeout: applied("ws-idle-timeout", "ws-idle-timeout"),
  maxSignalWaitTimeout: applied(
    "max-signal-wait-timeout",
    "max-signal-wait-timeout",
  ),
  shutdownDrainTimeout: applied(
    "shutdown-drain-timeout",
    "shutdown-drain-timeout",
  ),
  maxConcurrentRuns: applied("max-concurrent-runs", "max-concurrent-runs"),
  minWorkers: applied("min-workers", "min-workers"),
  maxRunsPerPrincipal: applied(
    "max-runs-per-principal",
    "max-runs-per-principal",
  ),
  maxRunDuration: applied("max-run-duration", "max-run-duration"),
  queueTimeout: applied("queue-timeout", "queue-timeout"),
  triggerOverrides: applied("triggers"),
  webhookConfigs: applied("webhooks", "webhook"),
  eventSources: applied("event-sources"),
  eventSourcesEnabled: applied("event-sources-enabled", "event-sources"),
  webhook: {
    setting: "--webhook",
    flag: "webhook",
    reloadClass: "startup-only",
  },
  hydrationTimeout: {
    setting: "hydration-timeout",
    flag: "hydration-timeout",
    reloadClass: "startup-only",
  },
  detachRuns: {
    setting: "detach-runs",
    flag: "detach-runs",
    reloadClass: "startup-only",
  },
} satisfies {
  readonly [K in keyof MergedServeOptions]-?: SettingCatalogueEntry;
};

/** the settings a running serve takes on reload; each needs an applier */
export type AppliedSettingKey = {
  [K in keyof typeof SETTING_CATALOGUE]: (typeof SETTING_CATALOGUE)[K] extends
    AppliedEntry ? K : never;
}[keyof typeof SETTING_CATALOGUE];

function applied(setting: string, flag?: string): AppliedEntry {
  return { setting, ...(flag ? { flag } : {}), reloadClass: "applied" };
}

function restart(
  setting: string,
  flag: string | undefined,
  reason: string,
): SettingCatalogueEntry {
  return {
    setting,
    ...(flag !== undefined ? { flag } : {}),
    reloadClass: "restart",
    reason,
  };
}

export interface SettingsReloadReport {
  readonly applied: readonly string[];
  /** applied settings that are in force only once their follow-up lands */
  readonly landing?: readonly string[];
  readonly needsRestart: readonly { setting: string; reason: string }[];
  readonly overridden: readonly { setting: string; by: string }[];
}

interface SettingsDiffContext {
  /** flags given explicitly at startup; they win over the file */
  readonly explicitFlags: ReadonlySet<string>;
  readonly envLookup: (name: string) => string | undefined;
  /** applied settings whose consumer is not running here, with the reason */
  readonly notRunning?: Partial<Record<keyof MergedServeOptions, string>>;
}

export interface SettingsDiffInput extends SettingsDiffContext {
  readonly before: ServeConfigFile | null;
  readonly after: ServeConfigFile | null;
}

export interface SettingValuesDiffInput extends SettingsDiffContext {
  readonly before: MergedServeOptions;
  readonly after: MergedServeOptions;
}

export interface SettingChanges {
  readonly applied: readonly AppliedSettingKey[];
  readonly needsRestart: readonly {
    key: keyof MergedServeOptions;
    reason: string;
  }[];
  readonly overridden: readonly { key: keyof MergedServeOptions; by: string }[];
}

/**
 * What the serve.yaml edit changed, judged on the file alone, and for each
 * changed key whether reload applies it, cannot, or is overridden by a startup
 * flag or environment variable.
 */
export function classifyServeSettingChanges(
  input: SettingsDiffInput,
): SettingChanges {
  return classifySettingValueChanges({
    ...input,
    before: fileSettingValues(input.before),
    after: fileSettingValues(input.after),
  });
}

/** the settings a serve.yaml sets on its own, before flags and environment */
export function fileSettingValues(
  config: ServeConfigFile | null,
): MergedServeOptions {
  // env overrides are judged apart, so none reaches the merge
  return mergeServeOptions(config, {}, new Set(), () => undefined);
}

export function classifySettingValueChanges(
  input: SettingValuesDiffInput,
): SettingChanges {
  const { before, after } = input;
  const appliedKeys: AppliedSettingKey[] = [];
  const needsRestart: { key: keyof MergedServeOptions; reason: string }[] = [];
  const overridden: { key: keyof MergedServeOptions; by: string }[] = [];
  for (
    const key of Object.keys(SETTING_CATALOGUE) as (keyof MergedServeOptions)[]
  ) {
    if (sameValue(before[key], after[key])) continue;
    const entry: SettingCatalogueEntry = SETTING_CATALOGUE[key];
    if (entry.reloadClass === "startup-only") continue;
    const by = overriddenBy(key, entry, input, before[key] ?? after[key]);
    if (by !== undefined) {
      overridden.push({ key, by });
    } else if (
      entry.reloadClass === "applied" && input.notRunning?.[key] === undefined
    ) {
      appliedKeys.push(key as AppliedSettingKey);
    } else {
      needsRestart.push({
        key,
        reason: input.notRunning?.[key] ?? entry.reason ?? NOT_YET,
      });
    }
  }
  return { applied: appliedKeys, needsRestart, overridden };
}

export function continuationSweepReloadReason(sweep: {
  readonly running: boolean;
  readonly bootPassOnly: boolean;
  readonly staysOn: boolean;
  /** what startup would decide with the reloaded interval */
  readonly startDecision:
    | "start"
    | "disabled"
    | "no_shared_claims"
    | "records_not_current"
    | "serve_starting";
}): string | undefined {
  if (sweep.running) {
    // a restart on this datastore runs the boot pass alone again
    if (sweep.staysOn && sweep.bootPassOnly) {
      return "the continuation sweep runs only at boot on this datastore, so its interval has no effect here; a restart does not change this";
    }
    return undefined;
  }
  if (!sweep.staysOn) return undefined;
  if (sweep.startDecision === "no_shared_claims") {
    return "the continuation sweep cannot run on this datastore: it has no shared control-plane store that can create a record atomically";
  }
  if (sweep.startDecision === "serve_starting") {
    return "serve is still starting; reload again once startup is complete";
  }
  if (sweep.startDecision === "records_not_current") {
    return "the boot hydration did not complete, so this instance's run records may be out of date; restart serve to start the continuation sweep";
  }
  if (sweep.bootPassOnly) {
    return "the continuation sweep runs only at boot on this datastore; restart serve to start it";
  }
  return undefined;
}

/** the reloaded settings this process cannot apply while it runs */
export function timedServiceReloadReasons(state: {
  readonly scheduling: { readonly running: boolean; readonly turnsOn: boolean };
  readonly dataPollers: boolean;
  readonly reconciliationLoop: boolean;
  readonly sweep: Parameters<typeof continuationSweepReloadReason>[0];
  readonly groupRefresh: {
    readonly running: boolean;
    readonly staysOn: boolean;
    /** OAuth mode with a client secret */
    readonly runnable: boolean;
  };
}): Partial<Record<keyof MergedServeOptions, string>> {
  const reasons: Partial<Record<keyof MergedServeOptions, string>> = {};
  if (!state.scheduling.running && !state.scheduling.turnsOn) {
    reasons.triggerOverrides =
      "scheduling is off on this serve; a reload that turns schedule on applies them";
  }
  if (!state.dataPollers) {
    reasons.datastorePollInterval = "no datastore poller runs on this serve";
  }
  if (!state.reconciliationLoop) {
    reasons.reconciliationInterval =
      "no reconciliation loop runs on this serve";
  }
  const sweep = continuationSweepReloadReason(state.sweep);
  if (sweep) reasons.continuationSweepInterval = sweep;
  const group = state.groupRefresh;
  if (!group.running && group.staysOn && !group.runnable) {
    reasons.groupRefreshInterval =
      "group refresh runs only with --auth-mode oauth and an OAuth client secret";
  }
  return reasons;
}

export function settingName(key: keyof MergedServeOptions): string {
  return SETTING_CATALOGUE[key].setting;
}

/** the report an operator reads, with settings named as serve.yaml names them */
export function diffServeSettings(
  input: SettingsDiffInput,
): SettingsReloadReport {
  const changes = classifyServeSettingChanges(input);
  return {
    applied: changes.applied.map(settingName),
    needsRestart: changes.needsRestart.map(({ key, reason }) => ({
      setting: settingName(key),
      reason,
    })),
    overridden: changes.overridden.map(({ key, by }) => ({
      setting: settingName(key),
      by,
    })),
  };
}

function overriddenBy(
  key: keyof MergedServeOptions,
  entry: SettingCatalogueEntry,
  input: SettingsDiffContext,
  value: unknown,
): string | undefined {
  if (entry.flag !== undefined && input.explicitFlags.has(entry.flag)) {
    return `--${entry.flag}`;
  }
  const envVar = SERVE_ENV_MAP[key];
  if (envVar === undefined) return undefined;
  const envValue = input.envLookup(envVar);
  if (envValue === undefined) return undefined;
  // startup reads a blank boolean or number as unset; a blank string is a value
  const blankIsUnset = typeof value === "boolean" || typeof value === "number";
  return blankIsUnset && envValue.trim() === "" ? undefined : envVar;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The options in force after a reload: the current ones with only the keys
 * the reload applied taken from the reloaded file, so a change this process
 * has not adopted never shows in the config or health views.
 */
export function overlayAppliedSettings(
  current: MergedServeOptions,
  next: MergedServeOptions,
  appliedKeys: readonly AppliedSettingKey[],
): MergedServeOptions {
  const live: Record<string, unknown> = { ...current };
  for (const key of appliedKeys) live[key] = next[key];
  return live as unknown as MergedServeOptions;
}

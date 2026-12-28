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

import { PendingRunEntries } from "./pending_run_entries.ts";
import {
  abortCancelled,
  type CancelIntentRecorder,
} from "../domain/workflows/continuation_claim.ts";
import type { RepositoryContext } from "../infrastructure/persistence/repository_factory.ts";
import type { DatastoreConfig } from "../domain/datastore/datastore_config.ts";
import type { DatastoreSyncService } from "../domain/datastore/datastore_sync_service.ts";
import type { WebhookPayload } from "../domain/expressions/model_resolver.ts";
import { errorPaths, markErrorPaths, UserError } from "../domain/errors.ts";
import { executeWorkflowWithLocks } from "./deps.ts";
import type { RunWriteFence } from "../domain/workflows/run_write_fence.ts";
import {
  RunInterruption,
  stopGraceFor,
} from "../domain/workflows/run_interruption.ts";
import { cancelCause } from "../domain/models/cancel_cause.ts";
import {
  VaultAccessDeniedError,
  withoutVaultAccess,
} from "../domain/vaults/run_vault_access.ts";
import { isVaultUnavailableError } from "../domain/vaults/vault_unavailable_error.ts";
import { isSecretNotFoundError } from "../domain/vaults/secret_not_found_error.ts";
import type { ServeRunVaultScope } from "./run_vault_access_policy.ts";
import type { SyncGate } from "./sync_gate.ts";
import { deleteActiveRun, writeActiveRun } from "./active_run_tracker.ts";
import { runDetached } from "../infrastructure/tracing/mod.ts";
import {
  type ExecutionObservation,
  observeExecution,
  observeExecutionWork,
  type TraceCarrier,
  traceCarrier,
} from "../domain/remote/observability.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  extractFirstStepError,
  type WorkflowRunView,
} from "../libswamp/workflows/workflow_run_view.ts";
import type { WebhookResponse } from "../domain/webhooks/webhook_handler.ts";
import type { WebhookConfigEntry } from "./serve_config.ts";
import { webhookTypeRegistry } from "../domain/webhooks/webhook_type_registry.ts";
import { evaluateExtensionTypeTrust } from "../domain/extensions/extension_type_trust.ts";
import { untrustedWebhookSchemeMessage } from "../domain/webhooks/webhook_type_trust.ts";
import {
  isExtensionWebhookScheme,
  isWebhookScheme,
  resolveWebhookHandler,
  type VerifierConfig,
  type WebhookHandlerResolution,
} from "./webhook_verifiers.ts";

const logger = getSwampLogger(["serve", "webhook"]);

const SIGNATURE_HEADER = "x-hub-signature-256";

const REDACTED_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-hub-signature",
  "x-shopify-hmac-sha256",
  "x-amzn-oidc-accesstoken",
  "x-amzn-oidc-data",
  "x-goog-iap-jwt-assertion",
  "cf-access-jwt-assertion",
  "x-forwarded-client-cert",
  TEAM_PEER_HEADER,
]);

const REDACTED_HEADER_SUFFIXES: readonly string[] = [
  "-token",
  "-secret",
];

export function isSensitiveHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if (REDACTED_HEADERS.has(lower)) return true;
  return REDACTED_HEADER_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * the signature and sensitive credential headers are dropped so they never leak
 * into workflow inputs or persistent storage
 */
export function buildWebhookPayload(
  body: Uint8Array,
  headers: Headers,
  route: string,
  signatureHeader: string = SIGNATURE_HEADER,
): WebhookPayload {
  const text = new TextDecoder().decode(body);
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Non-JSON payload — expose the raw string.
  }

  const excluded = signatureHeader.toLowerCase();
  const exposedHeaders: Record<string, string> = {};
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (lower === excluded) continue;
    if (isSensitiveHeader(lower)) continue;
    exposedHeaders[lower] = value;
  }

  return { body: parsed, headers: exposedHeaders, route };
}

const ENV_PREFIX = "@env=";
const FILE_PREFIX = "@file=";
const VAULT_PREFIX = "@vault=";

export interface VaultSecretResolver {
  get(vaultName: string, secretKey: string): Promise<string>;
  /** absent, every named vault counts as configured */
  getVaultNames?(): string[];
}

/** something a route depends on could not answer; the route itself may be fine */
export class WebhookEnvironmentError extends UserError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, "webhook_environment_unavailable");
    this.name = "WebhookEnvironmentError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export async function resolveSecret(
  raw: string,
  vault?: VaultSecretResolver,
  subject = "Webhook secret",
): Promise<string> {
  if (raw.startsWith(ENV_PREFIX)) {
    const varName = raw.slice(ENV_PREFIX.length);
    const value = Deno.env.get(varName);
    if (!value) {
      throw new UserError(
        `${subject} references environment variable '${varName}' ` +
          `(via ${ENV_PREFIX}), but it is not set or is empty`,
      );
    }
    return value;
  }

  if (raw.startsWith(FILE_PREFIX)) {
    const filePath = raw.slice(FILE_PREFIX.length);
    let content: string;
    try {
      content = Deno.readTextFileSync(filePath);
    } catch (cause) {
      throw markErrorPaths(
        new UserError(
          `${subject} references file '${filePath}' ` +
            `(via ${FILE_PREFIX}), but it could not be read: ${cause}`,
        ),
        [filePath, ...errorPaths(cause)],
      );
    }
    content = content.replace(/\r?\n$/, "");
    if (!content) {
      throw markErrorPaths(
        new UserError(
          `${subject} file '${filePath}' is empty`,
        ),
        [filePath],
      );
    }
    return content;
  }

  if (raw.startsWith(VAULT_PREFIX)) {
    const ref = raw.slice(VAULT_PREFIX.length);
    const colonIdx = ref.indexOf(":");
    if (colonIdx < 1) {
      throw new UserError(
        `${subject} uses ${VAULT_PREFIX} but the format is invalid: ` +
          `expected '@vault=<vault-name>:<key>', got '${raw}'`,
      );
    }
    const vaultName = ref.slice(0, colonIdx);
    const secretKey = ref.slice(colonIdx + 1);
    if (!secretKey) {
      throw new UserError(
        `${subject} uses ${VAULT_PREFIX} but the key is empty: ` +
          `expected '@vault=<vault-name>:<key>', got '${raw}'`,
      );
    }
    if (!vault) {
      throw new UserError(
        `${subject} references vault '${vaultName}' ` +
          `(via ${VAULT_PREFIX}), but no vault service is available. ` +
          `Ensure a vault is configured in your repo (see 'swamp vault create')`,
      );
    }
    let value: string;
    try {
      value = await vault.get(vaultName, secretKey);
    } catch (cause) {
      const context =
        `${subject} could not be resolved from vault '${vaultName}', ` +
        `key '${secretKey}' (via ${VAULT_PREFIX})`;
      if (isVaultUnavailableError(cause)) {
        throw new UserError(`${context}: ${cause.message}`, cause.code);
      }
      const message = `${context}: ${cause}`;
      // a missing key, a refused read or an unconfigured vault is an answer;
      // only a configured vault failing to answer is an outage
      const configured = vault.getVaultNames?.().includes(vaultName) ?? true;
      if (
        !configured || isSecretNotFoundError(cause) ||
        cause instanceof VaultAccessDeniedError
      ) {
        throw cause instanceof UserError ? cause : new UserError(message);
      }
      throw new WebhookEnvironmentError(message, { cause });
    }
    if (!value) {
      throw new UserError(
        `Vault '${vaultName}' returned an empty value for key '${secretKey}'`,
      );
    }
    return value;
  }

  return raw;
}

export interface WebhookEndpoint {
  readonly route: string;
  readonly workflowIdOrName: string;
  readonly secret: string;
  readonly verifier: VerifierConfig;
  /** absent reads as "config" */
  readonly source?: WebhookRouteSource;
  /** the route file's name, when source is "file" */
  readonly file?: string;
  /** the parsed route file this endpoint came from; never output */
  readonly routeFileEntry?: WebhookConfigEntry;
  /** the optional serve.yaml entry this endpoint came from; never output */
  readonly optionalEntry?: WebhookConfigEntry;
  /** a delivery whose signed body this route already accepted is refused */
  readonly rejectRepeats?: boolean;
}

/** never holds a secret, so it can be logged and audited */
export interface WebhookRouteChange {
  readonly route: string;
  readonly workflow: string;
  readonly scheme: string;
  readonly source: WebhookRouteSource;
  readonly file?: string;
}

export interface WebhookEndpointDiff {
  readonly added: readonly WebhookRouteChange[];
  readonly changed: readonly WebhookRouteChange[];
  readonly removed: readonly WebhookRouteChange[];
}

function routeChange(endpoint: WebhookEndpoint): WebhookRouteChange {
  return {
    route: endpoint.route,
    workflow: endpoint.workflowIdOrName,
    scheme: endpoint.verifier.scheme,
    source: endpoint.source ?? "config",
    ...(endpoint.file !== undefined ? { file: endpoint.file } : {}),
  };
}

/** routes are compared by path; changed and added report the new endpoint */
export function diffWebhookEndpoints(
  previous: readonly WebhookEndpoint[],
  next: readonly WebhookEndpoint[],
): WebhookEndpointDiff {
  const oldByRoute = new Map(previous.map((e) => [e.route, e]));
  const newByRoute = new Map(next.map((e) => [e.route, e]));
  const added: WebhookRouteChange[] = [];
  const changed: WebhookRouteChange[] = [];
  const removed: WebhookRouteChange[] = [];
  for (const [route, ep] of newByRoute) {
    const old = oldByRoute.get(route);
    if (!old) {
      added.push(routeChange(ep));
    } else if (
      old.workflowIdOrName !== ep.workflowIdOrName ||
      old.secret !== ep.secret ||
      JSON.stringify(old.verifier) !== JSON.stringify(ep.verifier) ||
      (old.source ?? "config") !== (ep.source ?? "config") ||
      old.file !== ep.file ||
      (old.rejectRepeats === true) !== (ep.rejectRepeats === true)
    ) {
      changed.push(routeChange(ep));
    }
  }
  for (const [route, ep] of oldByRoute) {
    if (!newByRoute.has(route)) removed.push(routeChange(ep));
  }
  return { added, changed, removed };
}

export function webhookEndpointDiffSize(diff: WebhookEndpointDiff): number {
  return diff.added.length + diff.changed.length + diff.removed.length;
}

/**
 * the scheme counts only when the fourth field is a known keyword; otherwise
 * the legacy form takes everything after the second colon as the secret, so a
 * colon-bearing secret cannot combine with an explicit scheme
 */
export async function parseWebhookFlag(
  flag: string,
  vault?: VaultSecretResolver,
): Promise<WebhookEndpoint> {
  const fields = flag.split(":");
  const usage =
    "expected '<route>:<workflow>:<secret>[:<scheme>[:<header>[:<prefix>]]]' " +
    "(note: generic scheme requires <header>)";

  if (fields.length < 3) {
    throw new UserError(`Invalid --webhook format: ${usage}, got '${flag}'`);
  }

  const route = fields[0];
  const workflowIdOrName = fields[1];

  let secret: string;
  let verifier: VerifierConfig;

  const extensionScheme = fields[3]?.toLowerCase() ?? "";
  if (fields.length >= 4 && isExtensionWebhookScheme(extensionScheme)) {
    // Extension scheme: config is only expressible in serve.yaml.
    secret = fields[2];
    verifier = { scheme: extensionScheme, config: {} };
  } else if (fields.length >= 4 && isWebhookScheme(fields[3])) {
    // Scheme-qualified form: fields are positional, so the secret cannot
    // contain a colon here.
    secret = fields[2];
    const scheme = fields[3];
    if (scheme === "generic") {
      const header = fields[4];
      if (!header) {
        throw new UserError(
          "Invalid --webhook format: the 'generic' scheme requires a header " +
            `name (<route>:<workflow>:<secret>:generic:<header>[:<prefix>]), got '${flag}'`,
        );
      }
      verifier = { scheme, header, prefix: fields[5] ?? "" };
    } else {
      verifier = { scheme };
    }
  } else {
    // Legacy form: secret is everything after the second colon (may contain
    // colons); scheme defaults to github.
    const firstColon = flag.indexOf(":");
    const secondColon = flag.indexOf(":", firstColon + 1);
    secret = flag.slice(secondColon + 1);
    verifier = { scheme: "github" };
  }

  secret = await resolveSecret(secret, vault);

  if (!route || !workflowIdOrName || !secret) {
    throw new UserError(
      `Invalid --webhook format: route, workflow, and secret must all be non-empty. Got '${flag}'`,
    );
  }

  if (!route.startsWith("/")) {
    throw new UserError(
      `Invalid --webhook route: must start with '/', got '${route}'`,
    );
  }

  return { route, workflowIdOrName, secret, verifier };
}

export async function resolveExtensionWebhookEndpoints(
  endpoints: readonly WebhookEndpoint[],
  resolveType: (type: string) => Promise<boolean>,
  trustedCollectives: readonly string[],
): Promise<WebhookEndpoint[]> {
  const resolved: WebhookEndpoint[] = [];
  for (const endpoint of endpoints) {
    const verifier = endpoint.verifier;
    if (!("config" in verifier)) {
      resolved.push(endpoint);
      continue;
    }
    let found: boolean;
    try {
      found = await resolveType(verifier.scheme);
    } catch (cause) {
      throw new WebhookEnvironmentError(
        `Webhook ${endpoint.route} uses scheme '${verifier.scheme}', but the ` +
          `webhook type could not be resolved: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        { cause },
      );
    }
    const info = found ? webhookTypeRegistry.get(verifier.scheme) : undefined;
    if (!info) {
      // The scheme is a webhook type, not an extension name — one
      // extension can ship several types under other names, so the hint
      // points at search rather than a pull of the scheme itself.
      throw new UserError(
        `Webhook ${endpoint.route} uses scheme '${verifier.scheme}', but no ` +
          `installed extension provides that webhook type. Pull the ` +
          `extension that ships it — find it with ` +
          `'swamp extension search --content-type webhooks'.`,
      );
    }
    const trust = evaluateExtensionTypeTrust(
      verifier.scheme,
      info.origin,
      trustedCollectives,
    );
    if (!trust.trusted) {
      throw new UserError(
        untrustedWebhookSchemeMessage(
          endpoint.route,
          verifier.scheme,
          trust.collective,
        ),
      );
    }
    let config: Record<string, unknown> = { ...verifier.config };
    if (info.configSchema) {
      const result = info.configSchema.safeParse(config);
      if (!result.success) {
        throw new UserError(
          `Invalid config for webhook ${endpoint.route} ` +
            `(scheme '${verifier.scheme}'): ${result.error.message}`,
        );
      }
      config = result.data as Record<string, unknown>;
    }
    resolved.push({
      ...endpoint,
      verifier: { scheme: verifier.scheme, config },
    });
  }
  return resolved;
}

function toHttpResponse(response: WebhookResponse): Response {
  // The Response constructor enforces the upper bound but permits 101.
  if (response.status < 200) {
    throw new RangeError(`invalid webhook response status ${response.status}`);
  }
  const headers = new Headers(response.headers);
  if (response.body === undefined) {
    return new Response(null, { status: response.status, headers });
  }
  if (typeof response.body === "string") {
    return new Response(response.body, { status: response.status, headers });
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Response(JSON.stringify(response.body), {
    status: response.status,
    headers,
  });
}

export async function readBodyWithLimit(
  req: Pick<Request, "body">,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array(0);

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export type WebhookEvent =
  | {
    kind: "webhook_received";
    route: string;
    workflowName: string;
  }
  | {
    kind: "webhook_rejected";
    route: string;
    workflowName: string;
    reason: string;
    sourceIp?: string;
  }
  | {
    kind: "webhook_queued";
    route: string;
    workflowName: string;
    runId: string;
  }
  | {
    kind: "webhook_started";
    route: string;
    workflowName: string;
    runId: string;
    sourceIp?: string;
    replayed: boolean;
  }
  | {
    kind: "webhook_denied";
    route: string;
    workflowName: string;
    /** the id the sender was told; no run was created under it */
    runId?: string;
    reason: string;
    sourceIp?: string;
    replayed: boolean;
  }
  | {
    kind: "webhook_completed";
    route: string;
    workflowName: string;
    runId: string;
  }
  | {
    kind: "webhook_failed";
    route: string;
    workflowName: string;
    error: string;
  };

export type WebhookEventHandler = (event: WebhookEvent) => void;

/** flags replace the serve config list; route files merge under either */
export type WebhookRouteSource = "config" | "flag" | "file";

export interface WebhookServiceDeps {
  /** a user's cancel is recorded before its abort; never the shutdown's */
  cancelIntents?: CancelIntentRecorder;
  /**
   * false on a follower in team mode, which answers a verified delivery with a
   * retryable 503 so the sender retries to the leader or once one leads.
   * Absent, every node takes runs.
   */
  acceptsRuns?: () => boolean;
  /** false until serve's startup completes; absent, the node takes runs at once */
  startupComplete?: () => boolean;
  /** true once serve's shutdown begins, before drain() runs; absent, only drain() refuses */
  shuttingDown?: () => boolean;
  /** true on a leader handing its runs over, whose successor replays what it queues */
  queuesForNextLeader?: () => boolean;
  /** stamped on each queued run, so a peer's boot leaves it to this process */
  pendingRunOwner?: PendingRunOwner;
  /**
   * a delivery received by a node that takes no runs is passed on raw before
   * verification, so the leader checks the signature and nothing is trusted
   * from the follower. Absent, it is verified here and refused
   */
  leaderLink?: LeaderLink;
  repoDir: string;
  repoContext: RepositoryContext;
  datastoreConfig: DatastoreConfig;
  endpoints: WebhookEndpoint[];
  syncService?: DatastoreSyncService;
  /**
   * webhook runs sync under the gate's shared mode. Required, undefined where
   * no gate exists, so the wiring cannot be forgotten
   */
  syncGate: SyncGate | undefined;
  runTracker?:
    import("../infrastructure/persistence/run_tracker_store.ts").RunTrackerStore;
  instanceId?: string;
  controlPlaneStore?:
    import("../domain/datastore/control_plane_store.ts").ControlPlaneStore;
  /** shared with the scheduler and the replay; absent, the service has its own */
  pendingRuns?: PendingRunEntries;
  /**
   * true where a missing run record shows that the run never started: an entry
   * is then kept until its run is saved. Elsewhere it is deleted before the
   * run, which a replay could otherwise do twice
   */
  keepsUntilSaved?: boolean;
  initiatedBy?: string;
  defaultVault?: string;
  runWriteFence?: RunWriteFence;
  /**
   * Authorizes each run at execution time, so queued and replayed runs are
   * both checked against the current policy. When absent every run proceeds.
   */
  authorizeRun?: WebhookRunAuthorizer;
  executeWorkflow?: typeof executeWorkflowWithLocks;
  handover?: import("./serve_handover.ts").ServeHandover;
  /**
   * builds, per run, the vault scope of the webhook principal; when absent runs
   * are unscoped
   */
  createVaultAccess?: () => ServeRunVaultScope | undefined;
  /**
   * How many webhook runs may be in flight at once, across every route.
   * Deliveries to the same route may overlap. Defaults to 1: one run at a
   * time, in arrival order.
   */
  maxConcurrentRuns?: number;
  /**
   * read on every delivery, so a reload that drops a collective refuses its
   * routes at once; absent, only local extension types are trusted
   */
  trustedCollectives?: () => readonly string[];
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}

export interface WebhookQueueStatus {
  readonly active: number;
  readonly queued: number;
  readonly oldestQueuedAt: string | null;
  readonly lastQueueDelayMs: number | null;
}

import type { WebhookAdmissionSnapshot } from "../domain/remote/run_progress.ts";
import { SERVE_NOT_LEADER_CODE } from "../domain/datastore_v3/serve_leader.ts";
import type { LeaderLink } from "./leader_link.ts";
import { TEAM_PEER_HEADER } from "./peer_auth.ts";
import { withDeadline } from "../infrastructure/persistence/datastore_format_marker_reader.ts";
import { NOT_READY_RETRY_AFTER_SECONDS } from "./serve_admission.ts";
import type {
  PendingRunEntry,
  PendingRunOwner,
} from "../infrastructure/persistence/run_tracker_store.ts";
import {
  claimWebhookDelivery,
  findWebhookDelivery,
  releaseWebhookDelivery,
} from "./webhook_delivery_claims.ts";

interface QueuedWebhookRun {
  lastProgressAt: string;
  admittedAt?: number;
  phaseStartedAt: number;
  runId?: string;
  queueObservation?: ExecutionObservation;
  receiptId?: string;
  receiptTrace?: TraceCarrier;
  pendingRunId?: string;
  workflowIdOrName: string;
  route: string;
  payload: WebhookPayload;
  traceparent?: string;
  tracestate?: string;
  sourceIp?: string;
  replayed?: boolean;
  enqueuedAt: number;
}

export interface WebhookRunRequest {
  readonly workflowIdOrName: string;
  readonly route: string;
  readonly sourceIp?: string;
  readonly replayed: boolean;
  /** the id the sender was told */
  readonly runId?: string;
}

export interface WebhookRunAuthorization {
  readonly allowed: boolean;
  /** The workflow to run: exactly the value authorization decided on. */
  readonly workflowIdOrName: string;
  /**
   * the id of the workflow authorization decided on; the run record carries it
   * so cancel and attach authorize that workflow
   */
  readonly workflowId?: string;
  readonly reason?: string;
}

export type WebhookRunAuthorizer = (
  request: WebhookRunRequest,
) => Promise<WebhookRunAuthorization>;

const MAX_WEBHOOK_BODY_BYTES = 10 * 1024 * 1024;
const MAX_QUEUE_DEPTH = 100;
const HANDOVER_QUEUE_PUT_TIMEOUT_MS = 5_000;
// under the 10 s many senders give a delivery, so a held one never races its retry
const LEADERLESS_HOLD_MS = 8_000;
const LEADERLESS_RETRY_MS = 250;
// held bodies are unverified, so what they may pin is bounded as well as their count
const LEADERLESS_HELD_BYTES = 64 * 1024 * 1024;
/** Names the run on every response that queues one. */
export const RUN_ID_HEADER = "X-Swamp-Run-Id";
/**
 * Retry-After for deliveries rejected while serve shuts down. Short, so the
 * sender's retry lands on the replacement instance rather than waiting out
 * this one's drain.
 */
const SHUTDOWN_RETRY_AFTER_SECONDS = 5;

export interface WebhookEndpointInfo {
  readonly route: string;
  readonly workflowIdOrName: string;
  readonly scheme: string;
  readonly source: WebhookRouteSource;
  readonly file?: string;
}

/** a run stop() aborted for shutdown; shutdown marks it interrupted */
export interface AbortedWebhookRun {
  readonly runId: string;
  readonly workflowId?: string;
  readonly workflowName: string;
  readonly startedAt: Date;
  /** a user or a cancel request cancelled it first and its cleanup outlasted the wait */
  readonly cancelledBeforeShutdown?: { readonly reason?: string };
}

interface RunningWebhookRun {
  readonly controller: AbortController;
  runId: string;
  workflow?: { id?: string; name: string };
  startedAt?: Date;
}

/** how long to wait before sending again a delivery no leader took, if none did */
async function retryNoLeaderAfter(
  response: Response,
): Promise<number | undefined> {
  if (response.status !== 503) return undefined;
  try {
    const reply = await response.clone().json();
    if (reply?.inFlight === true) return undefined;
    if (reply?.code === SERVE_NOT_LEADER_CODE) return LEADERLESS_RETRY_MS;
    // the leader ran its hooks before refusing, so its own pace is kept
    if (reply?.code === "not_ready" || reply?.code === "shutting_down") {
      const seconds = Number(response.headers.get("retry-after"));
      return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * up to maxConcurrentRuns queued runs execute at once; runs of the same route
 * or workflow may overlap since per-model locks guard shared state
 */
export class WebhookService {
  private readonly runQueue: QueuedWebhookRun[] = [];
  private maxConcurrentRuns: number;
  private readonly now: () => number;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly inFlight = new Map<Promise<void>, QueuedWebhookRun>();
  private readonly lastQueueDelayMs = new Map<string, number>();
  private eventHandler: WebhookEventHandler | null = null;
  private readonly running = new Map<string, RunningWebhookRun>();
  /** aborted by stop(), not by a cancel, so shutdown interrupts rather than cancels them */
  private readonly abortedAtStop = new Set<RunningWebhookRun>();
  private draining = false;
  private stopped = false;
  // never decremented on success: it bounds what one exiting process queues
  private queuedForNextLeader = 0;
  private warnedNoClaimStore = false;
  private heldForLeader = 0;
  private heldBytesForLeader = 0;
  private endpoints: WebhookEndpoint[];
  private readonly pendingRuns: PendingRunEntries;

  constructor(private readonly deps: WebhookServiceDeps) {
    this.pendingRuns = deps.pendingRuns ?? new PendingRunEntries(deps);
    this.endpoints = [...deps.endpoints];
    this.maxConcurrentRuns = Math.max(1, deps.maxConcurrentRuns ?? 1);
    this.now = deps.now ?? Date.now;
    this.delay = deps.delay ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** a lowered limit lets running runs finish; admitQueued starts the rest */
  setMaxConcurrentRuns(maxConcurrentRuns: number | undefined): void {
    this.maxConcurrentRuns = Math.max(1, maxConcurrentRuns ?? 1);
  }

  /** starts the queued runs a raised limit now has room for */
  admitQueued(): void {
    if (this.stopped || this.draining) return;
    this.processQueue();
  }

  setEventHandler(handler: WebhookEventHandler): void {
    this.eventHandler = handler;
  }

  /** Admin-only diagnostics; receipt IDs are not workflow run IDs. */
  admissionSnapshots(): WebhookAdmissionSnapshot[] {
    const active = [...this.inFlight.values()];
    return [...this.runQueue, ...active].map((entry) => {
      const queued = entry.admittedAt === undefined;
      const blocked = queued && active.length >= this.maxConcurrentRuns
        ? active
        : [];
      return {
        receiptId: entry.receiptId ?? entry.pendingRunId ?? "unknown",
        workflow: entry.workflowIdOrName,
        phase: queued ? "queued" : entry.runId ? "executing" : "starting",
        phaseElapsedMs: Math.max(0, performance.now() - entry.phaseStartedAt),
        enqueuedAt: new Date(entry.enqueuedAt).toISOString(),
        lastProgressAt: entry.lastProgressAt,
        traceId: entry.receiptTrace?.traceparent.split("-")[1],
        runId: entry.runId,
        blockingRunIds: blocked.flatMap((item) =>
          item.runId ? [item.runId] : []
        ),
        unknownBlockers: blocked.filter((item) => !item.runId).length,
      };
    });
  }

  updateEndpoints(newEndpoints: readonly WebhookEndpoint[]): number {
    const diff = diffWebhookEndpoints(this.endpoints, newEndpoints);
    for (const ep of diff.added) {
      logger.info("Webhook route added: {route} → {workflow} ({scheme})", {
        route: ep.route,
        workflow: ep.workflow,
        scheme: ep.scheme,
      });
    }
    for (const ep of diff.changed) {
      logger.info("Webhook route updated: {route} → {workflow} ({scheme})", {
        route: ep.route,
        workflow: ep.workflow,
        scheme: ep.scheme,
      });
    }
    for (const ep of diff.removed) {
      this.lastQueueDelayMs.delete(ep.route);
      logger.info("Webhook route removed: {route}", { route: ep.route });
    }

    this.endpoints = [...newEndpoints];
    return webhookEndpointDiffSize(diff);
  }

  /** holds resolved secrets: for the route table builder only */
  currentEndpoints(): readonly WebhookEndpoint[] {
    return this.endpoints;
  }

  listEndpoints(): ReadonlyArray<WebhookEndpointInfo> {
    return this.endpoints.map((e) => ({
      route: e.route,
      workflowIdOrName: e.workflowIdOrName,
      scheme: e.verifier.scheme,
      source: e.source ?? "config",
      ...(e.file !== undefined ? { file: e.file } : {}),
    }));
  }

  queueStatus(route: string): WebhookQueueStatus {
    let active = 0;
    for (const entry of this.inFlight.values()) {
      if (entry.route === route) active++;
    }
    const waiting = this.runQueue.filter((entry) => entry.route === route);
    const oldest = waiting.reduce<number | undefined>(
      (min, entry) =>
        min === undefined || entry.enqueuedAt < min ? entry.enqueuedAt : min,
      undefined,
    );
    return {
      active,
      queued: waiting.length,
      oldestQueuedAt: oldest === undefined
        ? null
        : new Date(oldest).toISOString(),
      lastQueueDelayMs: this.lastQueueDelayMs.get(route) ?? null,
    };
  }

  /** a delivery to one of this service's endpoints */
  matchesEndpoint(req: Request): boolean {
    if (req.method !== "POST") return false;
    const path = new URL(req.url).pathname;
    return this.endpoints.some((endpoint) => endpoint.route === path);
  }

  async handleRequest(
    req: Request,
    sourceIp?: string,
  ): Promise<Response | null> {
    if (!this.matchesEndpoint(req)) return null;
    const receiptId = crypto.randomUUID();
    return await observeExecutionWork("webhook.receipt", {
      "swamp.webhook.receipt_id": receiptId,
    }, async (observation) => {
      const response = await this.handleObservedRequest(
        req,
        sourceIp,
        receiptId,
        observation,
      );
      observation.attributes({
        "http.response.status_code": response?.status ?? 404,
      });
      if (response && response.status >= 400) observation.end("error");
      return response;
    });
  }

  private async handleObservedRequest(
    req: Request,
    sourceIp: string | undefined,
    receiptId: string,
    receipt: ExecutionObservation,
  ): Promise<Response | null> {
    if (req.method !== "POST") {
      return null;
    }

    const url = new URL(req.url);
    const endpoint = this.endpoints.find((e) => e.route === url.pathname);
    if (!endpoint) {
      return null;
    }

    if (
      this.shuttingDown() && !this.forwardsToLeader() &&
      !this.queuesForNextLeader()
    ) {
      return this.shuttingDownResponse(endpoint, sourceIp);
    }

    this.emit({
      kind: "webhook_received",
      route: endpoint.route,
      workflowName: endpoint.workflowIdOrName,
    });

    const resolution = this.resolveHandler(endpoint);
    if (resolution.kind === "missing") {
      return this.handlerFailure(
        endpoint,
        "Webhook handler unavailable",
        sourceIp,
      );
    }
    if (resolution.kind === "untrusted") {
      return this.handlerFailure(
        endpoint,
        `Webhook scheme ${endpoint.verifier.scheme} comes from untrusted ` +
          `collective ${resolution.collective}`,
        sourceIp,
      );
    }
    const verifier = resolution.handler;

    for (const header of verifier.requiredHeaders) {
      if (!req.headers.get(header)) {
        this.emit({
          kind: "webhook_rejected",
          route: endpoint.route,
          workflowName: endpoint.workflowIdOrName,
          reason: `Missing ${header} header`,
          sourceIp,
        });
        return Response.json(
          { error: `Missing ${header} header` },
          { status: 401 },
        );
      }
    }

    const body = await readBodyWithLimit(req, MAX_WEBHOOK_BODY_BYTES);
    if (body === null) {
      this.emit({
        kind: "webhook_rejected",
        route: endpoint.route,
        workflowName: endpoint.workflowIdOrName,
        reason: "Request body too large",
        sourceIp,
      });
      return Response.json(
        { error: "Request body too large" },
        { status: 413 },
      );
    }

    // a follower forwards the delivery to the leader as it came, within the
    // size limit, before verifying; the leader verifies with its own endpoint
    // config, and the reply names no leader
    const forwarded = await this.forwardToLeader(req, body, sourceIp);
    if (forwarded !== undefined) return forwarded;

    // Any verification failure (malformed value, stale timestamp, mismatch,
    // or a throwing extension verifier) returns a uniform 401 so the response
    // cannot be used as an oracle.
    let valid = false;
    try {
      valid = await verifier.verify(body, req.headers, endpoint.secret);
    } catch (error) {
      logger.warn("Webhook verifier threw on {route}: {error}", {
        route: endpoint.route,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (valid !== true) {
      this.emit({
        kind: "webhook_rejected",
        route: endpoint.route,
        workflowName: endpoint.workflowIdOrName,
        reason: "Invalid signature",
        sourceIp,
      });
      return Response.json(
        { error: "Invalid signature" },
        { status: 401 },
      );
    }

    const traceparent = req.headers.get("traceparent") ?? undefined;
    const tracestate = req.headers.get("tracestate") ?? undefined;
    const webhookPayload = buildWebhookPayload(
      body,
      req.headers,
      endpoint.route,
      verifier.signatureHeader,
    );

    // extension hooks run only after verification and see the redacted payload;
    // a failure is a generic 500 before the run tracker or queue is touched.
    // Hooks run inline with no timeout.
    let serializedPayload: string;
    let customResponse: WebhookResponse | undefined;
    let httpResponse: Response | undefined;
    try {
      if (verifier.transform) {
        const transformed = await verifier.transform(
          webhookPayload.body,
          { ...webhookPayload.headers },
        );
        // Normalize through JSON so live and crash-replayed runs see the same
        // body; throws for BigInt/cyclic values.
        webhookPayload.body = JSON.parse(JSON.stringify(transformed ?? null));
      }
      serializedPayload = JSON.stringify(webhookPayload);
      customResponse = await verifier.respond?.(JSON.parse(serializedPayload));
      if (customResponse) httpResponse = toHttpResponse(customResponse);
    } catch (error) {
      logger.warn("Webhook handler hook failed on {route}: {error}", {
        route: endpoint.route,
        error: error instanceof Error ? error.message : String(error),
      });
      return this.handlerFailure(endpoint, "Webhook handler failed", sourceIp);
    }

    if (httpResponse && !customResponse?.enqueue) return httpResponse;

    // Checked again: a drain can start during the awaits above, and a run
    // queued after it would be acknowledged and then aborted unreplayed.
    if (this.shuttingDown()) {
      if (!this.queuesForNextLeader()) {
        return this.shuttingDownResponse(endpoint, sourceIp);
      }
      return await this.queueForNextLeader({
        endpoint,
        receiptId,
        receipt,
        body,
        payload: serializedPayload,
        traceparent,
        tracestate,
        sourceIp,
        httpResponse,
      });
    }

    // after verification, so only a verified sender learns this node does not
    // lead; the reply names no leader
    if (this.deps.acceptsRuns?.() === false) {
      this.emit({
        kind: "webhook_rejected",
        route: endpoint.route,
        workflowName: endpoint.workflowIdOrName,
        reason: "Not the leader",
        sourceIp,
      });
      return Response.json(
        {
          error: "This serve node does not lead the datastore; try again",
          code: SERVE_NOT_LEADER_CODE,
        },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }

    if (this.deps.startupComplete?.() === false) {
      this.emit({
        kind: "webhook_rejected",
        route: endpoint.route,
        workflowName: endpoint.workflowIdOrName,
        reason: "Server starting",
        sourceIp,
      });
      return Response.json(
        {
          error: "Server is still starting, try again shortly",
          code: "not_ready",
        },
        {
          status: 503,
          headers: { "retry-after": String(NOT_READY_RETRY_AFTER_SECONDS) },
        },
      );
    }

    if (this.runQueue.length >= MAX_QUEUE_DEPTH) {
      this.emit({
        kind: "webhook_rejected",
        route: endpoint.route,
        workflowName: endpoint.workflowIdOrName,
        reason: "Queue full",
        sourceIp,
      });
      return Response.json(
        { error: "Too many queued runs, try again later" },
        { status: 503 },
      );
    }

    const claim = endpoint.rejectRepeats === true
      ? await this.claimDelivery(endpoint, body, receiptId, sourceIp)
      : {};
    if (claim instanceof Response) return claim;
    // a drain, lost lead or full queue can arise while the claim or the entry's
    // write is awaited, and a run queued then would be acknowledged and never
    // run, or overfill the queue
    let refusal = claim.key !== undefined ? this.refusesNow() : undefined;
    if (refusal === undefined) {
      try {
        const written = this.writeEntry({
          id: receiptId,
          receiptTrace: receipt.carrier,
          source: "webhook",
          workflowIdOrName: endpoint.workflowIdOrName,
          payload: serializedPayload,
          route: endpoint.route,
          traceparent,
          tracestate,
          createdAt: new Date(this.now()).toISOString(),
          ...(this.deps.pendingRunOwner
            ? { owner: this.deps.pendingRunOwner }
            : {}),
        });
        // with nothing to await, nothing changed since the checks above
        if (written !== undefined) refusal = await written;
      } catch (error) {
        logger
          .warn`Refused a webhook delivery on ${endpoint.route}: its queue entry ${receiptId} could not be saved: ${error}`;
        refusal = "Entry not saved";
      }
    }
    if (refusal !== undefined) {
      if (claim.key !== undefined) await this.releaseClaim(endpoint, claim.key);
      this.emit({
        kind: "webhook_rejected",
        route: endpoint.route,
        workflowName: endpoint.workflowIdOrName,
        reason: refusal,
        sourceIp,
      });
      return Response.json(
        {
          error: refusal === "Entry not saved"
            ? "The delivery could not be saved, try again shortly"
            : "Server is not taking runs now, try again shortly",
        },
        {
          status: 503,
          headers: { "retry-after": String(NOT_READY_RETRY_AFTER_SECONDS) },
        },
      );
    }
    this.enqueueRun(
      endpoint,
      receiptId,
      receipt,
      webhookPayload,
      traceparent,
      tracestate,
      sourceIp,
    );

    this.emit({
      kind: "webhook_queued",
      route: endpoint.route,
      workflowName: endpoint.workflowIdOrName,
      runId: receiptId,
    });

    this.processQueue();

    const response = httpResponse ?? Response.json({
      status: "queued",
      workflow: endpoint.workflowIdOrName,
    });
    response.headers.set(RUN_ID_HEADER, receiptId);
    return response;
  }

  // a duplicate gets 200 so the sender stops; a failing store gets 503 so it retries
  private async claimDelivery(
    endpoint: WebhookEndpoint,
    body: Uint8Array,
    receiptId: string,
    sourceIp: string | undefined,
  ): Promise<{ key?: string } | Response> {
    if (endpoint.rejectRepeats !== true) return {};
    const store = this.deps.controlPlaneStore;
    if (store === undefined) {
      if (!this.warnedNoClaimStore) {
        this.warnedNoClaimStore = true;
        logger
          .warn`Webhook route ${endpoint.route} sets reject-repeats, but this serve has no control-plane store to record deliveries in, so repeats are accepted`;
      }
      return {};
    }
    let result;
    try {
      result = await claimWebhookDelivery(
        store,
        endpoint.route,
        body,
        receiptId,
        new Date(this.now()),
      );
    } catch (error) {
      logger
        .warn`Could not record a delivery on ${endpoint.route}, so it was refused for a retry: ${error}`;
      this.emit({
        kind: "webhook_rejected",
        route: endpoint.route,
        workflowName: endpoint.workflowIdOrName,
        reason: "Delivery record unavailable",
        sourceIp,
      });
      return Response.json(
        { error: "Could not record the delivery, try again shortly" },
        {
          status: 503,
          headers: { "retry-after": String(NOT_READY_RETRY_AFTER_SECONDS) },
        },
      );
    }
    if (result.kind === "claimed") return { key: result.key };
    this.emit({
      kind: "webhook_rejected",
      route: endpoint.route,
      workflowName: endpoint.workflowIdOrName,
      reason: "Duplicate delivery",
      sourceIp,
    });
    const response = Response.json({
      status: "duplicate",
      workflow: endpoint.workflowIdOrName,
    });
    if (result.runId !== undefined) {
      response.headers.set(RUN_ID_HEADER, result.runId);
    }
    return response;
  }

  /** a lookup that fails lets the delivery through: the handover must not lose it */
  private async duplicateDuring(
    endpoint: WebhookEndpoint,
    body: Uint8Array,
    sourceIp: string | undefined,
  ): Promise<Response | undefined> {
    const store = this.deps.controlPlaneStore;
    if (store === undefined) return undefined;
    const found = await findWebhookDelivery(
      store,
      endpoint.route,
      body,
      new Date(this.now()),
    ).catch(() => undefined);
    if (found === undefined) return undefined;
    this.emit({
      kind: "webhook_rejected",
      route: endpoint.route,
      workflowName: endpoint.workflowIdOrName,
      reason: "Duplicate delivery",
      sourceIp,
    });
    const response = Response.json({
      status: "duplicate",
      workflow: endpoint.workflowIdOrName,
    });
    if (found.runId !== undefined) {
      response.headers.set(RUN_ID_HEADER, found.runId);
    }
    return response;
  }

  /** serve reaps delivery claims only while this is true */
  rejectsRepeats(): boolean {
    return this.endpoints.some((e) => e.rejectRepeats === true);
  }

  /** a claim left behind would refuse the sender's retry for 24 hours */
  private async releaseClaim(
    endpoint: WebhookEndpoint,
    key: string,
  ): Promise<void> {
    await releaseWebhookDelivery(this.deps.controlPlaneStore!, key).catch(
      (cause: unknown) => {
        logger
          .warn`Could not release the delivery claim for ${endpoint.route}, so a retry within 24 hours is refused as a duplicate: ${cause}`;
      },
    );
  }

  private refusesNow(): string | undefined {
    if (this.shuttingDown() || this.deps.acceptsRuns?.() === false) {
      return "Server not taking runs";
    }
    return this.runQueue.length >= MAX_QUEUE_DEPTH ? "Queue full" : undefined;
  }

  /**
   * undefined when it is written at once, with no control plane to wait for;
   * otherwise the reason to refuse the delivery that arose meanwhile, if any
   */
  private writeEntry(
    entry: PendingRunEntry,
  ): Promise<string | undefined> | undefined {
    if (!this.deps.runTracker) return undefined;
    if (this.deps.controlPlaneStore) {
      return this.pendingRuns.write(entry, () => this.refusesNow());
    }
    this.deps.runTracker.enqueuePendingRun(entry);
    this.pendingRuns.held.add(entry.id);
    return undefined;
  }

  private enqueueRun(
    endpoint: WebhookEndpoint,
    receiptId: string,
    receipt: ExecutionObservation,
    webhookPayload: ReturnType<typeof buildWebhookPayload>,
    traceparent: string | undefined,
    tracestate: string | undefined,
    sourceIp: string | undefined,
  ): void {
    this.runQueue.push({
      phaseStartedAt: performance.now(),
      lastProgressAt: new Date(this.now()).toISOString(),
      queueObservation: observeExecution("webhook.queue", {
        "swamp.webhook.receipt_id": receiptId,
      }, receipt.carrier),
      receiptId,
      receiptTrace: receipt.carrier,
      ...(this.deps.runTracker ? { pendingRunId: receiptId } : {}),
      workflowIdOrName: endpoint.workflowIdOrName,
      route: endpoint.route,
      payload: webhookPayload,
      traceparent,
      tracestate,
      sourceIp,
      enqueuedAt: this.now(),
    });
  }

  private resolveHandler(
    endpoint: WebhookEndpoint,
  ): WebhookHandlerResolution {
    try {
      return resolveWebhookHandler(
        endpoint.verifier,
        this.deps.trustedCollectives?.() ?? [],
      );
    } catch (error) {
      logger.warn("Webhook handler creation failed on {route}: {error}", {
        route: endpoint.route,
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: "missing" };
    }
  }

  private shuttingDown(): boolean {
    return this.draining || this.deps.shuttingDown?.() === true;
  }

  /** undefined when this node handles it; one no leader was sent waits for the next */
  private async forwardToLeader(
    req: Request,
    body: Uint8Array,
    sourceIp: string | undefined,
  ): Promise<Response | undefined> {
    const link = this.deps.leaderLink;
    if (link === undefined || this.deps.acceptsRuns?.() !== false) {
      return undefined;
    }
    const holdUntil = this.now() + LEADERLESS_HOLD_MS;
    let held = false;
    try {
      while (true) {
        if (this.deps.acceptsRuns?.() !== false) return undefined;
        let refused: Response | undefined;
        let retryMs = LEADERLESS_RETRY_MS;
        if (link.address() !== undefined) {
          const response = await link.forward(req, {
            body,
            ...(sourceIp !== undefined ? { clientIp: sourceIp } : {}),
            nameLeader: false,
          });
          const after = await retryNoLeaderAfter(response);
          if (after === undefined) return response;
          refused = response;
          retryMs = after;
        }
        if (
          // a try never starts at the deadline, only before it
          this.now() + retryMs >= holdUntil || req.signal.aborted ||
          this.shuttingDown() ||
          (!held && (this.heldForLeader >= MAX_QUEUE_DEPTH ||
            this.heldBytesForLeader + body.byteLength > LEADERLESS_HELD_BYTES))
        ) {
          return refused;
        }
        await refused?.body?.cancel();
        if (!held) {
          held = true;
          this.heldForLeader++;
          this.heldBytesForLeader += body.byteLength;
        }
        await this.delay(retryMs);
      }
    } finally {
      if (held) {
        this.heldForLeader--;
        this.heldBytesForLeader -= body.byteLength;
      }
    }
  }

  // also while draining: a follower runs nothing itself
  private forwardsToLeader(): boolean {
    return this.deps.acceptsRuns?.() === false &&
      this.deps.leaderLink?.address() !== undefined;
  }

  private queuesForNextLeader(): boolean {
    return this.deps.queuesForNextLeader?.() === true &&
      this.deps.controlPlaneStore !== undefined;
  }

  /** not the local run tracker: the next leader may be on another host, and a local copy could replay twice */
  private async queueForNextLeader(delivery: {
    endpoint: WebhookEndpoint;
    receiptId: string;
    receipt: ExecutionObservation;
    body: Uint8Array;
    payload: string;
    traceparent?: string;
    tracestate?: string;
    sourceIp?: string;
    httpResponse?: Response;
  }): Promise<Response> {
    const { endpoint, receiptId, sourceIp } = delivery;
    if (this.queuedForNextLeader >= MAX_QUEUE_DEPTH) {
      this.emit({
        kind: "webhook_rejected",
        route: endpoint.route,
        workflowName: endpoint.workflowIdOrName,
        reason: "Queue full",
        sourceIp,
      });
      return Response.json(
        { error: "Too many queued runs, try again later" },
        {
          status: 503,
          headers: { "retry-after": String(SHUTDOWN_RETRY_AFTER_SECONDS) },
        },
      );
    }
    // the next leader runs this delivery, and this node cannot know whether the
    // put below lands, so it refuses a repeat but writes no claim of its own
    if (endpoint.rejectRepeats === true) {
      const duplicate = await this.duplicateDuring(
        endpoint,
        delivery.body,
        sourceIp,
      );
      if (duplicate !== undefined) return duplicate;
    }
    const store = this.deps.controlPlaneStore!;
    const entry = {
      id: receiptId,
      receiptTrace: delivery.receipt.carrier,
      source: "webhook" as const,
      workflowIdOrName: endpoint.workflowIdOrName,
      payload: delivery.payload,
      route: endpoint.route,
      traceparent: delivery.traceparent,
      tracestate: delivery.tracestate,
      createdAt: new Date(this.now()).toISOString(),
      ...(this.deps.pendingRunOwner
        ? { owner: this.deps.pendingRunOwner }
        : {}),
    };
    this.queuedForNextLeader++;
    try {
      // a put that outlives the deadline can still land: at-least-once while the store is slow
      await withDeadline(
        () =>
          store.put(
            `pending-runs/${receiptId}`,
            new TextEncoder().encode(JSON.stringify(entry)),
          ),
        HANDOVER_QUEUE_PUT_TIMEOUT_MS,
      );
    } catch (error) {
      this.queuedForNextLeader--;
      logger
        .warn`Could not queue webhook delivery ${receiptId} for the next leader: ${error}`;
      // the put may still land, so a follower must not send it on again
      const refusal = this.shuttingDownResponse(endpoint, sourceIp);
      return Response.json(
        { ...(await refusal.json()), inFlight: true },
        { status: refusal.status, headers: refusal.headers },
      );
    }
    logger
      .info`Queued webhook delivery ${receiptId} on ${endpoint.route} for the next leader`;
    this.emit({
      kind: "webhook_queued",
      route: endpoint.route,
      workflowName: endpoint.workflowIdOrName,
      runId: receiptId,
    });
    const response = delivery.httpResponse ?? Response.json({
      status: "queued",
      workflow: endpoint.workflowIdOrName,
    });
    response.headers.set(RUN_ID_HEADER, receiptId);
    return response;
  }

  private shuttingDownResponse(
    endpoint: WebhookEndpoint,
    sourceIp?: string,
  ): Response {
    this.emit({
      kind: "webhook_rejected",
      route: endpoint.route,
      workflowName: endpoint.workflowIdOrName,
      reason: "Server shutting down",
      sourceIp,
    });
    return Response.json(
      {
        error: "Server is shutting down, try again later",
        code: "shutting_down",
      },
      {
        status: 503,
        headers: { "retry-after": String(SHUTDOWN_RETRY_AFTER_SECONDS) },
      },
    );
  }

  private handlerFailure(
    endpoint: WebhookEndpoint,
    reason: string,
    sourceIp?: string,
  ): Response {
    this.emit({
      kind: "webhook_rejected",
      route: endpoint.route,
      workflowName: endpoint.workflowIdOrName,
      reason,
      sourceIp,
    });
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }

  /** false when nothing was queued: a service draining or a run already held */
  enqueueForReplay(entry: {
    receiptTrace?: TraceCarrier;
    createdAt?: string;
    pendingRunId: string;
    workflowIdOrName: string;
    route: string;
    payload: WebhookPayload;
    traceparent?: string;
    tracestate?: string;
  }): boolean {
    // The pending entry stays in the run tracker for the next boot to replay.
    if (this.draining) return false;
    if (this.pendingRuns.held.has(entry.pendingRunId)) return false;
    this.pendingRuns.held.add(entry.pendingRunId);
    const original = typeof entry.createdAt === "string"
      ? Date.parse(entry.createdAt)
      : NaN;
    const receiptTrace = traceCarrier(entry.receiptTrace);
    this.runQueue.push({
      ...entry,
      phaseStartedAt: performance.now(),
      lastProgressAt: new Date(this.now()).toISOString(),
      receiptTrace,
      queueObservation: observeExecution("webhook.queue", {
        "swamp.webhook.receipt_id": entry.pendingRunId,
        "swamp.webhook.replayed": true,
      }, receiptTrace),
      receiptId: entry.pendingRunId,
      replayed: true,
      enqueuedAt: Number.isFinite(original) ? original : this.now(),
    });
    this.processQueue();
    return true;
  }

  async drain(timeoutMs: number): Promise<void> {
    this.draining = true;
    const dropped = this.runQueue.splice(0);
    for (const entry of dropped) {
      entry.queueObservation?.end("cancelled");
      this.release(entry);
    }
    await this.pendingRuns.settled();
    // the next leader replays it from the control plane; a local copy left
    // behind would be replayed again when this node next leads
    if (this.queuesForNextLeader()) {
      for (const { pendingRunId, replayed } of dropped) {
        // a delivery is queued only once the control plane holds it, but a
        // replayed entry may have only its local copy
        if (pendingRunId === undefined || replayed) continue;
        this.deps.runTracker?.deletePendingRun(pendingRunId);
      }
    }
    if (timeoutMs <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.inFlight.keys()]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * waits at most stopGraceFor's bound when abortGraceMs is given, leaving the
   * rest in flight (see hasUnsettledRuns); otherwise waits for every run
   */
  async stop(
    abortGraceMs?: number,
    cleanupGraceMs?: number,
  ): Promise<readonly AbortedWebhookRun[]> {
    this.stopped = true;
    for (const entry of this.runQueue) {
      entry.queueObservation?.end("cancelled");
      this.release(entry);
    }
    this.runQueue.length = 0;
    const waitMs = abortGraceMs === undefined ? undefined : stopGraceFor(
      this.running.values(),
      abortGraceMs,
      cleanupGraceMs,
    );
    for (const entry of this.running.values()) this.abortForStop(entry);
    if (waitMs === undefined) {
      while (this.inFlight.size > 0) {
        await Promise.allSettled([...this.inFlight.keys()]);
      }
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...this.inFlight.keys()]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    await this.deps.cancelIntents?.settled();
    // read after the wait: a run aborted before its started event has its id by
    // then, unless the grace ran out first; such a run has no record to interrupt
    const aborted: AbortedWebhookRun[] = [];
    // still running after the wait, so its record is still running too
    for (const entry of this.running.values()) {
      if (this.abortedAtStop.has(entry)) continue;
      if (!entry.controller.signal.aborted) continue;
      if (entry.runId === "" || !entry.startedAt || !entry.workflow) continue;
      aborted.push({
        runId: entry.runId,
        ...(entry.workflow.id !== undefined
          ? { workflowId: entry.workflow.id }
          : {}),
        workflowName: entry.workflow.name,
        startedAt: entry.startedAt,
        cancelledBeforeShutdown: {
          reason: cancelCause(entry.controller.signal),
        },
      });
    }
    for (const entry of this.abortedAtStop) {
      if (entry.runId === "" || !entry.startedAt || !entry.workflow) continue;
      aborted.push({
        runId: entry.runId,
        ...(entry.workflow.id !== undefined
          ? { workflowId: entry.workflow.id }
          : {}),
        workflowName: entry.workflow.name,
        startedAt: entry.startedAt,
      });
    }
    this.abortedAtStop.clear();
    return aborted;
  }

  private abortForStop(entry: RunningWebhookRun): void {
    // a run cancelled first, by a user or a webhook cancel request, stays cancelled
    if (entry.controller.signal.aborted) return;
    this.abortedAtStop.add(entry);
    entry.controller.abort(new RunInterruption("server_shutdown"));
  }

  /** a run is in flight: after stop(), one its wait did not outlast */
  hasUnsettledRuns(): boolean {
    return this.inFlight.size > 0;
  }

  workflowOfRun(runId: string): { id?: string; name: string } | undefined {
    if (runId === "") return undefined;
    for (const entry of this.running.values()) {
      if (entry.runId === runId) return entry.workflow;
    }
    return undefined;
  }

  cancelByRunId(runId: string, reason = "cancelled by user"): boolean {
    // An empty id would match every run whose start is not recorded yet.
    if (runId === "") return false;
    for (const entry of this.running.values()) {
      if (entry.runId === runId) {
        logger.info("Cancelling webhook run {runId}", { runId });
        abortCancelled(
          this.deps.cancelIntents,
          entry.runId,
          entry.controller,
          reason,
        );
        return true;
      }
    }
    return false;
  }

  cancelAllRuns(reason = "cancelled by user"): number {
    let count = 0;
    for (const entry of this.running.values()) {
      logger.info("Cancelling webhook run {runId}", { runId: entry.runId });
      abortCancelled(
        this.deps.cancelIntents,
        entry.runId,
        entry.controller,
        reason,
      );
      count++;
    }
    return count;
  }

  private processQueue(): void {
    while (
      this.inFlight.size < this.maxConcurrentRuns && this.runQueue.length > 0
    ) {
      const entry = this.runQueue.shift()!;
      entry.admittedAt = performance.now();
      entry.phaseStartedAt = entry.admittedAt;
      entry.lastProgressAt = new Date(this.now()).toISOString();
      entry.queueObservation?.end("ok");
      // Detached: a launch from a request, from boot replay or from a
      // settling run must not carry that context's span into this run.
      const settled: Promise<void> = runDetached(() => this.runEntry(entry))
        .finally(() => {
          this.inFlight.delete(settled);
          this.release(entry);
          try {
            this.processQueue();
          } catch (error) {
            logger.error("Webhook run queue stalled: {error}", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
      this.inFlight.set(settled, entry);
    }
  }

  /** Never rejects: a failure is logged and the queue keeps going. */
  private async runEntry(entry: QueuedWebhookRun): Promise<void> {
    const observation = observeExecution(
      "webhook.run",
      {
        "swamp.webhook.receipt_id": entry.receiptId ?? entry.pendingRunId ??
          crypto.randomUUID(),
        "swamp.webhook.replayed": entry.replayed ?? false,
        "swamp.webhook.queue_wait_ms": Math.max(
          0,
          this.now() - entry.enqueuedAt,
        ),
      },
      undefined,
      entry.receiptTrace ? [entry.receiptTrace] : undefined,
    );
    try {
      // A drain that began while this entry was dequeued leaves it pending
      // for the next boot to replay rather than starting it now.
      if (this.draining) {
        observation.end("cancelled");
        return;
      }
      if (!this.keepsEntry(entry)) await this.forget(entry);
      // each entry starts outside any vault scope: the run enters its own
      // principal's scope, and the queue's inherited context never carries
      // another entry's
      await observation.run(() =>
        withoutVaultAccess(() => this.executeWorkflow(entry, observation))
      );
    } catch (error) {
      observation.end("error");
      logger.error(
        "Webhook run for workflow {workflow} on {route} did not start: {error}",
        {
          workflow: entry.workflowIdOrName,
          route: entry.route,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    } finally {
      observation.end("ok");
    }
  }

  private async executeWorkflow(
    entry: QueuedWebhookRun,
    observation: ExecutionObservation,
  ): Promise<void> {
    const { route, payload, traceparent, tracestate, sourceIp } = entry;
    const replayed = entry.replayed ?? false;
    const authorization = await this.authorize({
      workflowIdOrName: entry.workflowIdOrName,
      route,
      sourceIp,
      replayed,
      ...(entry.receiptId !== undefined ? { runId: entry.receiptId } : {}),
    });
    if (!authorization.allowed) {
      observation.attributes({
        "swamp.webhook.rejection": "authorization_denied",
      });
      observation.end("error");
      const reason = authorization.reason ?? "denied";
      this.emit({
        kind: "webhook_denied",
        route,
        workflowName: entry.workflowIdOrName,
        ...(entry.receiptId !== undefined ? { runId: entry.receiptId } : {}),
        reason,
        sourceIp,
        replayed,
      });
      const principal = this.deps.initiatedBy ?? "the webhook receiver";
      logger.warn(
        "Webhook run refused for {workflow} on {route} as {principal}: {reason}. Check with: swamp access check --subject {principal} --action run --on workflow:{workflow}",
        { workflow: entry.workflowIdOrName, route, principal, reason },
      );
      if (this.keepsEntry(entry)) await this.forget(entry);
      return;
    }
    // events and bookkeeping keep the configured value; only the run executes
    // the value authorization decided on
    const { workflowIdOrName } = entry;

    const controller = new AbortController();
    const execId = crypto.randomUUID();
    // runId starts empty until the "started" event arrives with the real ID.
    // During this narrow window cancelByRunId() cannot match this run.
    const tracked: RunningWebhookRun = { controller, runId: "" };
    this.running.set(execId, tracked);
    // stop() may have swept `running` while this run was still dequeuing.
    if (this.stopped) this.abortForStop(tracked);
    let runId = "";
    let forgotten: Promise<void> | undefined;

    try {
      let completedRun: WorkflowRunView | undefined;
      let streamError: string | undefined;
      let suspended = false;
      let parked = false;

      const execute = this.deps.executeWorkflow ?? executeWorkflowWithLocks;
      await execute(
        this.deps.repoDir,
        this.deps.repoContext,
        this.deps.datastoreConfig,
        {
          workflowIdOrName: authorization.workflowIdOrName,
          webhook: payload,
          traceparent,
          tracestate,
          instanceId: this.deps.instanceId,
          initiatedBy: this.deps.initiatedBy,
          handover: this.deps.handover?.forRun(),
          ...(entry.receiptId !== undefined ? { runId: entry.receiptId } : {}),
          ...(this.keepsEntry(entry) ? { runIdRequired: true } : {}),
        },
        controller.signal,
        (event) => {
          // A nested workflow's started event carries the child's run id;
          // this webhook's run is the one without a parent.
          if (event.kind === "started" && event.parentRunId === undefined) {
            runId = event.runId;
            entry.runId = runId;
            entry.phaseStartedAt = performance.now();
            entry.lastProgressAt = new Date(this.now()).toISOString();
            observation.attributes({ "workflow.run_id": runId });
            tracked.runId = runId;
            tracked.startedAt = new Date();
            tracked.workflow = {
              id: authorization.workflowId,
              name: event.workflowName,
            };
            // A route removed while this run was queued keeps no delay.
            if (this.endpoints.some((e) => e.route === route)) {
              this.lastQueueDelayMs.set(
                route,
                Math.max(0, this.now() - entry.enqueuedAt),
              );
            }
            this.emit({
              kind: "webhook_started",
              route,
              // The workflow authorization decided on, which is the one running.
              workflowName: authorization.workflowIdOrName,
              runId,
              sourceIp,
              replayed,
            });
            if (this.deps.controlPlaneStore && this.deps.instanceId) {
              writeActiveRun(
                this.deps.controlPlaneStore,
                this.deps.instanceId,
                runId,
                {
                  // The workflow the run resolved to, not the configured
                  // id-or-name, so cancel and attach authorize it.
                  resourceName: event.workflowName,
                  resourceId: authorization.workflowId,
                  runKind: "workflow-run",
                  startedAt: new Date().toISOString(),
                },
              );
            }
          }
          if (event.kind === "completed" || event.kind === "cancelled") {
            completedRun = event.run;
          }
          if (event.kind === "suspended") {
            suspended = true;
          }
          if (event.kind === "parked") {
            parked = true;
          }
          if (event.kind === "error") {
            streamError = event.error.message;
          }
        },
        this.deps.syncService,
        this.deps.runTracker,
        {
          syncGate: this.deps.syncGate,
          triggerSource: "webhook",
          initiatedBy: this.deps.initiatedBy,
          vaultAccess: this.deps.createVaultAccess?.(),
          defaultVault: this.deps.defaultVault,
          runWriteFence: this.deps.runWriteFence,
          ...(this.keepsEntry(entry)
            ? {
              onAccepted: () => {
                forgotten = this.forget(entry);
              },
            }
            : {}),
        },
      );

      // success needs an explicit succeeded status; any other end must not
      // count as a completion, because webhook_completed feeds the health
      // endpoint's throughput metrics
      if (completedRun?.status === "succeeded") {
        observation.end("ok");
        this.emit({
          kind: "webhook_completed",
          route,
          workflowName: workflowIdOrName,
          runId,
        });
      } else if (parked) {
        // the next serve process continues it; it has neither succeeded nor
        // failed, so it adds no health record here
        observation.end("ok");
        logger.info(
          "Webhook workflow {workflow} parked for the restart (run: {runId})",
          { workflow: workflowIdOrName, runId },
        );
      } else if (suspended) {
        // A gated run has not finished: neither terminal event would be true,
        // so it contributes no health record until it resumes. Resumption
        // happens through the CLI, outside this service.
        logger.info(
          "Webhook workflow {workflow} suspended awaiting approval (run: {runId})",
          { workflow: workflowIdOrName, runId },
        );
      } else {
        const message = completedRun
          ? (completedRun.status === "cancelled"
            ? "workflow was cancelled"
            : extractFirstStepError(completedRun))
          : streamError ?? "workflow did not complete";
        observation.end(
          completedRun?.status === "cancelled" ? "cancelled" : "error",
        );
        this.emit({
          kind: "webhook_failed",
          route,
          workflowName: workflowIdOrName,
          error: message,
        });
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        observation.end("cancelled");
        logger.info("Webhook workflow {workflow} aborted", {
          workflow: workflowIdOrName,
        });
        return;
      }

      observation.end("error");
      const message = error instanceof Error ? error.message : String(error);
      this.emit({
        kind: "webhook_failed",
        route,
        workflowName: workflowIdOrName,
        error: message,
      });
    } finally {
      await forgotten;
      this.running.delete(execId);
      if (runId && this.deps.controlPlaneStore && this.deps.instanceId) {
        deleteActiveRun(
          this.deps.controlPlaneStore,
          this.deps.instanceId,
          runId,
        );
      }
    }
  }

  private keepsEntry(entry: QueuedWebhookRun): boolean {
    return this.deps.keepsUntilSaved === true &&
      entry.pendingRunId !== undefined;
  }

  private async forget(entry: QueuedWebhookRun): Promise<void> {
    if (entry.pendingRunId === undefined || !this.deps.runTracker) return;
    await this.pendingRuns.forget(entry.pendingRunId);
  }

  private release(entry: QueuedWebhookRun): void {
    if (entry.pendingRunId === undefined) return;
    this.pendingRuns.held.delete(entry.pendingRunId);
  }

  /** Never throws: an authorizer failure refuses the run. */
  private async authorize(
    request: WebhookRunRequest,
  ): Promise<WebhookRunAuthorization> {
    if (!this.deps.authorizeRun) {
      return { allowed: true, workflowIdOrName: request.workflowIdOrName };
    }
    try {
      return await this.deps.authorizeRun(request);
    } catch (error) {
      return {
        allowed: false,
        workflowIdOrName: request.workflowIdOrName,
        reason: `authorization_error: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  private emit(event: WebhookEvent): void {
    this.eventHandler?.(event);
  }
}

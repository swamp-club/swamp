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

import { join } from "@std/path";
import { RpcChannel, RpcError } from "../domain/remote/rpc_channel.ts";
import {
  ENROLL_BUSY,
  EnrollBusyDetailsSchema,
  type EnrollResult,
  GATE_PASS_UNAVAILABLE,
  PERMANENT_ENROLLMENT_ERROR_CODES,
  REMOTE_PROTOCOL_VERSION,
  RemoteMethod,
  type SessionRefreshResult,
  withoutQuotedNames,
  WorkerCapability,
} from "../domain/remote/protocol.ts";
import { dataPlaneUrlFromConnectUrl } from "./data_plane_client.ts";
import {
  type DispatchHandlerHandle,
  registerDispatchHandler,
  type WorkerDispatchEvent,
} from "./dispatch_handler.ts";
import {
  RunningDispatches,
  type WorkerConnection,
} from "./running_dispatches.ts";
import { RunningSources } from "./running_sources.ts";
import { resolveExtraHeaders } from "../domain/auth/extra_headers.ts";
import { getSwampLogger } from "../infrastructure/logging/logger.ts";
import {
  observeExecutionWork,
  traceCarrier,
} from "../domain/remote/observability.ts";
import { injectTraceContext } from "../infrastructure/tracing/propagation.ts";
import {
  registerTokenRotationHandler,
  type WorkerCredential,
} from "./token_rotation_handler.ts";
import { AuthGateBlockedError } from "../domain/auth/auth_gate_blocked_error.ts";
import {
  createTlsHttpClient,
  diagnoseTlsMessage,
  getDefaultHttpClient,
  probeServe,
  RESTART_STATUSES,
  type ServeProbe,
} from "../cli/remote_run.ts";

const logger = getSwampLogger(["worker", "connect"]);

/** together below serve's grace window, so a dead connection is left in time */
export const PING_INTERVAL_MS = 15_000;
export const PING_TIMEOUT_MS = 30_000;
const REFRESH_FRACTION = 2 / 3;

const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
// leaves several attempts inside the time serve holds a dispatch
const HELD_RECONNECT_MAX_DELAY_MS = 10_000;
// only while a dispatch is held: a proxy that first starts serve may take longer
const HELD_CONNECT_TIMEOUT_MS = 10_000;

// long enough to ride out a serve restart; measured from the first failure of a streak
const PRE_ENROLL_RETRY_BUDGET_MS = 5 * 60_000;

const MAX_PRE_ENROLL_FAILURES = 3;

const ASKED_MIN_DELAY_MS = 1_000;
const ENROLL_BUSY_MAX_DELAY_MS = 30_000;

export type WorkerStatusEvent =
  | { kind: "connecting"; url: string; attempt: number }
  | { kind: "enrolled"; workerId: string; reconnect: boolean }
  | { kind: "disconnected"; reason: string }
  | { kind: "retrying"; delayMs: number }
  | { kind: "stopped"; reason: string }
  | { kind: "draining"; reason: WorkerExitReason }
  | { kind: "drain_complete" }
  | WorkerDispatchEvent;

export type WorkerExitReason =
  | "signal"
  | "max-dispatches"
  | "idle-timeout"
  | "shutdown"
  | "error";

export interface WorkerExitResult {
  reason: WorkerExitReason;
}

export interface RunWorkerOptions {
  url: string;
  token: string;
  /** where the token was read from; a rotation is written back to it */
  tokenFile?: string;
  labels?: Record<string, string>;
  swampVersion: string;
  dataPlaneUrl?: string;
  /**
   * Bundle/asset cache directory; defaults to a fresh temp dir, removed when
   * the worker exits unless a dispatch is still running from it.
   */
  cacheDir?: string;
  signal?: AbortSignal;
  onStatus?: (event: WorkerStatusEvent) => void;
  reconnect?: boolean;
  maxDispatches?: number;
  idleTimeoutMs?: number;
  concurrency?: number;
  onDrainAvailable?: (requestDrain: (reason: WorkerExitReason) => void) => void;
  headers?: Record<string, string>;
  caCerts?: string[];
  createSocket?: (url: string, headers?: Record<string, string>) => WebSocket;
  runnerCommand?: { cmd: string; args: string[] };
  /**
   * for a worker without a swamp-club credential: called once per process with
   * the orchestrator's pass (undefined if none) and throws the gate's block
   * error to stop the worker
   */
  admitGatePass?: (
    gatePass: string | undefined,
    serveRefused?: boolean,
  ) => Promise<void>;
  preEnrollRetryBudgetMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  probeServe?: (failure: string) => Promise<ServeProbe>;
  /** runs event sources for serve; no command sets it, since serve places none yet */
  eventSources?: boolean;
  sourceKillGraceMs?: number;
  dispatchHoldMs?: number;
  heldConnectTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
}

interface SessionState {
  credential: string;
  expiresAtMs: number;
}

export async function runWorker(
  options: RunWorkerOptions,
): Promise<WorkerExitResult> {
  const dispatches: DispatchCount = { active: 0 };
  const run = async (cacheDir: string) => {
    try {
      return await runWorkerFrom(options, cacheDir, dispatches);
    } finally {
      // bounded, as each one's process is killed after its grace
      await dispatches.sources?.drain();
    }
  };
  if (options.cacheDir !== undefined) return await run(options.cacheDir);
  const cacheDir = await Deno.makeTempDir({ prefix: "swamp-worker-cache-" });
  try {
    return await run(cacheDir);
  } finally {
    await releaseWorkerCacheDir(cacheDir, dispatches.active);
  }
}

/**
 * an abort returns without waiting for in-flight dispatches, which may still
 * run bundles from it, so the directory is left behind
 */
export async function releaseWorkerCacheDir(
  cacheDir: string,
  activeDispatches: number,
): Promise<void> {
  if (activeDispatches > 0) {
    logger
      .debug`Keeping worker cache ${cacheDir}: ${activeDispatches} dispatch(es) still running`;
    return;
  }
  try {
    await Deno.remove(cacheDir, { recursive: true });
  } catch (error) {
    logger.debug`Removing worker cache ${cacheDir} failed: ${error}`;
  }
}

interface DispatchCount {
  active: number;
  sources?: RunningSources;
}

async function runWorkerFrom(
  options: RunWorkerOptions,
  cacheDir: string,
  dispatches: DispatchCount,
): Promise<WorkerExitResult> {
  const instanceUuid = crypto.randomUUID();
  if (
    options.dataPlaneUrl !== undefined && URL.canParse(options.dataPlaneUrl)
  ) {
    const ignoredPath = new URL(options.dataPlaneUrl).pathname;
    if (ignoredPath !== "/") {
      logger.warn(
        "--data-plane-url path {path} is ignored: only its origin is used",
        { path: ignoredPath },
      );
    }
  }
  const credential: WorkerCredential = { token: options.token };
  const session: SessionState = { credential: "", expiresAtMs: 0 };
  const gate: GateState = { admitted: options.admitGatePass === undefined };
  const machineId = await loadOrCreateMachineId(cacheDir);
  const httpClient = options.caCerts?.length
    ? createTlsHttpClient({ caCerts: options.caCerts })
    : getDefaultHttpClient();

  const concurrency = options.concurrency ?? 1;
  let drainReason: WorkerExitReason | null = null;
  let dispatchCount = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let currentDrainHandle: DispatchHandlerHandle | null = null;
  let currentChannel: RpcChannel | null = null;
  let currentCloseConnection: (() => void) | null = null;
  let _drainPromise: Promise<void> | null = null;

  const sources = new RunningSources({
    cacheDirPath: join(cacheDir, "bundles"),
    caCerts: options.caCerts,
    // not options.headers, which hold the worker's own server token
    extraHeaders: options.eventSources ? resolveExtraHeaders() : undefined,
    runnerCommand: options.runnerCommand,
    killGraceMs: options.sourceKillGraceMs,
    onStarted: () => clearIdleTimer(),
    onEmpty: () => {
      if (running.size === 0) startIdleTimer();
    },
  });
  dispatches.sources = sources;
  const running = new RunningDispatches({
    holdMs: options.dispatchHoldMs,
    // counted once serve has the result, so the drain cannot lose it
    onReleased: () => {
      dispatchCount++;
      if (
        options.maxDispatches !== undefined &&
        dispatchCount >= options.maxDispatches
      ) {
        triggerDrain("max-dispatches");
      } else if (running.size === 0) {
        startIdleTimer();
      }
    },
  });

  const startIdleTimer = () => {
    if (options.idleTimeoutMs === undefined || drainReason !== null) return;
    if (sources.size > 0) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      triggerDrain("idle-timeout");
    }, options.idleTimeoutMs);
  };

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const triggerDrain = (reason: WorkerExitReason) => {
    if (drainReason !== null) return;
    drainReason = reason;
    clearIdleTimer();
    options.onStatus?.({ kind: "draining", reason });

    // off the wire, a held result has no way to reach serve before the exit
    if (currentChannel?.closed) running.abandonHeld();
    // a source never ends by itself, so it is ended before the dispatches are
    const sourcesEnded = sources.drain();
    const handle = currentDrainHandle;
    const channel = currentChannel;
    const close = currentCloseConnection;
    if (handle) {
      // announce the drain before waiting on in-flight work so the orchestrator
      // stops scheduling here; a failed announcement must not hold up the drain
      const callDrain = () =>
        channel
          ? channel.call(RemoteMethod.drain, {}).then(() => {}, () => {})
          : Promise.resolve();
      const announced = callDrain();
      _drainPromise = Promise.all([handle.drain(), sourcesEnded]).then(() => {
        options.onStatus?.({ kind: "drain_complete" });
        return announced;
        // A second call once the work has ended: frames arrive in order, so
        // its answer proves the last dispatch response reached the
        // orchestrator before the socket closes and the process exits.
      }).then(callDrain).then(() => {
        close?.();
      }, () => {
        close?.();
      });
    } else {
      close?.();
    }
  };

  options.onDrainAvailable?.(triggerDrain);

  let attempt = 0;
  let delayMs = RECONNECT_BASE_DELAY_MS;
  const budgetMs = options.preEnrollRetryBudgetMs ??
    PRE_ENROLL_RETRY_BUDGET_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableDelay;
  let failureStreakStartMs: number | null = null;
  let otherFailures = 0;
  let lastFailureRiddenOut = false;
  let hasEnrolled = false;
  let askedDelayMs: number | undefined;
  const random = options.random ?? Math.random;
  const probe = options.probeServe ??
    ((failure: string) =>
      probeServeAfterFailure(
        failure,
        options.url,
        options.headers,
        options.caCerts,
      ));
  while (!(options.signal?.aborted ?? false) && drainReason === null) {
    attempt++;
    options.onStatus?.({ kind: "connecting", url: options.url, attempt });
    try {
      const outcome = await observeExecutionWork("enrollment.connect", {
        "swamp.worker.machine_id": machineId,
        "swamp.worker.instance_id": instanceUuid,
        "swamp.connection.epoch": crypto.randomUUID(),
        "swamp.enrollment.attempt": attempt,
      }, () =>
        connectOnce({
          options,
          credential,
          httpClient,
          instanceUuid,
          machineId,
          session,
          gate,
          cacheDirPath: join(cacheDir, "bundles"),
          concurrency,
          connectTimeoutMs: running.holding
            ? options.heldConnectTimeoutMs ?? HELD_CONNECT_TIMEOUT_MS
            : undefined,
          onDispatchHandlerRegistered: (handle, channel, close) => {
            currentDrainHandle = handle;
            currentChannel = channel;
            currentCloseConnection = close;
            if (drainReason !== null) {
              close();
              return;
            }
            if (running.size === 0) startIdleTimer();
          },
          running,
          sources,
          holdsDispatches: () =>
            drainReason === null && options.reconnect !== false &&
            !(options.signal?.aborted ?? false),
          onDispatchStarted: () => {
            dispatches.active++;
            clearIdleTimer();
          },
          onDispatchFinished: () => {
            dispatches.active--;
          },
        }));
      hasEnrolled = true;
      failureStreakStartMs = null;
      otherFailures = 0;
      lastFailureRiddenOut = false;
      askedDelayMs = undefined;
      options.onStatus?.({ kind: "disconnected", reason: outcome });
      delayMs = RECONNECT_BASE_DELAY_MS;
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      if (isPermanentEnrollmentFailure(error)) {
        running.abandonHeld();
        // The gate's block is reported in full once, by the caller.
        options.onStatus?.({
          kind: "stopped",
          reason: error instanceof AuthGateBlockedError
            ? "auth gate blocked"
            : raw,
        });
        throw error;
      }
      const message = diagnoseTlsMessage(raw) ?? raw;
      askedDelayMs = enrollBusyDelayMs(error, delayMs, random);
      const serve: {
        state: ServeProbe["state"] | "busy";
        retryAfterMs?: number;
      } = askedDelayMs !== undefined
        ? { state: "busy" }
        : error instanceof ConnectTimeoutError
        ? { state: "unreachable" }
        : await probe(raw);
      // an unreachable serve may be a wrong address until one enrollment proves
      // the address right
      lastFailureRiddenOut = serve.state === "busy" ||
        serve.state === "restarting" ||
        (hasEnrolled &&
          (serve.state === "unreachable" || serve.state === "limited"));
      if (lastFailureRiddenOut && serve.retryAfterMs !== undefined) {
        // a held dispatch is lost by waiting longer than serve holds it
        askedDelayMs = running.holding
          ? Math.min(
            Math.max(ASKED_MIN_DELAY_MS, serve.retryAfterMs),
            HELD_RECONNECT_MAX_DELAY_MS,
          )
          : spreadDelayMs(serve.retryAfterMs, random);
      }
      // the attempt has already waited longer than most backoffs would
      if (error instanceof ConnectTimeoutError) {
        askedDelayMs = RECONNECT_BASE_DELAY_MS;
      }
      let giveUp: string | undefined;
      if (lastFailureRiddenOut) {
        // serve answers 429 to a credential it keeps refusing, so a 429 must not
        // clear the count of those refusals
        if (serve.state !== "limited") otherFailures = 0;
        const failedAtMs = now();
        failureStreakStartMs ??= failedAtMs;
        const elapsedMs = failedAtMs - failureStreakStartMs;
        if (elapsedMs >= budgetMs) {
          giveUp = `connection failed before enrollment for ${
            formatElapsed(elapsedMs)
          }`;
        }
      } else if (++otherFailures >= MAX_PRE_ENROLL_FAILURES) {
        giveUp =
          `connection failed ${MAX_PRE_ENROLL_FAILURES} consecutive times before enrollment`;
      }
      if (giveUp !== undefined) {
        const reason = `${giveUp} — giving up (last error: ${message})`;
        logger.error(reason);
        running.abandonHeld();
        options.onStatus?.({ kind: "stopped", reason });
        throw new Error(reason);
      }
      options.onStatus?.({ kind: "disconnected", reason: message });
    }
    if (
      options.reconnect === false || (options.signal?.aborted ?? false) ||
      drainReason !== null
    ) {
      break;
    }
    const backoffMs = running.holding
      ? Math.min(delayMs, HELD_RECONNECT_MAX_DELAY_MS)
      : delayMs;
    // the last sleep is cut short so one final attempt lands at the budget
    const sleepMs = lastFailureRiddenOut && failureStreakStartMs !== null
      ? Math.min(
        askedDelayMs ?? backoffMs,
        budgetMs - (now() - failureStreakStartMs),
      )
      : backoffMs;
    options.onStatus?.({ kind: "retrying", delayMs: sleepMs });
    await observeExecutionWork("enrollment.retry", {
      "swamp.enrollment.attempt": attempt,
      "swamp.retry.delay_ms": sleepMs,
    }, () => sleep(sleepMs, options.signal));
    if (askedDelayMs === undefined) {
      delayMs = Math.min(delayMs * 2, RECONNECT_MAX_DELAY_MS);
    }
  }

  clearIdleTimer();
  running.abandonHeld();
  const reason = drainReason ?? "shutdown";
  options.onStatus?.({ kind: "stopped", reason });
  return { reason };
}

const MACHINE_ID_FILE = "machine-id";

/**
 * the enrollment token binds to this id, so a stable cache directory lets a
 * worker re-enroll after a restart; the default temp directory yields a fresh
 * id per process
 */
async function loadOrCreateMachineId(cacheDir: string): Promise<string> {
  const path = join(cacheDir, MACHINE_ID_FILE);
  try {
    const existing = (await Deno.readTextFile(path)).trim();
    if (existing.length > 0) {
      return existing;
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }
  const machineId = crypto.randomUUID();
  await Deno.mkdir(cacheDir, { recursive: true });
  await Deno.writeTextFile(path, machineId);
  return machineId;
}

/**
 * retrying cannot fix a dead token or version mismatch; an uncoded rejection is
 * matched on its text with quoted names removed, so a token named
 * 'expired-runners' cannot make a retryable failure permanent
 */
function isPermanentEnrollmentFailure(error: unknown): boolean {
  if (error instanceof AuthGateBlockedError) return true;
  if (error instanceof RpcError && error.code !== "handler_failed") {
    return PERMANENT_ENROLLMENT_ERROR_CODES.has(error.code);
  }
  const message = withoutQuotedNames(
    error instanceof Error ? error.message : String(error),
  );
  return message.includes("revoked") ||
    message.includes("expired") ||
    message.includes("does not match") ||
    message.includes("already bound") ||
    message.includes("protocol version") ||
    message.includes("does not exist") ||
    message.includes("allowance exhausted");
}

/** how long to wait out an ENROLL_BUSY refusal; undefined for any other failure */
function enrollBusyDelayMs(
  error: unknown,
  fallbackMs: number,
  random: () => number,
): number | undefined {
  if (!(error instanceof RpcError) || error.code !== ENROLL_BUSY) {
    return undefined;
  }
  const details = EnrollBusyDetailsSchema.safeParse(error.details);
  return spreadDelayMs(
    Math.min(
      ENROLL_BUSY_MAX_DELAY_MS,
      details.success ? details.data.retryAfterMs : fallbackMs,
    ),
    random,
  );
}

/** up to twice what was asked for, so a refused burst does not return at once */
function spreadDelayMs(askedMs: number, random: () => number): number {
  return Math.round(Math.max(ASKED_MIN_DELAY_MS, askedMs) * (1 + random()));
}

// a status the upgrade carried decides; without one only the probe can tell a
// refusal from a DNS failure or a timeout
async function probeServeAfterFailure(
  failure: string,
  url: string,
  headers: Record<string, string> | undefined,
  caCerts: string[] | undefined,
): Promise<ServeProbe> {
  const status = failure.match(/Invalid status code: (\d+)/);
  if (status === null) return await probeServe(url, headers, caCerts);
  if (status[1] === "429") {
    // the socket error does not carry Retry-After
    const probed = await probeServe(url, headers, caCerts);
    return probed.state === "limited" ? probed : { state: "limited" };
  }
  return {
    state: RESTART_STATUSES.has(Number(status[1])) ? "restarting" : "answered",
  };
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m${seconds}s` : `${seconds}s`;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface GateState {
  admitted: boolean;
  /**
   * The admission check in flight, shared by a reconnect that enrolls while
   * it runs; cleared when it fails, so the next enrollment checks again.
   */
  pending?: Promise<void>;
}

/** Only the origin of an explicit --data-plane-url is used; its path is ignored. */
/** an enroll reply's capabilities, none from an orchestrator that sends none */
export function enrolledDataPlaneCapabilities(
  result: Pick<EnrollResult, "capabilities">,
): readonly string[] {
  const offered: unknown = result.capabilities;
  return Array.isArray(offered)
    ? offered.filter((c): c is string => typeof c === "string")
    : [];
}

export function enrolledDataPlaneUrl(
  options: Pick<RunWorkerOptions, "url" | "dataPlaneUrl">,
  result: Pick<EnrollResult, "forwardedPrefix">,
): string {
  if (options.dataPlaneUrl !== undefined) {
    // an unparseable URL is left for the request to refuse
    return URL.canParse(options.dataPlaneUrl)
      ? `${new URL(options.dataPlaneUrl).origin}/`
      : options.dataPlaneUrl;
  }
  // the reply is not schema-checked, so a malformed field counts as absent
  const forwardedPrefix = typeof result.forwardedPrefix === "string"
    ? result.forwardedPrefix
    : undefined;
  return dataPlaneUrlFromConnectUrl(options.url, forwardedPrefix);
}

class ConnectTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(
      `socket closed before enrollment: no answer within ${
        formatElapsed(timeoutMs)
      }`,
    );
    this.name = "ConnectTimeoutError";
  }
}

interface ConnectOnceArgs {
  options: RunWorkerOptions;
  credential: WorkerCredential;
  httpClient: Deno.HttpClient;
  instanceUuid: string;
  machineId: string;
  session: SessionState;
  gate: GateState;
  cacheDirPath: string;
  concurrency: number;
  connectTimeoutMs: number | undefined;
  onDispatchHandlerRegistered: (
    handle: DispatchHandlerHandle,
    channel: RpcChannel,
    closeConnection: () => void,
  ) => void;
  running: RunningDispatches;
  sources: RunningSources;
  /** false once the worker is stopping, so a drop ends its dispatches */
  holdsDispatches: () => boolean;
  onDispatchStarted: () => void;
  onDispatchFinished: () => void;
}

function connectOnce(args: ConnectOnceArgs): Promise<string> {
  const lifecycleTrace = traceCarrier(injectTraceContext());
  const { options, instanceUuid, machineId, session, gate } = args;
  return new Promise<string>((resolve, reject) => {
    const defaultCreate = (url: string, headers?: Record<string, string>) => {
      const opts: Record<string, unknown> = { client: args.httpClient };
      if (headers && Object.keys(headers).length > 0) {
        opts.headers = headers;
      }
      return new WebSocket(url, opts);
    };
    const socket = (options.createSocket ?? defaultCreate)(
      options.url,
      options.headers,
    );
    const channel = new RpcChannel({ send: (data) => socket.send(data) });
    const connection: WorkerConnection = { channel, resumable: false };
    let enrolled = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const finish = (reason: string, error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (refreshTimer !== undefined) {
        clearTimeout(refreshTimer);
      }
      clearTimeout(pingTimer);
      clearTimeout(connectTimer);
      options.signal?.removeEventListener("abort", onShutdown);
      channel.close(reason);
      args.running.connectionClosed(connection, args.holdsDispatches());
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      if (error) {
        reject(error);
      } else {
        resolve(reason);
      }
    };

    const onShutdown = () => finish("shutdown requested");
    options.signal?.addEventListener("abort", onShutdown, { once: true });

    const { connectTimeoutMs } = args;
    if (connectTimeoutMs !== undefined) {
      connectTimer = setTimeout(
        () => finish("timed out", new ConnectTimeoutError(connectTimeoutMs)),
        connectTimeoutMs,
      );
    }

    const scheduleRefresh = () => {
      const ttl = session.expiresAtMs - Date.now();
      const delay = Math.max(1_000, ttl * REFRESH_FRACTION);
      refreshTimer = setTimeout(() => {
        channel.call<SessionRefreshResult>(RemoteMethod.sessionRefresh, {})
          .then((refreshed) => {
            session.credential = refreshed.sessionCredential;
            session.expiresAtMs = refreshed.sessionExpiresAtMs;
            scheduleRefresh();
          })
          .catch((error: unknown) => {
            // A failed refresh means the credential will lapse — drop the
            // socket and re-enroll rather than running unauthenticated.
            finish(
              `session refresh failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
      }, delay);
    };

    // serve pings each socket, but its pings are not visible here, so a dead
    // connection has to be found from this side in time for a resume
    const schedulePing = () => {
      if (settled) return;
      pingTimer = setTimeout(() => {
        channel.call(RemoteMethod.ping, {}, {
          timeoutMs: options.pingTimeoutMs ?? PING_TIMEOUT_MS,
        }).then(schedulePing, () => finish("serve stopped answering"));
      }, options.pingIntervalMs ?? PING_INTERVAL_MS);
    };

    socket.onopen = () => {
      clearTimeout(connectTimer);
      // the orchestrator can dispatch before its enroll reply arrives, so the
      // handler exists from the start and holds each dispatch until enrollment
      // is complete; a failed enrollment refuses them
      const ready = Promise.withResolvers<void>();
      ready.promise.catch(() => {});
      // per connection: a reconnect may enroll with a serve that reports no prefix
      let dataPlaneUrl: string | undefined;
      let dataPlaneCapabilities: readonly string[] = [];
      const enrolledUrl = () => {
        if (dataPlaneUrl === undefined) {
          throw new Error("data plane URL read before enrollment");
        }
        return dataPlaneUrl;
      };
      const handle = registerDispatchHandler({
        lifecycleTrace,
        channel,
        sessionCredential: () => session.credential,
        dataPlaneUrl: enrolledUrl,
        dataPlaneCapabilities: () => dataPlaneCapabilities,
        cacheDirPath: args.cacheDirPath,
        caCerts: options.caCerts,
        capacity: args.concurrency,
        runnerCommand: options.runnerCommand,
        admitted: ready.promise,
        dispatches: args.running,
        connection,
        onDispatch: (event) => {
          if (event.kind === "dispatch_started") {
            args.onDispatchStarted();
          } else if (event.kind === "dispatch_finished") {
            args.onDispatchFinished();
          }
          options.onStatus?.(event);
        },
      });
      if (options.eventSources) {
        args.sources.register({
          channel,
          dataPlaneUrl: enrolledUrl,
          admitted: ready.promise,
        });
      }
      registerTokenRotationHandler({
        channel,
        credential: args.credential,
        tokenFile: options.tokenFile,
      });
      observeExecutionWork(
        "enrollment.request",
        {},
        () =>
          channel.call<EnrollResult>(RemoteMethod.enroll, {
            token: args.credential.token,
            instanceUuid,
            machineId,
            protocolVersion: REMOTE_PROTOCOL_VERSION,
            swampVersion: options.swampVersion,
            platform: Deno.build.os,
            arch: Deno.build.arch,
            labels: options.labels ?? {},
            resourceLimits: { capacity: args.concurrency },
            capabilities: [
              WorkerCapability.tokenRotate,
              WorkerCapability.enrollBusy,
              WorkerCapability.dispatchResume,
              ...(options.eventSources ? [WorkerCapability.eventSource] : []),
            ],
            ...(gate.admitted ? {} : { needsGatePass: true }),
          }),
        lifecycleTrace,
      ).then((result) => {
        session.credential = result.sessionCredential;
        session.expiresAtMs = result.sessionExpiresAtMs;
        dataPlaneUrl = enrolledDataPlaneUrl(options, result);
        dataPlaneCapabilities = enrolledDataPlaneCapabilities(result);
        // until admitted, a reconnect asks for a pass again and a refusal
        // stops the worker (fails closed)
        const admitGatePass = options.admitGatePass;
        const admitted = gate.admitted || !admitGatePass
          ? Promise.resolve()
          : gate.pending ??= admitGatePass(result.gatePass).then(() => {
            gate.admitted = true;
          }, (error: unknown) => {
            gate.pending = undefined;
            throw error;
          });
        return admitted.then(() => {
          // The socket closed while admission was pending: the reconnect
          // loop owns what happens next.
          if (settled) {
            ready.reject(new Error("connection closed during enrollment"));
            return;
          }
          enrolled = true;
          // the reply is not schema-checked, so a malformed list counts as absent
          const resumable = Array.isArray(result.resumableDispatchIds)
            ? result.resumableDispatchIds
            : undefined;
          connection.resumable = resumable !== undefined;
          args.running.reconnected(resumable);
          args.onDispatchHandlerRegistered(
            handle,
            channel,
            () => finish("drained"),
          );
          scheduleRefresh();
          if (connection.resumable) schedulePing();
          logger.info("Enrolled as {workerId}", { workerId: result.workerId });
          options.onStatus?.({
            kind: "enrolled",
            workerId: result.workerId,
            reconnect: false,
          });
          ready.resolve();
        });
      }).catch(async (error: unknown) => {
        ready.reject(error);
        // never rejects: everything is caught and ends in finish(); an
        // orchestrator with no pass refuses before redeeming the token, which
        // admission turns into the gate's block
        let failure = error;
        if (
          options.admitGatePass && error instanceof RpcError &&
          error.code === GATE_PASS_UNAVAILABLE
        ) {
          try {
            await options.admitGatePass(undefined, true);
          } catch (blocked) {
            failure = blocked;
          }
        }
        finish(
          "enrollment failed",
          failure instanceof Error ? failure : new Error(String(failure)),
        );
      });
    };

    socket.onmessage = (event) => {
      if (typeof event.data === "string") {
        channel.handleRaw(event.data);
      }
    };

    let connectErrorDetail = "";
    socket.onclose = (event: CloseEvent | Event | undefined) => {
      const parts: string[] = [];
      const closeEvent = event instanceof CloseEvent ? event : undefined;
      if (closeEvent && closeEvent.code !== 1000 && closeEvent.code !== 1005) {
        parts.push(`code ${closeEvent.code}`);
      }
      if (closeEvent?.reason) {
        parts.push(closeEvent.reason);
      }
      const detail = connectErrorDetail ||
        (parts.length > 0 ? ` (${parts.join(": ")})` : "");
      if (enrolled) {
        finish(`control socket closed${detail}`);
      } else {
        const reason = `socket closed before enrollment${detail}`;
        finish(reason, new Error(reason));
      }
    };

    socket.onerror = (event: Event) => {
      if (event instanceof ErrorEvent && event.message) {
        connectErrorDetail = `: ${event.message}`;
      }
    };
  });
}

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

import { WORK_PROFILE_MAX } from "../../domain/start/work_profile.ts";
import type { EmbeddedTerminals } from "../../infrastructure/process/terminal/embedded_terminal.ts";
import { z } from "zod";
import {
  misdirectedResponse,
  refusedHost,
  RefusedHostLog,
} from "../local/misdirected_host.ts";
import type { LibSwampContext } from "../../libswamp/context.ts";
import {
  resolveStartWorkspacePath,
  startActiveRuns,
  startAddTools,
  startBack,
  startCheckFolder,
  startCheckSwampifyKickoff,
  startCheckWorkspaceLocation,
  startChooseHarness,
  startCloseTask,
  type StartDeps,
  startHandOff,
  startImportWorkspace,
  startLaunch,
  type StartLaunchEvent,
  startListHarnesses,
  startListTasks,
  startListWorkspaces,
  startOpenAgent,
  startOpenWorkspace,
  startPickFolder,
  startReopenTask,
  startResume,
  startSaveSwampifyKickoff,
  startSaveTask,
  startSaveWorkProfile,
  startSignIn,
  type StartSignInEvent,
  type StartStatus,
  startStatus,
  type StartStatusEvent,
  type StartTaskClosureEvent,
  type StartWorkspaceLocationInput,
} from "../../libswamp/start/start.ts";
import { MAX_WORKSPACE_PARENT_LENGTH } from "../../libswamp/workspace/workspace_store.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { findHarness } from "../../domain/start/harness.ts";
import {
  SWAMPIFY_EXTENSION,
  SWAMPIFY_KICKOFF_ALL_HISTORY,
  SWAMPIFY_KICKOFF_EXCLUDE_MAX,
  SWAMPIFY_KICKOFF_PATH_MAX,
  SWAMPIFY_KICKOFF_WINDOW_MAX,
} from "../../domain/start/swampify_kickoff.ts";
import { timingSafeEqual } from "../../domain/crypto/timing_safe_equal.ts";
import { validateWebSocketOrigin } from "../origin.ts";
import { serveDashboardRoute } from "../dashboard_assets.ts";
import { serveAppPlatformRoute } from "../app_platform_assets.ts";
import type { WorkspaceHub } from "../local/workspace_hub.ts";
import { TrustedHosts } from "../local/trusted_hosts.ts";
import { generateOpaqueToken } from "../../domain/remote/session_credential.ts";
import { classifyPageConnection } from "../../domain/start/page_connection.ts";
import type { PageConnection } from "../../domain/start/page_connection.ts";
import { PageSessions } from "../../domain/start/page_sessions.ts";
import type { PageAccount } from "../../domain/start/page_sessions.ts";
import { DeviceAuthRefusedError } from "../../libswamp/auth/login.ts";
import {
  beginBrowserSignIn,
  type BrowserSignInDeps,
  type PendingBrowserSignIn,
  pollBrowserSignIn,
} from "../../libswamp/start/browser_sign_in.ts";
import type { TerminalLauncher } from "../../domain/start/terminal_launcher.ts";
import { ListenHost, urlHost } from "../local/listen_host.ts";
import { START_PING_TOKEN_HEADER } from "../../infrastructure/process/start_instance_probe.ts";
import { parseBehaviorQuery } from "../../domain/models/behavior_query.ts";
import {
  crossWorkspaceBehaviorSearch,
  type CrossWorkspaceSearchData,
  type CrossWorkspaceSearchDeps,
} from "../../libswamp/workspace/cross_workspace_search.ts";
import {
  START_SEARCH_QUERY_MAX,
  START_SEARCH_WORKSPACES_MAX,
  type StartBehaviorSearchReply,
  toStartBehaviorSearchReply,
} from "./start_behavior_search.ts";

export interface StartServerTimeouts {
  readonly afterLaunchIdleMs: number;
  readonly beforeLaunchIdleMs: number;
  readonly copyFallbackMs: number;
  /** how long shutdown waits on open requests before it lets the process exit */
  readonly shutdownGraceMs?: number;
}

const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

export const DEFAULT_START_SERVER_TIMEOUTS: StartServerTimeouts = {
  afterLaunchIdleMs: 60_000,
  beforeLaunchIdleMs: 10 * 60_000,
  copyFallbackMs: 30 * 60_000,
};

export type StartServerEnd =
  | { readonly kind: "launched"; readonly displayName: string }
  /** idleMs is set when it stopped because no page was open for that long */
  | { readonly kind: "paused"; readonly idleMs?: number };

export interface StartWorkspaceClaims {
  claim<T>(
    name: string,
    workspacePath: string,
    open: () => Promise<T>,
  ): Promise<T>;
  release(workspacePath: string): Promise<void>;
}

export const NO_CLAIMS: StartWorkspaceClaims = {
  claim: (_name, _path, open) => open(),
  release: () => Promise.resolve(),
};

export interface StartServerOptions {
  readonly ctx: LibSwampContext;
  readonly deps: StartDeps;
  readonly token: string;
  readonly distDir: string;
  readonly claims?: StartWorkspaceClaims;
  readonly onWorkspaceOpened?: (
    workspacePath: string,
    created: boolean,
  ) => void;
  readonly timeouts?: StartServerTimeouts;
  readonly hub?: WorkspaceHub;
  /**
   * swamp dashboard turns it off so its token reaches only the hub and can
   * never add, create or open a swamp start workspace (the hub's Swampify
   * launch adds a task only in the repo it serves)
   */
  readonly startPage?: boolean;
  /** 0 takes any free port */
  readonly port?: number;
  readonly listenHost?: ListenHost;
  readonly trustedHosts?: TrustedHosts;
  /**
   * the --trusted-hosts a proxy in front sends, without this machine's own
   * names; trustedHosts when not given
   */
  readonly proxyHosts?: TrustedHosts;
  /**
   * swamp dashboard turns it off: a long-running page server does not stop
   * itself when no tab is open
   */
  readonly idleStop?: boolean;
  /** called once per search and disposed after it, so the behavior index is never held open while idle */
  readonly behaviorSearch?: () => CrossWorkspaceSearchDeps & Disposable;
  /** agents launched into the page itself, streamed over /start/pty */
  readonly embeddedTerminals?: EmbeddedTerminals;
  readonly newFlow?: boolean;
  readonly tls?: { readonly cert: string; readonly key: string };
  /** launches for a page that may not hold the terminal open a window instead */
  readonly windowLauncher?: TerminalLauncher;
  /**
   * asks a browser on another machine, over HTTPS, to prove it is the
   * swamp-club account this machine is signed in as
   */
  readonly browserSignIn?: BrowserSignInDeps;
  /** shorter in tests; the defaults suit a person */
  readonly signInTimings?: {
    readonly sessionIdleMs?: number;
    /** how often sockets of ended sessions are closed */
    readonly sweepMs?: number;
    /** how long the machine's own account is taken as known */
    readonly machineCheckMs?: number;
  };
}

export interface StartServerHandle {
  readonly port: number;
  readonly ended: Promise<StartServerEnd>;
  openWorkspace(
    name: string,
    location?: StartWorkspaceLocationInput,
  ): Promise<StartStatus>;
  workspacePath(): string | null;
  shutdown(): Promise<void>;
}

const RequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start.status"), id: z.string() }),
  z.object({ type: z.literal("start.activity"), id: z.string() }),
  z.object({
    type: z.literal("start.task.save"),
    id: z.string(),
    payload: z.object({ text: z.string() }),
  }),
  z.object({ type: z.literal("start.back"), id: z.string() }),
  z.object({
    type: z.literal("start.task.close"),
    id: z.string(),
    payload: z.object({ id: z.string().max(64) }),
  }),
  z.object({
    type: z.literal("start.task.reopen"),
    id: z.string(),
    payload: z.object({ id: z.string().max(64) }),
  }),
  z.object({ type: z.literal("start.harness.list"), id: z.string() }),
  z.object({
    type: z.literal("start.harness.choose"),
    id: z.string(),
    payload: z.object({
      id: z.string(),
      tools: z.array(z.string()).max(16).optional(),
      ownAgent: z.literal(true).optional(),
    }),
  }),
  z.object({ type: z.literal("start.signin"), id: z.string() }),
  z.object({
    type: z.literal("start.launch"),
    id: z.string(),
    payload: z.object({ trustConfirmed: z.literal(true) }),
  }),
  z.object({ type: z.literal("start.handoff"), id: z.string() }),
  z.object({ type: z.literal("start.handoff.leave"), id: z.string() }),
  z.object({ type: z.literal("start.new_task"), id: z.string() }),
  z.object({ type: z.literal("start.copied"), id: z.string() }),
  z.object({
    type: z.literal("start.folder.pick"),
    id: z.string(),
    payload: z.object({ purpose: z.enum(["import", "location"]) }).optional(),
  }),
  z.object({
    type: z.literal("start.workspace.location.check"),
    id: z.string(),
    payload: z.object({
      name: z.string().max(64),
      parent: z.string().max(MAX_WORKSPACE_PARENT_LENGTH).optional(),
    }),
  }),
  z.object({
    type: z.literal("start.folder.check"),
    id: z.string(),
    payload: z.object({ path: z.string().max(4096) }),
  }),
  z.object({ type: z.literal("start.workspaces.list"), id: z.string() }),
  z.object({
    type: z.literal("start.workspace.choose"),
    id: z.string(),
    payload: z.object({
      name: z.string(),
      // Where to create it when it is new. Only absolute or `~` paths: the
      // page's folder is never resolved against this process's own.
      parent: z.string().max(MAX_WORKSPACE_PARENT_LENGTH).optional(),
    }),
  }),
  z.object({ type: z.literal("start.workspace.leave"), id: z.string() }),
  // No free text: core builds the kick-off from these fields alone.
  z.object({
    type: z.literal("start.swampify.kickoff"),
    id: z.string(),
    payload: z.object({
      name: z.string().max(64),
      parent: z.string().max(MAX_WORKSPACE_PARENT_LENGTH).optional(),
      windowDays: z.union([
        z.number().int().min(1).max(SWAMPIFY_KICKOFF_WINDOW_MAX),
        z.literal(SWAMPIFY_KICKOFF_ALL_HISTORY),
      ]),
      exclude: z.array(z.string().max(SWAMPIFY_KICKOFF_PATH_MAX))
        .max(SWAMPIFY_KICKOFF_EXCLUDE_MAX).optional(),
      harness: z.string().max(32),
      ownAgent: z.literal(true).optional(),
      // set by the new flow, whose page shows the offer beside its terminal
      inPage: z.literal(true).optional(),
    }),
  }),
  z.object({
    type: z.literal("start.workspace.import"),
    id: z.string(),
    payload: z.object({
      path: z.string().max(4096),
      name: z.string().max(64).optional(),
    }),
  }),
  z.object({
    type: z.literal("start.resume"),
    id: z.string(),
    payload: z.object({ trustConfirmed: z.boolean().optional() }).optional(),
  }),
  z.object({ type: z.literal("start.new_task.cancel"), id: z.string() }),
  z.object({ type: z.literal("start.tasks.list"), id: z.string() }),
  z.object({
    type: z.literal("start.tools.add"),
    id: z.string(),
    payload: z.object({ tools: z.array(z.string()).max(16) }),
  }),
  z.object({
    type: z.literal("start.agent.open"),
    id: z.string(),
    payload: z.object({
      id: z.string(),
      trustConfirmed: z.boolean().optional(),
    }),
  }),
  z.object({ type: z.literal("start.tasks.show"), id: z.string() }),
  z.object({
    type: z.literal("start.behaviors.search"),
    id: z.string(),
    payload: z.object({
      query: z.string().max(START_SEARCH_QUERY_MAX),
      // absent searches every registered workspace
      workspaces: z.array(z.string().max(64)).min(1)
        .max(START_SEARCH_WORKSPACES_MAX).optional(),
    }),
  }),
  z.object({
    type: z.literal("start.task.open"),
    id: z.string(),
    payload: z.object({ id: z.string() }),
  }),
  z.object({ type: z.literal("start.ui"), id: z.string() }),
  z.object({
    type: z.literal("start.profile.save"),
    id: z.string(),
    payload: z.object({ text: z.string().max(WORK_PROFILE_MAX * 2) }),
  }),
]);

type StartRequest = z.infer<typeof RequestSchema>;

const PtyFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: z.string().max(65_536) }),
  z.object({
    type: z.literal("resize"),
    cols: z.number().int().min(2).max(1000),
    rows: z.number().int().min(2).max(500),
  }),
]);

const SUBPROTOCOL_PREFIX = "bearer.";

function offeredToken(req: Request): string | null {
  const header = req.headers.get("sec-websocket-protocol");
  if (!header) return null;
  for (const entry of header.split(",")) {
    const trimmed = entry.trim();
    if (trimmed.startsWith(SUBPROTOCOL_PREFIX)) {
      return trimmed.slice(SUBPROTOCOL_PREFIX.length);
    }
  }
  return null;
}

export class StartServerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "StartServerError";
  }
}

async function lastStatus(
  events: AsyncIterable<StartStatusEvent>,
): Promise<StartStatus> {
  for await (const event of events) {
    if (event.kind === "error") {
      throw new StartServerError(event.error.code, event.error.message, {
        cause: event.error.cause,
      });
    }
    return event.data;
  }
  throw new StartServerError("internal", "No status was produced.");
}

async function closureDone(
  events: AsyncIterable<StartTaskClosureEvent>,
): Promise<void> {
  for await (const event of events) {
    if (event.kind === "error") {
      throw new StartServerError(event.error.code, event.error.message, {
        cause: event.error.cause,
      });
    }
  }
}

async function launchStatus(
  events: AsyncIterable<StartLaunchEvent>,
  forward: (event: StartLaunchEvent) => void,
  what: string,
): Promise<{ status: StartStatus; opened: boolean | undefined }> {
  let status: StartStatus | undefined;
  let opened: boolean | undefined;
  for await (const event of events) {
    if (event.kind === "completed") {
      status = event.data;
    } else if (event.kind === "error") {
      throw new StartServerError(event.error.code, event.error.message, {
        cause: event.error.cause,
      });
    } else {
      if (event.kind === "launched") opened = event.opened;
      forward(event);
    }
  }
  if (!status) {
    throw new StartServerError("internal", `${what} produced no status.`);
  }
  return { status, opened };
}

interface SignInSubscriber {
  readonly socket: WebSocket;
  readonly id: string;
}

interface SignInFlow {
  readonly subscribers: Set<SignInSubscriber>;
  verification?: StartSignInEvent;
  done?: Promise<void>;
}

const MAX_PENDING_SIGN_INS = 8;
const MACHINE_RETRY_MS = 30_000;

// built from parts: copying the Request itself reads its signal, which makes
// Deno print a warning about legacy aborts
function withHost(req: Request): Request {
  const headers = new Headers(req.headers);
  headers.set("host", new URL(req.url).host);
  return new Request(req.url, {
    method: req.method,
    headers,
    ...(req.body ? { body: req.body } : {}),
  });
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at !== -1 && part.slice(0, at).trim() === name) {
      return part.slice(at + 1).trim();
    }
  }
  return null;
}

function listen(
  listenHost: ListenHost,
  port: number,
  handler: Deno.ServeHandler<Deno.NetAddr>,
  tls?: { readonly cert: string; readonly key: string },
): Deno.HttpServer<Deno.NetAddr> {
  const address = listenHost.address;
  try {
    return Deno.serve({
      hostname: address,
      port,
      onListen: () => {},
      ...(tls ? { cert: tls.cert, key: tls.key } : {}),
    }, handler);
  } catch (error) {
    if (port !== 0 && error instanceof Deno.errors.AddrInUse) {
      throw new UserError(
        `Port ${port} on ${address} is already in use. Pick another --port, or leave it out to use any free port.`,
        "port_in_use",
      );
    }
    if (error instanceof Deno.errors.AddrNotAvailable) {
      throw new UserError(
        `${address} is not an address of this machine. Pick one it has with --host, or use --host 0.0.0.0 to listen on every address.`,
        "address_not_available",
      );
    }
    throw error;
  }
}

/**
 * binds 127.0.0.1 or the given address, on an ephemeral port unless given
 * one; rejects any Host other than its own or a trusted one (DNS rebinding),
 * checks the Origin of the upgrade, and requires the one-time token as a
 * `bearer.` subprotocol
 */
export function startStartServer(
  options: StartServerOptions,
): StartServerHandle {
  const { ctx, deps, token, distDir } = options;
  const claims = options.claims ?? NO_CLAIMS;
  const startPage = options.startPage ?? true;
  const timeouts = options.timeouts ?? DEFAULT_START_SERVER_TIMEOUTS;
  const listenHost = options.listenHost ?? ListenHost.DEFAULT;
  // One set for the Host and Origin checks, so a page they serve can always
  // open its socket. 127.0.0.1 and ::1 keep their exact-port checks below, and
  // a wildcard is never a Host a browser should use.
  const ownAddress = listenHost.kind === "wildcard" ||
      listenHost.address === "127.0.0.1" || listenHost.address === "::1"
    ? []
    : [urlHost(listenHost.address)];
  const trustedHosts = (options.trustedHosts ?? TrustedHosts.NONE).including(
    ownAddress,
  );
  const idleStop = options.idleStop ?? true;
  const proxyHosts = options.proxyHosts ?? options.trustedHosts ??
    TrustedHosts.NONE;
  const tlsListener = options.tls !== undefined;
  // a trusted name may be a proxy on this machine, even one in front of
  // start's own certificate, so with any no peer counts as this machine
  const proxied = proxyHosts.entries.length > 0;
  const timings = options.signInTimings ?? {};
  const pageSessions = new PageSessions(
    () => Date.now(),
    () => generateOpaqueToken(),
    timings.sessionIdleMs,
  );
  // sockets a signed-in browser opened, with the session that opened them
  const remoteSockets = new Map<WebSocket, string>();
  let machine: { account: PageAccount | null; at: number } | null = null;
  let machineFailedAt = 0;
  // the account this machine is signed in as now, or "unknown" when a look
  // fails with none known yet; a failed look keeps the last known, so an
  // outage neither locks a signed-in browser out nor lets a changed account in
  const machineAccountNow = async (): Promise<
    PageAccount | null | "unknown"
  > => {
    const signIn = options.browserSignIn;
    if (signIn === undefined) return null;
    const ttl = timings.machineCheckMs ?? 5 * 60_000;
    if (machine !== null && Date.now() - machine.at < ttl) {
      return machine.account;
    }
    // during an outage every socket would otherwise wait out the timeout
    if (Date.now() - machineFailedAt < MACHINE_RETRY_MS) {
      return machine?.account ?? "unknown";
    }
    try {
      const account = await signIn.machineAccount(AbortSignal.timeout(10_000));
      machine = { account, at: Date.now() };
      return account;
    } catch {
      machineFailedAt = Date.now();
      return machine?.account ?? "unknown";
    }
  };
  /**
   * the session a remote HTTPS page holds, if it is still this machine's;
   * when that cannot be told the request is refused but the session kept
   */
  const liveSession = async (req: Request): Promise<string | null> => {
    const id = readCookie(req, sessionCookieName());
    const account = pageSessions.accountFor(id);
    if (id === null || account === null) return null;
    const now = await machineAccountNow();
    if (now === "unknown") return null;
    if (now === null || now.id !== account.id) {
      pageSessions.end(id);
      return null;
    }
    return id;
  };
  const holdRemote = (socket: WebSocket, sessionId: string) => {
    remoteSockets.set(socket, sessionId);
    socket.addEventListener("close", () => remoteSockets.delete(socket));
  };
  let sweeping: Promise<void> | null = null;
  const sweep = options.browserSignIn === undefined ? undefined : setInterval(
    () => {
      if (sweeping !== null) return;
      sweeping = machineAccountNow().then((now) => {
        for (const [socket, id] of remoteSockets) {
          const account = pageSessions.peek(id);
          if (
            account !== null &&
            (now === "unknown" || (now !== null && now.id === account.id))
          ) {
            continue;
          }
          pageSessions.end(id);
          remoteSockets.delete(socket);
          socket.close(4401, "Signed out: sign in again.");
        }
      }).catch(() => {}).finally(() => {
        sweeping = null;
      });
    },
    timings.sweepMs ?? 60_000,
  );
  if (sweep !== undefined) Deno.unrefTimer(sweep);
  const pendingSignIns = new Map<string, PendingBrowserSignIn>();
  // sockets whose page may hold the terminal; any other launches a window
  const terminalSockets = new WeakSet<WebSocket>();
  const connectionOf = (
    req: Request,
    info: Deno.ServeHandlerInfo<Deno.NetAddr>,
  ): PageConnection =>
    classifyPageConnection({
      peerAddress: info.remoteAddr.hostname,
      tlsListener,
      proxied,
      trustedHost: proxyHosts.acceptsHost(req.headers.get("host")),
      origin: req.headers.get("origin"),
    });
  const sessionCookieName = () => `swamp-start-session-${port}`;
  const signedInAs = (req: Request): PageAccount | null =>
    pageSessions.accountFor(readCookie(req, sessionCookieName()));
  const needsSignIn = (connection: PageConnection) =>
    connection === "remote_tls" && options.browserSignIn !== undefined;
  const mayHoldTerminal = (connection: PageConnection, req: Request) =>
    options.embeddedTerminals !== undefined &&
    (connection === "local" ||
      (needsSignIn(connection) && signedInAs(req) !== null));
  const depsFor = (socket: WebSocket): StartDeps =>
    terminalSockets.has(socket) || options.windowLauncher === undefined
      ? deps
      : { ...deps, terminalLauncher: options.windowLauncher };
  // The workspace being served, and the name it was opened under (an
  // imported folder's name can differ from its registered one).
  let bound: { readonly path: string; readonly name: string } | null = null;
  let stopping = false;

  // One command at a time, so two tabs can never launch twice. Every read
  // of the bound workspace and every change to the screen flags happens
  // inside a queued function, so a queued switch can never interleave.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = () =>
      stopping
        ? Promise.reject(
          new StartServerError("stopping", "swamp start is stopping."),
        )
        : work();
    const next = queue.then(run, run);
    queue = next.catch(() => {});
    return next;
  };
  const drainQueue = async () => {
    let current = queue;
    while (true) {
      await current;
      if (current === queue) return;
      current = queue;
    }
  };

  const opened = new Set<WebSocket>();
  let finished = false;
  let copyFallback = false;
  let launchedName: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveEnded!: (end: StartServerEnd) => void;
  const ended = new Promise<StartServerEnd>((resolve) => {
    resolveEnded = resolve;
  });
  const finish = (end: StartServerEnd) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    resolveEnded(end);
  };
  const reevaluate = () => {
    clearTimeout(timer);
    if (finished || !idleStop) return;
    // Stopping would end an agent still running in the page.
    if (options.embeddedTerminals?.hasLive()) return;
    // a page waiting for its sign-in to be approved has no socket open yet;
    // it keeps start up until its code expires
    const now = Date.now();
    let waitingUntil = 0;
    for (const [id, pending] of pendingSignIns) {
      if (now >= pending.expiresAt) pendingSignIns.delete(id);
      else waitingUntil = Math.max(waitingUntil, pending.expiresAt);
    }
    if (waitingUntil > 0) {
      timer = setTimeout(reevaluate, waitingUntil - now);
      return;
    }
    if (opened.size === 0) {
      // A copy-command launch opened no window, so it ends as a plain stop.
      timer = launchedName !== undefined
        ? setTimeout(
          () =>
            finish(
              copyFallback
                ? { kind: "paused", idleMs: timeouts.afterLaunchIdleMs }
                : { kind: "launched", displayName: launchedName! },
            ),
          timeouts.afterLaunchIdleMs,
        )
        : setTimeout(
          () => finish({ kind: "paused", idleMs: timeouts.beforeLaunchIdleMs }),
          timeouts.beforeLaunchIdleMs,
        );
    } else if (copyFallback) {
      timer = setTimeout(
        () => finish({ kind: "paused" }),
        timeouts.copyFallbackMs,
      );
    }
  };

  // Tasks this process launched. Right after a launch the page shows the
  // launched screen; a task launched by an earlier run shows on the home,
  // so the page never re-sends its brief.
  const launchedHere = new Set<string>();
  // Tasks this process handed to the user's own agent; they show the prompt
  // until launched, since a hand-off records no launch.
  const handedOffHere = new Set<string>();
  // Swampify tasks this process's own in-page kick-off saved: only their
  // launch may tell the agent it runs in the page, which no task file can
  const inPageKickoffs = new Set<string>();
  // Where a task's launch step was reached from when that wasn't its own
  // editor, so the page's Back returns there.
  const reachedFrom = new Map<string, "kickoff" | "home">();
  let selectedTask: string | null = null;
  let previousTask: string | null = null;
  let view: "home" | "flow" = "flow";
  const present = (status: StartStatus): StartStatus => {
    if (status.workspacePath === null) return status;
    const named = bound !== null && status.workspacePath === bound.path
      ? { ...status, workspaceName: bound.name }
      : status;
    if (named.screen === "blocked" || named.screen === "sign_in") return named;
    // A closed task can only be reopened, which happens on home.
    if (named.task?.closedAt !== undefined) return { ...named, screen: "home" };
    // the guided flow also lists what a workspace has built, so a workspace
    // with something built and no task yet still has a home to show
    const built = (named.contents?.models ?? 0) +
      (named.contents?.workflows ?? 0);
    if (
      view === "home" &&
      ((named.tasks?.length ?? 0) > 0 ||
        (options.newFlow === true && built > 0))
    ) {
      return { ...named, screen: "home" };
    }
    const from = named.taskId !== undefined
      ? reachedFrom.get(named.taskId)
      : undefined;
    const marked = from !== undefined ? { ...named, reachedFrom: from } : named;
    if (
      marked.screen === "trust" && marked.taskId !== undefined &&
      handedOffHere.has(marked.taskId)
    ) {
      return { ...marked, screen: "handed_off" };
    }
    return marked.screen === "launched" &&
        !(marked.taskId !== undefined && launchedHere.has(marked.taskId))
      ? { ...marked, screen: "home" }
      : marked;
  };

  const readStatus = async (path: string): Promise<StartStatus> => {
    try {
      return await lastStatus(
        startStatus(ctx, deps, {
          workspacePath: path,
          ...(selectedTask !== null ? { taskId: selectedTask } : {}),
        }),
      );
    } catch (error) {
      if (
        !(error instanceof StartServerError) || error.code !== "task_missing"
      ) {
        throw error;
      }
      selectedTask = null;
      view = "home";
      return await lastStatus(startStatus(ctx, deps, { workspacePath: path }));
    }
  };

  const requireTask = (): string => {
    if (selectedTask === null) {
      throw new StartServerError("no_task", "Write the task first.");
    }
    return selectedTask;
  };

  const requireWorkspace = (): string => {
    if (bound === null) {
      throw new StartServerError(
        "no_workspace",
        "Choose a workspace first.",
      );
    }
    return bound.path;
  };

  const requireSignedIn = async (): Promise<void> => {
    if ((await deps.checkSignedIn(false)).kind !== "signed_in") {
      throw new StartServerError("not_signed_in", "Sign in first.");
    }
  };

  const signedIn = <T>(work: () => Promise<T>): Promise<T> =>
    enqueue(async () => {
      await requireSignedIn();
      return await work();
    });

  let picking: Promise<{ path: string | null }> | null = null;
  let pickingPurpose: "import" | "location" | null = null;
  const pickFolder = (
    purpose: "import" | "location",
  ): Promise<{ path: string | null }> => {
    if (stopping) {
      return Promise.reject(
        new StartServerError("stopping", "swamp start is stopping."),
      );
    }
    if (picking !== null && pickingPurpose !== purpose) {
      return Promise.reject(
        new StartServerError(
          "picker_busy",
          "A folder chooser is already open. Finish with it first.",
        ),
      );
    }
    pickingPurpose = purpose;
    picking ??= (async () => {
      try {
        return await startPickFolder(ctx, deps, { purpose });
      } catch (error) {
        if (error instanceof UserError) {
          throw new StartServerError(
            error.code ?? "user_error",
            error.message,
            { cause: error },
          );
        }
        throw error;
      } finally {
        picking = null;
        pickingPurpose = null;
      }
    })();
    return picking;
  };

  const inWorkspace = <T>(work: (path: string) => Promise<T>): Promise<T> =>
    signedIn(() => work(requireWorkspace()));

  // A launch, resume or agent open that arrives while the same one is
  // running for the same workspace (a double click, a second tab) shares its
  // result instead of opening a second window.
  const inFlight = new Map<string, Promise<StartStatus>>();
  // Where each page reached this server, for the Swampify page link.
  const socketOrigins = new WeakMap<WebSocket, string>();
  // sockets from a page on this machine, with no proxy in front
  const localSockets = new WeakSet<WebSocket>();
  const deduped = (
    action: string,
    run: (path: string) => Promise<StartStatus>,
    options: { sameTask?: boolean } = {},
  ): Promise<StartStatus> => {
    const expected = bound?.path ?? null;
    const expectedTask = selectedTask;
    const key = `${action}:${expected}:${selectedTask}`;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const tracked: Promise<StartStatus> = inWorkspace(async (path) => {
      if (path !== expected) {
        throw new StartServerError(
          "workspace_changed",
          "The workspace changed before this ran. Try again.",
        );
      }
      // A launch or resume acts on the task the page showed when it was
      // asked for; another tab opening a different task meanwhile must not
      // change which task's agent opens.
      if (options.sameTask && selectedTask !== expectedTask) {
        throw new StartServerError(
          "task_changed",
          "Another task was opened before this ran. Try again.",
        );
      }
      return await run(path);
    }).finally(() => {
      if (inFlight.get(key) === tracked) inFlight.delete(key);
    });
    inFlight.set(key, tracked);
    return tracked;
  };

  const forgetLaunch = () => {
    launchedName = undefined;
    copyFallback = false;
    reevaluate();
  };

  const releaseQuietly = async (path: string) => {
    try {
      await claims.release(path);
    } catch (error) {
      ctx.logger.warn`swamp start couldn't release ${path}: ${error}`;
    }
  };

  const openWorkspaceNow = async (
    name: string,
    location: StartWorkspaceLocationInput = {},
  ): Promise<StartStatus> => {
    let path: string;
    try {
      path = await resolveStartWorkspacePath(deps, name, location);
    } catch (error) {
      if (error instanceof UserError) {
        throw new StartServerError(
          error.code?.startsWith("parent_") ? error.code : "invalid_name",
          error.message,
          { cause: error },
        );
      }
      throw error;
    }
    if (bound !== null && path === bound.path) {
      return present(await readStatus(path));
    }
    let created = false;
    let status: StartStatus;
    try {
      status = await claims.claim(name, path, async () => {
        for await (
          const event of startOpenWorkspace(ctx, deps, {
            workspaceName: name,
            ...location,
          })
        ) {
          if (event.kind === "workspace_ready") created = event.created;
          if (event.kind === "error") {
            throw new StartServerError(event.error.code, event.error.message, {
              cause: event.error.cause,
            });
          }
          if (event.kind === "completed") return event.data;
        }
        throw new StartServerError("internal", "No status was produced.");
      });
    } catch (error) {
      throw error instanceof Error ? markErrorPaths(error, [path]) : error;
    }
    const previous = bound;
    bound = { path, name };
    selectedTask = status.taskId ?? null;
    previousTask = null;
    view = selectedTask !== null ? "home" : "flow";
    forgetLaunch();
    // The new workspace is already open: failing to tidy up the old one
    // must not turn the switch into an error.
    if (previous !== null) await releaseQuietly(previous.path);
    options.onWorkspaceOpened?.(path, created);
    return present(status);
  };

  const openWorkspace = (
    name: string,
    location?: StartWorkspaceLocationInput,
  ): Promise<StartStatus> => enqueue(() => openWorkspaceNow(name, location));

  const leaveWorkspace = (): Promise<StartStatus> =>
    signedIn(async () => {
      const previous = bound;
      bound = null;
      selectedTask = null;
      previousTask = null;
      view = "flow";
      forgetLaunch();
      if (previous !== null) await releaseQuietly(previous.path);
      return await lastStatus(startStatus(ctx, deps, { workspacePath: null }));
    });

  const currentStatus = (): Promise<StartStatus> =>
    enqueue(async () =>
      bound === null
        ? await lastStatus(startStatus(ctx, deps, { workspacePath: null }))
        : present(await readStatus(bound.path))
    );

  // Sign-in polls for minutes and changes no session state, so it runs
  // outside the queue. There is one flow at a time; a `start.signin` that
  // arrives while it runs (a reload, a second tab) joins it.
  let signIn: SignInFlow | null = null;
  const sendTo = (subscriber: SignInSubscriber, frame: unknown): boolean => {
    if (subscriber.socket.readyState !== WebSocket.OPEN) return false;
    subscriber.socket.send(JSON.stringify(frame));
    return true;
  };
  const broadcast = (
    flow: SignInFlow,
    frameFor: (id: string) => unknown,
  ) => {
    for (const subscriber of [...flow.subscribers]) {
      if (!sendTo(subscriber, frameFor(subscriber.id))) {
        flow.subscribers.delete(subscriber);
      }
    }
  };
  const runSignIn = async (flow: SignInFlow): Promise<void> => {
    try {
      for await (const event of startSignIn(ctx, deps)) {
        if (event.kind === "device_verification") flow.verification = event;
        broadcast(flow, (id) => ({ type: "start.signin", id, event }));
      }
    } finally {
      if (signIn === flow) signIn = null;
    }
    let status: StartStatus;
    try {
      status = await currentStatus();
    } catch (error) {
      const code = error instanceof StartServerError ? error.code : "internal";
      const message = error instanceof Error ? error.message : String(error);
      broadcast(
        flow,
        (id) => ({ type: "error", id, error: { code, message } }),
      );
      return;
    }
    broadcast(flow, (id) => ({ type: "start.signin", id, payload: status }));
    broadcast(flow, (id) => ({ type: "done", id }));
  };
  const joinSignIn = (subscriber: SignInSubscriber): Promise<void> => {
    if (signIn !== null) {
      signIn.subscribers.add(subscriber);
      if (signIn.verification) {
        sendTo(subscriber, {
          type: "start.signin",
          id: subscriber.id,
          event: signIn.verification,
        });
      }
      return signIn.done ?? Promise.resolve();
    }
    const flow: SignInFlow = { subscribers: new Set([subscriber]) };
    signIn = flow;
    flow.done = runSignIn(flow);
    return flow.done;
  };

  // Outside the queue, so a slow scan never holds up a launch; shutdown aborts
  // and awaits them itself. One search per socket: a newer one replaces it.
  const searches = new WeakMap<WebSocket, AbortController>();
  const runningSearches = new Set<Promise<unknown>>();
  const searchesStopped = new AbortController();
  const stoppingError = () =>
    new StartServerError("stopping", "swamp start is stopping.");

  // A search is refused as stopping or tracked in runningSearches before its
  // first await, so shutdown never misses one.
  const searchBehaviors = (
    socket: WebSocket,
    payload: { query: string; workspaces?: string[] },
  ): Promise<StartBehaviorSearchReply> => {
    if (stopping) return Promise.reject(stoppingError());
    const factory = options.behaviorSearch;
    if (factory === undefined) {
      return Promise.reject(
        new StartServerError(
          "unavailable",
          "Behavior search isn't available here.",
        ),
      );
    }
    const controller = new AbortController();
    searches.get(socket)?.abort();
    searches.set(socket, controller);
    const signal = AbortSignal.any([
      controller.signal,
      searchesStopped.signal,
    ]);
    const abortedError = () =>
      stopping ? stoppingError() : new StartServerError(
        "cancelled",
        "A newer search replaced this one.",
      );
    const run: Promise<StartBehaviorSearchReply> = (async () => {
      await requireSignedIn();
      if (signal.aborted) throw abortedError();
      using deps = factory();
      let data: CrossWorkspaceSearchData | undefined;
      for await (
        const event of crossWorkspaceBehaviorSearch(
          ctx.withSignal(signal),
          deps,
          {
            query: parseBehaviorQuery(payload.query),
            workspaces: payload.workspaces ?? "all",
          },
        )
      ) {
        if (event.kind === "error") {
          if (signal.aborted) throw abortedError();
          throw new StartServerError(event.error.code, event.error.message, {
            cause: event.error.cause,
          });
        }
        if (event.kind === "completed") data = event.data;
      }
      if (data === undefined) {
        if (signal.aborted) throw abortedError();
        throw new StartServerError(
          "internal",
          "The search produced no result.",
        );
      }
      return toStartBehaviorSearchReply(data);
    })().finally(() => {
      // a replaced search must not clear the slot its replacement now holds
      if (searches.get(socket) === controller) searches.delete(socket);
      runningSearches.delete(run);
    });
    runningSearches.add(run);
    return run;
  };

  async function handle(
    socket: WebSocket,
    request: StartRequest,
  ): Promise<void> {
    // a signed-in page asking anything is use of its session
    const heldBy = remoteSockets.get(socket);
    if (heldBy !== undefined) pageSessions.accountFor(heldBy);
    const send = (frame: unknown) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(frame));
      }
    };
    const respond = (payload: unknown) =>
      send({ type: request.type, id: request.id, payload });
    const forward = (event: StartLaunchEvent) =>
      send({ type: request.type, id: request.id, event });
    const statusOp = async (
      events: (path: string) => AsyncIterable<StartStatusEvent>,
      before?: () => void,
    ) =>
      respond(
        await inWorkspace(async (path) => {
          before?.();
          return present(await lastStatus(events(path)));
        }),
      );

    switch (request.type) {
      case "start.status":
        return respond(await currentStatus());
      case "start.workspaces.list":
        return respond(
          await signedIn(() => startListWorkspaces(ctx, deps)),
        );
      case "start.workspace.choose":
        return respond(
          await signedIn(() =>
            openWorkspaceNow(
              request.payload.name,
              request.payload.parent !== undefined
                ? { parent: request.payload.parent }
                : {},
            )
          ),
        );
      case "start.workspace.import":
        return respond(
          await signedIn(async () => {
            let imported: { name: string };
            try {
              imported = await startImportWorkspace(ctx, deps, request.payload);
            } catch (error) {
              if (error instanceof UserError) {
                throw new StartServerError(
                  error.code ?? "user_error",
                  error.message,
                  { cause: error },
                );
              }
              throw error;
            }
            return await openWorkspaceNow(imported.name);
          }),
        );
      case "start.workspace.leave":
        return respond(await leaveWorkspace());
      case "start.swampify.kickoff": {
        const saved = await signedIn(async () => {
          const { name, parent, inPage, ...rest } = request.payload;
          // the agent is told the offer shows beside it, so only a page
          // with its own terminal may say it is in the page
          const kickoff = inPage && options.newFlow === true &&
              terminalSockets.has(socket)
            ? { ...rest, inPage }
            : rest;
          // Checked before the workspace opens, so a refusal creates none.
          try {
            await startCheckSwampifyKickoff(deps, kickoff);
          } catch (error) {
            if (error instanceof UserError) {
              throw new StartServerError(
                error.code ?? "user_error",
                error.message,
                { cause: error },
              );
            }
            throw error;
          }
          await openWorkspaceNow(
            name,
            parent !== undefined ? { parent } : {},
          );
          const status = await lastStatus(
            startSaveSwampifyKickoff(ctx, deps, {
              workspacePath: requireWorkspace(),
              ...kickoff,
            }),
          );
          copyFallback = false;
          launchedName = undefined;
          reevaluate();
          selectedTask = status.taskId ?? null;
          if (selectedTask !== null) reachedFrom.set(selectedTask, "kickoff");
          if (selectedTask !== null && "inPage" in kickoff) {
            inPageKickoffs.add(selectedTask);
          }
          previousTask = null;
          view = "flow";
          return {
            status: present(status),
            path: requireWorkspace(),
            inPage: "inPage" in kickoff,
          };
        });
        // outside the queue, as a pull can take minutes; it may run the
        // workspace's extension code, so only a trusted workspace gets it
        if (
          saved.inPage &&
          ((await deps.registry.load())?.isTrusted(saved.path) ?? false)
        ) {
          await deps.prepareExtension?.(saved.path, SWAMPIFY_EXTENSION);
        }
        return respond(saved.status);
      }
      case "start.task.save":
        return respond(
          await inWorkspace(async (path) => {
            const creating = selectedTask === null;
            const status = await lastStatus(
              startSaveTask(ctx, deps, {
                workspacePath: path,
                ...(selectedTask !== null ? { taskId: selectedTask } : {}),
                text: request.payload.text,
              }),
            );
            if (creating) {
              copyFallback = false;
              launchedName = undefined;
              reevaluate();
            }
            selectedTask = status.taskId ?? null;
            previousTask = null;
            view = "flow";
            return present(status);
          }),
        );
      case "start.tools.add":
        return await statusOp((path) =>
          startAddTools(ctx, deps, {
            workspacePath: path,
            ...(selectedTask !== null ? { taskId: selectedTask } : {}),
            tools: request.payload.tools,
          })
        );
      case "start.agent.open": {
        const harness = request.payload.id;
        const trustConfirmed = request.payload.trustConfirmed === true;
        const status = await deduped(
          `agent:${harness}`,
          async (path) => {
            const result = await launchStatus(
              startOpenAgent(ctx, depsFor(socket), {
                workspacePath: path,
                ...(selectedTask !== null ? { taskId: selectedTask } : {}),
                harness,
                trustConfirmed,
              }),
              forward,
              "Open",
            );
            launchedName = findHarness(harness)?.displayName ?? "Your agent";
            // The status describes the open task's launch; this open's own
            // outcome is in its `launched` event.
            if (result.opened !== undefined) copyFallback = !result.opened;
            reevaluate();
            return present(result.status);
          },
        );
        respond(status);
        return send({ type: "done", id: request.id });
      }
      case "start.tasks.list":
        return respond({
          tasks: await inWorkspace((path) =>
            startListTasks(ctx, deps, { workspacePath: path })
          ),
        });
      case "start.tasks.show":
        return respond(
          await inWorkspace(async (path) => {
            if (selectedTask === null) {
              selectedTask =
                (await startListTasks(ctx, deps, { workspacePath: path }))[0]
                  ?.id ?? null;
            }
            previousTask = null;
            view = "home";
            return present(await readStatus(path));
          }),
        );
      case "start.task.open":
        return respond(
          await inWorkspace(async (path) => {
            const status = await lastStatus(
              startStatus(ctx, deps, {
                workspacePath: path,
                taskId: request.payload.id,
              }),
            );
            selectedTask = request.payload.id;
            previousTask = null;
            view = status.screen === "launched" ? "home" : "flow";
            if (status.screen === "agent" || status.screen === "trust") {
              reachedFrom.set(request.payload.id, "home");
            } else {
              reachedFrom.delete(request.payload.id);
            }
            return present(status);
          }),
        );
      case "start.new_task":
        return respond(
          await inWorkspace(async (path) => {
            previousTask = selectedTask;
            selectedTask = null;
            view = "flow";
            copyFallback = false;
            reevaluate();
            return present(await readStatus(path));
          }),
        );
      case "start.new_task.cancel":
        return respond(
          await inWorkspace(async (path) => {
            selectedTask = previousTask ??
              (await startListTasks(ctx, deps, { workspacePath: path }))[0]
                ?.id ??
              null;
            previousTask = null;
            view = selectedTask !== null ? "home" : "flow";
            return present(await readStatus(path));
          }),
        );
      case "start.handoff.leave":
        // Back from the prompt: the task never left the agent step.
        return respond(
          await inWorkspace(async (path) => {
            handedOffHere.delete(requireTask());
            view = "flow";
            return present(await readStatus(path));
          }),
        );
      case "start.task.close":
      case "start.task.reopen": {
        const close = request.type === "start.task.close";
        return respond(
          await inWorkspace(async (path) => {
            const input = { taskId: request.payload.id, workspacePath: path };
            await closureDone(
              close
                ? startCloseTask(ctx, deps, input)
                : startReopenTask(ctx, deps, input),
            );
            selectedTask = request.payload.id;
            previousTask = null;
            handedOffHere.delete(request.payload.id);
            reachedFrom.delete(request.payload.id);
            view = "home";
            return present(await readStatus(path));
          }),
        );
      }
      case "start.back":
        if (selectedTask !== null) {
          handedOffHere.delete(selectedTask);
          reachedFrom.delete(selectedTask);
        }
        return await statusOp((path) =>
          startBack(ctx, deps, { workspacePath: path, taskId: requireTask() })
        );
      case "start.harness.choose":
        if (selectedTask !== null) handedOffHere.delete(selectedTask);
        return await statusOp((path) =>
          startChooseHarness(ctx, deps, {
            workspacePath: path,
            taskId: requireTask(),
            harness: request.payload.id,
            tools: request.payload.tools,
            ...(request.payload.ownAgent ? { ownAgent: true } : {}),
          })
        );
      case "start.harness.list": {
        const harnesses = await enqueue(() => startListHarnesses(ctx, deps));
        return respond({ harnesses });
      }
      case "start.resume": {
        const trustConfirmed = request.payload?.trustConfirmed === true;
        const status = await deduped("resume", async (path) => {
          const { status } = await launchStatus(
            startResume(ctx, depsFor(socket), {
              workspacePath: path,
              taskId: requireTask(),
              trustConfirmed,
            }),
            forward,
            "Resume",
          );
          if (status.launch && status.harness) {
            launchedName = status.harness.displayName;
            copyFallback = !status.launch.opened;
            reevaluate();
          }
          // An agent reopened in the page is only visible on the launched
          // screen; one in its own window leaves the page on home.
          if (
            status.launch?.method === "embedded_terminal" &&
            status.taskId !== undefined
          ) {
            launchedHere.add(status.taskId);
            view = "flow";
          }
          return present(status);
        }, { sameTask: true });
        respond(status);
        return send({ type: "done", id: request.id });
      }
      case "start.activity": {
        // read outside the queue: the page asks every few seconds while its
        // agent runs, and a slow action must not hold up the answer
        const path = bound?.path ?? null;
        return respond({
          runs: path === null ? [] : await startActiveRuns(deps, path),
        });
      }
      case "start.ui":
        return respond({ classic: options.newFlow !== true });
      case "start.profile.save":
        if (options.newFlow !== true) {
          throw new StartServerError(
            "not_available",
            "Saving what you do for work is part of the guided flow.",
          );
        }
        await startSaveWorkProfile(deps, request.payload.text);
        return respond({ ok: true });
      case "start.copied":
        // Queued, so a launch already in flight can't set the fallback
        // again after the user has copied its command.
        await enqueue(() => {
          copyFallback = false;
          reevaluate();
          return Promise.resolve();
        });
        return respond({ ok: true });
      case "start.signin":
        // signing this machine in decides whose account a browser must match,
        // so a page from elsewhere may never do it
        if (options.browserSignIn !== undefined && !localSockets.has(socket)) {
          throw new StartServerError(
            "not_available",
            "Sign this machine in on the machine itself: run `swamp auth login` there.",
          );
        }
        return await joinSignIn({ socket, id: request.id });
      case "start.behaviors.search":
        return respond(await searchBehaviors(socket, request.payload));
      case "start.folder.check":
        // Reads only, so it isn't queued behind workspace changes.
        return respond(
          await signedIn(() =>
            startCheckFolder(ctx, deps, { path: request.payload.path })
          ),
        );
      case "start.workspace.location.check":
        // Reads only, so it isn't queued behind workspace changes.
        return respond(
          await signedIn(() =>
            startCheckWorkspaceLocation(ctx, deps, {
              name: request.payload.name,
              ...(request.payload.parent !== undefined
                ? { parent: request.payload.parent }
                : {}),
            })
          ),
        );
      case "start.folder.pick":
        // not queued: the dialog waits on the user as long as they like and
        // changes nothing on the server, so it must not hold up other requests;
        // a second request while one is open shares it
        return respond(
          await pickFolder(request.payload?.purpose ?? "import"),
        );
      case "start.handoff": {
        const origin = socketOrigins.get(socket);
        const status = await deduped("launch", async (path) => {
          const taskId = requireTask();
          const page = origin !== undefined && bound !== null
            ? { origin, workspaceName: bound.name }
            : undefined;
          const { status } = await launchStatus(
            startHandOff(ctx, deps, {
              workspacePath: path,
              taskId,
              ...(page ? { page } : {}),
            }),
            forward,
            "Hand-off",
          );
          handedOffHere.add(taskId);
          view = "flow";
          // Nothing opened, so the server ends as it would before a launch.
          return present(status);
        }, { sameTask: true });
        respond(status);
        return send({ type: "done", id: request.id });
      }
      case "start.launch": {
        const origin = socketOrigins.get(socket);
        const status = await deduped("launch", async (path) => {
          const taskId = requireTask();
          const page = origin !== undefined && bound !== null
            ? { origin, workspaceName: bound.name }
            : undefined;
          const { status } = await launchStatus(
            startLaunch(ctx, depsFor(socket), {
              workspacePath: path,
              taskId,
              ...(page ? { page } : {}),
              ...(inPageKickoffs.has(taskId) ? { inPage: true } : {}),
            }),
            forward,
            "Launch",
          );
          launchedHere.add(taskId);
          view = "flow";
          if (status.launch && status.harness) {
            launchedName = status.harness.displayName;
            copyFallback = !status.launch.opened;
            reevaluate();
          }
          return present(status);
        }, { sameTask: true });
        respond(status);
        return send({ type: "done", id: request.id });
      }
    }
  }

  const sockets = new Set<WebSocket>();

  function onSocket(socket: WebSocket, origin: string) {
    socketOrigins.set(socket, origin);
    sockets.add(socket);
    socket.onopen = () => {
      opened.add(socket);
      reevaluate();
    };
    socket.onclose = () => {
      sockets.delete(socket);
      searches.get(socket)?.abort();
      if (signIn !== null) {
        for (const subscriber of [...signIn.subscribers]) {
          if (subscriber.socket === socket) {
            signIn.subscribers.delete(subscriber);
          }
        }
      }
      if (opened.delete(socket)) reevaluate();
    };
    socket.onmessage = (message) => {
      let id: string | undefined;
      const fail = (code: string, text: string) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              type: "error",
              id,
              error: { code, message: text },
            }),
          );
        }
      };
      let parsed: StartRequest;
      try {
        const raw = JSON.parse(String(message.data));
        id = typeof raw?.id === "string" ? raw.id : undefined;
        parsed = RequestSchema.parse(raw);
      } catch {
        fail("invalid_request", "Unrecognised request.");
        return;
      }
      handle(socket, parsed).catch((error) => {
        if (error instanceof StartServerError) {
          fail(error.code, error.message);
        } else {
          ctx.logger.error`swamp start request failed: ${error}`;
          fail(
            "internal",
            error instanceof Error ? error.message : String(error),
          );
        }
      });
    };
  }

  const refusedHostLog = new RefusedHostLog((message) =>
    ctx.logger.warn(message)
  );
  let port = 0;
  const server = listen(
    listenHost,
    options.port ?? 0,
    async (incoming, info) => {
      // HTTP/2 over TLS carries the authority in :authority, which Deno puts
      // in the URL; restored as Host so every check below reads one value
      const req = tlsListener && !incoming.headers.has("host")
        ? withHost(incoming)
        : incoming;
      const host = req.headers.get("host");
      if (
        host !== `127.0.0.1:${port}` && host !== `localhost:${port}` &&
        host !== `[::1]:${port}` && !trustedHosts.acceptsHost(host)
      ) {
        const refused = refusedHost(
          host,
          startPage ? "swamp start" : "swamp dashboard",
        );
        refusedHostLog.note(refused);
        return misdirectedResponse(refused);
      }
      const url = new URL(req.url);
      if (
        !startPage && (url.pathname === "/" || url.pathname === "/start/ws" ||
          url.pathname === "/dashboard/start" ||
          url.pathname === "/dashboard/start/")
      ) {
        return new Response("Not found", { status: 404 });
      }
      if (
        url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")
      ) {
        return Response.redirect(
          new URL("/dashboard/start", req.url).toString(),
          302,
        );
      }
      if (url.pathname === "/start/ping") {
        // Another `swamp start` asking whether this one is live. It is not
        // a page, so it never touches the end conditions.
        const offered = req.headers.get(START_PING_TOKEN_HEADER);
        if (offered === null || !timingSafeEqual(offered, token)) {
          return new Response("Unauthorized", { status: 401 });
        }
        return new Response(null, { status: 204 });
      }
      if (startPage && url.pathname.startsWith("/start/auth/")) {
        return await pageSignIn(req, info, url.pathname);
      }
      if (url.pathname === "/start/ws") {
        if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return new Response("Expected a WebSocket", { status: 426 });
        }
        const origin = validateWebSocketOrigin(
          req.headers.get("origin"),
          host,
          "127.0.0.1",
          false,
          trustedHosts.entries,
        );
        if (!origin.allowed) {
          return new Response("Forbidden origin", { status: 403 });
        }
        const offered = offeredToken(req);
        if (offered === null || !timingSafeEqual(offered, token)) {
          return new Response("Unauthorized", { status: 401 });
        }
        const connection = connectionOf(req, info);
        const sessionId = needsSignIn(connection)
          ? await liveSession(req)
          : null;
        if (needsSignIn(connection) && sessionId === null) {
          return new Response("Sign in first", { status: 401 });
        }
        const holdsTerminal = mayHoldTerminal(connection, req);
        // Read before the upgrade, which closes the request; checked above
        // against this server's own and trusted hosts.
        const pageOrigin = req.headers.get("origin") ?? `http://${host}`;
        let upgraded: { socket: WebSocket; response: Response };
        try {
          upgraded = Deno.upgradeWebSocket(req, {
            protocol: SUBPROTOCOL_PREFIX + token,
          });
        } catch {
          return new Response("Malformed WebSocket upgrade", { status: 400 });
        }
        if (holdsTerminal) terminalSockets.add(upgraded.socket);
        if (sessionId !== null) holdRemote(upgraded.socket, sessionId);
        if (connection === "local") localSockets.add(upgraded.socket);
        onSocket(upgraded.socket, pageOrigin);
        return upgraded.response;
      }
      if (url.pathname === "/start/pty") {
        return await embeddedTerminalUpgrade(req, host, info);
      }
      const hubAnswer = await options.hub?.handle(req, trackDashboardSocket);
      if (hubAnswer) return hubAnswer;
      const platform = await serveAppPlatformRoute(req);
      if (platform) return platform;
      const asset = await serveDashboardRoute(distDir, req);
      if (asset) return asset;
      return new Response("Not found", { status: 404 });
    },
    options.tls,
  );
  port = server.addr.port;
  options.embeddedTerminals?.onChange(() => reevaluate());
  reevaluate();

  // The page token is required on every route here, in a header, so another
  // site cannot drive a sign-in; only an HTTPS page from elsewhere needs one.
  async function pageSignIn(
    req: Request,
    info: Deno.ServeHandlerInfo<Deno.NetAddr>,
    path: string,
  ): Promise<Response> {
    const offered = req.headers.get(START_PING_TOKEN_HEADER);
    if (offered === null || !timingSafeEqual(offered, token)) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (req.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }
    const connection = connectionOf(req, info);
    const signIn = options.browserSignIn;
    // a POST, so the browser sends its Origin: a same-origin GET carries
    // none, and behind a proxy the Origin is what says the page is HTTPS
    if (path === "/start/auth/status") {
      const account = signedInAs(req);
      return Response.json({
        required: needsSignIn(connection),
        signedIn: account !== null,
        ...(account ? { username: account.username } : {}),
      });
    }
    if (!needsSignIn(connection) || signIn === undefined) {
      return new Response("Not found", { status: 404 });
    }
    const now = Date.now();
    for (const [id, pending] of pendingSignIns) {
      if (now >= pending.expiresAt) pendingSignIns.delete(id);
    }
    if (path === "/start/auth/begin") {
      // a few codes at once is plenty; the oldest gives way
      while (pendingSignIns.size >= MAX_PENDING_SIGN_INS) {
        const oldest = pendingSignIns.keys().next().value;
        if (oldest === undefined) break;
        pendingSignIns.delete(oldest);
      }
      let pending: PendingBrowserSignIn;
      try {
        pending = await beginBrowserSignIn(signIn);
      } catch (error) {
        ctx.logger.warn`start page sign-in could not begin: ${error}`;
        return Response.json(
          { error: "swamp-club could not start a sign-in. Try again." },
          { status: 502 },
        );
      }
      const pendingId = generateOpaqueToken();
      pendingSignIns.set(pendingId, pending);
      reevaluate();
      return Response.json({
        pendingId,
        userCode: pending.userCode,
        verificationUri: pending.verificationUri,
        ...(pending.verificationUriComplete
          ? { verificationUriComplete: pending.verificationUriComplete }
          : {}),
        intervalMs: pending.intervalMs,
        expiresAt: pending.expiresAt,
      });
    }
    if (path === "/start/auth/poll") {
      let pendingId: unknown;
      try {
        pendingId = (await req.json() as { pendingId?: unknown }).pendingId;
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      const pending = typeof pendingId === "string"
        ? pendingSignIns.get(pendingId)
        : undefined;
      if (pending === undefined) {
        return Response.json({ kind: "expired" });
      }
      let result;
      try {
        result = await pollBrowserSignIn(signIn, pending);
      } catch (error) {
        // a network blip or a swamp-club error keeps the code; only its
        // refusal of the code ends it
        if (!(error instanceof DeviceAuthRefusedError)) {
          ctx.logger.warn`start page sign-in poll failed, will retry: ${error}`;
          return Response.json({ kind: "pending" });
        }
        pendingSignIns.delete(pendingId as string);
        ctx.logger.warn`start page sign-in failed: ${error}`;
        return Response.json({
          kind: "refused",
          message: "swamp-club did not approve the sign-in. Try again.",
        });
      }
      if (result.kind === "pending") return Response.json(result);
      pendingSignIns.delete(pendingId as string);
      reevaluate();
      if (result.kind !== "signed_in") return Response.json(result);
      // the sign-in just looked the machine's account up, so the first socket
      // need not look again
      machine = { account: result.account, at: Date.now() };
      const sessionId = pageSessions.open(result.account);
      return Response.json(
        { kind: "signed_in", username: result.account.username },
        {
          headers: {
            "set-cookie":
              `${sessionCookieName()}=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Strict`,
          },
        },
      );
    }
    return new Response("Not found", { status: 404 });
  }

  async function embeddedTerminalUpgrade(
    req: Request,
    host: string | null,
    info: Deno.ServeHandlerInfo<Deno.NetAddr>,
  ): Promise<Response> {
    const terminals = options.embeddedTerminals;
    // A terminal in the page is a shell as this user: only a page on this
    // machine, or a browser that signed in as its account over HTTPS.
    const connection = connectionOf(req, info);
    if (terminals === undefined || !startPage) {
      return new Response("Not found", { status: 404 });
    }
    if (!mayHoldTerminal(connection, req)) {
      return needsSignIn(connection)
        ? new Response("Sign in first", { status: 401 })
        : new Response("Not found", { status: 404 });
    }
    const sessionId = needsSignIn(connection) ? await liveSession(req) : null;
    if (needsSignIn(connection) && sessionId === null) {
      return new Response("Sign in first", { status: 401 });
    }
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    // a local page answers only to loopback origins; a signed-in one also to
    // this server's own and trusted names
    const origin = validateWebSocketOrigin(
      req.headers.get("origin"),
      host,
      "127.0.0.1",
      connection !== "local" && tlsListener,
      connection === "local" ? [] : trustedHosts.entries,
    );
    if (!origin.allowed) {
      return new Response("Forbidden origin", { status: 403 });
    }
    const offered = offeredToken(req);
    if (offered === null || !timingSafeEqual(offered, token)) {
      return new Response("Unauthorized", { status: 401 });
    }
    let upgraded: { socket: WebSocket; response: Response };
    try {
      upgraded = Deno.upgradeWebSocket(req, {
        protocol: SUBPROTOCOL_PREFIX + token,
      });
    } catch {
      return new Response("Malformed WebSocket upgrade", { status: 400 });
    }
    const socket = upgraded.socket;
    trackDashboardSocket(socket);
    if (sessionId !== null) holdRemote(socket, sessionId);
    let detach = () => {};
    const encoder = new TextEncoder();
    socket.addEventListener("open", () => {
      const session = terminals.get(bound?.path ?? null);
      if (session === undefined) {
        socket.close(4404, "No agent is running in this page.");
        return;
      }
      detach = session.attach({
        size: ({ cols, rows }) => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "size", cols, rows }));
          }
        },
        data: (bytes) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(bytes);
        },
        exit: (code) => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "exit", code }));
          }
        },
      });
      // attach sent the kept output; what follows is live
      socket.send(JSON.stringify({ type: "replayed" }));
      socket.addEventListener("message", (message) => {
        let frame: unknown;
        try {
          frame = JSON.parse(String(message.data));
        } catch {
          return;
        }
        const parsed = PtyFrameSchema.safeParse(frame);
        if (!parsed.success) return;
        const f = parsed.data;
        // typing in the terminal is use of the session that opened it
        if (f.type === "input" && sessionId !== null) {
          pageSessions.accountFor(sessionId);
        }
        const done = f.type === "input"
          ? session.write(encoder.encode(f.data))
          : session.resize(f.cols, f.rows);
        done.catch((error) => {
          ctx.logger.warn`embedded terminal ${f.type} failed: ${error}`;
        });
      });
    });
    socket.addEventListener("close", () => detach());
    return upgraded.response;
  }

  function trackDashboardSocket(socket: WebSocket): void {
    sockets.add(socket);
    socket.addEventListener("open", () => {
      opened.add(socket);
      reevaluate();
    });
    socket.addEventListener("close", () => {
      sockets.delete(socket);
      if (opened.delete(socket)) reevaluate();
    });
  }

  return {
    port,
    ended,
    openWorkspace,
    workspacePath: () => bound?.path ?? null,
    shutdown: async () => {
      // Queued work from here on bails, so nothing claims after the
      // release below.
      stopping = true;
      if (sweep !== undefined) clearInterval(sweep);
      await sweeping;
      finish({ kind: "paused" });
      searchesStopped.abort();
      for (const socket of sockets) socket.close(1001, "swamp start stopped");
      await options.embeddedTerminals?.closeAll();
      await drainQueue();
      await Promise.allSettled(runningSearches);
      // The hub first: it ends the dashboard streams it forwards, which
      // the server's shutdown would otherwise wait on forever.
      await options.hub?.shutdown();
      // A handler that never answers holds Deno's shutdown open for good;
      // past the grace the caller exits, which ends the server with it.
      const drained = server.shutdown().then(() => true, () => true);
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const closed = await Promise.race([
        drained,
        new Promise<false>((resolve) => {
          graceTimer = setTimeout(
            () => resolve(false),
            timeouts.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
          );
        }),
      ]);
      clearTimeout(graceTimer);
      if (!closed) {
        ctx.logger
          .warn`swamp start stopped without waiting for a request that never finished`;
      }
      if (bound !== null) {
        const path = bound.path;
        bound = null;
        await claims.release(path);
      }
    },
  };
}

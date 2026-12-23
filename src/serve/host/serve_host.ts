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

import { join, resolve } from "@std/path";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import {
  ROOT_SERVE,
  type ServeId,
  workspaceServe,
} from "../../domain/serve/managed_serve.ts";
import { getSwampLogger } from "../../infrastructure/logging/logger.ts";
import { readCredentialFile } from "../../infrastructure/persistence/api_key_source.ts";
import {
  HostedWorkspaceFileRepository,
  hostedWorkspaceLock,
} from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import { validateEndEntityCert } from "../../infrastructure/runtime/tls_cert_validation.ts";
import {
  acquireHostStateLock,
  HOST_LOCK_RETRY_MS,
  type HostStateLock,
  type HostStateLockOptions,
} from "../../infrastructure/persistence/host_state_lock.ts";
import type {
  HostStartedBy,
  HostStopReason,
} from "../../domain/serve/host_record.ts";
import { takeHostStopRequest } from "../../infrastructure/persistence/host_stop_request_file.ts";
import {
  removeHostLaunchEnv,
  writeHostLaunchEnv,
} from "./host_launch_env_file.ts";
import {
  beginHostRecord,
  type HostRecordWriter,
} from "./host_record_writer.ts";
import { hostLogsDir } from "./host_layout.ts";
import { createWorkspaceLogs, type WorkspaceLogs } from "./workspace_logs.ts";
import { type HostConfig, isWithin } from "./host_config.ts";
import {
  checkFileNotBroadlyReadable,
  type SecurityCheckResult,
} from "../../infrastructure/security/file_security_check.ts";
import {
  hostChildEnv,
  type PinnedSwampDirs,
  withWorkspaceEnv,
} from "./child_env.ts";
import {
  type AttachedEnvRead,
  readAttachedEnvFile,
} from "./attached_env_file.ts";
import {
  checkOwners,
  namesNeedingOwner,
  type OwnerCheck,
} from "./workspace_owners.ts";
import { WorkspaceEnv } from "./workspace_env.ts";
import {
  cachedPrivacyCheck,
  readWorkspaceEnvFile,
  WORKSPACE_ENV_FILE,
  type WorkspaceEnvRead,
} from "./workspace_env_file.ts";
import type { WorkspaceFolders } from "./workspace_roster.ts";
import { RootListener, rootRoute } from "./root_route.ts";
import type { ServeChildSpec, ServeProcessPort } from "./serve_process.ts";
import { createStatusWriter, type StatusWriter } from "./status_writer.ts";
import {
  createServeSupervisor,
  type ServeAdmission,
  type ServeSupervisor,
  type ServeSupervisorOptions,
} from "./supervisor.ts";
import {
  REPO_MARKER_FILE,
  scanWorkspaces,
} from "../../infrastructure/persistence/hosted_workspace_folder_scan.ts";
import {
  DEFAULT_RESCAN_MS,
  watchWorkspaces,
  type WorkspaceChange,
  type WorkspaceWatcher,
} from "./workspace_folder.ts";
import {
  type AttachedReads,
  type CreatedWorkspaceRemoval,
  createWorkspaceReconciler,
  readWantedFiles,
  type WorkspaceReconciler,
} from "./workspace_reconciler.ts";
import { RegistryProblemLog } from "./workspace_registration.ts";
import { createWorkspaceRoster } from "./workspace_roster.ts";
import { refuseRootKey } from "./root_key_refusal.ts";
import { type RootWorkspace, SERVE_CONFIG_PATH } from "./root_workspace.ts";
import {
  type HostedRegistryDeps,
  registeredFolderOf,
  unregisterCreatedWorkspace,
} from "../../libswamp/workspace/hosted_registration.ts";
import { workspacesRoot } from "../../libswamp/workspace/workspace_store.ts";
import { DashboardSessionCookie } from "../dashboard_session_cookie.ts";
import {
  createWorkspaceRouter,
  type WorkspaceDirectory,
  type WorkspaceRoute,
} from "./workspace_router.ts";

const logger = getSwampLogger(["serve", "host"]);

export interface ServeHostOptions {
  readonly config: HostConfig;
  readonly processPort: ServeProcessPort;
  /** every child's whole environment */
  readonly childEnv: Readonly<Record<string, string>>;
  readonly workspaceStore: HostedRegistryDeps;
  /** workspaces.dir as set, where the host creates; undefined for the data dir's own */
  readonly configuredParent?: () => Promise<string | undefined>;
  /** decides the root when the config names none; absent, such a host has no root */
  readonly rootWorkspace?: () => Promise<RootWorkspace>;
  readonly onWorkspaceChange?: (change: WorkspaceChange) => void;
  readonly rescanMs?: number;
  /** whether a workspace's environment file is private; checkFileNotBroadlyReadable when absent */
  readonly checkEnvFilePrivate?: (path: string) => Promise<SecurityCheckResult>;
  readonly supervisor?: Pick<
    ServeSupervisorOptions,
    "clock" | "policy" | "readyTimeoutMs" | "stopGraceMs"
  >;
  /** the experimental serve-via-host gate: the host record, the lock retry, workspace logs, attached workspaces and stop requests */
  readonly serveViaHost?: boolean;
  /** what an attached workspace's environment file is pinned to; the SWAMP_HOME and SWAMP_CONFIG_DIR of childEnv when absent */
  readonly pinnedDirs?: PinnedSwampDirs;
  /** foreground when absent */
  readonly startedBy?: HostStartedBy;
  /** the environment the process was started with, kept for an update to restart a detached host with */
  readonly launchEnv?: Readonly<Record<string, string>>;
  /** for tests: the wait between tries of .host-lock; a timer when absent */
  readonly lockRetry?: Pick<HostStateLockOptions, "sleep">;
}

export interface ServeHost {
  readonly hostname: string;
  readonly port: number;
  /** the workspaces found at startup, sorted */
  readonly workspaces: readonly string[];
  /** null when the config names the root */
  readonly rootWorkspace: RootWorkspace | null;
  reload(): void;
  /** the reason is recorded only by a host that keeps a record */
  shutdown(reason?: HostShutdownReason): Promise<void>;
  readonly finished: Promise<void>;
  /** resolves with a stop request's reason; never resolves without the gate */
  readonly stopRequested: Promise<HostStopReason>;
}

/** lost: a detached host's log relay is gone; it drains but records no stop, so its record reads stale */
export type HostShutdownReason = HostStopReason | "lost";

/** short, so a rescan never waits out a create's set-up */
const IDLE_LOCK_WAIT_MS = 250;

export function createdWorkspaceRemoval(
  options: Pick<ServeHostOptions, "workspaceStore" | "configuredParent"> & {
    readonly stateDir: string;
  },
): CreatedWorkspaceRemoval {
  const store = options.workspaceStore;
  return {
    async whileIdle(name, fn) {
      const lock = hostedWorkspaceLock(
        options.stateDir,
        name,
        IDLE_LOCK_WAIT_MS,
        "debug",
      );
      try {
        await lock.acquire();
      } catch (error) {
        if (error instanceof LockTimeoutError) return "busy";
        throw error;
      }
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    },
    async registeredFolder(name) {
      const read = await registeredFolderOf(store, name);
      if (read.kind === "unreadable") throw new Error(read.reason);
      return read.folder;
    },
    async unregister(name, path) {
      const result = await unregisterCreatedWorkspace(store, {
        name,
        folder: path,
      });
      if (result.kind === "unreadable") throw new Error(result.reason);
    },
    async locations() {
      const dirs = [workspacesRoot(store.dataDir)];
      const configured = await options.configuredParent?.().catch(() =>
        undefined
      );
      if (configured !== undefined) dirs.push(configured);
      return dirs;
    },
  };
}

export async function startServeHost(
  options: ServeHostOptions,
): Promise<ServeHost> {
  const { config } = options;

  // before any wanted file is read or status written, and released on every failed start
  const lock = await acquireHostStateLock(config.stateDir, {
    ...options.lockRetry,
    ...(options.serveViaHost ? { retryMs: HOST_LOCK_RETRY_MS } : {}),
  });
  // the owner locks a start holds until its first reconcile, let go on any failure
  const startup: { owners: OwnerCheck | null } = { owners: null };
  try {
    // an earlier host's request; stop writes one only once this host's record exists
    if (options.serveViaHost) {
      await takeHostStopRequest(config.stateDir);
      // tied to the host that holds the lock, never to a launcher that lost the race
      try {
        if (
          options.startedBy === "detached" && options.launchEnv !== undefined
        ) {
          await writeHostLaunchEnv(config.stateDir, options.launchEnv);
        } else {
          await removeHostLaunchEnv(config.stateDir);
        }
      } catch (error) {
        // only an update's restart reads it, and without it that restart leaves the host running
        logger
          .warn`The environment this host was launched with was not kept, so an update will not restart it: ${
          error instanceof Error ? error.message : String(error)
        }`;
        await removeHostLaunchEnv(config.stateDir).catch(() => {});
      }
    }
    // before anything slow, so a held lock without a record means a host that keeps none
    const record = options.serveViaHost
      ? await beginHostRecord({
        stateDir: config.stateDir,
        address: config.address,
        startedBy: options.startedBy ?? "foreground",
      })
      : null;
    return await startLocked(options, lock, record, startup);
  } catch (error) {
    startup.owners?.release();
    lock.release();
    throw error;
  }
}

async function startLocked(
  options: ServeHostOptions,
  lock: HostStateLock,
  record: HostRecordWriter | null,
  startup: { owners: OwnerCheck | null },
): Promise<ServeHost> {
  const { config, processPort, childEnv } = options;
  const rescanMs = options.rescanMs ?? DEFAULT_RESCAN_MS;

  const tls = await checkHostConfig(config, options.workspaceStore);
  const namedRoot = config.hostRootOnly ? null : config.root;
  const rootWorkspace = namedRoot === null && options.rootWorkspace
    ? await options.rootWorkspace()
    : null;
  if (rootWorkspace !== null) requireRootPlacement(config, rootWorkspace);
  const root = namedRoot ?? rootWorkspace?.folder ?? null;
  const scan = await scanWorkspaces(config.stateDir);
  const repository = new HostedWorkspaceFileRepository(config.stateDir);
  const reads = await readWantedFiles(repository, scan);
  const registryProblems = new RegistryProblemLog();
  const roster = createWorkspaceRoster({
    rootRepo: root,
    store: options.workspaceStore,
    problems: registryProblems,
  });
  const folders = await roster.read(reads);
  const checkPrivate = options.checkEnvFilePrivate ??
    checkFileNotBroadlyReadable;
  const envFileDeps = {
    // on Windows the check runs icacls, once per workspace per rescan
    checkPrivate: Deno.build.os === "windows"
      ? cachedPrivacyCheck(checkPrivate)
      : checkPrivate,
  };
  const envReads = await readWorkspaceEnvFiles(folders, envFileDeps);
  if (root !== null) await warnIgnoredRootEnvFile(root);
  const attachedStart = options.serveViaHost === true;
  const pinnedDirs = options.pinnedDirs ?? {
    swampHome: childEnv.SWAMP_HOME ?? "",
    configDir: childEnv.SWAMP_CONFIG_DIR ?? "",
    cwd: Deno.cwd(),
  };
  // takes the owner locks it can; the caller acts, then finishes or releases
  const checkAttached = async (
    needingOwner: readonly string[],
  ): Promise<{ reads: AttachedReads; check: OwnerCheck }> => {
    const attachedEnvReads = new Map<string, AttachedEnvRead>();
    for (const name of needingOwner) {
      attachedEnvReads.set(
        name,
        await readAttachedEnvFile(config.stateDir, name, envFileDeps),
      );
    }
    const check = await checkOwners(config.stateDir, needingOwner);
    return {
      reads: { owners: check.owners, envReads: attachedEnvReads },
      check,
    };
  };

  const statusWriter = createStatusWriter({
    workspacesDir: config.stateDir,
    consoleFiles: attachedStart,
  });
  const workspaceLogs = options.serveViaHost
    ? createWorkspaceLogs({ stateDir: config.stateDir })
    : null;
  // before any child writes, so no later workspace of a removed name finds its log
  await workspaceLogs?.sweep(scan.wantedFiles);
  const supervisor = createServeSupervisor({
    ...options.supervisor,
    processPort,
    admit: noAuthAdmission(config, rootWorkspace),
    onStatus: (status) => statusWriter.report(status),
  });
  // before the bind, since nothing may await between the bind and the adds below
  const startupOwners = attachedStart
    ? await checkAttached(namesNeedingOwner(reads))
    : null;
  startup.owners = startupOwners?.check ?? null;
  const routerAbort = new AbortController();
  const router = createWorkspaceRouter({
    directory: hostDirectory(root, supervisor),
    protocol: config.protocol,
    trustProxy: config.trustProxy,
    trustedProxyHops: config.trustedProxyHops,
    sessionCookieName: (name) =>
      DashboardSessionCookie.forAddress(config.childAddress(name)).name,
    signal: routerAbort.signal,
  });

  let server: Deno.HttpServer<Deno.NetAddr>;
  try {
    server = Deno.serve({
      hostname: config.listen.host,
      port: config.listen.port,
      ...tls,
      // the command prints its own listening line
      onListen: () => {},
    }, (req, info) => router.handle(req, info));
  } catch (error) {
    routerAbort.abort();
    await supervisor.shutdown();
    const reason = error instanceof Error ? error.message : String(error);
    throw new UserError(
      `The host cannot listen on ${config.listen.host}:${config.listen.port}: ${reason}. Set listen.host or listen.port in ${config.source}.`,
    );
  }
  const bound = server.addr;
  const rootListener = config.protocol === "http"
    ? RootListener.bound(bound)
    : null;
  // the host's own log: a workspace's is dropped under serve --json
  if (root !== null && rootRoute(config.address, rootListener) === null) {
    logger
      .warn`Signing in to a workspace through the root is off: the host's listener is not plain http on loopback and address ${config.address} is http, so a workspace cannot verify the root's reply. Set an https address in host.yaml and restart the host`;
  }

  const specOf = (
    id: ServeId,
    repoDir: string,
    env: WorkspaceEnv = WorkspaceEnv.EMPTY,
    base: Readonly<Record<string, string>> | null = null,
  ): ServeChildSpec => ({
    id,
    repoDir,
    // the root's output stays in the host's own log
    ...(id.kind === "workspace" && workspaceLogs !== null
      ? { openOutput: () => workspaceLogs.openOutput(id.name, repoDir) }
      : {}),
    address: id.kind === "root" ? config.address : config.childAddress(id.name),
    trustedHost: config.trustedHost,
    env: env.isEmpty()
      ? base ?? childEnv
      : withWorkspaceEnv(base ?? childEnv, env.entries()),
    oauthClient: config.oauthClient,
    ...(id.kind === "root"
      ? {
        hostWorkspaces: {
          dir: config.stateDir,
          address: config.address,
          // hostRootOnly is the host's one reading of the gate, which the root cannot read
          ...(config.hostRootOnly ? { console: true as const } : {}),
        },
      }
      // the root answers at the host's address
      : root !== null
      ? {
        rootAddress: config.address,
        ...(rootListener !== null
          ? { rootListener: rootListener.toString() }
          : {}),
      }
      : {}),
  });

  const secretFile = config.oauthClient === null
    ? null
    // a workspace's folder is compared by its real path, so the file is too
    : await Deno.realPath(config.oauthClient.secretFile).catch(() =>
      resolve(config.oauthClient!.secretFile)
    );
  const reconciler = createWorkspaceReconciler({
    workspacesDir: config.stateDir,
    created: createdWorkspaceRemoval({ ...options, stateDir: config.stateDir }),
    holdsOAuthSecret: (folder) =>
      secretFile !== null && isWithin(realPathSyncOrSelf(folder), secretFile),
    configSource: config.source,
    supervisor,
    specOf: (name, folder, env, base) =>
      specOf(workspaceServe(name), folder, env, base),
    repository,
    statusWriter,
    attachedStart,
    attachedChildEnv: (env) => hostChildEnv(env, pinnedDirs),
    ...(workspaceLogs !== null
      ? { removeLog: (name: string) => workspaceLogs.remove(name) }
      : {}),
  });
  const { promise: stopRequested, resolve: requestStop } = Promise
    .withResolvers<HostStopReason>();
  let stopAsked = false;
  let stopTaken = false;
  // a rescan that finds a stop request, or follows one, starts no child
  const stopRequestTaken = async (): Promise<boolean> => {
    if (stopAsked) return true;
    let reason: HostStopReason | null;
    try {
      reason = await takeHostStopRequest(config.stateDir);
    } catch (error) {
      logger.error("Reading the host's stop request failed: {error}", {
        error,
      });
      return false;
    }
    if (reason === null) return false;
    logger.info("A stop request asks the host to {reason}", { reason });
    stopAsked = true;
    if (reason === "stop") stopTaken = true;
    requestStop(reason);
    return true;
  };
  const stack: HostStack = {
    // read as a restart's drain ends, since the host takes no request once it has taken one
    stopAskedSince: async () => {
      if (stopTaken) return true;
      try {
        return await takeHostStopRequest(config.stateDir) === "stop";
      } catch (error) {
        logger.error("Reading the host's stop request failed: {error}", {
          error,
        });
        return false;
      }
    },
    lock,
    record,
    watcher: null,
    supervisor,
    reconciler,
    statusWriter,
    workspaceLogs,
    routerAbort,
    server,
  };
  let started: readonly string[] = [];
  try {
    // no await between the bind and these adds, so no request sees a
    // scanned workspace before the supervisor knows it
    if (root !== null) supervisor.add(specOf(ROOT_SERVE, root));
    started = reconciler.begin(
      scan,
      reads,
      folders,
      envReads,
      startupOwners?.reads,
    );
    stack.watcher = watchWorkspaces({
      dir: config.stateDir,
      // changes are reported against what the host announced it started
      initial: started,
      rescanMs,
      ignoredDir: hostLogsDir(config.stateDir),
      onChange: (change) => options.onWorkspaceChange?.(change),
      onRescan: async (rescan) => {
        if (options.serveViaHost && await stopRequestTaken()) {
          return;
        }
        const rescanReads = await readWantedFiles(repository, rescan);
        const rescanFolders = await roster.read(rescanReads);
        const rescanEnvReads = await readWorkspaceEnvFiles(
          rescanFolders,
          envFileDeps,
        );
        const owners = attachedStart
          ? await checkAttached(reconciler.needingOwner(rescanReads))
          : null;
        // the host holds each lock it took only while it stops that workspace and removes its file
        try {
          reconciler.reconcile(
            rescan,
            rescanReads,
            rescanFolders,
            rescanEnvReads,
            owners?.reads,
          );
        } catch (error) {
          owners?.check.release();
          throw error;
        }
        await owners?.check.finish();
      },
      served: () => reconciler.served(),
    });
  } catch (error) {
    await stopAll(stack).catch(
      (cleanup) => {
        logger.error("Stopping the host after a failed start failed: {error}", {
          error: cleanup,
        });
      },
    );
    throw error;
  }
  await startupOwners?.check.finish();
  await record?.listening();

  let stopping: Promise<void> | undefined;
  return {
    hostname: bound.hostname,
    port: bound.port,
    workspaces: started,
    rootWorkspace,
    reload() {
      const asked = supervisor.reload();
      logger.info("Asked {count} ready serves to reload", { count: asked });
    },
    shutdown(reason = "stop") {
      stopping ??= stopAll(stack, reason);
      return stopping;
    },
    finished: server.finished,
    stopRequested,
  };
}

interface HostStack {
  /** whether a stop was asked of this host, which a restart then gives way to */
  readonly stopAskedSince: () => Promise<boolean>;
  readonly lock: HostStateLock;
  readonly record: HostRecordWriter | null;
  watcher: WorkspaceWatcher | null;
  readonly supervisor: ServeSupervisor;
  readonly reconciler: WorkspaceReconciler;
  readonly statusWriter: StatusWriter;
  readonly workspaceLogs: WorkspaceLogs | null;
  readonly routerAbort: AbortController;
  readonly server: Deno.HttpServer<Deno.NetAddr>;
}

// the listener closes last, so a request during the drain is answered, not
// refused; status files are marked stopped once no serve can report again
async function stopAll(
  stack: HostStack,
  reason: HostShutdownReason = "stop",
): Promise<void> {
  const record = stack.record;
  const listened = record?.listened ?? false;
  const recorded = reason === "lost" ? null : reason;
  try {
    if (listened && recorded !== null) await record?.stopping(recorded);
    await stack.watcher?.stop();
    await stack.supervisor.shutdown();
    await stack.reconciler.drain();
    stack.statusWriter.markShutDown();
    await stack.statusWriter.drain();
    await stack.workspaceLogs?.closeAll();
    stack.routerAbort.abort();
    await stack.server.shutdown();
  } finally {
    try {
      // a stop asked during a restart's drain wins, so no restarter starts a host someone stopped
      const final = recorded === "restart" && await stack.stopAskedSince()
        ? "stop"
        : recorded;
      if (listened && final !== null) await record?.stopped(final);
    } finally {
      stack.lock.release();
    }
  }
}

/** why the root in auth mode none may not run behind this host, or null */
export function rootNoAuthRefusal(
  config: HostConfig,
  rootWorkspace: Pick<RootWorkspace, "name" | "folder"> | null,
): string | null {
  const refusal = config.noAuthRefusal();
  if (refusal === null || rootWorkspace === null) return refusal;
  // the root workspace has serve's default auth, which only its own serve.yaml changes
  return `${refusal}. The root workspace ${rootWorkspace.name} takes its auth from ${
    join(rootWorkspace.folder, SERVE_CONFIG_PATH)
  }: set auth.mode there${
    config.hostRootOnly
      ? ""
      : `, or set root: in ${config.source} to a swamp repo of your own`
  }`;
}

export function noAuthAdmission(
  config: HostConfig,
  rootWorkspace: RootWorkspace | null = null,
): ServeAdmission | undefined {
  const refusal = config.noAuthRefusal();
  if (refusal === null) return undefined;
  const rootRefusal = rootNoAuthRefusal(config, rootWorkspace);
  return (spec, listened) =>
    listened.authMode !== "none" ? null : {
      cause: "auth_none",
      reason: spec.id.kind === "root" ? rootRefusal ?? refusal : refusal,
    };
}

/** a removed workspace answers 404; one not ready answers 503 with its state */
export function hostDirectory(
  root: string | null,
  supervisor: Pick<ServeSupervisor, "lookup">,
): WorkspaceDirectory {
  const routeOf = (id: ServeId): WorkspaceRoute | undefined => {
    const status = supervisor.lookup(id);
    if (status === undefined || status.wanted === "deleted") return undefined;
    if (status.observed === "ready" && status.port !== null) {
      return { kind: "running", port: status.port };
    }
    return {
      kind: "unavailable",
      state: status.refusal !== null ? "refused" : status.observed,
    };
  };
  return {
    workspace: (name) => routeOf(workspaceServe(name)),
    root: () => root === null ? undefined : routeOf(ROOT_SERVE),
  };
}

async function readWorkspaceEnvFiles(
  folders: WorkspaceFolders,
  deps: Parameters<typeof readWorkspaceEnvFile>[1],
): Promise<Map<string, WorkspaceEnvRead>> {
  const listed = [...folders.workspaces.values()];
  const reads = await Promise.all(
    listed.map((listing) => readWorkspaceEnvFile(listing.folder, deps)),
  );
  return new Map(listed.map((listing, i) => [listing.name, reads[i]]));
}

// the root is the operator's own serve and runs with the host's environment
async function warnIgnoredRootEnvFile(root: string): Promise<void> {
  const path = join(root, WORKSPACE_ENV_FILE);
  const present = await Deno.lstat(path).then(() => true, () => false);
  if (present) {
    logger
      .warn`The root's ${path} is ignored: the root runs with the host's own environment. Set those variables in the host's environment, or move them into a workspace`;
  }
}

// a folder may be relinked after the roster resolved it
function realPathSyncOrSelf(path: string): string {
  try {
    return Deno.realPathSync(path);
  } catch {
    return resolve(path);
  }
}

type HostTls = { cert: string; key: string } | Record<never, never>;

/** refuses what a start refuses before it looks for a root workspace; resolves with the listener's TLS */
export async function checkHostConfig(
  config: HostConfig,
  store: Pick<HostedRegistryDeps, "registry">,
): Promise<HostTls> {
  const tls = await readTls(config);
  await refuseRootKey(config, store);
  if (config.root !== null) await requireRootRepo(config.root, config.source);
  if (config.oauthClient !== null) {
    // read only to refuse what each child would refuse; the value is dropped
    readCredentialFile(
      config.oauthClient.secretFile,
      `${config.source} oauth-client.secret-file`,
    );
  }
  return tls;
}

export function requireRootPlacement(
  config: HostConfig,
  rootWorkspace: Pick<RootWorkspace, "name" | "folder">,
): void {
  const refusal = config.rootRefusal(rootWorkspace.folder);
  if (refusal === null) return;
  throw markErrorPaths(
    new UserError(
      `The root workspace ${rootWorkspace.name} cannot be the host's root: ${refusal}.${
        config.hostRootOnly
          ? ""
          : ` Set root: in ${config.source} to a swamp repo of your own.`
      }`,
    ),
    [rootWorkspace.folder],
  );
}

async function readTls(config: HostConfig): Promise<HostTls> {
  const { certFile, keyFile } = config.listen;
  if (certFile === null || keyFile === null) return {};
  const cert = await readListenFile("listen.cert-file", certFile);
  const key = await readListenFile("listen.key-file", keyFile);
  for (const warning of validateEndEntityCert(cert)) {
    logger.warn("{warning}", { warning: warning.message });
  }
  return { cert, key };
}

// a mistyped root would otherwise crash-loop until it is held as failed
async function requireRootRepo(root: string, source: string): Promise<void> {
  try {
    if ((await Deno.stat(join(root, REPO_MARKER_FILE))).isFile) return;
  } catch {
    // reported below
  }
  throw markErrorPaths(
    new UserError(
      `The root ${root} named in ${source} is not a swamp repo: it has no ${REPO_MARKER_FILE}.`,
    ),
    [root],
  );
}

async function readListenFile(field: string, path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw markErrorPaths(
      new UserError(`Cannot read ${field} ${path}: ${reason}`),
      [path],
    );
  }
}

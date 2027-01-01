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

import { dirname, join, resolve } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import type { Logger } from "@logtape/logtape";
import { markErrorPaths, UserError, userErrorCode } from "../domain/errors.ts";
import {
  type DatastoreServe,
  type LocalDatastore,
  type ServeAuthFound,
  serveAuthVerdict,
  workspaceAddress,
} from "../domain/serve/local_serve.ts";
import { isCustomDatastoreConfig } from "../domain/datastore/datastore_config.ts";
import { type ModelRegistry, modelRegistry } from "../domain/models/model.ts";
import { RepoPath } from "../domain/repo/repo_path.ts";
import {
  createHostServiceScheduler,
} from "../infrastructure/daemon/service_scheduler_factory.ts";
import { hasSystemctl } from "../infrastructure/daemon/has_systemctl.ts";
import { readUserLingering } from "../infrastructure/daemon/user_lingering.ts";
import {
  type V3WriterLeaseHolder,
  v3WriterLeaseHolder,
} from "../infrastructure/datastore_v3/v3_writer_lock.ts";
import { AuthRepository } from "../infrastructure/persistence/auth_repository.ts";
import {
  acquireHostStateLock,
  HOST_LOCK_RETRY_MS,
} from "../infrastructure/persistence/host_state_lock.ts";
import { probeHostProcess } from "../infrastructure/persistence/host_record_file.ts";
import { HostedWorkspaceFileRepository } from "../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { readHostedWorkspaceStatus } from "../infrastructure/persistence/hosted_workspace_status_file.ts";
import { scanWorkspaces } from "../infrastructure/persistence/hosted_workspace_folder_scan.ts";
import { LocalServeMarkFileRepository } from "../infrastructure/persistence/local_serve_mark_file.ts";
import { RepoMarkerRepository } from "../infrastructure/persistence/repo_marker_repository.ts";
import { FileServerCredentialRepository } from "../infrastructure/persistence/server_credential_repository.ts";
import { swampPath } from "../infrastructure/persistence/paths.ts";
import {
  readProcessCommand,
  readProcessStartTime,
} from "../infrastructure/process/process_kill.ts";
import { WorkspaceRegistryFileRepository } from "../infrastructure/persistence/workspace_registry_file_repository.ts";
import { tryWorkspaceOwnerLock } from "../infrastructure/persistence/workspace_owner_lock.ts";
import { VERSION } from "../infrastructure/runtime/build_info.ts";
import { createLibSwampContext } from "../libswamp/context.ts";
import { isSwampError, userErrorFromSwampError } from "../libswamp/errors.ts";
import { result } from "../libswamp/stream.ts";
import { createWorkspaceDeps } from "../libswamp/workspace/deps.ts";
import { workspaceImport } from "../libswamp/workspace/import.ts";
import { findCurrentWorkspace } from "../libswamp/workspace/current_workspace.ts";
import { realPathOrSelf } from "../libswamp/workspace/workspace_store.ts";
import { loadedTriggerTypes } from "../serve/lifecycle_trigger_wiring.ts";
import { hostChildEnv } from "../serve/host/child_env.ts";
import { readHostStatusRecord } from "../serve/host/host_status.ts";
import { startDetachedHost } from "../serve/host/detached_host_launcher.ts";
import { findHost } from "../serve/host/host_finder.ts";
import { HostConfig, isWithin } from "../serve/host/host_config.ts";
import { DEFAULT_HOST_YAML } from "../serve/host/default_host_yaml.ts";
import { refuseHostConfig } from "../serve/host/local_host_config.ts";
import {
  pidFileNamesAnotherServe,
  processExists,
} from "../serve/serve_pid_file.ts";
import type { HealthSnapshot } from "../serve/health_collector.ts";
import { hostLayout, readHostYamlFile } from "../serve/host/host_layout.ts";
import { checkHostConfig } from "../serve/host/serve_host.ts";
import {
  LOCAL_UP_COMMAND,
  type LocalRepoFacts,
  type LocalUpDeps,
} from "../serve/host/local_up_runner.ts";
import {
  planRootWorkspace,
  resolveRootWorkspace,
  ROOT_WORKSPACE_NAME,
  rootWorkspaceLocation,
  SERVE_CONFIG_PATH,
} from "../serve/host/root_workspace.ts";
import {
  ensureRootSignIn,
  ownRootMark,
  renewThroughRoot,
} from "./local_root_sign_in.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
} from "../serve/host/workspace_registration.ts";
import type { WorkspaceChangeResponse } from "../serve/protocol.ts";
import { WorkspaceChangeReplySchema } from "../serve/reply_schemas.ts";
import { childRootWorkspaceCreator } from "../serve/root_workspace_process.ts";
import { loadServeConfig } from "../serve/serve_config.ts";
import { createHostFinderDeps } from "./host_finder_deps.ts";
import { enableHostDaemon } from "./commands/serve_host_daemon.ts";
import { workspaceServeConfig } from "./hosted_workspace_provision.ts";
import {
  caCertsFor,
  createTlsHttpClient,
  requestServerResponse,
  resolveServerTokenFromOptions,
} from "./remote_run.ts";
import { resolveDatastoreForRepo, v3LocationOf } from "./repo_context.ts";
import {
  namedWorkspaceRequest,
  sendWorkspaceRequest,
  type WorkspaceRequestDeps,
} from "./serve_workspace_request.ts";

const HEALTH_TIMEOUT_MS = 15_000;
const ROOT_PROBE_TIMEOUT_MS = 5_000;
const ROOT_LOCK_WAIT_MS = 60_000;

/** the local commands name the address themselves, once */
export const QUIET_REQUESTS: WorkspaceRequestDeps = {
  resolveToken: resolveServerTokenFromOptions,
  request: (options, request, schema) =>
    requestServerResponse(
      { ...options, remoteIndicator: false },
      request,
      schema,
    ),
};

export interface LocalServeOptions {
  /** what swamp serve local down does, without waiting for work */
  readonly undo: LocalUpDeps["undo"];
  /** what status would name once the serve is up */
  readonly problems: () => Promise<readonly string[]>;
  readonly repoDir: string;
  readonly swampHome: string;
  readonly configDir: string;
  /** the user asked for no login service */
  readonly noService: boolean;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  readonly telemetryOff: boolean;
}

/** the sign-in a repo's serve would run with; a file that does not load is not one without a mode */
export function serveAuthFound(folder: string): ServeAuthFound {
  try {
    const config = loadServeConfig(undefined, folder);
    if (config === null) return { kind: "no-file" };
    const mode = config.auth?.mode;
    if (mode === undefined) return { kind: "no-mode" };
    if (mode === "none" || mode === "token" || mode === "oauth") {
      return { kind: "mode", mode };
    }
    return { kind: "unreadable", reason: "auth.mode is not one swamp knows" };
  } catch (error) {
    return {
      kind: "unreadable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function writeTokenServeConfig(
  folder: string,
  username: string,
): Promise<void> {
  const text = stringifyYaml({
    ...workspaceServeConfig({
      access: {
        mode: "token",
        oauthProvider: null,
        allowedUsers: [],
        allowedCollectives: [],
        nameCache: {},
      },
      admin: `user:${username}`,
      adminSubject: null,
    }),
  });
  const path = join(folder, SERVE_CONFIG_PATH);
  await Deno.mkdir(dirname(path), { recursive: true });
  // never over a file that appeared since the check; one cut short has no mode, which is refused
  try {
    await Deno.writeTextFile(path, text, { createNew: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    // two ups at once write the same; what anyone else wrote is judged as any existing file
    if (serveAuthVerdict(serveAuthFound(folder), false).kind === "refuse") {
      throw markErrorPaths(
        new UserError(
          `${path} appeared while ${LOCAL_UP_COMMAND} ran. Run it again.`,
        ),
        [path],
      );
    }
  }
}

export async function readLocalRepo(repoDir: string): Promise<LocalRepoFacts> {
  const folder = await Deno.realPath(resolve(repoDir));
  const marker = await new RepoMarkerRepository().read(
    RepoPath.create(folder),
  );
  const registered = await findCurrentWorkspace(
    new WorkspaceRegistryFileRepository(),
    folder,
  );
  const facts = {
    folder,
    registeredName: registered?.name ?? null,
    serverAddress: marker?.serverAddress ?? null,
  };
  // the rest reads the datastore, which such a repo has at its server
  if (facts.serverAddress !== null) {
    return { ...facts, datastore: null, lifecycles: [] };
  }
  const datastore = await localDatastoreOf(folder);
  // a format 2 one is refused before its types matter
  if (datastore.shared && datastore.format === 2) {
    return { ...facts, datastore, lifecycles: [] };
  }
  return {
    ...facts,
    datastore,
    lifecycles: await typesWithLifecycle(),
  };
}

/** a repo with no datastore setting has the filesystem one inside it */
export async function localDatastoreOf(
  folder: string,
): Promise<LocalDatastore> {
  const { datastoreConfig, engine } = await resolveDatastoreForRepo(folder);
  const format = engine === "v3" ? 3 : 2;
  if (isCustomDatastoreConfig(datastoreConfig)) {
    return { type: datastoreConfig.type, path: null, shared: true, format };
  }
  const path = await realPathOrSelf(resolve(datastoreConfig.path));
  return {
    type: datastoreConfig.type,
    path,
    shared: !isWithin(folder, path),
    format,
  };
}

/** types with a lifecycle of their own or an attached one: a new factory has no item yet */
export async function typesWithLifecycle(
  registry: ModelRegistry = modelRegistry,
): Promise<string[]> {
  await registry.ensureLoaded();
  const { bearing, unverified } = registry.lifecycleBearingTypes();
  // loads them all, and logs one that fails instead of refusing the rest
  await loadedTriggerTypes(registry);
  const found: string[] = [];
  for (const type of [...bearing, ...unverified]) {
    const definition = registry.get(type);
    if (definition === undefined) continue;
    const { applied } = registry.lifecycleAttachmentsOf(type);
    if (
      definition.lifecycle !== undefined ||
      [...applied.values()].some((attached) => attached.lifecycle !== undefined)
    ) found.push(type);
  }
  return found.sort();
}

/** the types a serve of this repo watches, found as it finds them */
export async function typesWithTriggers(): Promise<string[]> {
  await modelRegistry.ensureLoaded();
  return (await loadedTriggerTypes(modelRegistry)).sort();
}

export async function suspendWorkspace(
  address: string,
  name: string,
): Promise<void> {
  await sendWorkspaceRequest<WorkspaceChangeResponse>(
    { server: address },
    namedWorkspaceRequest("workspace.suspend", name),
    QUIET_REQUESTS,
    WorkspaceChangeReplySchema,
  );
}

/** undefined for a format 2 datastore, which has no lease */
async function datastoreLease(
  folder: string,
): Promise<V3WriterLeaseHolder | null | undefined> {
  const resolution = await resolveDatastoreForRepo(folder);
  if (resolution.engine !== "v3") return undefined;
  return await v3WriterLeaseHolder((await v3LocationOf(resolution)).path);
}

/** the serve that holds the folder's datastore for its whole life, if one does */
export async function datastoreServe(
  folder: string,
  stateDir: string,
  hostAddress: () => Promise<string>,
): Promise<DatastoreServe | null> {
  const lease = await datastoreLease(folder);
  if (lease === undefined) {
    return await servePidAlive(folder)
      ? { holder: "", pid: 0, onThisComputer: true, address: null }
      : null;
  }
  if (lease?.state !== "held" || lease.record?.role !== "serve") return null;
  const onThisComputer = lease.process === "alive";
  return {
    holder: lease.record.holder,
    pid: lease.record.pid,
    onThisComputer,
    address: onThisComputer
      ? await ownServeAddress(folder, lease.record.pid, stateDir, hostAddress)
      : null,
  };
}

/** the other repo whose serve, run by this user's host, holds the lease */
async function ownServeAddress(
  folder: string,
  leasePid: number,
  stateDir: string,
  hostAddress: () => Promise<string>,
): Promise<string | null> {
  const host = await readHostStatusRecord(stateDir, probeHostProcess);
  if (host.kind !== "found" || host.liveness !== "live") return null;
  const marks = new LocalServeMarkFileRepository(stateDir);
  for (const name of (await scanWorkspaces(stateDir)).wantedFiles) {
    try {
      const read = await marks.find(name);
      if (read.kind !== "found" || read.mark.folder === folder) continue;
      // several repos can share the datastore, and only one of their serves leads it
      const pidFile = swampPath(read.mark.folder, "serve.pid");
      if (Number(await Deno.readTextFile(pidFile)) !== leasePid) continue;
      const status = await readHostedWorkspaceStatus(stateDir, name);
      if (status.kind === "found" && status.status.state === "ready") {
        return workspaceAddress(await hostAddress(), name);
      }
    } catch {
      // a repo that cannot be read is not named
    }
  }
  return null;
}

/** the workspace's own health report, as its admin */
export async function readHealth(address: string): Promise<HealthSnapshot> {
  const token = await resolveServerTokenFromOptions(address, {
    server: address,
  });
  using client = createTlsHttpClient({ caCerts: caCertsFor(address) });
  const response = await fetch(`${address}/api/v1/health`, {
    client,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`it answered ${response.status} to a health request`);
  }
  return await response.json() as HealthSnapshot;
}

/** a format 2 datastore has no writer lease, so a serve is known by its pid file, which one in a terminal does not write */
async function servePidAlive(folder: string): Promise<boolean> {
  return await pidFileNamesAnotherServe(
    swampPath(folder, "serve.pid"),
    Deno.pid,
    {
      processExists,
      startTime: (pid) => readProcessStartTime(pid),
      command: (pid) => readProcessCommand(pid),
    },
  );
}

async function rootAnswers(address: string): Promise<boolean> {
  using client = createTlsHttpClient({ caCerts: caCertsFor(address) });
  try {
    const response = await fetch(new URL("/auth/info", address), {
      client,
      signal: AbortSignal.timeout(ROOT_PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** a login service is one the user's own session starts; none in most containers */
async function hasServiceManager(): Promise<boolean> {
  if (Deno.build.os !== "linux") return true;
  // the user's manager, not the system's, is the one a per-user service needs
  return await hasSystemctl() &&
    (Deno.env.get("XDG_RUNTIME_DIR") ?? "") !== "";
}

export function createLocalUpDeps(options: LocalServeOptions): LocalUpDeps {
  const { swampHome, configDir, signal, logger } = options;
  const dirs = { dataDir: swampHome, configDir };
  const shellEnv = Deno.env.toObject();
  const cwd = Deno.cwd();
  const childEnv = hostChildEnv(shellEnv, { swampHome, configDir, cwd });
  const layout = hostLayout(dirs);
  const { stateDir } = layout;
  const finder = createHostFinderDeps({
    command: LOCAL_UP_COMMAND,
    stateDir,
    swampHome,
    configDir,
    shellEnv,
    cwd,
    telemetryOff: options.telemetryOff,
    signal,
  });
  const marks = new LocalServeMarkFileRepository(stateDir);
  const wanted = new HostedWorkspaceFileRepository(stateDir);
  const credentials = new FileServerCredentialRepository({ fileOnly: true });

  // read only: the host's own start writes a missing host.yaml, after every check has passed
  const hostConfig = async () => {
    const text = await readHostYamlFile(layout.configFile) ?? DEFAULT_HOST_YAML;
    const config = HostConfig.parse(text, layout);
    refuseHostConfig(config);
    await checkHostConfig(config);
    return config;
  };
  const rootDeps = (config: HostConfig) => ({
    stateDir: config.stateDir,
    store: hostWorkspaceStore(dirs),
    configSource: config.source,
    location: rootWorkspaceLocation({
      dataDir: swampHome,
      configuredParent: hostConfiguredParent(configDir),
    }),
  });
  const signInOptions = (rootFolder: string, address: string) => ({
    stateDir,
    rootFolder,
    address,
    childEnv,
    cwd: swampHome,
    logger,
  });
  // another up holds the lock while it prepares the root, and then a host does
  const lockHostOrFindIt = async () => {
    const until = Date.now() + ROOT_LOCK_WAIT_MS;
    while (true) {
      const record = await finder.readHostRecord();
      if (record.kind === "found" && record.liveness === "live") return null;
      try {
        return await acquireHostStateLock(stateDir, {
          retryMs: HOST_LOCK_RETRY_MS,
        });
      } catch (error) {
        if (
          userErrorCode(error) !== "host_state_locked" || Date.now() >= until
        ) throw error;
      }
    }
  };
  const markOf = async (name: string) => {
    const read = await marks.find(name);
    if (read.kind === "unreadable") throw new UserError(read.reason);
    return read.kind === "found" ? read.mark : null;
  };

  return {
    repo: async () => {
      if (shellEnv.SWAMP_DATASTORE) {
        throw new UserError(
          `SWAMP_DATASTORE is set, and a serve host passes it to no workspace, so the local serve would use another datastore than this shell. Unset it, then run ${LOCAL_UP_COMMAND} again.`,
        );
      }
      return await readLocalRepo(options.repoDir);
    },
    username: async () => (await new AuthRepository().load())?.username || null,
    hostAddress: async () => (await hostConfig()).address,
    root: async () => {
      const plan = await planRootWorkspace(rootDeps(await hostConfig()));
      if (plan.kind === "create") return { folder: null, ours: true };
      const mark = await ownRootMark(stateDir, plan.folder);
      return { folder: plan.folder, ours: mark !== null };
    },
    auth: serveAuthFound,
    wanted: (name) => wanted.findByName(name),
    terminalOwns: async (name) => {
      const lock = await tryWorkspaceOwnerLock(stateDir, name);
      lock?.release();
      return lock === null;
    },
    otherServe: (folder) =>
      datastoreServe(
        folder,
        stateDir,
        async () => (await hostConfig()).address,
      ),
    undo: options.undo,
    suspend: suspendWorkspace,
    problems: options.problems,
    lingering: () => readUserLingering(),
    hostRecord: finder.readHostRecord,
    hasSignIn: async (address) => await credentials.get(address) !== null,

    register: async (folder) => {
      try {
        const { data } = await result(
          workspaceImport(
            createLibSwampContext({ logger }),
            createWorkspaceDeps({ version: VERSION }),
            { path: folder },
          ),
        );
        return data.name;
      } catch (error) {
        throw isSwampError(error) ? userErrorFromSwampError(error) : error;
      }
    },
    writeTokenAuth: writeTokenServeConfig,
    prepareRoot: async (address, username) => {
      const config = await hostConfig();
      const deps = rootDeps(config);
      // no host starts, and none makes the root, while this holds the host's lock
      const lock = await lockHostOrFindIt();
      if (lock === null) return null;
      try {
        const plan = await planRootWorkspace(deps);
        if (plan.kind === "create") {
          // before the folder exists, so a run cut short still knows whose root it is
          await marks.save({
            name: ROOT_WORKSPACE_NAME,
            folder: plan.location,
            installedService: false,
          });
        }
        const root = await resolveRootWorkspace({
          ...deps,
          creator: childRootWorkspaceCreator({ env: childEnv, cwd: swampHome }),
        });
        if (serveAuthFound(root.folder).kind === "no-file") {
          await writeTokenServeConfig(root.folder, username);
        }
        return await ensureRootSignIn(username, {
          ...signInOptions(root.folder, address),
          target: { kind: "folder", folder: root.folder },
        });
      } finally {
        lock.release();
      }
    },
    renewSignIn: async (address, username) => {
      const plan = await planRootWorkspace(rootDeps(await hostConfig()));
      if (plan.kind === "create") {
        throw new UserError(
          `The serve host runs, but its root workspace is gone. Run swamp serve host stop, then ${LOCAL_UP_COMMAND} again.`,
        );
      }
      return await renewThroughRoot(
        username,
        signInOptions(plan.folder, address),
      );
    },
    findHost: (claimService) =>
      findHost({
        ...finder,
        startDetachedHost: async () => {
          if (options.noService || !await hasServiceManager()) {
            return await finder.startDetachedHost();
          }
          const mode = "agent";
          const scheduler = await createHostServiceScheduler({ mode });
          // one the user installed is theirs to remove
          if (!(await scheduler.status()).enabled) await claimService();
          const enabled = await enableHostDaemon({
            mode,
            os: Deno.build.os,
            binaryPath: Deno.execPath(),
            shellPath: shellEnv.PATH,
            clubApiKeyFile: undefined,
            scheduler,
          });
          for (const warning of enabled.warnings) {
            logger.warn("{warning}", { warning });
          }
          return await startDetachedHost({
            version: finder.version,
            readHostRecord: finder.readHostRecord,
            probeHostLock: finder.probeHostLock,
            // the service manager started it, and starts it again if it exits
            launch: () => ({ pid: 0, exited: () => false }),
            readLogTail: finder.readHostLogTail,
            sleep: finder.sleep,
            now: finder.now,
            signal,
          });
        },
      }),
    rootAnswers,
    mark: markOf,
    saveMark: (mark) => marks.save(mark),
    resume: async (address, name) => {
      await sendWorkspaceRequest<WorkspaceChangeResponse>(
        { server: address },
        namedWorkspaceRequest("workspace.resume", name),
        QUIET_REQUESTS,
        WorkspaceChangeReplySchema,
      );
    },
    status: async (name) => {
      const read = await readHostedWorkspaceStatus(stateDir, name);
      return read.kind === "found" ? read.status : null;
    },
    checkHealth: async (server) => {
      await readHealth(server);
    },
    sleep: (ms) => finder.sleep(ms, signal),
    now: () => Date.now(),
  };
}

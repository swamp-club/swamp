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
import type { Logger } from "@logtape/logtape";
import { UserError } from "../domain/errors.ts";
import type { ServeAuthFound } from "../domain/serve/local_serve.ts";
import { isCustomDatastoreConfig } from "../domain/datastore/datastore_config.ts";
import {
  isInvalidLifecycle,
  resolveLifecycle,
} from "../domain/models/lifecycle.ts";
import { modelRegistry } from "../domain/models/model.ts";
import { ModelType } from "../domain/models/model_type.ts";
import { RepoPath } from "../domain/repo/repo_path.ts";
import {
  createHostServiceScheduler,
} from "../infrastructure/daemon/service_scheduler_factory.ts";
import { hasSystemctl } from "../infrastructure/daemon/has_systemctl.ts";
import { v3WriterLeaseHolder } from "../infrastructure/datastore_v3/v3_writer_lock.ts";
import { AuthRepository } from "../infrastructure/persistence/auth_repository.ts";
import { acquireHostStateLock } from "../infrastructure/persistence/host_state_lock.ts";
import { HostedWorkspaceFileRepository } from "../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { readHostedWorkspaceStatus } from "../infrastructure/persistence/hosted_workspace_status_file.ts";
import { LocalServeMarkFileRepository } from "../infrastructure/persistence/local_serve_mark_file.ts";
import { RepoMarkerRepository } from "../infrastructure/persistence/repo_marker_repository.ts";
import { FileServerCredentialRepository } from "../infrastructure/persistence/server_credential_repository.ts";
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
import { hostChildEnv } from "../serve/host/child_env.ts";
import { startDetachedHost } from "../serve/host/detached_host_launcher.ts";
import { findHost } from "../serve/host/host_finder.ts";
import { HostConfig, isWithin } from "../serve/host/host_config.ts";
import { locateHostYaml } from "../serve/host/host_layout.ts";
import { checkHostConfig } from "../serve/host/serve_host.ts";
import {
  ensureLocalSignIn,
  type LocalSignInDeps,
} from "../serve/host/local_sign_in.ts";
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
} from "../serve/host/root_workspace.ts";
import {
  rootTokenCommands,
  type RootTokenTarget,
} from "../serve/host/root_token_commands.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
} from "../serve/host/workspace_registration.ts";
import type { WorkspaceChangeResponse } from "../serve/protocol.ts";
import { WorkspaceChangeReplySchema } from "../serve/reply_schemas.ts";
import { childRootWorkspaceCreator } from "../serve/root_workspace_process.ts";
import {
  loadServeConfig,
  writeServeConfigFile,
} from "../serve/serve_config.ts";
import { createHostFinderDeps } from "./host_finder_deps.ts";
import { enableHostDaemon } from "./commands/serve_host_daemon.ts";
import { workspaceServeConfig } from "./hosted_workspace_provision.ts";
import {
  caCertsFor,
  createTlsHttpClient,
  requestServerResponse,
  resolveServerTokenFromOptions,
} from "./remote_run.ts";
import {
  requireInitializedRepoReadOnly,
  resolveDatastoreForRepo,
  v3LocationOf,
} from "./repo_context.ts";
import {
  namedWorkspaceRequest,
  sendWorkspaceRequest,
  type WorkspaceRequestDeps,
} from "./serve_workspace_request.ts";

const ROOT_PROBE_TIMEOUT_MS = 5_000;

/** up names the address itself, once */
const QUIET_REQUESTS: WorkspaceRequestDeps = {
  resolveToken: resolveServerTokenFromOptions,
  request: (options, request, schema) =>
    requestServerResponse(
      { ...options, remoteIndicator: false },
      request,
      schema,
    ),
};

export interface LocalServeOptions {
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
  await writeServeConfigFile(
    folder,
    workspaceServeConfig({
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
  );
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
    return { ...facts, sharedDatastore: false, lifecycles: [] };
  }
  const { datastoreConfig } = await resolveDatastoreForRepo(folder);
  const sharedDatastore = isCustomDatastoreConfig(datastoreConfig) ||
    !isWithin(folder, await realPathOrSelf(resolve(datastoreConfig.path)));
  if (sharedDatastore) {
    return { ...facts, sharedDatastore, lifecycles: [] };
  }
  return { ...facts, sharedDatastore, lifecycles: await lifecyclesOf(folder) };
}

async function lifecyclesOf(folder: string): Promise<string[]> {
  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir: folder,
    outputMode: "json",
  });
  const found: string[] = [];
  for (
    const { definition, type } of await repoContext.definitionRepo
      .findAllGlobal()
  ) {
    const source = await modelRegistry.getOrLoad(
      ModelType.create(type.normalized),
    );
    if (source === undefined) continue;
    const lifecycle = resolveLifecycle(source, {
      name: definition.name,
      tags: definition.tags,
    });
    if (lifecycle !== undefined && !isInvalidLifecycle(lifecycle)) {
      found.push(definition.name);
    }
  }
  return found;
}

/** the serve that holds the repo's datastore for its whole life, if one does */
async function servedNow(folder: string): Promise<boolean> {
  const resolution = await resolveDatastoreForRepo(folder);
  if (resolution.engine !== "v3") return false;
  const holder = await v3WriterLeaseHolder(
    (await v3LocationOf(resolution)).path,
  );
  return holder?.state === "held" && holder.record?.role === "serve";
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
  const stateDir = join(swampHome, "host");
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
  let installedService = false;

  const hostConfig = async () => {
    const { layout, text } = await locateHostYaml(dirs);
    const config = HostConfig.parse(text, layout);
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
  const signInDeps = (
    address: string,
    target: RootTokenTarget,
  ): LocalSignInDeps => ({
    tokens: rootTokenCommands(target, { env: childEnv, cwd: swampHome }),
    stored: () => credentials.get(address),
    store: (credential) => credentials.save(credential),
    now: () => new Date(),
    newId: () => crypto.randomUUID().slice(0, 8),
    warnNotRevoked: (name, error) =>
      logger.warn(
        "The earlier sign-in {name} was not revoked, so it stays valid until it expires: {error}",
        { name, error },
      ),
  });
  const markOf = async (name: string) => {
    const read = await marks.find(name);
    if (read.kind === "unreadable") throw new UserError(read.reason);
    return read.kind === "found" ? read.mark : null;
  };

  return {
    repo: async () => {
      if (shellEnv.SWAMP_DATASTORE) {
        throw new UserError(
          `SWAMP_DATASTORE is set, and a serve host gives it to no workspace, so the local serve would use another datastore than this shell. Unset it, then run ${LOCAL_UP_COMMAND} again.`,
        );
      }
      return await readLocalRepo(options.repoDir);
    },
    username: async () => (await new AuthRepository().load())?.username || null,
    hostAddress: async () => (await hostConfig()).address,
    root: async () => {
      const config = await hostConfig();
      if (config.root !== null) return { folder: config.root, ours: false };
      const plan = await planRootWorkspace(rootDeps(config));
      if (plan.kind === "create") return { folder: null, ours: true };
      const mark = await markOf(ROOT_WORKSPACE_NAME);
      return { folder: plan.folder, ours: mark?.folder === plan.folder };
    },
    auth: serveAuthFound,
    wanted: (name) => wanted.findByName(name),
    terminalOwns: async (name) => {
      const lock = await tryWorkspaceOwnerLock(stateDir, name);
      lock?.release();
      return lock === null;
    },
    servedElsewhere: servedNow,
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
      const lock = await acquireHostStateLock(config.stateDir);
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
        await marks.save({
          name: ROOT_WORKSPACE_NAME,
          folder: root.folder,
          installedService: false,
        });
        if (serveAuthFound(root.folder).kind === "no-file") {
          await writeTokenServeConfig(root.folder, username);
        }
        return await ensureLocalSignIn(
          address,
          username,
          signInDeps(address, { kind: "folder", folder: root.folder }),
        );
      } finally {
        lock.release();
      }
    },
    renewSignIn: (address, username) =>
      ensureLocalSignIn(
        address,
        username,
        signInDeps(address, { kind: "server", address }),
      ),
    findHost: () =>
      findHost({
        ...finder,
        startDetachedHost: async () => {
          if (options.noService || !await hasServiceManager()) {
            return await finder.startDetachedHost();
          }
          const mode = "agent";
          const enabled = await enableHostDaemon({
            mode,
            os: Deno.build.os,
            binaryPath: Deno.execPath(),
            shellPath: shellEnv.PATH,
            clubApiKeyFile: undefined,
            scheduler: await createHostServiceScheduler({ mode }),
          });
          for (const warning of enabled.warnings) {
            logger.warn("{warning}", { warning });
          }
          installedService = true;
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
    installedService: () => installedService,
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
      const token = await resolveServerTokenFromOptions(server, { server });
      await requestServerResponse<unknown>(
        { server, ...(token ? { token } : {}), remoteIndicator: false },
        { type: "server.version", payload: {} },
      );
    },
    sleep: (ms) => finder.sleep(ms, signal),
    now: () => Date.now(),
  };
}

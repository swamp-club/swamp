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

import { profileOptsOutOfTelemetry } from "../../infrastructure/profile/active_profile_state.ts";
import { join, resolve } from "@std/path";
import type { Logger } from "@logtape/logtape";
import { parse as parseYaml } from "@std/yaml";
import { LockTimeoutError } from "../../domain/datastore/distributed_lock.ts";
import { UserError } from "../../domain/errors.ts";
import {
  isSwampError,
  userErrorFromSwampError,
} from "../../libswamp/errors.ts";
import {
  attachedSettingsRefusals,
  type ServeOptionSpec,
} from "../../domain/serve/attached_settings.ts";
import {
  API_KEY_FILE_ENV,
  readCredentialFile,
} from "../../infrastructure/persistence/api_key_source.ts";
import {
  SERVE_VIA_HOST_VARIABLE_DEPRECATED,
  type ServeViaHostOptIn,
} from "../../domain/serve/serve_via_host_gate.ts";
import { probeHostProcess } from "../../infrastructure/persistence/host_record_file.ts";
import { hostStateLockHeld } from "../../infrastructure/persistence/host_state_lock.ts";
import {
  hostedWorkspaceFileOf,
  HostedWorkspaceFileRepository,
  hostedWorkspaceLock,
} from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import { writeHostStopRequest } from "../../infrastructure/persistence/host_stop_request_file.ts";
import {
  readHostedWorkspaceApproval,
  readHostedWorkspaceStatus,
} from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../../infrastructure/persistence/paths.ts";
import {
  takeWorkspaceOwnerLock,
  tryWorkspaceOwnerLock,
} from "../../infrastructure/persistence/workspace_owner_lock.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { result } from "../../libswamp/stream.ts";
import { createWorkspaceDeps } from "../../libswamp/workspace/deps.ts";
import { importableFolder } from "../../libswamp/workspace/workspace_store.ts";
import { workspaceImport } from "../../libswamp/workspace/import.ts";
import { renderAttachedStartEvent } from "../../presentation/output/serve_attach_output.ts";
import {
  attachedEnvOf,
  removeAttachedEnvFile,
  writeAttachedEnvFile,
} from "../../serve/host/attached_env_file.ts";
import {
  type AttachedStartDeps,
  runAttachedStart,
  VIA_HOST_COMMAND,
} from "../../serve/host/attached_start_runner.ts";
import {
  hostLayout,
  hostLogFile,
  workspaceLogFile,
} from "../../serve/host/host_layout.ts";
import {
  readLogTail,
  startDetachedHost,
} from "../../serve/host/detached_host_launcher.ts";
import { launchDetachedHost } from "../../serve/detached_host_process.ts";
import {
  detachedHostEnv,
  hostApiKeySource,
} from "../../serve/host/detached_host_env.ts";
import { isPidOneOnLinux } from "../../infrastructure/process/init_process.ts";
import { refuseRootKeyIn } from "../../serve/host/root_key_refusal.ts";
import { hostWorkspaceStore } from "../../serve/host/workspace_registration.ts";
import { executableReplacedOf } from "../../infrastructure/runtime/process_ancestry.ts";
import { isTelemetryDisabled } from "../telemetry_integration.ts";
import { readHostStatusRecord } from "../../serve/host/host_status.ts";
import {
  HOST_RESTART_STOP_TIMEOUT_MS,
  stopHostAndWait,
} from "../../serve/host/host_stop.ts";
import {
  recordedRootFolder,
  ROOT_WORKSPACE_NAME,
} from "../../serve/host/root_workspace.ts";
import { followWorkspaceLog } from "../../serve/host/workspace_log_follower.ts";
import { parseExplicitFlags } from "../../serve/serve_config.ts";
import { SERVE_ENV_MAP } from "../../serve/serve_env_map.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";

const SERVE_YAML = join(".swamp", "serve.yaml");
// a create holds the per-name lock through its whole set-up; an attach does not wait that long
const NAME_LOCK_WAIT_MS = 30_000;
const SECOND_SIGNAL_EXIT_CODE = 130;

interface CliffyOption {
  readonly name: string;
  readonly flags: readonly string[];
  readonly hidden?: boolean;
}

/** the serve command's own options, never the global ones a root adds */
export function serveOptionSpecs(
  options: readonly CliffyOption[],
): ServeOptionSpec[] {
  return options.map((option) => ({
    name: option.name,
    flags: option.flags,
    hidden: option.hidden === true,
  }));
}

/** the refusals of an attached start, each naming where the setting belongs */
export async function attachedStartRefusals(input: {
  readonly options: readonly ServeOptionSpec[];
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly repoDir: string;
  readonly hostYamlPath: string;
}): Promise<string[]> {
  const serveYamlPath = join(input.repoDir, SERVE_YAML);
  return attachedSettingsRefusals({
    options: input.options,
    explicitFlags: parseExplicitFlags(input.args),
    env: input.env,
    serveVariables: SERVE_ENV_MAP,
    sharedVariables: new Set([SERVE_ENV_MAP.caCert]),
    serveYaml: await readServeYaml(serveYamlPath),
    serveYamlPath,
    hostYamlPath: input.hostYamlPath,
    apiKeyFileVariable: API_KEY_FILE_ENV,
    datastoreVariable: "SWAMP_DATASTORE",
    repoMarkerPath: join(input.repoDir, ".swamp.yaml"),
    envNamesIgnoreCase: Deno.build.os === "windows",
  });
}

/** a file that is missing or does not parse is left to the workspace's own serve */
async function readServeYaml(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch {
    return null;
  }
  try {
    return parseYaml(text);
  } catch {
    return null;
  }
}

/** the host runs the repo's serve, and this process owns it */
export async function runServeAttach(
  options: GlobalOptions & { readonly repoDir?: string },
  serveOptions: readonly CliffyOption[],
  optIn: ServeViaHostOptIn,
): Promise<void> {
  const ctx = createContext(options, ["serve"]);
  if (optIn === "variable") {
    // an output line, since --json and --quiet both drop a logged warning
    renderAttachedStartEvent({
      kind: "deprecated-variable",
      message: SERVE_VIA_HOST_VARIABLE_DEPRECATED,
    }, ctx.outputMode);
  }
  const repoDir = resolve(resolveRepoDir(options.repoDir));
  const configDir = resolve(getSwampConfigDir());
  const swampHome = resolve(getSwampDataDir());
  const layout = hostLayout({ configDir, dataDir: swampHome });
  const shellEnv = Deno.env.toObject();
  const refusals = await attachedStartRefusals({
    options: serveOptionSpecs(serveOptions),
    args: Deno.args,
    env: shellEnv,
    repoDir,
    hostYamlPath: layout.configFile,
  });
  if (refusals.length > 0) {
    throw new UserError(
      `Under a serve host, swamp serve --via-host takes a repo's settings from files only:\n${
        refusals.map((refusal) => `  - ${refusal}`).join("\n")
      }`,
    );
  }

  const abort = new AbortController();
  const signals: Deno.Signal[] = Deno.build.os === "windows"
    ? ["SIGINT", "SIGBREAK"]
    : ["SIGINT", "SIGTERM"];
  const onSignal = () => {
    // the kernel releases the owner lock, and the host stops the workspace as for a killed terminal
    if (abort.signal.aborted) Deno.exit(SECOND_SIGNAL_EXIT_CODE);
    abort.abort();
  };
  for (const signal of signals) Deno.addSignalListener(signal, onSignal);
  try {
    const deps = createAttachDeps({
      stateDir: layout.stateDir,
      swampHome,
      configDir,
      shellEnv,
      cwd: Deno.cwd(),
      telemetryOff: isTelemetryDisabled(Deno.args) ||
        profileOptsOutOfTelemetry(),
      signal: abort.signal,
      logger: ctx.logger,
    });
    for await (const event of runAttachedStart(repoDir, deps)) {
      renderAttachedStartEvent(event, ctx.outputMode);
    }
  } finally {
    for (const signal of signals) Deno.removeSignalListener(signal, onSignal);
  }
}

/** whether another process holds the workspace's owner lock; an error reads as held */
async function ownerAlive(stateDir: string, name: string): Promise<boolean> {
  try {
    const lock = await tryWorkspaceOwnerLock(stateDir, name);
    if (lock === null) return true;
    lock.release();
    return false;
  } catch {
    return true;
  }
}

/** the real effects of an attached start, over the host's state folder */
export function createAttachDeps(options: {
  readonly stateDir: string;
  /** the resolved folders a detached host is pinned to */
  readonly swampHome: string;
  readonly configDir: string;
  readonly shellEnv: Readonly<Record<string, string>>;
  /** what a relative path in the shell's environment is taken from */
  readonly cwd: string;
  /** the command ran with --no-telemetry, which the host and the workspace keep */
  readonly telemetryOff?: boolean;
  readonly signal: AbortSignal;
  readonly logger: Logger;
}): AttachedStartDeps {
  const { stateDir, shellEnv, cwd, signal } = options;
  // taken now: once an update renames a new binary over this one, Deno.execPath() names the deleted file
  const execPath = Deno.execPath();
  const repository = new HostedWorkspaceFileRepository(stateDir);
  const readHostRecord = () => readHostStatusRecord(stateDir, probeHostProcess);
  const probeHostLock = () => hostStateLockHeld(stateDir);
  const sleep = (ms: number, abortSignal?: AbortSignal) =>
    new Promise<void>((done, fail) => {
      if (abortSignal?.aborted) return fail(abortSignal.reason);
      const timer = setTimeout(() => {
        abortSignal?.removeEventListener("abort", onAbort);
        done();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        fail(abortSignal!.reason);
      };
      abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  const now = () => new Date();
  const hostLogPath = hostLogFile(stateDir);
  const keySource = hostApiKeySource(shellEnv, { os: Deno.build.os, cwd });
  return {
    command: VIA_HOST_COMMAND,
    stateDir,
    version: VERSION,
    readHostRecord,
    probeHostLock,
    refuseHostRoot: () => {
      const dirs = {
        configDir: options.configDir,
        dataDir: options.swampHome,
      };
      return refuseRootKeyIn(hostLayout(dirs), hostWorkspaceStore(dirs));
    },
    pidOne: isPidOneOnLinux({ os: Deno.build.os, pid: Deno.pid }),
    bareApiKey: keySource.kind === "bare-key",
    checkHostKeyFile: () => {
      // read only to refuse what the host's account gate would; the value is dropped
      if (keySource.kind === "key-file") {
        readCredentialFile(keySource.path, API_KEY_FILE_ENV);
      }
    },
    executableReplaced: (pid) => executableReplacedOf(pid) === true,
    startDetachedHost: () =>
      startDetachedHost({
        version: VERSION,
        readHostRecord,
        probeHostLock,
        launch: () =>
          launchDetachedHost({
            execPath,
            env: detachedHostEnv(shellEnv, {
              os: Deno.build.os,
              cwd,
              swampHome: options.swampHome,
              configDir: options.configDir,
              telemetryOff: options.telemetryOff,
            }),
            cwd: options.swampHome,
          }),
        readLogTail: () => readLogTail(hostLogPath),
        sleep,
        now,
        signal,
      }),
    activeWorkspacesBesideRoot: async () => {
      const active: string[] = [];
      try {
        for await (const entry of Deno.readDir(stateDir)) {
          const file = hostedWorkspaceFileOf(entry.name);
          if (file?.kind !== "wanted" || file.name === ROOT_WORKSPACE_NAME) {
            continue;
          }
          const read = await repository.findByName(file.name);
          if (read.kind === "absent") continue;
          // a wanted file that cannot be read may be active
          if (read.kind === "found") {
            if (read.workspace.wanted !== "active") continue;
            // an attached workspace runs only while its owner lives, whose lock dies with it
            if (
              read.workspace.start === "attached" &&
              !await ownerAlive(stateDir, file.name)
            ) continue;
          }
          active.push(file.name);
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      return active;
    },
    stopHost: (reason, expectPid) =>
      stopHostAndWait(reason, HOST_RESTART_STOP_TIMEOUT_MS, {
        readRecord: readHostRecord,
        requestStop: (why) => writeHostStopRequest(stateDir, why),
        sleep: (ms) => sleep(ms, signal),
        now: () => Date.now(),
      }, expectPid),
    hostLogPath,
    readHostLogTail: () => readLogTail(hostLogPath),
    rootFolder: async () => {
      const folder = await recordedRootFolder(stateDir);
      if (folder === null) return null;
      try {
        return await Deno.realPath(folder);
      } catch {
        return folder;
      }
    },
    repoFolder: async (path) =>
      await Deno.realPath(
        await importableFolder(createWorkspaceDeps({ version: VERSION }), path),
      ),
    importRepo: async (path) => {
      try {
        const { data } = await result(
          workspaceImport(
            createLibSwampContext({ logger: options.logger }),
            createWorkspaceDeps({ version: VERSION }),
            { path },
          ),
        );
        return data;
      } catch (error) {
        throw isSwampError(error) ? userErrorFromSwampError(error) : error;
      }
    },
    takeOwnerLock: (name, abortSignal) =>
      takeWorkspaceOwnerLock(stateDir, name, { signal: abortSignal }),
    withNameLock: async (name, fn) => {
      const lock = hostedWorkspaceLock(stateDir, name, NAME_LOCK_WAIT_MS);
      try {
        await lock.acquire();
      } catch (error) {
        if (error instanceof LockTimeoutError) {
          throw new UserError(
            `Workspace ${name} is busy with another change. Run swamp serve --via-host again in a moment.`,
          );
        }
        throw error;
      }
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    },
    repository,
    readStatus: async (name) => {
      const read = await readHostedWorkspaceStatus(stateDir, name);
      return read.kind === "found"
        ? read.status
        : read.kind === "absent"
        ? null
        : undefined;
    },
    readApproval: (name, status) =>
      readHostedWorkspaceApproval(stateDir, name, status, now()),
    writeEnvFile: (name) =>
      writeAttachedEnvFile(
        stateDir,
        name,
        attachedEnvOf(shellEnv, cwd, { telemetryOff: options.telemetryOff }),
      ),
    removeEnvFile: (name) => removeAttachedEnvFile(stateDir, name),
    followLog: (name) =>
      followWorkspaceLog(workspaceLogFile(stateDir, name), { fromEnd: true }),
    sleep,
    now,
    warn: (message, error) =>
      options.logger.warn("{message}: {error}", { message, error }),
    signal,
  };
}

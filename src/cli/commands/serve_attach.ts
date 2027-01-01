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
import { API_KEY_FILE_ENV } from "../../infrastructure/persistence/api_key_source.ts";
import {
  SERVE_VIA_HOST_VARIABLE_DEPRECATED,
  type ServeViaHostOptIn,
} from "../../domain/serve/serve_via_host_gate.ts";
import {
  HostedWorkspaceFileRepository,
  hostedWorkspaceLock,
} from "../../infrastructure/persistence/hosted_workspace_file_repository.ts";
import {
  readHostedWorkspaceApproval,
  readHostedWorkspaceStatus,
} from "../../infrastructure/persistence/hosted_workspace_status_file.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../../infrastructure/persistence/paths.ts";
import { takeWorkspaceOwnerLock } from "../../infrastructure/persistence/workspace_owner_lock.ts";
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
import { hostLayout, workspaceLogFile } from "../../serve/host/host_layout.ts";
import { isTelemetryDisabled } from "../telemetry_integration.ts";
import { recordedRootFolder } from "../../serve/host/root_workspace.ts";
import { followWorkspaceLog } from "../../serve/host/workspace_log_follower.ts";
import { parseExplicitFlags } from "../../serve/serve_config.ts";
import { SERVE_ENV_MAP } from "../../serve/serve_env_map.ts";
import { createHostFinderDeps } from "../host_finder_deps.ts";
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
  const finder = createHostFinderDeps({
    ...options,
    command: VIA_HOST_COMMAND,
  });
  const { sleep, now } = finder;
  const repository = new HostedWorkspaceFileRepository(stateDir);
  return {
    ...finder,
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

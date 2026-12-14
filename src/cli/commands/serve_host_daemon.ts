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

import { Command } from "@cliffy/command";
import { DELIMITER, isAbsolute, join, resolve } from "@std/path";
import { createContext, type GlobalOptions } from "../context.ts";
import { groupCommandAction } from "../group_action.ts";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import {
  errorPaths,
  markErrorPaths,
  UserError,
  userErrorCode,
} from "../../domain/errors.ts";
import {
  isServeViaHostEnabled,
  SERVE_VIA_HOST_GATE_VARIABLE,
} from "../../domain/serve/serve_via_host_gate.ts";
import type { HostServiceConfig } from "../../domain/serve/service_config.ts";
import type { ServiceScheduler } from "../../domain/serve/service_scheduler.ts";
import { LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS } from "../../infrastructure/daemon/launchd_job.ts";
import {
  createHostServiceScheduler,
  otherKindAfterDisable,
  resolveServiceMode,
} from "../../infrastructure/daemon/service_scheduler_factory.ts";
import {
  API_KEY_FILE_ENV,
  CLUB_API_KEY_FILE_FLAG,
  readCredentialFile,
} from "../../infrastructure/persistence/api_key_source.ts";
import { acquireHostStateLock } from "../../infrastructure/persistence/host_state_lock.ts";
import {
  type Lstat,
  RootOnlyPaths,
  type SharedPath,
} from "../../infrastructure/persistence/root_only_path.ts";
import type { LaunchdMode } from "../../infrastructure/update/launchd_scheduler.ts";
import { readHostedRegistry } from "../../libswamp/workspace/hosted_roster.ts";
import {
  type HostDaemonEnabledData,
  renderDaemonDisabled,
  renderDaemonStatus,
  renderHostDaemonEnabled,
  toServiceMode,
} from "../../presentation/output/serve_daemon_output.ts";
import { HostConfig } from "../../serve/host/host_config.ts";
import { locateHostYaml } from "../../serve/host/host_layout.ts";
import {
  planRootWorkspace,
  ROOT_WORKSPACE_NAME,
  rootWorkspaceLocation,
  SERVE_CONFIG_PATH,
} from "../../serve/host/root_workspace.ts";
import {
  checkHostConfig,
  requireRootPlacement,
  rootNoAuthRefusal,
} from "../../serve/host/serve_host.ts";
import { DEFAULT_STOP_GRACE_MS } from "../../serve/host/supervisor.ts";
import { HOST_STARTED_BY_VARIABLE } from "../../domain/serve/host_record.ts";
import {
  defaultAdminOnlyPathDeps,
  WindowsAdminOnlyPaths,
} from "../../infrastructure/daemon/windows_admin_only_paths.ts";
import {
  isReparsePoint,
  readLinkOwnerAndDaclSddl,
  readOwnerAndDaclSddl,
} from "../../infrastructure/daemon/windows_security.ts";
import { currentUserSid } from "../../infrastructure/daemon/schtasks.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
} from "../../serve/host/workspace_registration.ts";
import { loadServeConfig } from "../../serve/serve_config.ts";
import { CLUB_API_KEY_FILE_DESCRIPTION } from "./serve_options.ts";
import { buildServeDaemonEnv } from "./serve_startup_settings.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

const DAEMON_COMMAND = "swamp serve host daemon";
const DAEMON_LABEL = "Host daemon";

// the children's grace, then the host's own shutdown
const SYSTEMD_STOP_TIMEOUT_SECONDS = DEFAULT_STOP_GRACE_MS / 1000 + 60;

// Windows has no service manager cap, so like systemd it gets the full grace
export function hostStopTimeoutSeconds(os: typeof Deno.build.os): number {
  return os === "darwin"
    ? LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS
    : SYSTEMD_STOP_TIMEOUT_SECONDS;
}

// a newline would end the unit's Environment= line
function hasControlCharacter(text: string): boolean {
  return escapeControlCharacters(text) !== text;
}

export function servicePath(shellPath: string | undefined): string | null {
  const entries = (shellPath ?? "").split(DELIMITER).filter((entry) =>
    isAbsolute(entry) && !hasControlCharacter(entry)
  );
  return entries.length === 0 ? null : entries.join(DELIMITER);
}

type SharedPathFinder = Pick<RootOnlyPaths, "findShared" | "findSharedInside">;

// what another user can change or replace, a root service would run as root
function requireRootOnly(
  windows: boolean,
  what: string,
  shared: SharedPath | null,
  fix = "",
): void {
  if (shared === null) return;
  const message = windows
    ? `A system-wide host runs as LocalSystem, but ${what} is not administrators' alone: ${shared.path} ${shared.reason}. The host would run as SYSTEM whatever another user can change there.${fix}\n\n` +
      `  Option 1: Use --user to install a per-user sign-in task instead\n` +
      `  Option 2: Keep the binary, every folder the host uses, and the folders above them, changeable only by SYSTEM, Administrators and you`
    : `A system-wide host runs as root, but ${what} is not root's alone: ${shared.path} ${shared.reason}. The host would run as root whatever another user can change there, or leave files there that user cannot change.${fix}\n\n` +
      `  Option 1: Use --user to install a per-user service instead (on Linux, loginctl enable-linger starts it at boot)\n` +
      `  Option 2: Run with sudo -H, and keep the binary, every folder the host uses, and the folders above them, owned and writable by root alone`;
  throw markErrorPaths(new UserError(message), [shared.path]);
}

async function requireRootOnlyWorkspaces(
  rootFolder: string,
  config: HostConfig,
  dirs: { readonly dataDir: string; readonly configDir: string },
  paths: SharedPathFinder,
  windows: boolean,
): Promise<void> {
  requireRootOnly(
    windows,
    `the state dir ${config.stateDir}`,
    await paths.findSharedInside(config.stateDir),
  );
  const parent = await hostConfiguredParent(dirs.configDir)();
  if (parent !== undefined) {
    requireRootOnly(
      windows,
      `workspaces.dir ${parent}`,
      await paths.findShared(parent),
    );
  }
  requireRootOnly(
    windows,
    `the host's root ${rootFolder}`,
    await paths.findSharedInside(rootFolder),
  );

  const read = await readHostedRegistry(hostWorkspaceStore(dirs));
  if (read.kind === "unreadable") {
    throw new UserError(
      `The workspace registry cannot be read, so a system-wide host, which runs as root, cannot tell whose workspaces it would serve: ${read.reason}`,
    );
  }
  for (const entry of read.registry?.list() ?? []) {
    requireRootOnly(
      windows,
      `the registered workspace ${entry.name} at ${entry.path}`,
      await paths.findSharedInside(entry.path),
      ` To keep it out of this host, run swamp workspace remove ${entry.name}.`,
    );
  }
}

export interface EnableHostDaemonInput {
  readonly mode: LaunchdMode;
  readonly os: typeof Deno.build.os;
  readonly binaryPath: string;
  readonly shellPath: string | undefined;
  readonly clubApiKeyFile: string | undefined;
  readonly scheduler:
    & Pick<ServiceScheduler<HostServiceConfig>, "enable" | "disable">
    & { assertCanEnable?(): Promise<void> };
  readonly lstat?: Lstat;
  readonly adminOnlyPaths?: SharedPathFinder;
  /** the gate is on: host-root is the only root, and the service runs gated too */
  readonly hostRootOnly?: boolean;
}

// a host run by hand would make the service exit on every start
async function requireNoOtherHost(stateDir: string): Promise<void> {
  (await acquireHostStateLock(stateDir)).release();
}

// the lock an installed host holds is no refusal yet
async function requireLockableStateDir(stateDir: string): Promise<void> {
  try {
    await requireNoOtherHost(stateDir);
  } catch (error) {
    if (userErrorCode(error) !== "host_state_locked") throw error;
  }
}

/** the earlier service is gone once this runs, so a failure says what is left */
async function sayingWhatIsLeft(
  left: string,
  step: () => Promise<void>,
): Promise<void> {
  try {
    await step();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = new UserError(
      `${message}\n\n${left}`,
      userErrorCode(error),
    );
    failure.cause = error;
    throw markErrorPaths(failure, errorPaths(error));
  }
}

/** every check but the state lock runs before the installed service is touched */
export async function enableHostDaemon(
  input: EnableHostDaemonInput,
): Promise<HostDaemonEnabledData> {
  // before the earlier service is stopped or host.yaml is made
  await input.scheduler.assertCanEnable?.();
  const env = buildServeDaemonEnv();
  const dataDir = env.SWAMP_HOME;
  const configDir = env.SWAMP_CONFIG_DIR;
  const system = input.mode === "daemon";
  const apiKeyFile = input.clubApiKeyFile === undefined
    ? null
    : resolve(input.clubApiKeyFile);
  // the flag is read here too: the command line's own pre-read may not see it
  if (apiKeyFile !== null) {
    readCredentialFile(apiKeyFile, CLUB_API_KEY_FILE_FLAG);
  }
  const windows = input.os === "windows";
  const rootOnly = !system
    ? null
    : windows
    ? input.adminOnlyPaths ?? new WindowsAdminOnlyPaths(
      defaultAdminOnlyPathDeps(
        {
          readSddl: readOwnerAndDaclSddl,
          readLinkSddl: readLinkOwnerAndDaclSddl,
          isReparsePoint,
        },
        await currentUserSid(),
      ),
    )
    : new RootOnlyPaths(input.lstat);
  // before host.yaml may be created in one of them
  if (rootOnly !== null) {
    requireRootOnly(
      windows,
      `the swamp binary ${input.binaryPath}`,
      await rootOnly.findShared(input.binaryPath),
    );
    requireRootOnly(
      windows,
      `the data dir ${dataDir}`,
      await rootOnly.findSharedInside(dataDir),
    );
    requireRootOnly(
      windows,
      `the config dir ${configDir}`,
      await rootOnly.findSharedInside(configDir),
    );
  }

  const { layout, text, created } = await locateHostYaml({
    configDir,
    dataDir,
  });
  const hostRootOnly = input.hostRootOnly ?? false;
  const config = HostConfig.parse(text, layout, { hostRootOnly });
  await checkHostConfig(config, hostWorkspaceStore({ dataDir, configDir }));
  const root = await hostRoot(config, dataDir, configDir);
  if (rootOnly !== null) {
    await requireRootOnlyWorkspaces(
      root.folder,
      config,
      { dataDir, configDir },
      rootOnly,
      windows,
    );
  }

  const warnings: string[] = [];
  const authMode = loadServeConfig(undefined, root.folder)?.auth?.mode ??
    "none";
  if (authMode === "none") {
    const refusal = rootNoAuthRefusal(
      config,
      root.workspace ? { ...root, name: ROOT_WORKSPACE_NAME } : null,
    );
    if (refusal !== null) {
      throw markErrorPaths(
        new UserError(`The host would refuse its root: ${refusal}.`),
        [root.folder],
      );
    }
    warnings.push(
      `The host's root ${root.folder} is in auth mode none, so while the service runs anyone on this machine can create, resume and delete workspaces through it and run code as ${
        !system ? "this user" : windows ? "SYSTEM" : "root"
      }. Set auth.mode (token or oauth) in ${
        join(root.folder, SERVE_CONFIG_PATH)
      }${
        root.exists
          ? ""
          : " once the host's first start has made that workspace"
      }.`,
    );
  }
  if (system && windows) {
    warnings.push(
      `The service runs as SYSTEM what your own account can change in ${dataDir}, ${configDir} and the workspaces, so any program you run, elevated or not, can act as SYSTEM through them.`,
    );
  }
  if (input.os === "darwin") {
    warnings.push(
      `launchd kills the host ${LAUNCHD_MAX_EXIT_TIMEOUT_SECONDS} s after asking it to stop, so a workspace whose runs take longer to drain is cut short.`,
    );
  }

  const path = system ? null : servicePath(input.shellPath);
  const serviceEnv: Record<string, string> = { ...env };
  if (path !== null) serviceEnv.PATH = path;
  if (apiKeyFile !== null) serviceEnv[API_KEY_FILE_ENV] = apiKeyFile;
  // the installed host must refuse what enable refused
  if (hostRootOnly) {
    serviceEnv[SERVE_VIA_HOST_GATE_VARIABLE] = "1";
    serviceEnv[HOST_STARTED_BY_VARIABLE] = "daemon";
  }

  await requireLockableStateDir(config.stateDir);
  await input.scheduler.disable();
  await sayingWhatIsLeft(
    "No host service is installed now: any earlier one was stopped and removed. Fix this and run enable again.",
    () => requireNoOtherHost(config.stateDir),
  );
  await sayingWhatIsLeft(
    `Any earlier host service was stopped, and the new one may be missing or not running: see ${DAEMON_COMMAND} status${
      system ? "" : " --user"
    }. Fix this and run enable again.`,
    () =>
      input.scheduler.enable({
        binaryPath: input.binaryPath,
        configDir,
        env: serviceEnv,
        stopTimeoutSeconds: hostStopTimeoutSeconds(input.os),
      }),
  );

  return {
    serviceMode: toServiceMode(input.mode),
    user: !system ? null : windows ? "LocalSystem" : "root",
    configFile: layout.configFile,
    configCreated: created,
    configDir,
    dataDir,
    path,
    apiKeyFile,
    warnings,
  };
}

/** the folder the host would serve as its root; a missing root workspace is not created */
async function hostRoot(
  config: HostConfig,
  dataDir: string,
  configDir: string,
): Promise<{ folder: string; workspace: boolean; exists: boolean }> {
  if (config.root !== null && !config.hostRootOnly) {
    return { folder: config.root, workspace: false, exists: true };
  }
  const plan = await planRootWorkspace({
    stateDir: config.stateDir,
    configSource: config.source,
    hostRootOnly: config.hostRootOnly,
    store: hostWorkspaceStore({ dataDir, configDir }),
    location: rootWorkspaceLocation({
      dataDir,
      configuredParent: hostConfiguredParent(configDir),
    }),
  });
  const folder = plan.kind === "registered" ? plan.folder : plan.location;
  requireRootPlacement(config, { name: ROOT_WORKSPACE_NAME, folder });
  return { folder, workspace: true, exists: plan.kind === "registered" };
}

const hostDaemonEnableCommand = new Command()
  .name("enable")
  .description(
    "Enable swamp serve host as a system daemon (launchd, systemd, or a Windows service or sign-in task), beside any swamp serve daemon. " +
      "It is started from host.yaml in the config dir, which is created with the defaults when there is none; a host that could not start from it is refused. " +
      "A --user service keeps this shell's PATH; a system-wide one keeps the system's and serves root's own workspaces (on Windows, the enabling administrator's, run as LocalSystem). Besides SWAMP_HOME and SWAMP_CONFIG_DIR, nothing else in this shell's environment is carried to the service.",
  )
  .option(
    "--user",
    "Install as a per-user service (systemd --user / launchd agent / Windows sign-in task)",
  )
  .option(
    `${CLUB_API_KEY_FILE_FLAG} <path:string>`,
    `${CLUB_API_KEY_FILE_DESCRIPTION}. The service gets its path as ${API_KEY_FILE_ENV}`,
  )
  .example("Enable the host for this user", `${DAEMON_COMMAND} enable --user`)
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "serve",
      "host",
      "daemon",
      "enable",
    ]);
    const mode = await resolveServiceMode({
      user: options.user as boolean | undefined,
    });
    const scheduler = await createHostServiceScheduler({ mode });
    const enabled = await enableHostDaemon({
      mode,
      os: Deno.build.os,
      binaryPath: Deno.execPath(),
      shellPath: Deno.env.get("PATH"),
      clubApiKeyFile: options.clubApiKeyFile as string | undefined,
      scheduler,
      hostRootOnly: isServeViaHostEnabled((name) => Deno.env.get(name)),
    });
    renderHostDaemonEnabled(enabled, ctx.outputMode);
  });

const hostDaemonDisableCommand = new Command()
  .name("disable")
  .description("Disable and remove the swamp serve host daemon")
  .option(
    "--user",
    "Target the per-user service (systemd --user / launchd agent / Windows sign-in task)",
  )
  .example("Disable the host daemon", `${DAEMON_COMMAND} disable --user`)
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "serve",
      "host",
      "daemon",
      "disable",
    ]);
    const mode = await resolveServiceMode({
      user: options.user as boolean | undefined,
    });
    const scheduler = await createHostServiceScheduler({ mode });
    await scheduler.disable();
    renderDaemonDisabled(
      ctx.outputMode,
      toServiceMode(mode),
      DAEMON_LABEL,
      await otherKindAfterDisable(scheduler, DAEMON_COMMAND),
    );
  });

const hostDaemonStatusCommand = new Command()
  .name("status")
  .description("Show the status of the swamp serve host daemon")
  .option(
    "--user",
    "Target the per-user service (systemd --user / launchd agent / Windows sign-in task)",
  )
  .example("Check the host daemon's status", `${DAEMON_COMMAND} status --user`)
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, [
      "serve",
      "host",
      "daemon",
      "status",
    ]);
    const mode = await resolveServiceMode({
      user: options.user as boolean | undefined,
    });
    const scheduler = await createHostServiceScheduler({ mode });
    renderDaemonStatus(
      await scheduler.status(),
      ctx.outputMode,
      toServiceMode(mode),
      mode === "agent"
        ? `${DAEMON_COMMAND} enable --user`
        : `${DAEMON_COMMAND} enable`,
    );
  });

export const hostDaemonCommand = new Command()
  .name("daemon")
  .description("Manage swamp serve host as a system daemon (EXPERIMENTAL)")
  .action(groupCommandAction)
  .command("enable", hostDaemonEnableCommand)
  .command("disable", hostDaemonDisableCommand)
  .command("status", hostDaemonStatusCommand);

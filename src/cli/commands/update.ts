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
import { createContext, type GlobalOptions, isStdinTty } from "../context.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { Platform } from "../../domain/update/platform.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createUpdateCheckDeps,
  updateCheck,
  type UpdateCheckDeps,
} from "../../libswamp/update/check.ts";
import type { UpdateResult } from "../../domain/update/update_service.ts";
import { registerShutdownHandler } from "../../infrastructure/process/shutdown_handlers.ts";
import {
  createUpdateCheckRenderer,
  renderUpdateCancelled,
} from "../../presentation/renderers/update_check.ts";
import { Spinner } from "../../presentation/spinner.ts";
import { UpdatePreferencesFileRepository } from "../../infrastructure/update/update_preferences_file_repository.ts";
import { AutoupdateLogFileRepository } from "../../infrastructure/update/autoupdate_log_file_repository.ts";
import {
  autoupdateLogPath,
  type LaunchdMode,
} from "../../infrastructure/update/launchd_scheduler.ts";
import { cronLogPath } from "../../infrastructure/update/cron_scheduler.ts";
import {
  type DaemonRestartOutcome,
  type DaemonRestartTarget,
  restartDaemonsAfterUpdate,
} from "../../infrastructure/update/daemon_restart.ts";
import { createWorkerDaemonScheduler } from "../../infrastructure/daemon/worker_daemon_scheduler_factory.ts";
import { isElevated } from "../../infrastructure/daemon/windows_security.ts";
import {
  createHostServiceScheduler,
  createServiceScheduler,
} from "../../infrastructure/daemon/service_scheduler_factory.ts";
import {
  createScheduler,
  isRunningAsRoot,
  resolveLaunchdMode,
} from "../../infrastructure/update/scheduler_factory.ts";
import {
  isValidCadence,
  type UpdateCadence,
} from "../../domain/update/update_preferences.ts";
import {
  AUTOUPDATE_LOG_RETENTION_DAYS,
  type AutoupdateLogEntry,
} from "../../domain/update/autoupdate_log.ts";
import {
  type getSwampLogger,
  writeOutput,
} from "../../infrastructure/logging/logger.ts";
import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { SkillAssets } from "../../infrastructure/assets/skill_assets.ts";
import {
  GLOBAL_SKILL_DIRS,
  resolveUniqueGlobalSkillsDirs,
} from "../../domain/repo/skill_dirs.ts";
import { removeSupersededSkills } from "../../domain/repo/superseded_skills.ts";
import { BuiltInToolSkillDirsRepository } from "../../infrastructure/persistence/builtin_tool_skill_dirs_repository.ts";
import { CustomToolSkillDirsRepository } from "../../infrastructure/persistence/custom_tool_skill_dirs_repository.ts";
import { resolve, SEPARATOR } from "@std/path";
import { homeDirectory } from "../../infrastructure/persistence/paths.ts";
import {
  createAutoupdateRefreshDeps,
  refreshAutoupdateSchedulerIfOwed,
} from "../autoupdate_refresh.ts";
import { schedulerRepairCommand } from "../../presentation/renderers/doctor_install.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

const BACKGROUND_TIMEOUT_MS = 5 * 60 * 1000;

async function dirExists(path: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(path);
    return stat.isDirectory;
  } catch {
    return false;
  }
}

/**
 * the directories belong to the AI agents, so they stay under the user's home
 * even when SWAMP_HOME moves swamp's own files
 */
export function globalSkillSyncLine(dir: string): string {
  return `Synced global skills to the agent skill directory ${dir}`;
}

export function globalSkillSyncNote(
  syncedCount: number,
  swampHomeSet: boolean,
): string | null {
  if (!swampHomeSet || syncedCount === 0) return null;
  return "Agent skill directories stay in your home directory, where your agents read them; SWAMP_HOME moves only swamp's own files.";
}

function writeGlobalSkillSyncNote(
  syncedCount: number,
  outputMode: "log" | "json",
): void {
  if (outputMode !== "log") return;
  // Same test as getSwampDataDir: an empty SWAMP_HOME is unset.
  const note = globalSkillSyncNote(
    syncedCount,
    Boolean(Deno.env.get("SWAMP_HOME")),
  );
  if (note) writeOutput(note);
}

async function syncGlobalSkills(
  logger: ReturnType<typeof getSwampLogger>,
  outputMode: "log" | "json" = "log",
): Promise<void> {
  if (isRunningAsRoot()) {
    logger
      .warn`Skipping global skill sync: running as root. Run ${"swamp update"} without sudo or ${"swamp repo upgrade"} in a repository to sync skills.`;
    return;
  }

  let home: string | null = null;
  try {
    home = homeDirectory();
  } catch {
    logger.warn`Skipping global skill sync: home directory not available`;
    return;
  }

  const builtInDirs = await resolveBuiltInDirs(logger);

  let customToolRepo: CustomToolSkillDirsRepository | null = null;
  let customDirs: string[] = [];
  try {
    customToolRepo = new CustomToolSkillDirsRepository();
    customDirs = await customToolRepo.read();
  } catch {
    // Config dir not available (e.g. HOME not set on Windows) — skip custom dirs
  }

  const skillAssets = new SkillAssets();
  let syncedCount = 0;

  for (const dir of builtInDirs) {
    const resolved = resolve(dir);
    if (!resolved.startsWith(home + SEPARATOR) && resolved !== home) {
      logger.debug`Skipping built-in tool skill dir outside home: ${dir}`;
      continue;
    }
    if (!await dirExists(resolved)) {
      logger
        .debug`Skipping global skill sync for ${resolved}: directory does not exist`;
      continue;
    }
    await skillAssets.copySkillsTo(resolved);
    await removeSupersededSkills(resolved);
    syncedCount++;
    if (outputMode === "log") {
      writeOutput(globalSkillSyncLine(resolved));
    }
  }

  if (customDirs.length === 0) {
    writeGlobalSkillSyncNote(syncedCount, outputMode);
    return;
  }

  const survivingCustomDirs: string[] = [];
  for (const dir of customDirs) {
    const resolved = resolve(dir);
    if (
      !resolved.startsWith(home + SEPARATOR) && resolved !== home
    ) {
      logger.debug`Skipping custom tool skill dir outside home: ${dir}`;
      continue;
    }
    if (!await dirExists(resolved)) {
      logger.debug`Removing stale custom tool skill dir from registry: ${dir}`;
      continue;
    }
    await skillAssets.copySkillsTo(resolved);
    await removeSupersededSkills(resolved);
    syncedCount++;
    if (outputMode === "log") {
      writeOutput(globalSkillSyncLine(resolved));
    }
    survivingCustomDirs.push(dir);
  }
  writeGlobalSkillSyncNote(syncedCount, outputMode);

  if (survivingCustomDirs.length !== customDirs.length && customToolRepo) {
    try {
      await customToolRepo.write(survivingCustomDirs);
    } catch {
      logger.warn`Failed to update custom tool skill dirs registry`;
    }
  }
}

async function resolveBuiltInDirs(
  logger: ReturnType<typeof getSwampLogger>,
): Promise<string[]> {
  let builtInRepo: BuiltInToolSkillDirsRepository | null = null;
  try {
    builtInRepo = new BuiltInToolSkillDirsRepository();
  } catch {
    // Config dir not available — fall through to heuristic
  }

  if (builtInRepo && await builtInRepo.exists()) {
    return await builtInRepo.read();
  }

  // No registry file yet — no repo has been initialized with this version.
  // Fall back to the pre-registry heuristic (all built-in dirs that exist)
  // so existing users aren't broken before they run repo upgrade.
  logger
    .debug`Built-in tool skill dirs registry not found, using directory-existence heuristic`;
  const allTools = Object.keys(GLOBAL_SKILL_DIRS);
  try {
    return resolveUniqueGlobalSkillsDirs(allTools);
  } catch {
    return [];
  }
}

function privilegedSchedulerDescription(): string {
  switch (Deno.build.os) {
    case "darwin":
      return "system LaunchDaemon";
    case "linux":
      return "system-level scheduler";
    default:
      return "system-level scheduler";
  }
}

function userSchedulerDescription(): string {
  switch (Deno.build.os) {
    case "darwin":
      return "LaunchAgent";
    case "linux":
      return "user-level scheduler";
    default:
      return "user-level scheduler";
  }
}

function schedulerTypeDisplayLabel(mode: LaunchdMode): string | undefined {
  if (mode === "agent") {
    switch (Deno.build.os) {
      case "darwin":
        return "LaunchAgent (user)";
      case "linux":
        return "user timer";
      default:
        return undefined;
    }
  }
  switch (Deno.build.os) {
    case "darwin":
      return "LaunchDaemon (system)";
    case "linux":
      return "system timer";
    default:
      return undefined;
  }
}

function schedulerTypeId(mode: LaunchdMode): string | undefined {
  if (Deno.build.os === "darwin") return mode;
  if (Deno.build.os === "linux") return mode;
  return undefined;
}

function resolvePrivilegedLogPath(mode: LaunchdMode): string | undefined {
  if (mode !== "daemon") return undefined;

  switch (Deno.build.os) {
    case "darwin":
      return autoupdateLogPath("daemon");
    case "linux":
      return cronLogPath("daemon");
    default:
      return undefined;
  }
}

function backgroundLogFilePath(): string | undefined {
  try {
    if (Deno.uid() !== 0) return undefined;
  } catch {
    return undefined;
  }

  if (Deno.build.os === "darwin") {
    return autoupdateLogPath("daemon");
  }

  if (Deno.build.os === "linux") {
    return cronLogPath("daemon");
  }

  return undefined;
}

/**
 * Runs an update that must finish within `timeoutMs`. On timeout the
 * download is aborted, so its temp directory is removed rather than left
 * to a download still running unawaited.
 */
export async function updateWithin(
  update: UpdateCheckDeps["update"],
  platform: Platform,
  timeoutMs: number,
): Promise<UpdateResult> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await update(platform, { signal: timeout });
  } catch (error) {
    if (timeout.aborted) throw new Error("Background update timed out");
    throw error;
  }
}

/**
 * The daemons live in the autoupdate scheduler's own scope; one enabled in
 * the other scope (serve --user beside a root-owned binary) is not reached.
 */
export function daemonRestartTargets(
  mode: LaunchdMode,
  factories: {
    worker: (
      mode: LaunchdMode,
    ) => Promise<{ restart(): Promise<DaemonRestartOutcome> }>;
    serve: (
      mode: LaunchdMode,
    ) => Promise<{ restart(): Promise<DaemonRestartOutcome> }>;
    host: (
      mode: LaunchdMode,
    ) => Promise<{ restart(): Promise<DaemonRestartOutcome> }>;
  } = {
    worker: (mode) => createWorkerDaemonScheduler({ mode }),
    serve: (mode) => createServiceScheduler({ mode }),
    host: (mode) => createHostServiceScheduler({ mode }),
  },
  os: typeof Deno.build.os = Deno.build.os,
  elevated: () => boolean = isElevated,
): DaemonRestartTarget[] {
  const targets: DaemonRestartTarget[] = [
    { name: "worker", scheduler: () => orNotInstalled(factories.worker(mode)) },
    { name: "serve", scheduler: () => orNotInstalled(factories.serve(mode)) },
    {
      name: "serve host",
      scheduler: () => orNotInstalled(factories.host(mode)),
    },
  ];
  if (os !== "windows" || mode === "daemon") return targets;
  // either kind may be installed on Windows; a non-elevated update cannot
  // control a service, and cannot have replaced an admin-owned binary either
  const service = (
    create: () => Promise<{ restart(): Promise<DaemonRestartOutcome> }>,
  ) =>
  () => elevated() ? orNotInstalled(create()) : Promise.resolve(NOT_INSTALLED);
  return [
    ...targets,
    {
      name: "worker service",
      scheduler: service(() => factories.worker("daemon")),
    },
    {
      name: "serve service",
      scheduler: service(() => factories.serve("daemon")),
    },
    {
      name: "serve host service",
      scheduler: service(() => factories.host("daemon")),
    },
  ];
}

const NOT_INSTALLED = {
  restart: () => Promise.resolve("not_installed" as const),
};

/** The factories refuse a platform with no daemon support with a UserError. */
async function orNotInstalled<T>(
  scheduler: Promise<T>,
): Promise<T | typeof NOT_INSTALLED> {
  try {
    return await scheduler;
  } catch (error) {
    if (error instanceof UserError) return NOT_INSTALLED;
    throw error;
  }
}

/** fires on a live record that says startedBy detached, not on the gate, which a background update runs without */
export function detachedHostRestartTarget(
  execPath: string,
  version: string,
  load: () => Promise<
    {
      realDetachedHostRestart: (
        execPath: string,
        version: string,
      ) => () => Promise<DaemonRestartOutcome>;
    }
  > = () => import("../../serve/host/detached_host_restart.ts"),
): DaemonRestartTarget {
  return {
    name: "serve host (background)",
    scheduler: async () => ({
      restart: (await load()).realDetachedHostRestart(execPath, version),
    }),
  };
}

async function daemonRestartScope(): Promise<
  { mode: LaunchdMode; execPath: string } | { error: string } | null
> {
  try {
    const prefs = await new UpdatePreferencesFileRepository().read();
    if (!prefs.restartDaemons) return null;
    return { mode: await resolveLaunchdMode(), execPath: Deno.execPath() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function runBackgroundUpdate(
  ctx: { logger: ReturnType<typeof getSwampLogger> },
): Promise<void> {
  const platform = Platform.detect();
  const logRepo = new AutoupdateLogFileRepository(backgroundLogFilePath());
  const deps = createUpdateCheckDeps(VERSION, Deno.execPath());

  const entry: AutoupdateLogEntry = {
    timestamp: new Date().toISOString(),
    versionBefore: VERSION,
    versionAfter: null,
    outcome: "up_to_date",
  };

  // Before the swap: afterwards Deno.execPath() names the replaced file, and
  // resolveLaunchdMode would fall back to the per-user scope.
  const restartScope = await daemonRestartScope();

  try {
    const result = await updateWithin(
      deps.update,
      platform,
      BACKGROUND_TIMEOUT_MS,
    );

    if (result.status === "updated") {
      entry.versionAfter = result.newVersion;
      entry.outcome = "updated";
    }
  } catch (error) {
    entry.outcome = "error";
    entry.error = error instanceof Error ? error.message : String(error);
  }

  if (entry.outcome === "updated") {
    try {
      await syncGlobalSkills(ctx.logger);
      ctx.logger.debug`Background skill sync completed`;
    } catch (err) {
      ctx.logger
        .warn`Background skill sync failed: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }

    if (restartScope && "error" in restartScope) {
      entry.daemonRestartError = restartScope.error;
    } else if (restartScope) {
      const result = await restartDaemonsAfterUpdate([
        ...daemonRestartTargets(restartScope.mode),
        detachedHostRestartTarget(
          restartScope.execPath,
          entry.versionAfter ?? "",
        ),
      ]);
      entry.daemonsRestarted = result.restarted;
      if (result.error) entry.daemonRestartError = result.error;
    }
  }

  await logRepo.append(entry);
  await logRepo.prune(AUTOUPDATE_LOG_RETENTION_DAYS);

  ctx.logger.debug`Background update completed: ${entry.outcome}`;

  if (
    entry.outcome === "error" && entry.error &&
    entry.error.toLowerCase().includes("permission denied")
  ) {
    Deno.exit(1);
  }
}

function promptCadence(defaultCadence: UpdateCadence): UpdateCadence {
  while (true) {
    const input = prompt(
      "How often should swamp check for updates? (hourly/daily/weekly)",
      defaultCadence,
    );
    if (input === null) {
      throw new UserError(
        "No input received. Use `swamp config set update.cadence <hourly|daily|weekly>` instead.",
      );
    }
    if (isValidCadence(input)) {
      return input;
    }
    console.error(
      `Invalid cadence: ${input}. Must be "hourly", "daily", or "weekly".`,
    );
  }
}

/** --cadence is accepted only by interactive setup, where it replaces the prompt. */
export function setupAutoCadence(
  setupAuto: string | boolean | undefined,
  cadence: string | undefined,
): UpdateCadence | undefined {
  if (cadence === undefined) return undefined;
  if (setupAuto !== true) {
    throw new UserError(
      "--cadence is only used with `swamp update --setup-auto` (with no action).",
    );
  }
  if (!isValidCadence(cadence)) {
    throw new UserError(
      `Invalid cadence: ${cadence}. Must be "hourly", "daily", or "weekly".`,
    );
  }
  return cadence;
}

async function runSetupAuto(
  ctx: { logger: ReturnType<typeof getSwampLogger>; outputMode: string },
  givenCadence: UpdateCadence | undefined,
): Promise<void> {
  if (givenCadence === undefined && !isStdinTty()) {
    throw new UserError(
      "Cannot set up autoupdate in a non-interactive environment. Pass --cadence <hourly|daily|weekly> to set it up without a prompt.",
    );
  }

  const binaryPath = Deno.execPath();
  const launchdMode = await resolveLaunchdMode();

  const isRoot = isRunningAsRoot();

  if (launchdMode === "daemon" && !isRoot) {
    const schedulerDesc = privilegedSchedulerDescription();
    throw markErrorPaths(
      new UserError(
        `The swamp binary at ${binaryPath} is owned by root.\n` +
          `To set up autoupdate, the scheduler must be installed as a ${schedulerDesc}.\n` +
          `Re-run with sudo:\n\n` +
          `  sudo swamp update --setup-auto`,
      ),
      [binaryPath],
    );
  }

  if (launchdMode === "agent" && isRoot) {
    const schedulerDesc = userSchedulerDescription();
    throw new UserError(
      `Cannot set up autoupdate while running as root.\n` +
        `The binary is owned by your user, so the scheduler runs as a ${schedulerDesc}.\n` +
        `Run this command without sudo:\n\n` +
        `  swamp update --setup-auto`,
    );
  }

  const probeFile = binaryPath + ".swamp-write-test";
  try {
    await Deno.writeTextFile(probeFile, "");
    await Deno.remove(probeFile);
  } catch (error) {
    if (error instanceof Deno.errors.PermissionDenied) {
      throw markErrorPaths(
        new UserError(
          `Cannot set up autoupdate: the directory containing ${binaryPath} is not writable.\n` +
            `The background scheduler cannot replace the binary.\n\n` +
            `Options:\n` +
            `  • Change ownership:  sudo chown ${
              Deno.env.get("USER") ?? "$(whoami)"
            } ${binaryPath}\n` +
            `  • Run updates manually:  sudo swamp update\n\n` +
            `Run \`swamp doctor install\` for a full installation health check.`,
        ),
        [binaryPath],
      );
    }
    throw error;
  }

  const prefsRepo = new UpdatePreferencesFileRepository();
  const prefs = await prefsRepo.read();

  const cadence = givenCadence ?? promptCadence(prefs.cadence);

  const scheduler = await createScheduler({ launchdMode });
  await scheduler.install(binaryPath, cadence);

  // install() registers the job afresh, so it needs no refresh for this
  // version (see refreshAutoupdateSchedulerIfOwed).
  await prefsRepo.write({
    ...prefs,
    enabled: true,
    cadence,
    schedulerRefreshedVersion: VERSION,
    lastSchedulerRefreshAttempt: undefined,
    schedulerLeftUnloaded: undefined,
  });

  if (ctx.outputMode === "json") {
    console.log(
      JSON.stringify({
        enabled: true,
        cadence,
        schedulerType: schedulerTypeId(launchdMode),
      }),
    );
  } else {
    writeOutput(`Autoupdate enabled with ${cadence} checks`);

    if (launchdMode === "daemon") {
      const desc = privilegedSchedulerDescription();
      writeOutput(`Installed as ${desc} (root-owned binary)`);
    }

    const status = await scheduler.status();
    if (status.installed) {
      writeOutput("Background scheduler installed successfully");
    }
  }
}

async function runDisableAuto(
  ctx: { logger: ReturnType<typeof getSwampLogger>; outputMode: string },
): Promise<void> {
  const prefsRepo = new UpdatePreferencesFileRepository();
  const prefs = await prefsRepo.read();

  const launchdMode = await resolveLaunchdMode();

  if (launchdMode === "daemon" && !isRunningAsRoot()) {
    const desc = privilegedSchedulerDescription();
    throw new UserError(
      `Autoupdate is installed as a ${desc} (root-owned binary).\n` +
        `Re-run with sudo to disable:\n\n` +
        `  sudo swamp update --setup-auto disable`,
    );
  }
  const scheduler = await createScheduler({ launchdMode });
  await scheduler.remove();

  await prefsRepo.write({
    ...prefs,
    enabled: false,
    lastSchedulerRefreshAttempt: undefined,
    schedulerLeftUnloaded: undefined,
  });

  if (ctx.outputMode === "json") {
    console.log(
      JSON.stringify({ key: "update.auto", value: "disabled" }),
    );
  } else {
    writeOutput("Autoupdate disabled and scheduler removed");
  }
}

async function runSetupAutoStatus(
  ctx: { logger: ReturnType<typeof getSwampLogger>; outputMode: string },
): Promise<void> {
  const prefsRepo = new UpdatePreferencesFileRepository();
  const prefs = await prefsRepo.read();

  const launchdMode = await resolveLaunchdMode();

  const logPath = resolvePrivilegedLogPath(launchdMode);

  if (ctx.outputMode === "json") {
    const scheduler = await createScheduler({ launchdMode });
    const scheduleStatus = await scheduler.status();
    const logRepo = new AutoupdateLogFileRepository(logPath);
    const entries = await logRepo.readAll();
    const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;

    console.log(JSON.stringify(
      {
        enabled: prefs.enabled,
        cadence: prefs.cadence,
        restartDaemons: prefs.restartDaemons === true,
        schedulerInstalled: scheduleStatus.installed,
        schedulerType: schedulerTypeId(launchdMode),
        lastUpdate: lastEntry,
      },
      null,
      2,
    ));
    return;
  }

  if (!prefs.enabled) {
    writeOutput(
      "Autoupdate is disabled. Run `swamp update --setup-auto` to enable.",
    );
    return;
  }

  writeOutput("Autoupdate: enabled");
  writeOutput(`Cadence: ${prefs.cadence}`);
  writeOutput(
    `Restart daemons after update: ${
      prefs.restartDaemons ? "enabled" : "disabled"
    }`,
  );

  const typeLabel = schedulerTypeDisplayLabel(launchdMode);
  if (typeLabel) {
    writeOutput(`Scheduler type: ${typeLabel}`);
  }

  const scheduler = await createScheduler({ launchdMode });
  const scheduleStatus = await scheduler.status();
  writeOutput(`Scheduler installed: ${scheduleStatus.installed}`);

  const logRepo = new AutoupdateLogFileRepository(logPath);
  const entries = await logRepo.readAll();
  if (entries.length > 0) {
    const last = entries[entries.length - 1];
    writeOutput(`Last check: ${last.timestamp} (${last.outcome})`);
    if (last.versionAfter) {
      writeOutput(`Last update: ${last.versionBefore} → ${last.versionAfter}`);
    }
    if (last.daemonsRestarted) {
      writeOutput(
        `Daemons restarted: ${
          last.daemonsRestarted.length > 0
            ? last.daemonsRestarted.join(", ")
            : "none running"
        }`,
      );
    }
    if (last.daemonRestartError) {
      writeOutput(`Daemon restart failed: ${last.daemonRestartError}`);
    }
  } else {
    writeOutput("No autoupdate history yet");
  }
}

export const updateCommand = new Command()
  .description("Update swamp to the latest version")
  .option("--check", "Check for updates without installing")
  .option("--background", "Run update silently", { hidden: true })
  .option(
    "--setup-auto [action:string]",
    "Configure autoupdate interactively; use 'status' to check, 'disable' to turn off",
  )
  .option(
    "--cadence <cadence:string>",
    "With --setup-auto, set the check cadence (hourly, daily, weekly) without prompting",
  )
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, ["update"]);
    ctx.logger.debug("Executing update command");

    if (options.background) {
      await runBackgroundUpdate(ctx);
      return;
    }

    // Refuses --cadence without --setup-auto before it reaches a real update.
    if (options.setupAuto === undefined) {
      setupAutoCadence(undefined, options.cadence);
    }

    if (options.setupAuto !== undefined) {
      const validActions = ["status", "disable"];
      if (
        typeof options.setupAuto === "string" &&
        !validActions.includes(options.setupAuto)
      ) {
        throw new UserError(
          `Unknown action: ${options.setupAuto}. Valid actions: ${
            validActions.join(", ")
          } (or omit value for interactive setup)`,
        );
      }

      const cadence = setupAutoCadence(options.setupAuto, options.cadence);

      if (options.setupAuto === "status") {
        await runSetupAutoStatus(ctx);
      } else if (options.setupAuto === "disable") {
        await runDisableAuto(ctx);
      } else {
        await runSetupAuto(ctx, cadence);
      }
      return;
    }

    const platform = Platform.detect();
    ctx.logger.debug`Detected platform: ${platform}`;

    const spinner = ctx.outputMode !== "json" ? new Spinner() : null;

    try {
      const message = options.check
        ? "Checking for updates..."
        : "Updating swamp...";
      spinner?.start(message);

      // Ctrl+C cancels the check or download; the temp directory is removed
      // and the installed binary is left alone. A second Ctrl+C force-exits.
      const abort = new AbortController();
      const libCtx = createLibSwampContext({
        logger: ctx.logger,
        signal: abort.signal,
      });
      const deps = createUpdateCheckDeps(VERSION, Deno.execPath());
      const renderer = createUpdateCheckRenderer(ctx.outputMode, {
        spinner,
        quiet: ctx.verbosity === "quiet",
      });
      const shutdown = registerShutdownHandler({
        handler: () => abort.abort(),
        forceExitOnRepeat: true,
      });
      try {
        await consumeStream(
          updateCheck(libCtx, deps, {
            checkOnly: options.check ?? false,
            platform,
          }),
          renderer.handlers(),
        );
      } finally {
        shutdown.dispose();
      }

      if (renderer.cancelled) {
        spinner?.stop();
        renderUpdateCancelled(ctx.outputMode, options.check ?? false);
        Deno.exitCode = 130;
        return;
      }

      // The renderer settled the spinner before printing the result, so
      // nothing below draws over the progress row.
      if (renderer.updated) {
        try {
          await syncGlobalSkills(ctx.logger, ctx.outputMode);
        } catch (err) {
          ctx.logger
            .warn`Failed to sync global skills: ${
            err instanceof Error ? err.message : String(err)
          }`;
        }

        // launchd can refuse to start the replaced binary until its autoupdate
        // job is registered again
        if (renderer.newVersion) {
          const refresh = await refreshAutoupdateSchedulerIfOwed(
            createAutoupdateRefreshDeps(),
            renderer.newVersion,
          );
          if (refresh.outcome === "failed") {
            ctx.logger
              .warn`Could not re-register the autoupdate scheduler: ${refresh.error}. Run ${
              schedulerRepairCommand(refresh.job)
            } to fix it.`;
          }
        }
      }

      spinner?.stop();
    } catch (err) {
      spinner?.stop();
      throw err;
    }

    ctx.logger.debug("Update command completed");
  });

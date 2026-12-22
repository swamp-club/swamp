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

import { isExperimentalFlowEnabled } from "../../domain/start/experimental_flow_gate.ts";
import {
  EmbeddedTerminalLauncher,
  EmbeddedTerminals,
} from "../../infrastructure/process/terminal/embedded_terminal.ts";
import type { TerminalLauncher } from "../../domain/start/terminal_launcher.ts";
import { Command } from "@cliffy/command";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  createStartDeps,
  type SignedInState,
  startCloseTask,
  startHandOffTask,
  startInspect,
  startLaunchTask,
  startListWorkspaces,
  startPrepare,
  startReopenTask,
} from "../../libswamp/start/start.ts";
import { createCrossWorkspaceSearchDeps } from "../../libswamp/workspace/cross_workspace_search.ts";
import { modelRegistry } from "../../domain/models/model.ts";
import {
  createStartRenderer,
  type PageReach,
} from "../../presentation/renderers/start.ts";
import { createContext, type GlobalOptions } from "../context.ts";
import { VERSION } from "../../infrastructure/runtime/build_info.ts";
import { loadIdentity } from "../load_identity.ts";
import { blockMessage, createAuthGateDeps, runAuthGate } from "../auth_gate.ts";
import { errorPaths, markErrorPaths, UserError } from "../../domain/errors.ts";
import { DEFAULT_SWAMP_CLUB_URL } from "../../domain/auth/auth_credentials.ts";
import { createBrowserSignInDeps } from "../../libswamp/start/browser_sign_in.ts";
import { createSystemTerminalLauncher } from "../../infrastructure/process/terminal/terminal_launcher.ts";
import { parseWorkspaceName } from "../../domain/workspace/workspace_name.ts";
import { AuthRepository } from "../../infrastructure/persistence/auth_repository.ts";
import { apiKeySourceName } from "../../infrastructure/persistence/api_key_source.ts";
import { processOwnsConfigDir } from "../../infrastructure/persistence/config_dir_ownership.ts";
import { FileLock } from "../../infrastructure/persistence/file_lock.ts";
import { getSwampDataDir } from "../../infrastructure/persistence/paths.ts";
import {
  removeStartServerRecord,
  writeStartServerRecord,
} from "../../infrastructure/persistence/start_server_record.ts";
import { isStartServing } from "../../infrastructure/process/start_instance_probe.ts";
import { openBrowser } from "../../infrastructure/process/browser.ts";
import { registerShutdownHandler } from "../../infrastructure/process/shutdown_handlers.ts";
import {
  StartServerError,
  startStartServer,
  type StartWorkspaceClaims,
} from "../../serve/start/start_server.ts";
import {
  createWorkspaceHub,
  spawnDashboardChild,
} from "../../serve/local/workspace_hub.ts";
import { resolveFixedRepo } from "../../serve/local/fixed_repo.ts";
import { TrustedHosts } from "../../serve/local/trusted_hosts.ts";
import {
  type ActiveRunsQuery,
  createActiveRunsQuery,
} from "../../infrastructure/process/active_runs_query.ts";
import {
  createWorkspaceActivityQuery,
  type WorkspaceActivityQuery,
} from "../../infrastructure/process/swampify_progress_query.ts";
import { createExtensionPreparer } from "../../infrastructure/process/extension_preparer.ts";
import {
  ListenHost,
  type MachineAddress,
  networkHosts,
  urlHost,
} from "../../serve/local/listen_host.ts";
import {
  dashboardBundleExists,
  getDashboardDistDir,
} from "../../serve/dashboard_assets.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

async function checkSignedIn(live: boolean): Promise<SignedInState> {
  let outcome;
  try {
    outcome = await runAuthGate(
      createAuthGateDeps({
        liveChecks: live,
        canWrite: processOwnsConfigDir(),
      }),
    );
  } catch (error) {
    return {
      kind: "blocked",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (outcome.kind === "block") {
    return outcome.reason.kind === "no_credential"
      ? { kind: "not_signed_in" }
      : { kind: "blocked", reason: blockMessage(outcome.reason) };
  }
  const source = apiKeySourceName() ? "api_key" : "file";
  let username: string | undefined;
  try {
    username = (await new AuthRepository().load())?.username;
  } catch {
    username = undefined;
  }
  return { kind: "signed_in", source, ...(username ? { username } : {}) };
}

async function buildDeps(
  prune: boolean,
  remoteBrowser = false,
  terminalLauncher?: TerminalLauncher,
  activity: WorkspaceActivityQuery = createWorkspaceActivityQuery(),
  running: ActiveRunsQuery = createActiveRunsQuery(),
) {
  return createStartDeps({
    remoteBrowser,
    ...(terminalLauncher ? { terminalLauncher } : {}),
    // only the new flow reads run summaries and swampify items or pulls
    // the extension, so today's start pages spawn nothing new
    ...(isExperimentalFlowEnabled((name) => Deno.env.get(name))
      ? {
        guidedFlow: true,
        workspaceRows: activity.rows,
        activeRuns: running.runs,
        prepareExtension: createExtensionPreparer(),
      }
      : {}),
    version: VERSION,
    checkSignedIn,
    serverUrl: Deno.env.get("SWAMP_CLUB_URL") ?? DEFAULT_SWAMP_CLUB_URL,
    identity: await loadIdentity(),
    isRunning: (workspacePath) => isStartServing(workspacePath, prune),
  });
}

function newToken(): string {
  let binary = "";
  for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

function pageUrl(origin: string, token: string): string {
  return `${origin}/dashboard/start#token=${token}`;
}

/**
 * A repo's dashboard on the local hub. The token rides in the fragment,
 * never sent to the server in the URL; the page keeps it and offers it on
 * every request.
 */
export function dashboardUrl(
  origin: string,
  token: string,
  workspace: string,
): string {
  return `${origin}/dashboard/w/${
    encodeURIComponent(workspace)
  }#token=${token}`;
}

/**
 * The POSIX signals the hub handles besides SIGINT, with the exit code each
 * stops it with; null ignores the signal, so a long-running dashboard
 * outlives the terminal that started it.
 */
export function hubStopSignals(
  os: typeof Deno.build.os,
  ignoreHangup: boolean,
): Array<[Deno.Signal, number | null]> {
  if (os === "windows") return [];
  return [["SIGTERM", 143], ["SIGHUP", ignoreHangup ? null : 129]];
}

/** How `swamp start` and `swamp dashboard` serve their page. */
export interface DashboardServing {
  /** 0 takes any free port */
  readonly port: number;
  readonly listenHost: ListenHost;
  readonly trustedHosts: TrustedHosts;
}

export function parsePort(port: number | undefined): number {
  if (port === undefined) return 0;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UserError(
      `--port must be a whole number from 1 to 65535, got ${port}.`,
    );
  }
  return port;
}

export function servingFromOptions(options: AnyOptions): DashboardServing {
  return {
    port: parsePort(options.port),
    listenHost: ListenHost.parse(options.host),
    trustedHosts: TrustedHosts.parse(options.trustedHosts),
  };
}

/** the warning follows the bind itself; the URL already shown is not repeated */
export function pageReach(input: {
  scheme?: "http" | "https";
  listenHost: ListenHost;
  networkNames: readonly string[];
  port: number;
  url: string;
  urlFor: (origin: string) => string;
  sshSession: boolean;
}): PageReach {
  const { listenHost, port, url, urlFor } = input;
  return {
    exposed: listenHost.exposed,
    ...(input.scheme === "https" ? { tls: true } : {}),
    networkUrls: input.networkNames
      .map((host) => urlFor(`${input.scheme ?? "http"}://${host}:${port}`))
      .filter((networkUrl) => networkUrl !== url),
    sshHint: !listenHost.exposed && input.sshSession,
  };
}

function machineNetworkHosts(listenHost: ListenHost): string[] {
  if (!listenHost.exposed) return [];
  let machineName: string | null = null;
  let addresses: MachineAddress[] = [];
  try {
    machineName = Deno.hostname();
  } catch {
    // The addresses still reach it.
  }
  try {
    addresses = Deno.networkInterfaces();
  } catch {
    // The machine name still reaches it.
  }
  return networkHosts(listenHost, machineName, addresses);
}

async function readStartTls(
  options: { certFile?: string; keyFile?: string },
  newFlow: boolean,
): Promise<{ cert: string; key: string } | undefined> {
  if (options.certFile === undefined || options.keyFile === undefined) {
    return undefined;
  }
  if (!newFlow) {
    throw new UserError(
      "--cert-file and --key-file are part of the guided flow: set SWAMP_EXPERIMENTAL_FLOW=1.",
    );
  }
  const read = async (path: string, flag: string) => {
    try {
      return await Deno.readTextFile(path);
    } catch (error) {
      throw markErrorPaths(
        new UserError(
          `Can't read ${flag} ${path}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
        [path],
      );
    }
  };
  return {
    cert: await read(options.certFile, "--cert-file"),
    key: await read(options.keyFile, "--key-file"),
  };
}

async function tryOpenBrowser(url: string, enabled: boolean): Promise<boolean> {
  if (!enabled) return false;
  try {
    await openBrowser(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens a workspace for this process. Creating it runs under the
 * workspace's file lock, so two first runs never both initialise the folder.
 * Other `swamp start` processes may have it open too; each records itself
 * in `.swamp/start/servers/<pid>.json`, which the picker reads to say so.
 */
function createWorkspaceClaims(
  record: () => { port: number; token: string; host?: string },
): StartWorkspaceClaims {
  return {
    claim: async (name, workspacePath, open) => {
      // The lock lives under the data dir for every workspace, so an
      // imported repo never gets a lock file beside it.
      const workspacesDir = join(getSwampDataDir(), "workspaces");
      await ensureDir(workspacesDir);
      const lock = new FileLock(workspacesDir, { lockKey: `${name}.lock` });
      await lock.acquire();
      try {
        const result = await open();
        await writeStartServerRecord(workspacePath, {
          pid: Deno.pid,
          ...record(),
          startedAt: new Date().toISOString(),
        });
        return result;
      } finally {
        await lock.release();
      }
    },
    release: (workspacePath) =>
      removeStartServerRecord(workspacePath, Deno.pid),
  };
}

async function inspectAction(options: AnyOptions, path: string[]) {
  const cliCtx = createContext(options as GlobalOptions, path);
  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const data = await startInspect(ctx, await buildDeps(false), {
    ...(options.workspace !== undefined
      ? { workspaceName: parseWorkspaceName(options.workspace) }
      : {}),
  });
  createStartRenderer(cliCtx.outputMode).inspection(data, options.workspace);
}

async function closureAction(
  options: AnyOptions,
  taskId: string,
  action: "close" | "reopen",
) {
  const cliCtx = createContext(options as GlobalOptions, ["start", action]);
  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const deps = await buildDeps(false);
  const input = {
    taskId,
    ...(options.workspace !== undefined
      ? { workspaceName: options.workspace as string }
      : {}),
  };
  await consumeStream(
    action === "close"
      ? startCloseTask(ctx, deps, input)
      : startReopenTask(ctx, deps, input),
    createStartRenderer(cliCtx.outputMode).closureHandlers(action),
  );
}

const CLOSURE_WORKSPACE_OPTION_DESCRIPTION =
  "Look for the task only in this workspace, e.g. when a copied workspace " +
  "holds the same task id";

export const startCloseCommand = new Command()
  .description(
    "Mark a task finished. It keeps its brief and history, is listed after " +
      "open tasks, and can't be edited or launched until reopened",
  )
  .arguments("<task-id:string>")
  .example(
    "Close a task (`swamp start status` lists ids)",
    "swamp start close 3f2c9a1e-0b6d-4c4e-9f1a-2d8e7b5c6a10",
  )
  .option("--workspace <name:string>", CLOSURE_WORKSPACE_OPTION_DESCRIPTION)
  .action(async function (options: AnyOptions, taskId: string) {
    await closureAction(options, taskId, "close");
  });

export const startReopenCommand = new Command()
  .description("Reopen a closed task, returning it to where it was")
  .arguments("<task-id:string>")
  .example(
    "Reopen a task",
    "swamp start reopen 3f2c9a1e-0b6d-4c4e-9f1a-2d8e7b5c6a10",
  )
  .option("--workspace <name:string>", CLOSURE_WORKSPACE_OPTION_DESCRIPTION)
  .action(async function (options: AnyOptions, taskId: string) {
    await closureAction(options, taskId, "reopen");
  });

const WORKSPACE_OPTION_DESCRIPTION =
  "Open this registered workspace, wherever its folder is, instead of " +
  "choosing one in the browser; a new name is created in --path, else in " +
  "the folder set with `swamp config set workspaces.dir`, else under the " +
  "swamp data dir. With --json nothing is created";

export const HOST_OPTION_DESCRIPTION =
  "IP address to serve the page on (default: 127.0.0.1, this machine only). " +
  "0.0.0.0 serves it to other machines too, e.g. when you are signed in over " +
  "SSH; anyone who can reach it and has the link can use the page";

export const PORT_OPTION_DESCRIPTION =
  "Port for the page, e.g. for a firewall rule or a reverse proxy to forward to (default: any free port)";

export const TRUSTED_HOSTS_OPTION_DESCRIPTION =
  "Comma-separated host names, or host:port, that a reverse proxy on this machine sends as Host; requests for them are served instead of refused. The page token is still required";

const PATH_OPTION_DESCRIPTION =
  "Create a new --workspace in <dir>/<name>; <dir> must already exist";

export const startStatusCommand = new Command()
  .description(
    "Show your swamp start workspaces and which agents are on your PATH",
  )
  .option("--workspace <name:string>", "Show only this workspace")
  .action(async function (options: AnyOptions) {
    await inspectAction(options, ["start", "status"]);
  });

export async function runStart(
  options: AnyOptions,
  commandPath: string[],
  landingRepoDir?: string,
  serving?: DashboardServing,
): Promise<void> {
  const cliCtx = createContext(options as GlobalOptions, commandPath);
  if (cliCtx.outputMode === "json" && options.path !== undefined) {
    throw new UserError(
      "With --json, swamp start only reports and creates nothing, so it can't use --path. Leave out --json to create the workspace.",
    );
  }
  if (
    cliCtx.outputMode === "json" &&
    [options.host, options.port, options.trustedHosts].some((value) =>
      value !== undefined
    )
  ) {
    throw new UserError(
      "With --json, swamp start only reports and serves no page, so it can't use --host, --port or --trusted-hosts. Leave out --json to serve the page.",
    );
  }
  if (cliCtx.outputMode === "json") {
    // JSON mode is read-only: no workspace, no server, no browser.
    await inspectAction(options, ["start"]);
    return;
  }

  const workspaceName = options.workspace === undefined
    ? undefined
    : parseWorkspaceName(options.workspace);
  const renderer = createStartRenderer(cliCtx.outputMode);
  const ctx = createLibSwampContext({ logger: cliCtx.logger });
  const served = serving ?? servingFromOptions(options);
  const { listenHost, trustedHosts: proxyHosts } = served;
  const networkNames = machineNetworkHosts(listenHost);
  const trustedHosts = proxyHosts.including(networkNames);
  const newFlow = isExperimentalFlowEnabled((name) => Deno.env.get(name));
  const tls = await readStartTls(options, newFlow);
  // A terminal in the page is a shell with the user's credentials: the
  // server hands it only to a page on this machine, or to a browser that
  // signed in as this machine's account over HTTPS.
  let embeddedTerminals: EmbeddedTerminals | undefined;
  if (
    newFlow && options.embeddedTerminal !== false &&
    Deno.build.os !== "windows" && landingRepoDir === undefined
  ) {
    embeddedTerminals = new EmbeddedTerminals();
  }
  const servedElsewhere = listenHost.exposed ||
    proxyHosts.entries.length > 0;
  // the page re-reads status on its poll, so a status never waits out a
  // slow datastore: it shows the last runs read while a fresh read runs
  const activity = createWorkspaceActivityQuery(Deno.execPath(), {
    firstWaitMs: 500,
  });
  const running = createActiveRunsQuery();
  const deps = await buildDeps(
    true,
    listenHost.exposed,
    embeddedTerminals
      ? new EmbeddedTerminalLauncher(embeddedTerminals)
      : undefined,
    activity,
    running,
  );
  const openBrowserEnabled = options.browser !== false;

  if (!await dashboardBundleExists(getDashboardDistDir())) {
    throw new UserError(
      "The start page isn't in this build. If you installed a release, reinstall swamp; from source, run `deno run build-dashboard`, then rebuild.",
    );
  }

  // Sign-in is checked and reported here; the workspace is opened by the
  // server, from --workspace below or from the page. `swamp dashboard` has
  // no sign-in step (the auth gate passed before it ran, and its page has no
  // login), so it says nothing about one.
  if (landingRepoDir === undefined) {
    await consumeStream(startPrepare(ctx, deps, {}), {
      ...renderer.prepareHandlers(),
      completed: () => {},
    });
  }

  // `swamp dashboard` in a folder serves that one repo: no switcher, and
  // nothing added to the workspace registry.
  const fixed = landingRepoDir === undefined ? null : await resolveFixedRepo({
    realPath: (path) => Deno.realPath(path),
    isRepo: (path) => deps.repo.isRepo(path),
    registered: async () => (await deps.registry.load())?.list() ?? [],
  }, landingRepoDir);

  const token = newToken();
  let port = 0;
  const server = startStartServer({
    ctx,
    deps,
    token,
    distDir: getDashboardDistDir(),
    // `swamp dashboard` serves no start page, so its token can't change
    // the swamp start workspaces; it may only launch a Swampify task in the
    // repo it serves.
    startPage: fixed === null,
    idleStop: fixed === null,
    ...(fixed === null
      ? {
        behaviorSearch: () =>
          createCrossWorkspaceSearchDeps({
            configDir: deps.configDir,
            dataDir: deps.dataDir,
            isInternalType: (type) => modelRegistry.isInternal(type),
            // SQLite waits out a lock on the event loop, which would stall the
            // whole page; the index is a cache, so a blocked write is dropped
            indexBusyTimeoutMs: 0,
          }),
      }
      : {}),
    port: served.port,
    listenHost,
    trustedHosts,
    proxyHosts,
    ...(embeddedTerminals
      ? {
        embeddedTerminals,
        // behind a proxy start is on loopback, so a window opens on this
        // machine; only a bind off it means the browser is elsewhere
        windowLauncher: createSystemTerminalLauncher({
          remoteBrowser: listenHost.exposed,
        }),
      }
      : {}),
    ...(newFlow ? { newFlow } : {}),
    ...(tls ? { tls } : {}),
    ...(newFlow && servedElsewhere
      ? {
        browserSignIn: createBrowserSignInDeps(
          Deno.env.get("SWAMP_CLUB_URL") ?? DEFAULT_SWAMP_CLUB_URL,
        ),
      }
      : {}),
    hub: createWorkspaceHub({
      token,
      resolveWorkspace: async (name) => {
        if (fixed) return name === fixed.name ? fixed.path : null;
        let parsed: string;
        try {
          parsed = parseWorkspaceName(name);
        } catch {
          return null;
        }
        const entry = (await deps.registry.load())?.get(parsed);
        return entry && await deps.repo.isRepo(entry.path) ? entry.path : null;
      },
      listWorkspaces: async () =>
        fixed ? [fixed] : (await startListWorkspaces(ctx, deps, {
          readOnly: true,
        }))
          .workspaces.map(({ name, path }) => ({ name, path })),
      switchable: fixed === null,
      trustedHosts,
      spawnChild: spawnDashboardChild,
      launchSwampify: (repoDir, request, page) =>
        startLaunchTask(ctx, deps, {
          workspacePath: repoDir,
          text: request.text,
          kind: "swampify",
          harness: request.harness,
          ...(page ? { page } : {}),
        }),
      handOffSwampify: (repoDir, request, page) =>
        startHandOffTask(ctx, deps, {
          workspacePath: repoDir,
          text: request.text,
          kind: "swampify",
          harness: request.harness,
          ...(page ? { page } : {}),
        }),
    }),
    claims: createWorkspaceClaims(() => ({
      port,
      token,
      ...(listenHost.probeAddress === "127.0.0.1"
        ? {}
        : { host: listenHost.probeAddress }),
    })),
    onWorkspaceOpened: (path, created) =>
      renderer.workspaceOpened(path, created),
  });
  port = server.port;
  try {
    if (workspaceName !== undefined) {
      try {
        await server.openWorkspace(
          workspaceName,
          options.path !== undefined
            ? { parent: options.path, relativeTo: Deno.cwd() }
            : {},
        );
      } catch (error) {
        if (error instanceof StartServerError) {
          const message = error.code === "not_signed_in"
            ? "Sign in first: run `swamp start` without --workspace to sign in from the page, or run `swamp auth login`."
            : error.message;
          // Keep the original error's marked paths for telemetry.
          throw markErrorPaths(
            new UserError(message, error.code),
            errorPaths(error),
          );
        }
        throw error;
      }
    }

    let signalExitCode: number | undefined;
    let onInterrupt!: () => void;
    const interruptedPromise = new Promise<"interrupted">((resolve) => {
      onInterrupt = () => resolve("interrupted");
    });
    const stopWith = (code: number) => () => {
      signalExitCode ??= code;
      onInterrupt();
    };
    // SIGINT through the shared handler (Windows too); SIGTERM and SIGHUP
    // here, so each gets its own exit code or, for SIGHUP, is ignored.
    const shutdownHandle = registerShutdownHandler({
      handler: stopWith(130),
      includePosixSignals: false,
    });
    const posixSignals: Array<[Deno.Signal, () => void]> = hubStopSignals(
      Deno.build.os,
      fixed !== null,
    ).map((
      [signal, code],
    ) => [signal, code === null ? () => {} : stopWith(code)]);
    for (const [signal, listener] of posixSignals) {
      Deno.addSignalListener(signal, listener);
    }
    try {
      // Listening before the URL shows: a terminal closed the moment it
      // appears must not reach a dashboard with no SIGHUP listener yet.
      const urlFor = (origin: string) =>
        fixed === null
          ? pageUrl(origin, token)
          : dashboardUrl(origin, token, fixed.name);
      const localOrigin = `${tls ? "https" : "http"}://${
        urlHost(listenHost.probeAddress)
      }:${server.port}`;
      const url = urlFor(localOrigin);
      renderer.pageReady(
        url,
        await tryOpenBrowser(url, openBrowserEnabled),
        fixed !== null,
        // behind a proxy the name is the proxy's; with start's own certificate
        // it names this server, on its port
        proxyHosts.entries.map((host) =>
          urlFor(
            tls && !/:\d+$/.test(host)
              ? `https://${host}:${server.port}`
              : `https://${host}`,
          )
        ),
        pageReach({
          scheme: tls ? "https" : "http",
          listenHost,
          networkNames,
          port: server.port,
          url,
          urlFor,
          sshSession: !!Deno.env.get("SSH_CONNECTION"),
        }),
      );
      const end = await Promise.race([server.ended, interruptedPromise]);
      try {
        if (end === "interrupted") {
          renderer.paused(fixed !== null);
        } else if (end.kind === "paused") {
          renderer.paused(fixed !== null, end.idleMs);
        } else {
          renderer.launchedEnd(end.displayName);
        }
      } catch (error) {
        // After a hangup the terminal is gone and the line has no reader.
        if (
          !(error instanceof Error && "code" in error && error.code === "EIO")
        ) {
          throw error;
        }
      }
    } finally {
      shutdownHandle.dispose();
      for (const [signal, listener] of posixSignals) {
        try {
          Deno.removeSignalListener(signal, listener);
        } catch {
          // Already removed.
        }
      }
    }
    if (signalExitCode !== undefined) Deno.exitCode = signalExitCode;
  } finally {
    await server.shutdown();
    await activity.close();
    await running.close();
  }
}

export const startCommand = new Command()
  .name("start")
  .description(
    "Get from a task to an agent working on it.\n" +
      "Opens a local page where you pick or create a workspace, describe the\n" +
      "task, sign in if needed and pick an agent; Swamp then opens the agent in\n" +
      "a new terminal window.\n" +
      "You can also open the workspace dashboard and switch between registered\n" +
      "workspaces there.\n" +
      "With --json it only reports your workspaces and agents; it starts\n" +
      "nothing and changes nothing.\n" +
      "It stops after 10 minutes with no page open, and every run prints a new\n" +
      "link, so it is not meant to run under a service manager: to keep\n" +
      "workspaces up, use `swamp serve host`; for one repo, `swamp dashboard`.",
  )
  .example("Start", "swamp start")
  .example("Go straight to a workspace", "swamp start --workspace misty-heron")
  .example(
    "Create a new workspace in ~/dev/misty-heron",
    "swamp start --workspace misty-heron --path ~/dev",
  )
  .example(
    "Print the page URL instead of opening a browser",
    "swamp start --no-browser",
  )
  .example(
    "Open the page from another machine, e.g. over SSH",
    "swamp start --no-browser --host 0.0.0.0",
  )
  .example(
    "Keep the same address between runs",
    "swamp start --host 0.0.0.0 --port 8765",
  )
  .option("--no-browser", "Print the URL instead of opening a browser")
  .option("--host <address:string>", HOST_OPTION_DESCRIPTION)
  .option("--port <port:number>", PORT_OPTION_DESCRIPTION)
  .option("--trusted-hosts <hosts:string>", TRUSTED_HOSTS_OPTION_DESCRIPTION)
  .option(
    "--cert-file <path:string>",
    "PEM certificate, so the page is served over HTTPS",
    { hidden: true, depends: ["key-file"] },
  )
  .option(
    "--key-file <path:string>",
    "PEM private key for --cert-file",
    { hidden: true, depends: ["cert-file"] },
  )
  .option("--workspace <name:string>", WORKSPACE_OPTION_DESCRIPTION)
  .option("--path <dir:string>", PATH_OPTION_DESCRIPTION, {
    depends: ["workspace"],
  })
  .option(
    "--no-embedded-terminal",
    "With the new flow, open the agent in a new terminal window instead of in the page",
    { hidden: true },
  )
  .action(async function (options: AnyOptions) {
    await runStart(options, ["start"]);
  })
  .command("status", startStatusCommand)
  .command("close", startCloseCommand)
  .command("reopen", startReopenCommand);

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
import { detachedHostEnv } from "../../serve/host/detached_host_env.ts";
import { Command } from "@cliffy/command";
import type { Logger } from "@logtape/logtape";
import { join, resolve } from "@std/path";
import { hostSignIns } from "../host_sign_ins.ts";
import { createContext, type GlobalOptions } from "../context.ts";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../../infrastructure/persistence/paths.ts";
import { registerShutdownHandler } from "../../infrastructure/process/shutdown_handlers.ts";
import { raiseOpenFileLimitAtStart } from "../../infrastructure/runtime/process.ts";
import {
  createServeHostRenderer,
  type ServeHostRenderer,
} from "../../presentation/renderers/serve_host.ts";
import {
  hostChildEnv,
  withheldServeSettings,
} from "../../serve/host/child_env.ts";
import { DENO_SERVE_PROCESS_PORT } from "../../serve/host/deno_serve_process.ts";
import { HostConfig } from "../../serve/host/host_config.ts";
import {
  type HostLayout,
  locateHostYaml,
} from "../../serve/host/host_layout.ts";
import {
  resolveRootWorkspace,
  ROOT_WORKSPACE_NAME,
  rootWorkspaceLocation,
  SERVE_CONFIG_PATH,
} from "../../serve/host/root_workspace.ts";
import {
  type HostShutdownReason,
  type ServeHost,
  startServeHost,
} from "../../serve/host/serve_host.ts";
import type { HostStopReason } from "../../domain/serve/host_record.ts";
import {
  defaultHostStartedByDeps,
  resolveHostStartedBy,
} from "../../serve/host/host_started_by.ts";
import { childRootWorkspaceCreator } from "../../serve/root_workspace_process.ts";
import {
  hostConfiguredParent,
  hostWorkspaceStore,
} from "../../serve/host/workspace_registration.ts";
import { reloadsOnHangup } from "../../serve/reload_on_hangup.ts";
import { watchStdinClose } from "../../serve/stdin_close_trigger.ts";
import { UserError } from "../../domain/errors.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

export const serveHostCommand = new Command()
  .name("host")
  .description(
    "Run one serve per workspace behind a single address (serve workspaces are a preview feature).\n\n" +
      "Configured by host.yaml in the config dir (~/.config/swamp by default); the first run creates one listening on 127.0.0.1:8080. " +
      "Every workspace in the user's workspace registry, except the root, answers at <address>/w/<name>; its serve runs once swamp serve workspace resume starts it. " +
      "The root answers at the address itself and takes the swamp serve workspace commands; with none named in host.yaml, the host makes one.\n\n" +
      "The root's auth comes from its own .swamp/serve.yaml. While it is in auth mode none, serve's default, anyone on this machine can create, resume and delete workspaces through it and run code as the host's user; set auth.mode there to change that. " +
      "Every workspace sees the host's whole environment, cloud credentials included, so host only workspaces whose teams trust each other and the host's operator. " +
      "An oauth-client in host.yaml replaces a root's own client, so links the root made under its own client are no longer found.\n\n" +
      "host.yaml may set version: 1, which is what a file without it reads as; a later version needs a newer swamp and is refused.\n\n" +
      "As a preview, host.yaml, the state folder and these commands may change in any release, with no compatibility promised. " +
      "More about serve: https://swamp-club.com/manual/reference/swamp-serve",
  )
  .example(
    "Run the host from host.yaml in the config dir, which the first run creates",
    "swamp serve host",
  )
  .example(
    "Run the host and print the listening line as JSON",
    "swamp serve host --json",
  )
  .action(async function (options: AnyOptions) {
    const ctx = createContext(options as GlobalOptions, ["serve", "host"]);
    const renderer = createServeHostRenderer(ctx.outputMode);
    const { layout, text, created } = await locateHostConfig();
    if (created) {
      renderer.created({
        file: layout.configFile,
        rootWorkspace: ROOT_WORKSPACE_NAME,
      });
    }
    ctx.logger.info("Read {file}; the host keeps its state in {state}", {
      file: layout.configFile,
      state: layout.stateDir,
    });
    const config = HostConfig.parse(text, layout);
    await runServeHost(config, { renderer, logger: ctx.logger });
  });

/** runs a host from a built config until it is stopped */
export async function runServeHost(
  config: HostConfig,
  out: {
    readonly renderer: ServeHostRenderer;
    readonly logger: Pick<Logger, "info" | "warn">;
  },
): Promise<void> {
  const { renderer, logger } = out;
  // systemd's default soft limit of 1024 is too low for a host of many running workspaces
  raiseOpenFileLimitAtStart(logger);
  const hostEnv = Deno.env.toObject();
  if (profileOptsOutOfTelemetry()) hostEnv.SWAMP_NO_TELEMETRY = "1";
  for (const name of withheldServeSettings(hostEnv)) {
    logger.warn(
      "{name} is set but not passed to any workspace's serve: each workspace's serve settings come from its own repo, such as its .swamp/serve.yaml",
      { name },
    );
  }

  // the children are pinned to the same two folders, so the root writes the same registry
  const swampHome = resolve(getSwampDataDir());
  const configDir = resolve(getSwampConfigDir());
  const pinnedDirs = { swampHome, configDir, cwd: Deno.cwd() };
  const childEnv = hostChildEnv(hostEnv, pinnedDirs);
  const startedBy = await resolveHostStartedBy(
    defaultHostStartedByDeps((name) => hostEnv[name]),
  );
  const workspaceStore = hostWorkspaceStore({
    dataDir: swampHome,
    configDir,
  });
  const configuredParent = hostConfiguredParent(configDir);
  const signIns = hostSignIns({
    config,
    childEnv,
    cwd: swampHome,
    logger,
  });
  const host = await startServeHost({
    config,
    processPort: DENO_SERVE_PROCESS_PORT,
    childEnv,
    workspaceStore,
    configuredParent,
    rootWorkspace: async () => {
      const root = await resolveRootWorkspace({
        stateDir: config.stateDir,
        store: workspaceStore,
        configSource: config.source,
        location: rootWorkspaceLocation({
          dataDir: swampHome,
          configuredParent,
        }),
        creator: childRootWorkspaceCreator({ env: childEnv, cwd: swampHome }),
      });
      // before the root's serve holds its data, where even an ended sign-in can be made anew
      await signIns.repair(root.folder);
      return root;
    },
    onWorkspaceChange: (change) => renderer.workspacesChanged(change),
    pinnedDirs,
    startedBy,
    // through the launcher's allowlist, so a shell that set the started-by marker by hand keeps no credentials
    launchEnv: startedBy === "detached"
      ? detachedHostEnv(hostEnv, {
        os: Deno.build.os,
        cwd: Deno.cwd(),
        swampHome,
        configDir,
      })
      : undefined,
  });
  if (host.rootWorkspace !== null) {
    renderer.rootWorkspace({
      ...host.rootWorkspace,
      serveConfig: join(host.rootWorkspace.folder, SERVE_CONFIG_PATH),
    });
  }

  renderer.listening({
    host: host.hostname,
    port: host.port,
    url: listeningUrl(config.protocol, host.hostname, host.port),
    address: config.address,
    root: config.root !== null || host.rootWorkspace !== null,
    rootWorkspace: host.rootWorkspace?.name ?? null,
    workspaces: host.workspaces.length,
  });
  const stopRenewal = signIns.start(host.rootWorkspace?.folder ?? null);
  let reason: HostShutdownReason;
  try {
    reason = await serveUntilStopped(
      host,
      PROCESS_STOP_SIGNALS,
      startedBy === "detached" ? relayGone() : undefined,
    );
  } finally {
    await stopRenewal();
  }
  if (reason === "lost") {
    throw new UserError(
      "The log relay of this detached serve host exited, so the host stopped its workspaces and exits without recording a stop.",
    );
  }
  renderer.stopped();
}

/** a detached host's stdin is a pipe its relay never writes, so end of file means the relay is gone */
function relayGone(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  // never rejects, and is not awaited: after a clean stop the open pipe must not hold the process
  void watchStdinClose(() => Deno.stdin.readable, resolve);
  return promise;
}

export function listeningUrl(
  protocol: string,
  hostname: string,
  port: number,
): string {
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `${protocol}://${host}:${port}`;
}

export interface StopSignals {
  /** the returned function unregisters the listener */
  onStop(listener: () => void): () => void;
  /** the returned function unregisters the listener */
  onReload(listener: () => void): () => void;
}

// SIGHUP reloads where it reloads plain serve; at a terminal it is a hangup
function hangupReloads(): boolean {
  return reloadsOnHangup({
    os: Deno.build.os,
    hotReload: false,
    stdinIsTerminal: Deno.stdin.isTerminal(),
  });
}

function addPosixListener(
  signal: Deno.Signal,
  listener: () => void,
): () => void {
  Deno.addSignalListener(signal, listener);
  return () => {
    try {
      Deno.removeSignalListener(signal, listener);
    } catch {
      // already removed
    }
  };
}

// a second Ctrl+C exits at once
export const PROCESS_STOP_SIGNALS: StopSignals = {
  onStop(listener) {
    const handle = registerShutdownHandler({
      handler: listener,
      includePosixSignals: Deno.build.os === "windows",
      forceExitOnRepeat: true,
    });
    const removers: Array<() => void> = [];
    if (Deno.build.os !== "windows") {
      removers.push(addPosixListener("SIGTERM", listener));
      if (!hangupReloads()) removers.push(addPosixListener("SIGHUP", listener));
    }
    return () => {
      handle.dispose();
      for (const remove of removers) remove();
    };
  },
  onReload(listener) {
    if (!hangupReloads()) return () => {};
    return addPosixListener("SIGHUP", listener);
  },
};

/**
 * the stop signals stay registered through the drain, so a second Ctrl+C
 * still ends a host whose children are slow to stop
 */
export async function serveUntilStopped(
  host: Pick<ServeHost, "reload" | "shutdown" | "finished" | "stopRequested">,
  signals: StopSignals,
  /** resolves when a detached host's log relay is gone */
  relayLost?: Promise<void>,
): Promise<HostShutdownReason> {
  const { promise: signalled, resolve: requestStop } = Promise
    .withResolvers<HostStopReason>();
  let stopping = false;
  // held through the drain, so a SIGHUP then is ignored rather than fatal
  const unregisterReload = signals.onReload(() => {
    if (!stopping) host.reload();
  });
  const unregister = signals.onStop(() => requestStop("stop"));
  let reason: HostShutdownReason = "stop";
  try {
    reason = await Promise.race([
      signalled,
      host.stopRequested,
      host.finished.then((): HostStopReason => "stop"),
      ...(relayLost === undefined
        ? []
        : [relayLost.then((): HostShutdownReason => "lost")]),
    ]);
  } finally {
    stopping = true;
    try {
      await host.shutdown(reason);
    } finally {
      unregister();
      unregisterReload();
    }
  }
  return reason;
}

/** the swamp dirs are read here, so the host and the children it pins to them agree */
export async function locateHostConfig(): Promise<
  { layout: HostLayout; text: string; created: boolean }
> {
  return await locateHostYaml({
    configDir: resolve(getSwampConfigDir()),
    dataDir: resolve(getSwampDataDir()),
  });
}

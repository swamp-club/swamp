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

import { resolve } from "@std/path";
import {
  getSwampConfigDir,
  getSwampDataDir,
} from "../infrastructure/persistence/paths.ts";
import type { LaunchedHost } from "./host/detached_host_launcher.ts";
import { hostLayout, hostLogFile } from "./host/host_layout.ts";
import { HOST_LOG_RELAY_MARKER, relayHostLog } from "./host/host_log_relay.ts";
import { swampInvocation } from "./swamp_invocation.ts";

export interface DetachedLaunchOptions {
  /** the host's whole environment: the child starts with nothing else */
  readonly env: Record<string, string>;
  /** never a repo: the host outlives whatever folder it was started from */
  readonly cwd: string;
  readonly os?: typeof Deno.build.os;
  /** the swamp to start, captured before an update swapped the binary; this process's own when absent */
  readonly execPath?: string;
}

/** the relay and the host it starts, in their own session, or under a console no one sees on Windows */
export function launchDetachedHost(
  options: DetachedLaunchOptions,
): LaunchedHost {
  // a fresh SWAMP_HOME may not exist yet, and a missing cwd fails the spawn
  Deno.mkdirSync(options.cwd, { recursive: true });
  const self = swampInvocation([HOST_LOG_RELAY_MARKER], options.execPath);
  const windows = (options.os ?? Deno.build.os) === "windows";
  // a detached Windows process has no console, so every child it started would open a visible one
  const [command, args] = windows
    ? ["conhost.exe", ["--headless", self.execPath, ...self.args]]
    : [self.execPath, self.args];
  const child = new Deno.Command(command, {
    args,
    env: options.env,
    clearEnv: true,
    cwd: options.cwd,
    stdin: "null",
    stdout: "null",
    stderr: "null",
    detached: true,
  }).spawn();
  let exited = false;
  child.status.then(
    () => exited = true,
    () => exited = true,
  );
  // it outlives the launcher, which never waits on it
  child.unref();
  return { pid: child.pid, exited: () => exited };
}

/** the relay's process: the launcher gave it the host's whole environment */
export async function runHostLogRelayMain(): Promise<number> {
  const stateDir = hostLayout({
    configDir: resolve(getSwampConfigDir()),
    dataDir: resolve(getSwampDataDir()),
  }).stateDir;
  const invocation = swampInvocation(["serve", "host"]);
  return await relayHostLog({
    logPath: hostLogFile(stateDir),
    // stdin is never written: it closes only when this relay dies, which the host reads as a lost log
    spawn: () =>
      new Deno.Command(invocation.execPath, {
        args: invocation.args,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn(),
  });
}

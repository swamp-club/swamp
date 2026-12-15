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

import { dirname } from "@std/path";
import {
  LOG_ROLL_BYTES,
  type OpenLog,
  openLog,
  rollOpenLog,
} from "../../infrastructure/logging/rolling_log_file.ts";

/** argv[0] of the relay a launcher starts detached; it runs none of the CLI */
export const HOST_LOG_RELAY_MARKER = "__swamp_host_log_relay";
/** the host's log carries its workspaces' tagged lines, as their own logs do */
export const HOST_LOG_MODE = 0o600;

export function isHostLogRelayInvocation(args: readonly string[]): boolean {
  return args[0] === HOST_LOG_RELAY_MARKER;
}

export interface RelayedHost {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly status: Promise<{ readonly code: number }>;
}

export interface HostLogRelayOptions {
  readonly logPath: string;
  /** the host keeps its stdin pipe open for as long as this relay lives */
  readonly spawn: () => RelayedHost;
  readonly capBytes?: number;
}

/** copies the host's stdout and stderr into its rolled log, and returns the host's exit code */
export async function relayHostLog(
  options: HostLogRelayOptions,
): Promise<number> {
  const capBytes = options.capBytes ?? LOG_ROLL_BYTES;
  const logOptions = { capBytes, mode: HOST_LOG_MODE };
  await Deno.mkdir(dirname(options.logPath), { recursive: true });
  // two launchers starting at once run two relays; the loser's host exits
  // within the lock retry, so a roll that races the other relay is only late
  let log: OpenLog = await openLog(options.logPath, logOptions);
  let writes = Promise.resolve();
  const write = (chunk: Uint8Array): Promise<void> => {
    writes = writes.then(async () => {
      let offset = 0;
      while (offset < chunk.length) {
        offset += await log.file.write(chunk.subarray(offset));
      }
      log = { file: log.file, size: log.size + chunk.length };
      if (log.size > capBytes) {
        log = await rollOpenLog(log, options.logPath, logOptions);
      }
    }).catch(() => {});
    return writes;
  };
  const note = (line: string) =>
    write(
      new TextEncoder().encode(
        `${new Date().toISOString()} [host-log-relay] ${line}\n`,
      ),
    );
  try {
    let host: RelayedHost;
    try {
      host = options.spawn();
    } catch (error) {
      await note(
        `Could not start swamp serve host: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 1;
    }
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      try {
        for await (const chunk of stream) await write(chunk);
      } catch { /* the host closed its end */ }
    };
    const [, , status] = await Promise.all([
      pump(host.stdout),
      pump(host.stderr),
      host.status,
    ]);
    return status.code;
  } finally {
    await writes;
    try {
      log.file.close();
    } catch { /* already closed */ }
  }
}

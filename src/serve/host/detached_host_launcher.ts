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

import {
  type HostRecordView,
  type HostVerdict,
  hostVerdict,
} from "../../domain/serve/attached_start.ts";
import { launchWaitVerdict } from "../../domain/serve/detached_host.ts";
import { HOST_LOCK_RETRY_MS } from "../../infrastructure/persistence/host_state_lock.ts";

export const LAUNCH_POLL_MS = 250;
export const LOG_TAIL_LINES = 20;
const LOG_TAIL_BYTES = 64 * 1024;

export interface LaunchedHost {
  readonly pid: number;
  exited(): boolean;
}

export type DetachedStartOutcome =
  | { readonly kind: "listening" }
  | Extract<HostVerdict, { kind: "refuse" }>
  /** the process could not be started at all */
  | { readonly kind: "unstarted"; readonly reason: string }
  | {
    readonly kind: "fail";
    readonly why: "exited" | "timeout";
    readonly logTail: readonly string[];
  };

export interface DetachedHostLauncherDeps {
  readonly version: string;
  readonly readHostRecord: () => Promise<HostRecordView>;
  /** one tryLock of .host-lock, released at once; true while another process holds it */
  readonly probeHostLock: () => Promise<boolean>;
  readonly launch: () => LaunchedHost;
  readonly readLogTail: () => Promise<readonly string[]>;
  /** rejects once `signal` aborts */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => Date;
  readonly signal: AbortSignal;
}

/** starts a detached host and waits until a host, this one or a race's winner, listens */
export async function startDetachedHost(
  deps: DetachedHostLauncherDeps,
): Promise<DetachedStartOutcome> {
  let launched: LaunchedHost;
  try {
    launched = deps.launch();
  } catch (error) {
    return {
      kind: "unstarted",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const started = deps.now().getTime();
  let heldSince: number | null = null;
  while (true) {
    const record = await deps.readHostRecord();
    const now = deps.now().getTime();
    const heldLongEnough = () =>
      heldSince !== null && now - heldSince >= HOST_LOCK_RETRY_MS;
    // a starting record is waited on until the launch's own deadline
    let host = hostVerdict({
      record,
      waitedEnough: false,
      version: deps.version,
    });
    if (host.kind === "probe-lock") {
      const held = await deps.probeHostLock();
      heldSince = held ? heldSince ?? now : null;
      host = hostVerdict({
        record,
        hostLockHeld: held,
        waitedEnough: heldLongEnough(),
        version: deps.version,
      });
    } else {
      heldSince = null;
    }
    if (host.kind === "probe-lock") {
      throw new Error("the host lock was probed and still asked for");
    }
    if (host.kind === "restart") {
      throw new Error("a launch wait asked for no restart and was given one");
    }
    const verdict = launchWaitVerdict({
      host,
      launchedExited: launched.exited(),
      elapsedMs: now - started,
    });
    switch (verdict.kind) {
      case "attach":
        return { kind: "listening" };
      case "refuse":
        return verdict;
      case "fail":
        return {
          kind: "fail",
          why: verdict.why,
          logTail: await deps.readLogTail(),
        };
      case "wait":
        await deps.sleep(LAUNCH_POLL_MS, deps.signal);
    }
  }
}

/** the last lines of the host's log; none when it cannot be read */
export async function readLogTail(
  path: string,
  lines: number = LOG_TAIL_LINES,
): Promise<string[]> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch {
    return [];
  }
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    await file.seek(start, Deno.SeekMode.Start);
    const buffer = new Uint8Array(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = await file.read(buffer.subarray(read));
      if (n === null) break;
      read += n;
    }
    const text = new TextDecoder().decode(buffer.subarray(0, read));
    const all = text.split(/\r?\n/);
    // a tail cut mid-file starts mid-line
    if (start > 0) all.shift();
    while (all.length > 0 && all[all.length - 1] === "") all.pop();
    return all.slice(-lines);
  } catch {
    return [];
  } finally {
    file.close();
  }
}

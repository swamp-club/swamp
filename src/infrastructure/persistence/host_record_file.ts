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

import { join } from "@std/path";
import {
  type HostProcessProbe,
  HostRecord,
} from "../../domain/serve/host_record.ts";
import { processStartedAtMs } from "../../domain/serve/process_start.ts";
import { windowsProcessStart } from "../daemon/windows_process_probe.ts";
import { linuxBootClock, processStateOf } from "../runtime/process_ancestry.ts";
import { isProcessGone } from "../runtime/process.ts";
import { atomicWriteTextFile } from "./atomic_write.ts";

export const HOST_RECORD_FILE = "host.record.json";

export function hostRecordPath(stateDir: string): string {
  return join(stateDir, HOST_RECORD_FILE);
}

export async function writeHostRecord(
  stateDir: string,
  record: HostRecord,
): Promise<void> {
  await atomicWriteTextFile(hostRecordPath(stateDir), record.toJson());
}

export type HostRecordRead =
  | { readonly kind: "found"; readonly record: HostRecord }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string };

export async function readHostRecord(
  stateDir: string,
): Promise<HostRecordRead> {
  let text: string;
  try {
    text = await Deno.readTextFile(hostRecordPath(stateDir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { kind: "absent" };
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: "unreadable", reason };
  }
  const parsed = HostRecord.parse(text);
  return parsed.kind === "parsed"
    ? { kind: "found", record: parsed.record }
    : { kind: "unreadable", reason: parsed.reason };
}

/** undefined where the platform, or hidepid, keeps it from being read */
export function processStartOf(pid: number): string | undefined {
  return Deno.build.os === "windows"
    ? windowsProcessStart(pid)
    : processStateOf(pid)?.startTime;
}

/** epoch ms of a start token this machine's probe wrote */
export function processStartedAt(token: string): number | undefined {
  return processStartedAtMs(token, linuxBootClock);
}

export function currentProcessStart(): string | undefined {
  return processStartOf(Deno.pid);
}

export function probeHostProcess(pid: number): HostProcessProbe {
  if (Deno.build.os !== "windows") {
    const state = processStateOf(pid);
    if (state !== undefined) {
      return {
        present: true,
        zombie: state.zombie,
        startTime: state.startTime,
      };
    }
  }
  if (isProcessGone(pid)) return { present: false };
  const startTime = processStartOf(pid);
  return startTime === undefined
    ? { present: true }
    : { present: true, startTime };
}

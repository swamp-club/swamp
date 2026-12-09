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

import { getLogger } from "@logtape/logtape";

const logger = getLogger(["daemon", "process-probe"]);

export interface Kernel32Probe {
  OpenProcess(access: number, inherit: number, pid: number): Deno.PointerValue;
  GetExitCodeProcess(process: Deno.PointerValue, code: BufferSource): number;
  GetProcessTimes(
    process: Deno.PointerValue,
    creation: BufferSource,
    exit: BufferSource,
    kernel: BufferSource,
    user: BufferSource,
  ): number;
  CloseHandle(handle: Deno.PointerValue): number;
}

const KERNEL32_SYMBOLS = {
  OpenProcess: { parameters: ["u32", "i32", "u32"], result: "pointer" },
  GetExitCodeProcess: { parameters: ["pointer", "buffer"], result: "i32" },
  GetProcessTimes: {
    parameters: ["pointer", "buffer", "buffer", "buffer", "buffer"],
    result: "i32",
  },
  CloseHandle: { parameters: ["pointer"], result: "i32" },
} as const;

export const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
export const STILL_ACTIVE = 259;

/** a live process's creation time as FILETIME ticks; undefined once it is gone or cannot be opened */
export function probeProcess(
  kernel32: Kernel32Probe,
  pid: number,
): string | undefined {
  const process = kernel32.OpenProcess(
    PROCESS_QUERY_LIMITED_INFORMATION,
    0,
    pid,
  );
  if (process === null) return undefined;
  try {
    const code = new Uint32Array(1);
    if (kernel32.GetExitCodeProcess(process, code) === 0) return undefined;
    if (code[0] !== STILL_ACTIVE) return undefined;
    const creation = new BigUint64Array(1);
    const unused = () => new BigUint64Array(1);
    if (
      kernel32.GetProcessTimes(
        process,
        creation,
        unused(),
        unused(),
        unused(),
      ) === 0
    ) {
      return undefined;
    }
    return creation[0].toString();
  } finally {
    kernel32.CloseHandle(process);
  }
}

let kernel32Probe: Kernel32Probe | null | undefined;

function loadKernel32(): Kernel32Probe | null {
  if (kernel32Probe === undefined) {
    try {
      kernel32Probe = Deno.dlopen("kernel32.dll", KERNEL32_SYMBOLS).symbols;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.debug`Process probe unavailable (${reason})`;
      kernel32Probe = null;
    }
  }
  return kernel32Probe;
}

export type ProcessStartProbe = (pid: number) => string | undefined;

export function windowsProcessStart(
  pid: number,
  load: () => Kernel32Probe | null = loadKernel32,
): string | undefined {
  const kernel32 = load();
  if (kernel32 === null) return undefined;
  try {
    return probeProcess(kernel32, pid);
  } catch {
    return undefined;
  }
}

/** a recorded start that differs means the pid now belongs to another process */
export function isRecordedProcess(
  probe: ProcessStartProbe,
  pid: number,
  recordedStart: string | undefined,
): boolean {
  const start = probe(pid);
  if (start === undefined) return false;
  return recordedStart === undefined || recordedStart === start;
}

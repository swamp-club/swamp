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

import { assertEquals } from "@std/assert";
import {
  isRecordedProcess,
  type Kernel32Probe,
  probeProcess,
  STILL_ACTIVE,
  windowsProcessStart,
} from "./windows_process_probe.ts";

function kernel32(
  processes: Map<number, { exitCode: number; created: bigint }>,
): Kernel32Probe & { closed: number } {
  const handles = new Map<number, number>();
  let next = 1;
  const probe = {
    closed: 0,
    OpenProcess(_access: number, _inherit: number, pid: number) {
      if (!processes.has(pid)) return null;
      const handle = next++;
      handles.set(handle, pid);
      return Deno.UnsafePointer.create(BigInt(handle));
    },
    GetExitCodeProcess(process: Deno.PointerValue, code: BufferSource) {
      const pid = handles.get(Number(Deno.UnsafePointer.value(process)))!;
      (code as Uint32Array)[0] = processes.get(pid)!.exitCode;
      return 1;
    },
    GetProcessTimes(process: Deno.PointerValue, creation: BufferSource) {
      const pid = handles.get(Number(Deno.UnsafePointer.value(process)))!;
      (creation as BigUint64Array)[0] = processes.get(pid)!.created;
      return 1;
    },
    CloseHandle() {
      probe.closed++;
      return 1;
    },
  };
  return probe;
}

Deno.test("probeProcess: a live process answers with its creation time and the handle is closed", () => {
  const k = kernel32(
    new Map([[42, { exitCode: STILL_ACTIVE, created: 134413116848380053n }]]),
  );
  assertEquals(probeProcess(k, 42), "134413116848380053");
  assertEquals(k.closed, 1);
});

Deno.test("probeProcess: an exited or missing process answers undefined", () => {
  const k = kernel32(new Map([[42, { exitCode: 0, created: 1n }]]));
  assertEquals(probeProcess(k, 42), undefined);
  assertEquals(probeProcess(k, 43), undefined);
});

Deno.test("windowsProcessStart: answers undefined where kernel32 cannot be loaded", () => {
  assertEquals(windowsProcessStart(42, () => null), undefined);
});

Deno.test("isRecordedProcess: a pid now held by another process is not the recorded one", () => {
  const probe = (pid: number) => pid === 42 ? "200" : undefined;
  assertEquals(isRecordedProcess(probe, 42, "200"), true);
  assertEquals(isRecordedProcess(probe, 42, "100"), false);
  assertEquals(isRecordedProcess(probe, 42, undefined), true);
  assertEquals(isRecordedProcess(probe, 43, "200"), false);
});

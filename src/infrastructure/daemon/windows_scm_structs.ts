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

import { markErrorPaths, UserError } from "../../domain/errors.ts";
import { quoteWindowsArg } from "./windows_task_xml.ts";

// Layouts are x64 only: swamp ships no other Windows target.

export const SERVICE_WIN32_OWN_PROCESS = 0x10;
export const SERVICE_AUTO_START = 2;
export const SERVICE_ERROR_NORMAL = 1;

export const ServiceState = {
  stopped: 1,
  startPending: 2,
  stopPending: 3,
  running: 4,
  continuePending: 5,
  pausePending: 6,
  paused: 7,
} as const;

export const SERVICE_ACCEPT_STOP = 0x1;
export const SERVICE_ACCEPT_PRESHUTDOWN = 0x100;

export const ServiceControl = {
  stop: 0x1,
  interrogate: 0x4,
  shutdown: 0x5,
  preshutdown: 0xf,
} as const;

/** the user-defined control that asks the supervisor to restart its child */
export const SERVICE_CONTROL_RESTART_CHILD = 128;

export const SC_MANAGER_CONNECT = 0x1;
export const SC_MANAGER_CREATE_SERVICE = 0x2;
export const SERVICE_QUERY_STATUS = 0x4;
export const SERVICE_START = 0x10;
export const SERVICE_STOP = 0x20;
export const SERVICE_USER_DEFINED_CONTROL = 0x100;
export const SERVICE_CHANGE_CONFIG = 0x2;
export const DELETE = 0x10000;
export const WRITE_DAC = 0x40000;
export const READ_CONTROL = 0x20000;

export const ServiceConfigInfo = {
  description: 1,
  failureActions: 2,
  delayedAutoStart: 3,
  failureActionsFlag: 4,
  preshutdownInfo: 7,
} as const;

export const SC_ACTION_RESTART = 1;
export const SC_STATUS_PROCESS_INFO = 0;
export const DACL_SECURITY_INFORMATION = 0x4;
export const SDDL_REVISION_1 = 1;

export const ERROR_SERVICE_SPECIFIC_ERROR = 1066;

/**
 * Query and interrogate for any signed-in account; starting, stopping and the
 * restart control for SYSTEM and Administrators alone, so a user cannot bounce
 * the daemon. The default descriptor grants Interactive Users the user control.
 */
export const SERVICE_SECURITY_SDDL = "D:" +
  "(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)" +
  "(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)" +
  "(A;;CCLCSWLORC;;;AU)";

export type ScmFailure =
  | "access_denied"
  | "does_not_exist"
  | "not_active"
  | "already_running"
  | "not_started_by_scm"
  | "marked_for_delete"
  | "already_exists"
  | "cannot_accept_control"
  | "other";

const SCM_FAILURES: ReadonlyMap<number, ScmFailure> = new Map([
  [5, "access_denied"],
  [1056, "already_running"],
  [1060, "does_not_exist"],
  [1061, "cannot_accept_control"],
  [1062, "not_active"],
  [1063, "not_started_by_scm"],
  [1072, "marked_for_delete"],
  [1073, "already_exists"],
]);

/** a Win32 error from a Service Control Manager call, named so callers never compare raw codes */
export class ScmError extends Error {
  readonly failure: ScmFailure;
  constructor(readonly operation: string, readonly code: number) {
    super(`${operation} failed with Windows error ${code}`);
    this.name = "ScmError";
    this.failure = SCM_FAILURES.get(code) ?? "other";
  }
}

/** a NUL-terminated UTF-16 string, as every W function takes */
export function toWide(text: string): Uint16Array<ArrayBuffer> {
  const buffer = new Uint16Array(text.length + 1);
  for (let i = 0; i < text.length; i++) buffer[i] = text.charCodeAt(i);
  return buffer;
}

export interface ServiceStatusRecord {
  readonly state: number;
  readonly controlsAccepted: number;
  /** 0 is success; any other value is reported as a service-specific error */
  readonly exitCode: number;
  readonly checkPoint: number;
  readonly waitHintMs: number;
}

/** SERVICE_STATUS: seven DWORDs */
export function encodeServiceStatus(
  status: ServiceStatusRecord,
): Uint32Array<ArrayBuffer> {
  return new Uint32Array([
    SERVICE_WIN32_OWN_PROCESS,
    status.state,
    status.controlsAccepted,
    status.exitCode === 0 ? 0 : ERROR_SERVICE_SPECIFIC_ERROR,
    status.exitCode >>> 0,
    status.checkPoint,
    status.waitHintMs,
  ]);
}

export const SERVICE_STATUS_PROCESS_BYTES = 36;

export interface ServiceProcessStatus {
  readonly state: number;
  /** 0 while the service has no process */
  readonly processId: number;
  readonly win32ExitCode: number;
  readonly serviceExitCode: number;
}

/** SERVICE_STATUS_PROCESS: the seven SERVICE_STATUS DWORDs, then the process id and flags */
export function decodeServiceStatusProcess(
  bytes: Uint8Array,
): ServiceProcessStatus {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    state: view.getUint32(4, true),
    win32ExitCode: view.getUint32(12, true),
    serviceExitCode: view.getUint32(16, true),
    processId: view.getUint32(28, true),
  };
}

/** SC_ACTION[]: { Type, Delay } DWORD pairs */
export function encodeScActions(
  actions: readonly { type: number; delayMs: number }[],
): Uint32Array<ArrayBuffer> {
  const buffer = new Uint32Array(actions.length * 2);
  actions.forEach((action, i) => {
    buffer[i * 2] = action.type;
    buffer[i * 2 + 1] = action.delayMs;
  });
  return buffer;
}

/**
 * SERVICE_FAILURE_ACTIONSW: dwResetPeriod, 4 bytes of padding, lpRebootMsg,
 * lpCommand, cActions, 4 bytes of padding, lpsaActions; the reboot message and
 * command stay null, which leaves them unchanged.
 */
export function encodeFailureActions(
  resetPeriodSeconds: number,
  actionCount: number,
  actionsPointer: bigint,
): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(40);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, resetPeriodSeconds, true);
  view.setUint32(24, actionCount, true);
  view.setBigUint64(32, actionsPointer, true);
  return bytes;
}

/** the one-DWORD configs: the failure-actions flag, delayed auto-start, the preshutdown timeout */
export function encodeDword(value: number): Uint32Array<ArrayBuffer> {
  return new Uint32Array([value]);
}

/** SERVICE_DESCRIPTIONW and other single-pointer structs */
export function encodePointer(pointer: bigint): BigUint64Array<ArrayBuffer> {
  return new BigUint64Array([pointer]);
}

/** SERVICE_TABLE_ENTRYW[2]: this service's name and ServiceMain, then the null entry that ends the table */
export function encodeServiceTable(
  namePointer: bigint,
  serviceMainPointer: bigint,
): BigUint64Array<ArrayBuffer> {
  return new BigUint64Array([namePointer, serviceMainPointer, 0n, 0n]);
}

/**
 * The binary is always quoted: an unquoted path with a space is the classic
 * hijack, where Windows runs C:\Program.exe instead. ImagePath is
 * REG_EXPAND_SZ, so a % would be read as an environment variable.
 */
export function renderServiceImagePath(
  binaryPath: string,
  args: readonly string[],
): string {
  for (const path of [binaryPath, ...args]) {
    if (path.includes("%") || path.includes('"')) {
      throw markErrorPaths(
        new UserError(
          `Windows would misread the ${
            path.includes("%") ? "%" : "double quote"
          } in ${path} when it starts the service. Install swamp, or set ProgramData, to a path without one, then run enable again.`,
        ),
        [path],
      );
    }
  }
  return [`"${binaryPath}"`, ...args.map(quoteWindowsArg)].join(" ");
}

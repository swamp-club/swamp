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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { UserError } from "../../domain/errors.ts";
import {
  decodeServiceStatusProcess,
  encodeFailureActions,
  encodeScActions,
  encodeServiceStatus,
  encodeServiceTable,
  ERROR_SERVICE_SPECIFIC_ERROR,
  renderServiceImagePath,
  ScmError,
  SERVICE_ACCEPT_PRESHUTDOWN,
  SERVICE_ACCEPT_STOP,
  SERVICE_SECURITY_SDDL,
  SERVICE_WIN32_OWN_PROCESS,
  ServiceState,
  toWide,
} from "./windows_scm_structs.ts";
import { parseSddl } from "./windows_binary_trust.ts";

Deno.test("encodeServiceStatus: writes the seven SERVICE_STATUS fields in order", () => {
  const status = encodeServiceStatus({
    state: ServiceState.stopPending,
    controlsAccepted: 0,
    exitCode: 0,
    checkPoint: 3,
    waitHintMs: 70_000,
  });
  assertEquals(
    [...status],
    [SERVICE_WIN32_OWN_PROCESS, ServiceState.stopPending, 0, 0, 0, 3, 70_000],
  );
});

Deno.test("encodeServiceStatus: reports a non-zero exit as a service-specific error", () => {
  const status = encodeServiceStatus({
    state: ServiceState.stopped,
    controlsAccepted: 0,
    exitCode: 7,
    checkPoint: 0,
    waitHintMs: 0,
  });
  assertEquals(status[3], ERROR_SERVICE_SPECIFIC_ERROR);
  assertEquals(status[4], 7);
});

Deno.test("encodeServiceStatus: a running service accepts stop and preshutdown", () => {
  const status = encodeServiceStatus({
    state: ServiceState.running,
    controlsAccepted: SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_PRESHUTDOWN,
    exitCode: 0,
    checkPoint: 0,
    waitHintMs: 0,
  });
  assertEquals(status[2], 0x101);
});

Deno.test("decodeServiceStatusProcess: reads state, exit codes and the process id", () => {
  const bytes = new Uint8Array(36);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, SERVICE_WIN32_OWN_PROCESS, true);
  view.setUint32(4, ServiceState.running, true);
  view.setUint32(12, ERROR_SERVICE_SPECIFIC_ERROR, true);
  view.setUint32(16, 9, true);
  view.setUint32(28, 4242, true);
  assertEquals(decodeServiceStatusProcess(bytes), {
    state: ServiceState.running,
    win32ExitCode: ERROR_SERVICE_SPECIFIC_ERROR,
    serviceExitCode: 9,
    processId: 4242,
  });
});

Deno.test("encodeFailureActions: lays out SERVICE_FAILURE_ACTIONSW with x64 padding", () => {
  const bytes = encodeFailureActions(86_400, 3, 0x1122334455667788n);
  const view = new DataView(bytes.buffer);
  assertEquals(bytes.byteLength, 40);
  assertEquals(view.getUint32(0, true), 86_400);
  assertEquals(view.getBigUint64(8, true), 0n, "reboot message left unchanged");
  assertEquals(view.getBigUint64(16, true), 0n, "command left unchanged");
  assertEquals(view.getUint32(24, true), 3);
  assertEquals(view.getBigUint64(32, true), 0x1122334455667788n);
});

Deno.test("encodeScActions: one type and delay pair per action", () => {
  assertEquals(
    [...encodeScActions([{ type: 1, delayMs: 10_000 }, {
      type: 1,
      delayMs: 20_000,
    }])],
    [1, 10_000, 1, 20_000],
  );
});

Deno.test("encodeServiceTable: ends with the null entry the dispatcher stops at", () => {
  assertEquals([...encodeServiceTable(10n, 20n)], [10n, 20n, 0n, 0n]);
});

Deno.test("toWide: is NUL-terminated UTF-16", () => {
  assertEquals([...toWide("ab")], [0x61, 0x62, 0]);
});

Deno.test("ScmError: names the failures callers act on", () => {
  assertEquals(new ScmError("OpenSCManagerW", 5).failure, "access_denied");
  assertEquals(new ScmError("OpenServiceW", 1060).failure, "does_not_exist");
  assertEquals(
    new ScmError("CreateServiceW", 1072).failure,
    "marked_for_delete",
  );
  assertEquals(new ScmError("CreateServiceW", 1073).failure, "already_exists");
  assertEquals(new ScmError("ControlService", 1062).failure, "not_active");
  assertEquals(new ScmError("X", 1063).failure, "not_started_by_scm");
  assertEquals(new ScmError("X", 87).failure, "other");
});

Deno.test("renderServiceImagePath: always quotes the binary, so Windows cannot run C:\\Program.exe", () => {
  assertEquals(
    renderServiceImagePath("C:\\swamp\\swamp.exe", ["daemon-supervisor"]),
    '"C:\\swamp\\swamp.exe" daemon-supervisor',
  );
  assertEquals(
    renderServiceImagePath("C:\\Program Files\\swamp\\swamp.exe", [
      "daemon-supervisor",
      "--service",
      "serve",
      "C:\\ProgramData\\swamp\\daemons\\serve\\spec.json",
    ]),
    '"C:\\Program Files\\swamp\\swamp.exe" daemon-supervisor --service serve C:\\ProgramData\\swamp\\daemons\\serve\\spec.json',
  );
});

Deno.test("renderServiceImagePath: refuses a % the SCM would expand and a quote it would misparse", () => {
  const percent = assertThrows(
    () => renderServiceImagePath("C:\\100%\\swamp.exe", []),
    UserError,
  );
  assertStringIncludes(percent.message, "%");
  assertThrows(
    () => renderServiceImagePath("C:\\swamp\\swamp.exe", ['C:\\a"b']),
    UserError,
  );
});

Deno.test("SERVICE_SECURITY_SDDL: signed-in users can query but not start, stop or send the restart control", () => {
  const sd = parseSddl(SERVICE_SECURITY_SDDL);
  const rightsOf = (sid: string) =>
    sd.aces.find((ace) => ace.sid === sid)?.mask;
  const SERVICE_START = 0x10;
  const SERVICE_STOP = 0x20;
  const SERVICE_USER_DEFINED_CONTROL = 0x100;
  const SERVICE_QUERY_STATUS = 0x4;
  const user = rightsOf("S-1-5-11") ?? 0;
  assertEquals(user & SERVICE_QUERY_STATUS, SERVICE_QUERY_STATUS);
  assertEquals(
    user & (SERVICE_START | SERVICE_STOP | SERVICE_USER_DEFINED_CONTROL),
    0,
  );
  for (const sid of ["S-1-5-18", "S-1-5-32-544"]) {
    const admin = rightsOf(sid) ?? 0;
    assertEquals(
      admin & (SERVICE_START | SERVICE_STOP | SERVICE_USER_DEFINED_CONTROL),
      SERVICE_START | SERVICE_STOP | SERVICE_USER_DEFINED_CONTROL,
    );
  }
  assertEquals(sd.aces.length, 3, "no other principal is granted anything");
});

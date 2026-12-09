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

import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { assertPathEquals } from "../persistence/path_test_helpers.ts";
import {
  daemonFiles,
  parseSupervisorPidRecord,
  parseSupervisorSpec,
  renderSupervisorPidRecord,
  renderSupervisorSpec,
  type SupervisorSpec,
  windowsDaemonBaseDir,
} from "./windows_supervisor_spec.ts";

const spec: SupervisorSpec = {
  version: 1,
  binaryPath: "C:\\Program Files\\swamp\\swamp.exe",
  args: ["serve", "--repo-dir", "C:\\Users\\a b\\repo", "--label", 'x="y"'],
  env: { SWAMP_HOME: "C:\\Users\\a b\\.swamp" },
  workingDirectory: "C:\\Users\\a b\\repo",
  restart: "always",
  restartDelaySeconds: 10,
  stopTimeoutSeconds: 60,
};

Deno.test("parseSupervisorSpec: reads back what renderSupervisorSpec wrote", () => {
  assertEquals(
    parseSupervisorSpec(renderSupervisorSpec(spec), "spec.json"),
    spec,
  );
});

Deno.test("parseSupervisorSpec: refuses text that is not JSON", () => {
  const error = assertThrows(
    () => parseSupervisorSpec("{nope", "C:\\d\\spec.json"),
    UserError,
  );
  assertEquals(error.message.includes("C:\\d\\spec.json"), true);
});

Deno.test("parseSupervisorSpec: refuses a hand-edited spec with an unknown field or wrong type", () => {
  for (
    const raw of [
      { ...spec, extra: true },
      { ...spec, restart: "sometimes" },
      { ...spec, args: "serve" },
      { ...spec, version: 2 },
      { ...spec, restartDelaySeconds: -1 },
      { ...spec, binaryPath: "" },
    ]
  ) {
    assertThrows(
      () => parseSupervisorSpec(JSON.stringify(raw), "spec.json"),
      UserError,
      "is malformed",
    );
  }
});

Deno.test("parseSupervisorPidRecord: round-trips and rejects junk", () => {
  const record = {
    supervisorPid: 10,
    supervisorStart: "123",
    childPid: 11,
    childStart: "124",
  };
  assertEquals(
    parseSupervisorPidRecord(renderSupervisorPidRecord(record)),
    record,
  );
  assertEquals(parseSupervisorPidRecord("not json"), undefined);
  assertEquals(parseSupervisorPidRecord('{"supervisorPid":-1}'), undefined);
  assertEquals(parseSupervisorPidRecord("{}"), undefined);
});

Deno.test("daemonFiles: keeps every file of a daemon in its own directory", () => {
  const files = daemonFiles(join("base"), "serve-host");
  assertPathEquals(files.dir, join("base", "serve-host"));
  assertPathEquals(files.spec, join("base", "serve-host", "spec.json"));
  assertPathEquals(files.log, join("base", "serve-host", "serve-host.log"));
  assertPathEquals(
    files.stopRequest,
    join("base", "serve-host", "stop-requested"),
  );
  assertPathEquals(
    files.restartRequest,
    join("base", "serve-host", "restart-requested"),
  );
});

Deno.test("windowsDaemonBaseDir: sits under LOCALAPPDATA, whatever SWAMP_HOME says", () => {
  const env: Record<string, string> = {
    LOCALAPPDATA: join("profile", "AppData", "Local"),
    SWAMP_HOME: join("shared", "swamp"),
  };
  assertPathEquals(
    windowsDaemonBaseDir((name) => env[name]),
    join("profile", "AppData", "Local", "swamp", "daemons"),
  );
});

Deno.test("windowsDaemonBaseDir: refuses when LOCALAPPDATA is unset or empty", () => {
  assertThrows(() => windowsDaemonBaseDir(() => undefined), UserError);
  assertThrows(() => windowsDaemonBaseDir(() => ""), UserError);
});

Deno.test("parseSupervisorSpec: a JSON error does not quote the spec, which can hold secrets", () => {
  const error = assertThrows(
    () => parseSupervisorSpec('{"args":["--token","s3cr3t"', "spec.json"),
    UserError,
  );
  assertEquals(error.message.includes("s3cr3t"), false);
});

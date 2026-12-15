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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { errorPaths, UserError } from "../../domain/errors.ts";
import {
  ATTACHED_START_CAPABILITY,
  HOST_STARTED_BY_VARIABLE,
  type HostRecord,
} from "../../domain/serve/host_record.ts";
import {
  beginHostRecord,
  type HostRecordWrite,
  startedByFromEnv,
} from "./host_record_writer.ts";

const STATE = join("state");

function recording(failOn: (call: number) => boolean = () => false) {
  const written: HostRecord[] = [];
  let calls = 0;
  const write: HostRecordWrite = (_dir, record) => {
    calls++;
    if (failOn(calls)) return Promise.reject(new Error("disk full"));
    written.push(record);
    return Promise.resolve();
  };
  return { written, write };
}

Deno.test("beginHostRecord: writes starting with this process's pid, then listening, stopping and stopped", async () => {
  const { written, write } = recording();
  const writer = await beginHostRecord({
    stateDir: STATE,
    address: "http://127.0.0.1:8080",
    startedBy: "daemon",
    write,
  });
  assertEquals(writer.listened, false);
  await writer.listening();
  assertEquals(writer.listened, true);
  await writer.stopping("stop");
  await writer.stopped("stop");
  assertEquals(written.map((r) => [r.state, r.stopReason]), [
    ["starting", undefined],
    ["listening", undefined],
    ["stopping", "stop"],
    ["stopped", "stop"],
  ]);
  assertEquals(written[0].fields.pid, Deno.pid);
  assertEquals(written[0].fields.startedBy, "daemon");
  for (const record of written) {
    assertEquals(record.fields.capabilities, [ATTACHED_START_CAPABILITY]);
  }
});

Deno.test("beginHostRecord: a failed first write fails the start with a UserError naming the record", async () => {
  const { write } = recording((call) => call === 1);
  const error = await assertRejects(
    () =>
      beginHostRecord({
        stateDir: STATE,
        address: "http://127.0.0.1:8080",
        startedBy: "foreground",
        write,
      }),
    UserError,
  );
  assert(error.message.includes("host.record.json"), error.message);
  assert(error.message.includes("disk full"), error.message);
  assertEquals(errorPaths(error), [join(STATE, "host.record.json")]);
});

Deno.test("beginHostRecord: a later write that fails is not thrown, and listened still says the host listened", async () => {
  const { written, write } = recording((call) => call > 1);
  const writer = await beginHostRecord({
    stateDir: STATE,
    address: "http://127.0.0.1:8080",
    startedBy: "foreground",
    write,
  });
  await writer.listening();
  assertEquals(writer.listened, true);
  await writer.stopping("stop");
  await writer.stopped("restart");
  assertEquals(written.map((r) => r.state), ["starting"]);
});

Deno.test("startedByFromEnv: only the exact values daemon and detached are read, anything else is foreground", () => {
  const of = (value: string | undefined) =>
    startedByFromEnv((name) =>
      name === HOST_STARTED_BY_VARIABLE ? value : undefined
    );
  assertEquals(of("daemon"), "daemon");
  assertEquals(of("detached"), "detached");
  for (const value of [undefined, "", "Daemon", "Detached", "daemon "]) {
    assertEquals(of(value), "foreground", String(value));
  }
});

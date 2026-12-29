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
import { type HostProcessProbe, HostRecord } from "./host_record.ts";

const START = {
  pid: 4242,
  processStart: "1700000000",
  version: "20261211.0.0",
  capabilities: [],
  address: "http://127.0.0.1:8080",
  startedBy: "foreground",
} as const;

const probing = (process: HostProcessProbe) => (_pid: number) => process;

Deno.test("HostRecord.starting: begins in state starting with no stop reason", () => {
  const record = HostRecord.starting(START);
  assertEquals(record.state, "starting");
  assertEquals(record.stopReason, undefined);
  assertEquals(record.fields.pid, 4242);
});

Deno.test("HostRecord: moves starting, listening, stopping and stopped, carrying the reason", () => {
  const stopped = HostRecord.starting(START).listening().stopping("stop")
    .stopped("stop");
  assertEquals(stopped.state, "stopped");
  assertEquals(stopped.stopReason, "stop");
});

Deno.test("HostRecord.listening: only from starting", () => {
  const listening = HostRecord.starting(START).listening();
  assertThrows(() => listening.listening());
  assertThrows(() => listening.stopping("stop").listening());
});

Deno.test("HostRecord.stopping: refused once stopped", () => {
  const stopped = HostRecord.starting(START).stopped("restart");
  assertThrows(() => stopped.stopping("stop"));
});

Deno.test("HostRecord.parse: reads back what toJson wrote", () => {
  const record = HostRecord.starting(START).listening().stopping("restart");
  const parsed = HostRecord.parse(record.toJson());
  assertEquals(parsed.kind, "parsed");
  if (parsed.kind === "parsed") {
    assertEquals(parsed.record.fields, record.fields);
  }
});

Deno.test("HostRecord.parse: a record with no processStart reads", () => {
  const { processStart: _, ...rest } = START;
  const parsed = HostRecord.parse(
    JSON.stringify({ ...rest, state: "listening" }),
  );
  assertEquals(parsed.kind, "parsed");
  if (parsed.kind === "parsed") {
    assertEquals(parsed.record.fields.processStart, undefined);
  }
});

Deno.test("HostRecord.parse: unknown keys and capabilities from a newer host still read", () => {
  const parsed = HostRecord.parse(JSON.stringify({
    ...START,
    capabilities: ["attached-start", "something-later"],
    state: "listening",
    ownerCount: 3,
  }));
  assertEquals(parsed.kind, "parsed");
  if (parsed.kind === "parsed") {
    assertEquals(parsed.record.fields.capabilities, [
      "attached-start",
      "something-later",
    ]);
    assertEquals("ownerCount" in parsed.record.fields, false);
  }
});

Deno.test("HostRecord.parse: refuses text that is not JSON, a missing field, a bad state and a reason without a stop", () => {
  for (
    const text of [
      "{",
      JSON.stringify({ ...START }),
      JSON.stringify({ ...START, state: "dancing" }),
      JSON.stringify({ ...START, state: "listening", stopReason: "stop" }),
      JSON.stringify({ ...START, state: "stopped" }),
      JSON.stringify({ ...START, pid: -1, state: "starting" }),
      "null",
    ]
  ) {
    assertEquals(HostRecord.parse(text).kind, "invalid", text);
  }
});

Deno.test("HostRecord.judge: a stopped record is stopped whatever its process", () => {
  const stopped = HostRecord.starting(START).stopped("stop");
  assertEquals(stopped.judge(probing({ present: false })), "stopped");
  assertEquals(
    stopped.judge(probing({ present: true, startTime: START.processStart })),
    "stopped",
  );
});

Deno.test("HostRecord.judge: a gone pid, a zombie or another start time is stale, in any state short of stopped", () => {
  const records = [
    HostRecord.starting(START),
    HostRecord.starting(START).listening(),
    HostRecord.starting(START).stopping("stop"),
  ];
  for (const record of records) {
    assertEquals(record.judge(probing({ present: false })), "stale");
    assertEquals(
      record.judge(probing({ present: true, zombie: true })),
      "stale",
    );
    assertEquals(
      record.judge(probing({ present: true, startTime: "1800000000" })),
      "stale",
    );
  }
});

Deno.test("HostRecord.judge: the same pid and start time is live, and a start time missing on either side does not make it stale", () => {
  const record = HostRecord.starting(START).listening();
  assertEquals(
    record.judge(probing({ present: true, startTime: START.processStart })),
    "live",
  );
  assertEquals(record.judge(probing({ present: true })), "live");
  const { processStart: _, ...rest } = START;
  assertEquals(
    HostRecord.starting(rest).judge(
      probing({ present: true, startTime: "1800000000" }),
    ),
    "live",
  );
});

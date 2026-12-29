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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import {
  HostRecord,
  type HostRecordFields,
} from "../../domain/serve/host_record.ts";
import type { HostStatus } from "../../serve/host/host_status.ts";
import {
  renderHostStatus,
  renderHostStop,
  toHostStatusData,
} from "./serve_host_output.ts";

function captured(fn: () => void): string {
  const lines: string[] = [];
  const original = console.log;
  console.log = (message: string) => lines.push(message);
  try {
    fn();
  } finally {
    console.log = original;
  }
  return stripAnsiCode(lines.join("\n"));
}

const LISTENING: HostRecordFields = HostRecord.starting({
  pid: 4242,
  version: "20261211.0.0",
  capabilities: [],
  address: "http://127.0.0.1:8080",
  startedBy: "foreground",
}).listening().fields;

function status(overrides: Partial<HostStatus> = {}): HostStatus {
  return {
    stateDir: "/data/serve-host",
    record: { kind: "found", record: LISTENING, liveness: "live" },
    workspaces: [
      {
        name: "alpha",
        kind: "found",
        state: "ready",
        wanted: "active",
        restarts: 1,
        reason: null,
        updatedAt: "2026-12-11T00:00:00.000Z",
      },
      { name: "beta", kind: "absent" },
      { name: "gamma", kind: "unreadable", reason: "not YAML" },
    ],
    workspacesProblem: null,
    ...overrides,
  };
}

Deno.test("renderHostStatus: log shows the live host's record and each workspace", () => {
  const out = captured(() =>
    renderHostStatus(toHostStatusData(status()), "log")
  );
  assertStringIncludes(out, "Host: live (listening)");
  assertStringIncludes(out, "Address: http://127.0.0.1:8080");
  assertStringIncludes(out, "Version: 20261211.0.0");
  assertStringIncludes(out, "PID: 4242");
  assertStringIncludes(out, "Started by: foreground");
  assertStringIncludes(out, "alpha ready restarts 1");
  assertStringIncludes(out, "beta not reported yet");
  assertStringIncludes(out, "gamma status unreadable - not YAML");
  assert(!out.includes("as the host last wrote them"));
  assert(!out.includes("keeps no record"));
});

Deno.test("renderHostStatus: json carries the record, liveness and rows", () => {
  const out = JSON.parse(
    captured(() => renderHostStatus(toHostStatusData(status()), "json")),
  );
  assertEquals(out.host, "live");
  assertEquals(out.record.pid, 4242);
  assertEquals(out.workspaceStatesCurrent, true);
  assertEquals(out.hostWithoutRecordPossible, false);
  assertEquals(out.workspaces.map((w: { name: string }) => w.name), [
    "alpha",
    "beta",
    "gamma",
  ]);
  assertEquals(out.workspaces[1].state, null);
  assertEquals(out.workspaces[2].problem, "not YAML");
});

Deno.test("renderHostStatus: a stale host's workspace states are labelled as last written, with the no-record hint", () => {
  const stale = status({
    record: { kind: "found", record: LISTENING, liveness: "stale" },
  });
  const out = captured(() => renderHostStatus(toHostStatusData(stale), "log"));
  assertStringIncludes(out, "Host: stale");
  assertStringIncludes(out, "Workspaces: (as the host last wrote them)");
  assertStringIncludes(out, "keeps no record");
  const json = JSON.parse(
    captured(() => renderHostStatus(toHostStatusData(stale), "json")),
  );
  assertEquals(json.workspaceStatesCurrent, false);
  assertEquals(json.hostWithoutRecordPossible, true);
});

Deno.test("renderHostStatus: no record says so, and an unreadable one gives its reason", () => {
  const none = captured(() =>
    renderHostStatus(
      toHostStatusData(status({ record: { kind: "absent" }, workspaces: [] })),
      "log",
    )
  );
  assertStringIncludes(none, "Host: no record");
  assertStringIncludes(none, "Workspaces: none");
  assertStringIncludes(none, "Ctrl-C or SIGTERM");
  const unreadable = JSON.parse(captured(() =>
    renderHostStatus(
      toHostStatusData(
        status({ record: { kind: "unreadable", reason: "not JSON" } }),
      ),
      "json",
    )
  ));
  assertEquals(unreadable.host, "unreadable");
  assertEquals(unreadable.record, null);
  assertEquals(unreadable.recordProblem, "not JSON");
});

Deno.test("renderHostStatus: control characters in the state folder's files are escaped", () => {
  const out = captured(() =>
    renderHostStatus(
      toHostStatusData(status({
        workspaces: [{
          name: "alpha",
          kind: "found",
          state: "failed",
          wanted: "active",
          restarts: 3,
          reason: "boom\u001b]0;title\u0007",
          updatedAt: "2026-12-11T00:00:00.000Z",
        }],
      })),
      "log",
    )
  );
  assert(!out.includes("\u001b]"));
  assert(!out.includes("\u0007"));
});

Deno.test("renderHostStop: each outcome in log and json", () => {
  const stopped = captured(() =>
    renderHostStop({
      outcome: "stopped",
      pid: 4242,
      stopReason: "stop",
      stateDir: "/s",
    }, "log")
  );
  assertStringIncludes(stopped, "Stopped: host 4242 (stop)");
  assertStringIncludes(stopped, "swamp serve host daemon disable");

  const notRunning = captured(() =>
    renderHostStop({
      outcome: "not-running",
      host: "stale",
      stateDir: "/s",
      hostWithoutRecordPossible: true,
    }, "log")
  );
  assertStringIncludes(notRunning, "No host is running");
  assertStringIncludes(notRunning, "Ctrl-C or SIGTERM");

  const exited = captured(() =>
    renderHostStop({ outcome: "exited", pid: 7, stateDir: "/s" }, "log")
  );
  assertStringIncludes(exited, "went away before it recorded a stop");

  const json = JSON.parse(captured(() =>
    renderHostStop({
      outcome: "stopped",
      pid: 4242,
      stopReason: "restart",
      stateDir: "/s",
    }, "json")
  ));
  assertEquals(json, {
    outcome: "stopped",
    pid: 4242,
    stopReason: "restart",
    stateDir: "/s",
  });
});

Deno.test("renderHostStatus: a state folder that cannot be listed says why, in log and json", () => {
  const unlisted = status({
    workspaces: [],
    workspacesProblem: "Permission denied (os error 13)",
  });
  const log = captured(() =>
    renderHostStatus(toHostStatusData(unlisted), "log")
  );
  assertStringIncludes(log, "Workspaces: unreadable");
  assertStringIncludes(log, "Permission denied (os error 13)");
  const json = JSON.parse(
    captured(() => renderHostStatus(toHostStatusData(unlisted), "json")),
  );
  assertEquals(json.workspacesProblem, "Permission denied (os error 13)");
  assertEquals(json.workspaces, []);
});

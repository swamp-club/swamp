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
import fc from "fast-check";
import type { AttachedStartEvent } from "../../serve/host/attached_start_runner.ts";
import { renderAttachedStartEvent } from "./serve_attach_output.ts";

function captured(fn: () => void): string {
  const lines: string[] = [];
  const original = console.log;
  console.log = (message: string) => lines.push(message);
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines.join("\n");
}

const EVENTS: AttachedStartEvent[] = [
  { kind: "waiting-host", why: "starting" },
  { kind: "host-version", hostVersion: "0.9.0", version: "1.0.0" },
  {
    kind: "registered",
    name: "edge-dns",
    path: "/srv/edge-dns",
    alreadyRegistered: false,
  },
  {
    kind: "reported",
    name: "edge-dns",
    address: "http://h:8080/w/edge-dns",
    state: "ready",
    owned: true,
  },
  { kind: "owning", name: "edge-dns", takeover: true },
  {
    kind: "log",
    line: { time: "t", source: "record", level: "info", message: "booted" },
  },
  { kind: "log-skipped", count: 2 },
  { kind: "waiting", state: "starting", reason: null },
  { kind: "backoff", reason: "exit 75" },
  { kind: "ready", name: "edge-dns", address: "http://h:8080/w/edge-dns" },
  { kind: "replaced", name: "edge-dns", wanted: "active" },
  { kind: "stopping", name: "edge-dns" },
  { kind: "stopped", name: "edge-dns", why: "stopped" },
  { kind: "starting-host", logPath: "/state/logs/host.log" },
  { kind: "host-started" },
  { kind: "waiting-host", why: "restarting" },
  {
    kind: "restarting-host",
    hostVersion: "20261201.100000.0-sha.a",
    version: "20261215.100000.0-sha.b",
  },
  { kind: "restart-interrupted" },
  { kind: "host-lost", why: "restart", logPath: "/state/logs/host.log" },
  { kind: "host-lost", why: "daemon", logPath: "/state/logs/host.log" },
  { kind: "host-lost", why: "died", logPath: "/state/logs/host.log" },
  { kind: "host-back" },
  {
    kind: "approval",
    name: "edge-dns",
    url: "https://club.example/device",
    userCode: "ABCD-EFGH",
    expiresAt: "2026-11-17T10:15:00.000Z",
  },
];

const DEPRECATED: AttachedStartEvent = {
  kind: "deprecated-variable",
  message: "use the flag",
};

Deno.test("renderAttachedStartEvent: json mode writes one object a line, its kind as status and a log line's fields flat", () => {
  for (const event of [...EVENTS, DEPRECATED]) {
    const out = captured(() => renderAttachedStartEvent(event, "json"));
    assertEquals(out.split("\n").length, 1);
    const parsed = JSON.parse(out);
    assertEquals(parsed.status, event.kind);
    assert(!("kind" in parsed));
  }
  const log = JSON.parse(
    captured(() => renderAttachedStartEvent(EVENTS[5], "json")),
  );
  assertEquals(log, {
    status: "log",
    time: "t",
    source: "record",
    level: "info",
    message: "booted",
  });
});

Deno.test("renderAttachedStartEvent: log mode prints the address on ready and on a report, with the state", () => {
  const ready = stripAnsiCode(
    captured(() => renderAttachedStartEvent(EVENTS[9], "log")),
  );
  assertStringIncludes(ready, "http://h:8080/w/edge-dns (ready)");
  assertStringIncludes(ready, "Ctrl-C");
  const reported = stripAnsiCode(
    captured(() => renderAttachedStartEvent(EVENTS[3], "log")),
  );
  assertStringIncludes(reported, "http://h:8080/w/edge-dns (ready)");
  assertStringIncludes(reported, "Another swamp serve owns this workspace");
  for (const event of [...EVENTS, DEPRECATED]) {
    assert(captured(() => renderAttachedStartEvent(event, "log")).length > 0);
  }
});

Deno.test("renderAttachedStartEvent: starting a host in log mode says it keeps running, how to stop it, and where its log is", () => {
  const out = stripAnsiCode(
    captured(() =>
      renderAttachedStartEvent(
        { kind: "starting-host", logPath: "/state/logs/host.log" },
        "log",
      )
    ),
  );
  assertStringIncludes(out, "keeps running after this command ends");
  assertStringIncludes(out, "swamp serve host stop");
  assertStringIncludes(out, "/state/logs/host.log");
});

const CONTROL = fc.constantFrom("\x1b[31m", "\x07", "\x1b]0;title\x07", "\x9b");

Deno.test("renderAttachedStartEvent: control characters a workspace or host wrote never reach the terminal raw in log mode", () => {
  fc.assert(
    fc.property(
      fc.string(),
      CONTROL,
      fc.string(),
      (before, control, after) => {
        const value = `${before}${control}${after}`;
        const events: AttachedStartEvent[] = [
          {
            kind: "log",
            line: { time: "t", source: value, level: value, message: value },
          },
          { kind: "backoff", reason: value },
          { kind: "waiting", state: "starting", reason: value },
          { kind: "ready", name: value, address: value },
          {
            kind: "registered",
            name: value,
            path: value,
            alreadyRegistered: true,
          },
        ];
        for (const event of events) {
          // unstripped, since stripping would hide a raw escape that got through
          const out = captured(() => renderAttachedStartEvent(event, "log"));
          assert(!out.includes(control), JSON.stringify(out));
        }
      },
    ),
  );
});

Deno.test("renderAttachedStartEvent: a host restart in log mode names both versions, and a dead detached host its log", () => {
  const restart = stripAnsiCode(
    captured(() =>
      renderAttachedStartEvent(
        {
          kind: "restarting-host",
          hostVersion: "20261201.100000.0-sha.a",
          version: "20261215.100000.0-sha.b",
        },
        "log",
      )
    ),
  );
  assertStringIncludes(restart, "20261201.100000.0-sha.a");
  assertStringIncludes(restart, "20261215.100000.0-sha.b");
  const died = stripAnsiCode(
    captured(() =>
      renderAttachedStartEvent(
        { kind: "host-lost", why: "died", logPath: "/state/logs/host.log" },
        "log",
      )
    ),
  );
  assertStringIncludes(died, "starting it again");
  assertStringIncludes(died, "/state/logs/host.log");
});

Deno.test("renderAttachedStartEvent: an approval names the workspace, the page and the code to check", () => {
  const out = stripAnsiCode(
    captured(() => renderAttachedStartEvent(EVENTS.at(-1)!, "log")),
  );
  assertStringIncludes(out, "edge-dns needs an OAuth approval");
  assertStringIncludes(out, "https://club.example/device");
  assertStringIncludes(out, "ABCD-EFGH");
  assertStringIncludes(out, "expires at 2026-11-17T10:15:00.000Z");
});

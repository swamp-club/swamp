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
import type { HostRecordFields } from "../../domain/serve/host_record.ts";
import { hostGetData } from "./host_summary.ts";
import type { HostStatusRecord } from "./host_status.ts";

const NOW = 1_700_000_100_000;

const RECORD: HostRecordFields = {
  pid: 4242,
  processStart: "linux-ticks:100",
  version: "20261217.0.0",
  capabilities: ["attached-start"],
  address: "https://host.example",
  startedBy: "daemon",
  state: "listening",
};

const found = (
  liveness: "live" | "stopped" | "stale",
  record: HostRecordFields = RECORD,
): HostStatusRecord => ({ kind: "found", record, liveness });

const startedAt = (ms: number | undefined) => (_token: string) => ms;

Deno.test("hostGetData: a live record sends its fields and its uptime", () => {
  assertEquals(
    hostGetData(found("live"), NOW, startedAt(NOW - 60_000)),
    {
      kind: "found",
      address: "https://host.example",
      version: "20261217.0.0",
      startedBy: "daemon",
      state: "listening",
      live: true,
      uptimeMs: 60_000,
      capabilities: ["attached-start"],
    },
  );
});

Deno.test("hostGetData: sends the capabilities but never the pid or the process start", () => {
  const data = hostGetData(found("live"), NOW, startedAt(NOW));
  assertEquals("pid" in data, false);
  assertEquals("processStart" in data, false);
  assertEquals(data.kind === "found" && data.capabilities, ["attached-start"]);
});

Deno.test("hostGetData: sends only capability tokens, at most 16 of them", () => {
  const tokens = Array.from({ length: 20 }, (_, i) => `cap-${i}`);
  const data = hostGetData(
    found("live", {
      ...RECORD,
      capabilities: [
        "attached-start",
        "Attached-Start",
        "two words",
        "bell\u0007",
        "\u202Eevil",
        "-leading-hyphen",
        "",
        "/home/op/.swamp",
        "a".repeat(65),
        "b".repeat(64),
        ...tokens,
      ],
    }),
    NOW,
    startedAt(NOW),
  );
  assertEquals(
    data.kind === "found" && data.capabilities,
    ["attached-start", "b".repeat(64), ...tokens.slice(0, 14)],
  );
});

Deno.test("hostGetData: a stale or stopped record is not live and has no uptime", () => {
  let asked = 0;
  const counting = (_token: string) => {
    asked++;
    return NOW - 1000;
  };
  for (const liveness of ["stale", "stopped"] as const) {
    const data = hostGetData(found(liveness), NOW, counting);
    assertEquals(data.kind === "found" && data.live, false, liveness);
    assertEquals(data.kind === "found" && data.uptimeMs, null, liveness);
  }
  assertEquals(asked, 0);
});

Deno.test("hostGetData: a start that cannot be read as a time, or none, has no uptime", () => {
  const unread = hostGetData(found("live"), NOW, startedAt(undefined));
  assertEquals(unread.kind === "found" && unread.uptimeMs, null);
  const { processStart: _, ...withoutStart } = RECORD;
  const none = hostGetData(
    found("live", withoutStart),
    NOW,
    startedAt(NOW - 1000),
  );
  assertEquals(none.kind === "found" && none.uptimeMs, null);
  assertEquals(none.kind === "found" && none.live, true);
});

Deno.test("hostGetData: a start after now reads as just started", () => {
  const data = hostGetData(found("live"), NOW, startedAt(NOW + 5000));
  assertEquals(data.kind === "found" && data.uptimeMs, 0);
});

Deno.test("hostGetData: an absent or unreadable record sends no reason", () => {
  assertEquals(
    hostGetData({ kind: "absent" }, NOW, startedAt(NOW)),
    { kind: "absent" },
  );
  assertEquals(
    hostGetData(
      {
        kind: "unreadable",
        reason: "EACCES: /home/op/.swamp/host.record.json",
      },
      NOW,
      startedAt(NOW),
    ),
    { kind: "unreadable" },
  );
});

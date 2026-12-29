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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import type { AuditQueryResponse } from "../../serve/protocol.ts";
import {
  auditLogFollowRows,
  renderAuditEvent,
  renderAuditLog,
  renderAuditLogHeader,
  renderAuditLogOlderServe,
  renderAuditLogTruncated,
} from "./audit_log_output.ts";

function captureLogs(fn: () => void): string {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    fn();
  } finally {
    console.log = originalLog;
  }
  return stripAnsiCode(logs.join("\n"));
}

const sampleData: AuditQueryResponse = {
  events: [
    {
      id: "evt-1",
      timestamp: "2026-09-06T12:00:00.000Z",
      instanceId: "inst-1",
      category: "execution",
      stage: "response",
      outcome: "success",
      action: "model.method.run",
      resourceKind: "model",
      resourceName: "hello",
      principalKind: "user",
      principalId: "user-1",
      initiatedBy: "user:admin",
      sourceIp: "127.0.0.1",
      requestId: "req-1",
      version: 1,
      sequence: 1,
      digest: "abc123",
    },
    {
      id: "evt-2",
      timestamp: "2026-09-06T12:01:00.000Z",
      instanceId: "inst-1",
      category: "secrets",
      stage: "response",
      outcome: "denied",
      action: "vault.get",
      resourceKind: "vault",
      resourceName: "prod",
      principalKind: "user",
      principalId: "user-2",
      initiatedBy: "user:reader",
      sourceIp: "10.0.0.1",
      requestId: "req-2",
      version: 1,
      sequence: 2,
      digest: "def456",
    },
  ],
  total: 2,
};

Deno.test("renderAuditLog: json mode outputs valid JSON", () => {
  const output = captureLogs(() => renderAuditLog(sampleData, "json"));
  const parsed = JSON.parse(output);
  assertEquals(parsed.events.length, 2);
  assertEquals(parsed.total, 2);
});

Deno.test("renderAuditLog: json mode preserves event fields", () => {
  const output = captureLogs(() => renderAuditLog(sampleData, "json"));
  const parsed = JSON.parse(output);
  assertEquals(parsed.events[0].action, "model.method.run");
  assertEquals(parsed.events[1].outcome, "denied");
});

Deno.test("renderAuditLog: log mode includes action names", () => {
  const output = captureLogs(() => renderAuditLog(sampleData, "log"));
  assertStringIncludes(output, "model.method.run");
  assertStringIncludes(output, "vault.get");
});

Deno.test("renderAuditLog: log mode includes event count", () => {
  const output = captureLogs(() => renderAuditLog(sampleData, "log"));
  assertStringIncludes(output, "2 of 2");
});

Deno.test("renderAuditLog: log mode shows empty message when no events", () => {
  const emptyData: AuditQueryResponse = { events: [], total: 0 };
  const output = captureLogs(() => renderAuditLog(emptyData, "log"));
  assertStringIncludes(output, "No audit events found");
});

Deno.test("renderAuditLog: log mode includes header row", () => {
  const output = captureLogs(() => renderAuditLog(sampleData, "log"));
  assertStringIncludes(output, "TIME");
  assertStringIncludes(output, "OUTCOME");
  assertStringIncludes(output, "ACTION");
});

Deno.test("renderAuditLog: log mode includes date in timestamp", () => {
  const output = captureLogs(() => renderAuditLog(sampleData, "log"));
  assertEquals(output.match(/\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/) !== null, true);
});

Deno.test("renderAuditLogHeader: log mode prints column headers", () => {
  const output = captureLogs(() => renderAuditLogHeader("log"));
  assertStringIncludes(output, "TIME");
  assertStringIncludes(output, "OUTCOME");
  assertStringIncludes(output, "CATEGORY");
  assertStringIncludes(output, "ACTION");
});

Deno.test("renderAuditLogHeader: json mode prints nothing", () => {
  const output = captureLogs(() => renderAuditLogHeader("json"));
  assertEquals(output, "");
});

Deno.test("renderAuditEvent: log mode prints event row", () => {
  const event = {
    timestamp: "2026-09-06T12:00:00.000Z",
    outcome: "success",
    category: "execution",
    action: "model.method.run",
    principalId: "user:test",
    resourceKind: "model",
    resourceName: "hello",
  };
  const output = captureLogs(() => renderAuditEvent(event, "log"));
  assertStringIncludes(output, "model.method.run");
  assertStringIncludes(output, "user:test");
});

Deno.test("renderAuditEvent: json mode prints JSON", () => {
  const event = {
    action: "vault.get",
    outcome: "denied",
  };
  const output = captureLogs(() => renderAuditEvent(event, "json"));
  const parsed = JSON.parse(output);
  assertEquals(parsed.action, "vault.get");
  assertEquals(parsed.outcome, "denied");
});

Deno.test("renderAuditLog: log mode shows a CLIENT column, blank when none is recorded", () => {
  const withClient: AuditQueryResponse = {
    ...sampleData,
    events: [
      { ...sampleData.events[0], client: "integration:ops-slack" },
      sampleData.events[1],
    ],
  };
  const output = stripAnsiCode(
    captureLogs(() => renderAuditLog(withClient, "log")),
  );
  const lines = output.split("\n");
  const header = lines.find((line) => line.includes("RESOURCE"))!;
  assertStringIncludes(header, "CLIENT");
  const named = lines.find((line) => line.includes("model:hello"))!;
  assertEquals(
    named.indexOf("integration:ops-slack"),
    header.indexOf("CLIENT"),
  );
  const blank = lines.find((line) => line.includes("vault:prod"))!;
  assertEquals(blank.trimEnd(), blank);
  assertEquals(blank.endsWith("vault:prod"), true);
});

Deno.test("renderAuditLog: json mode carries the client as recorded", () => {
  const output = captureLogs(() =>
    renderAuditLog({
      ...sampleData,
      events: [{ ...sampleData.events[0], client: "direct:cli" }],
    }, "json")
  );
  assertEquals(JSON.parse(output).events[0].client, "direct:cli");
});

Deno.test("renderAuditLog: log mode says when serve read only part of the window", () => {
  const output = captureLogs(() =>
    renderAuditLog({ ...sampleData, truncated: true }, "log")
  );
  assertStringIncludes(output, "narrow --since, --until or the filters");
});

Deno.test("renderAuditLog: log mode gives the total as a lower bound when serve read only part of the window", () => {
  const output = captureLogs(() =>
    renderAuditLog({ ...sampleData, truncated: true }, "log")
  );
  assertStringIncludes(output, "2 of at least 2 events");
});

Deno.test("renderAuditLog: an empty cut read does not say nothing matched", () => {
  const output = captureLogs(() =>
    renderAuditLog({ events: [], total: 0, truncated: true }, "log")
  );
  assertStringIncludes(
    output,
    "No matching events in the part of the window serve read",
  );
  assertEquals(output.includes("No audit events found"), false);
});

Deno.test("renderAuditLog: log mode says nothing of a cut when the read was whole", () => {
  const output = captureLogs(() => renderAuditLog(sampleData, "log"));
  assertEquals(output.includes("narrow --since"), false);
});

Deno.test("renderAuditLog: json mode keeps truncated", () => {
  const output = captureLogs(() =>
    renderAuditLog({ ...sampleData, truncated: true }, "json")
  );
  assertEquals(JSON.parse(output).truncated, true);
});

Deno.test("renderAuditLogTruncated: log mode prints the note, json mode prints nothing", () => {
  assertStringIncludes(
    captureLogs(() => renderAuditLogTruncated("log")),
    "Serve read only part of this window",
  );
  assertEquals(captureLogs(() => renderAuditLogTruncated("json")), "");
});

Deno.test("renderAuditLogOlderServe: log mode says the events are the oldest, json mode prints nothing", () => {
  assertStringIncludes(
    captureLogs(() => renderAuditLogOlderServe("log")),
    "the events above are the oldest of the window",
  );
  assertEquals(captureLogs(() => renderAuditLogOlderServe("json")), "");
});

Deno.test("renderAuditLog: log mode names the agent that acted under its own column", () => {
  const output = stripAnsiCode(captureLogs(() =>
    renderAuditLog({
      ...sampleData,
      events: [{
        ...sampleData.events[0],
        client: "direct:cli",
        agent: "triage",
      }],
    }, "log")
  ));
  const lines = output.split("\n");
  const header = lines.find((line) => line.includes("RESOURCE"))!;
  const row = lines.find((line) => line.includes("model:hello"))!;
  assertEquals(row.indexOf("triage"), header.indexOf("AGENT"));
});

Deno.test("renderAuditLog: where no agent acted there is no heading for one", () => {
  const output = captureLogs(() => renderAuditLog(sampleData, "log"));
  assertEquals(output.includes("CLIENT\n"), true, output);
  assertEquals(output.includes("AGENT"), false, output);
});

Deno.test("auditLogFollowRows: the headings gain the agent's once, when one first acts", () => {
  const [plain, other] = sampleData.events as Record<string, string>[];
  const acted = { ...other, client: "direct:cli", agent: "triage" };
  const output = captureLogs(() => {
    const rows = auditLogFollowRows("log");
    rows.history([plain]);
    rows.live(plain);
    rows.live(acted);
    rows.live(acted);
  });
  const lines = output.split("\n");
  const headers = lines.filter((line) => line.includes("RESOURCE"));
  assertEquals(headers.map((line) => line.includes("AGENT")), [false, true]);
  assertEquals(lines.indexOf(headers[1]), 3);
  assertEquals(lines[4].indexOf("triage"), headers[1].indexOf("AGENT"));
  assertEquals(lines.length, 6);
});

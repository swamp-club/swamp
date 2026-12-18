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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import type { HostRecordView } from "../../client/host_record.ts";
import type { HostRead } from "../../client/host_strip_read.ts";
import { HostStrip, hostStripFacts } from "./HostStrip.tsx";

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

const FOUND: HostRecordView = {
  kind: "found",
  address: "http://localhost:8080",
  version: "20261214.1",
  startedBy: "detached",
  state: "listening",
  live: true,
  uptimeMs: 3 * 3_600_000 + 10 * 60_000,
  capabilities: null,
};

const readOf = (
  record: HostRecordView | null,
  receivedAt = NOW,
): HostRead => ({ kind: "read", record, receivedAt });

function render(read: HostRead, authMode: string | null = "none"): string {
  return renderToStaticMarkup(
    <HostStrip read={read} authMode={authMode} now={NOW} />,
  );
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

Deno.test("hostStripFacts: a live record shows its state, address, version, start and uptime carried to now", () => {
  assertEquals(hostStripFacts(readOf(FOUND, NOW - 2 * 60_000), NOW), {
    kind: "facts",
    tone: "ok",
    state: "Host listening",
    address: "http://localhost:8080",
    detail: "v20261214.1 · started detached · up 3h 12m",
  });
});

Deno.test("hostStripFacts: each way a host is started has its words", () => {
  const detail = (startedBy: "daemon" | "foreground") => {
    const facts = hostStripFacts(readOf({ ...FOUND, startedBy }), NOW);
    return facts.kind === "facts" ? facts.detail : "";
  };
  assertStringIncludes(detail("daemon"), "started by the OS service");
  assertStringIncludes(detail("foreground"), "started in a terminal");
});

Deno.test("hostStripFacts: no uptime leaves out the up part", () => {
  const facts = hostStripFacts(readOf({ ...FOUND, uptimeMs: null }), NOW);
  assertEquals(
    facts.kind === "facts" ? facts.detail : "",
    "v20261214.1 · started detached",
  );
});

Deno.test("hostStripFacts: a starting or stopping host is busy", () => {
  for (const state of ["starting", "stopping"] as const) {
    const facts = hostStripFacts(readOf({ ...FOUND, state }), NOW);
    assertEquals(facts.tone, "busy");
    assertEquals(facts.kind === "facts" && facts.state, `Host ${state}`);
  }
});

Deno.test("hostStripFacts: a record that is not live shows its state in place of the facts", () => {
  assertEquals(
    hostStripFacts(readOf({ ...FOUND, live: false, state: "stopped" }), NOW),
    { kind: "note", tone: "idle", text: "Stopped" },
  );
  assertEquals(
    hostStripFacts(readOf({ ...FOUND, live: false }), NOW),
    {
      kind: "note",
      tone: "idle",
      text: "Stale: the host that wrote it is gone",
    },
  );
});

Deno.test("hostStripFacts: a missing, unreadable, malformed or failed read says so", () => {
  assertEquals(hostStripFacts(readOf({ kind: "absent" }), NOW), {
    kind: "note",
    tone: "idle",
    text: "The host has written no record yet.",
  });
  const unreadable = hostStripFacts(readOf({ kind: "unreadable" }), NOW);
  assertEquals(unreadable.tone, "bad");
  assertStringIncludes(
    unreadable.kind === "note" ? unreadable.text : "",
    "unreadable",
  );
  for (const read of [readOf(null), { kind: "failed" } as const]) {
    assertEquals(hostStripFacts(read, NOW), {
      kind: "note",
      tone: "bad",
      text: "The host record could not be read just now.",
    });
  }
  assertEquals(hostStripFacts({ kind: "loading" }, NOW), {
    kind: "note",
    tone: "idle",
    text: "reading",
  });
});

Deno.test("HostStrip: shows the facts and the root's auth mode", () => {
  const shown = text(render(readOf(FOUND)));
  assertEquals(
    shown,
    "Host listening http://localhost:8080 v20261214.1 · started detached · up 3h 10m Root auth: none",
  );
});

Deno.test("HostStrip: no auth mode leaves out Root auth", () => {
  assert(!render(readOf(FOUND), null).includes("Root auth"));
});

Deno.test("HostStrip: a record's state replaces the facts", () => {
  const shown = text(render(readOf({ kind: "absent" }), "oauth"));
  assertEquals(
    shown,
    "Host: The host has written no record yet. Root auth: oauth",
  );
});

Deno.test("HostStrip: the address is text, never a link", () => {
  const html = render(readOf({ ...FOUND, address: "javascript:alert(1)" }));
  assert(!html.includes("<a"));
  assert(!html.includes("href"));
  assertStringIncludes(html, 'title="javascript:alert(1)"');
  assertStringIncludes(text(html), "javascript:alert(1)");
});

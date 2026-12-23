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
import type { RecentRequest } from "../../client/host_recent_requests.ts";
import { instanceStartedAt } from "../../client/server_version.ts";
import { formatShortDateTime } from "../../lib/format.ts";
import {
  hostCommands,
  type HostRead,
  hostUptimeAt,
  HostView,
  type RecentRead,
} from "./HostView.tsx";

const copy = () => Promise.resolve(true);
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);

const FOUND: HostRecordView = {
  kind: "found",
  address: "https://host.example",
  version: "20261217.0.0",
  startedBy: "detached",
  state: "listening",
  live: true,
  uptimeMs: 3_600_000,
  capabilities: ["attached-start"],
};

const readOf = (record: HostRecordView | null): HostRead => ({
  kind: "read",
  record,
  receivedAt: NOW,
});

function render(
  props: Partial<Parameters<typeof HostView>[0]> = {},
): string {
  return renderToStaticMarkup(
    <HostView
      read={readOf(FOUND)}
      health={{
        kind: "read",
        ready: true,
        uptimeMs: 60_000,
        receivedAt: NOW,
      }}
      serverVersion={{
        version: "20261217.0.0",
        gitSha: "abc1234",
        shortVersion: "20261217.0.0",
      }}
      authMode="token"
      copy={copy}
      onRefresh={() => {}}
      now={NOW}
      {...props}
    />,
  );
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
}

Deno.test("HostView: shows the host record, the root's health and version, and the host commands", () => {
  const shown = text(render());
  for (
    const part of [
      "https://host.example",
      "In the background (detached)",
      "Listening",
      "Live",
      "Ready",
      "abc1234",
      "swamp serve host status",
      "swamp serve host stop",
    ]
  ) {
    assertStringIncludes(shown, part);
  }
});

Deno.test("HostView: each label is wrapped with its value, so the two never part", () => {
  const html = render();
  const lists = [
    ...html.matchAll(/<dl class="host-console-facts">(.*?)<\/dl>/g),
  ].map(([, body]) => body);
  assertEquals(lists.length, 2);
  for (const list of lists) {
    assertEquals(
      list.replace(/<div><dt>[^<]+<\/dt> <dd>.*?<\/dd><\/div>/g, ""),
      "",
    );
  }
});

Deno.test("HostView: stopping the host is a command to copy, not a button that stops it", () => {
  const html = render();
  assertEquals(/<button[^>]*>\s*Stop/i.test(html), false);
  assertStringIncludes(text(html), "takes this page down");
});

Deno.test("HostView: an address is text, never a link, and reaches no copied command", () => {
  const hostile = "javascript:alert(1)";
  const html = render({ read: readOf({ ...FOUND, address: hostile }) });
  assertStringIncludes(html, hostile);
  assertEquals(/<a[\s>]/.test(html), false);
  assertEquals(html.includes(`href="${hostile}"`), false);
  for (const { command } of hostCommands("daemon")) {
    assertEquals(command.includes(hostile), false);
  }
});

Deno.test("HostView: a capability is text, never a link", () => {
  const capability = "https://evil.example";
  const html = render({
    read: readOf({ ...FOUND, capabilities: [capability] }),
  });
  assertStringIncludes(html, capability);
  assertEquals(/<a[\s>]/.test(html), false);
  assertEquals(html.includes(`href="${capability}"`), false);
});

Deno.test("HostView: the host's uptime is shown beside its start", () => {
  assertStringIncludes(text(render()), ", up 1h 00m");
});

Deno.test("HostView: the host's uptime keeps counting after the read, and its start stays put", () => {
  const later = text(render({ now: NOW + 12 * 60_000 }));
  assertStringIncludes(later, ", up 1h 12m");
  const started = (shown: string) => shown.match(/Started (.*?), up/)?.[1];
  assertEquals(started(later), started(text(render())));
});

Deno.test("HostView: the root's start is dated by its health snapshot, so the ticking clock does not move it", () => {
  // a start a second before a minute boundary is where a moving clock would flip it
  const health = {
    kind: "read",
    ready: true,
    uptimeMs: 61_000,
    receivedAt: NOW,
  } as const;
  const atRead = formatShortDateTime(instanceStartedAt(61_000, NOW));
  const flipped = formatShortDateTime(instanceStartedAt(61_000, NOW + 4000));
  assert(atRead !== flipped);
  for (const later of [0, 1000, 4000, 30_000]) {
    const shown = text(render({ health, now: NOW + later }));
    assertStringIncludes(shown, atRead, String(later));
    assertEquals(shown.includes(flipped), false, String(later));
  }
});

Deno.test("hostUptimeAt: counts on from the reply, and a clock stepped back adds nothing", () => {
  assertEquals(hostUptimeAt(60_000, NOW, NOW + 5000), 65_000);
  assertEquals(hostUptimeAt(60_000, NOW, NOW - 5000), 60_000);
});

Deno.test("HostView: the host's capabilities, None for an empty list, and no row when the root sent none", () => {
  assertStringIncludes(
    text(render({
      read: readOf({ ...FOUND, capabilities: ["attached-start", "next-one"] }),
    })),
    "Capabilities attached-start, next-one",
  );
  assertStringIncludes(
    text(render({ read: readOf({ ...FOUND, capabilities: [] }) })),
    "Capabilities None",
  );
  assertEquals(
    render({ read: readOf({ ...FOUND, capabilities: null }) }).includes(
      "<dt>Capabilities</dt>",
    ),
    false,
  );
});

Deno.test("HostView: the root panel names host-root at / and its auth mode, marking none", () => {
  const warned = /<span class="[^"]*host-console-warn[^"]*">none<\/span>/;
  const none = render({ authMode: "none" });
  assertStringIncludes(text(none), "Workspace host-root, at /");
  assert(warned.test(none));
  for (const authMode of ["token", "oauth"] as const) {
    const html = render({ authMode });
    assertStringIncludes(text(html), `Auth mode ${authMode}`);
    assertEquals(html.includes("host-console-warn"), false, authMode);
  }
  assertStringIncludes(
    text(render({ authMode: null })),
    "Auth mode Not read yet",
  );
});

Deno.test("hostCommands: the daemon commands only for a host the daemon started", () => {
  const daemon = hostCommands("daemon").map((c) => c.command);
  assert(daemon.includes("swamp serve host daemon disable"));
  for (const startedBy of ["detached", "foreground", null] as const) {
    assertEquals(
      hostCommands(startedBy).some((c) => c.command.includes("daemon")),
      false,
      String(startedBy),
    );
  }
});

Deno.test("HostView: a stale record says the host that wrote it is gone, with no start time", () => {
  const html = render({
    read: readOf({ ...FOUND, live: false, uptimeMs: null }),
    health: { kind: "unknown" },
  });
  assertStringIncludes(text(html), "Stale");
  assertEquals(html.includes("<dt>Started</dt>"), false);
  assertEquals(text(html).includes(" up "), false);
  assertStringIncludes(
    render({ health: { kind: "unknown" } }),
    "<dt>Started</dt>",
  );
});

Deno.test("HostView: a missing, unreadable or unread record says so", () => {
  assertStringIncludes(
    text(render({ read: readOf({ kind: "absent" }) })),
    "no record yet",
  );
  assertStringIncludes(
    text(render({ read: readOf({ kind: "unreadable" }) })),
    "unreadable",
  );
  assertStringIncludes(
    text(render({ read: { kind: "failed" } })),
    "could not be read",
  );
  assertStringIncludes(
    text(render({ read: readOf(null) })),
    "could not be read",
  );
});

Deno.test("HostView: a caller refused the health stream still sees the host", () => {
  const shown = text(render({ health: { kind: "denied" } }));
  assertStringIncludes(shown, "Not available to you");
  assertStringIncludes(shown, "https://host.example");
});

function row(
  n: number,
  result: RecentRequest["result"],
  workspace = "web",
): RecentRequest {
  return {
    id: `e${n}`,
    timestamp: new Date(NOW - n * 60_000).toISOString(),
    request: "workspace.suspend",
    workspace,
    result,
  };
}

const recentOf = (requests: RecentRequest[]): RecentRead => ({
  kind: "read",
  recent: { requests, since: new Date(NOW - 86_400_000).toISOString() },
});

Deno.test("HostView: no recent requests panel for a caller not allowed Activity", () => {
  const html = render({ recent: null });
  assertEquals(html.includes("Recent lifecycle requests"), false);
  assertEquals(html.includes("All activity"), false);
});

Deno.test("HostView: lists the recent requests with their result, and links to all activity", () => {
  const html = render({
    recent: recentOf([
      row(1, { kind: "allowed" }),
      row(2, { kind: "refused", reason: "Needs admin on this workspace" }),
      row(3, { kind: "refused", reason: null }),
      row(4, { kind: "failed" }),
      row(5, { kind: "not_completed" }),
    ]),
  });
  const shown = text(html);
  for (
    const part of [
      "Recent lifecycle requests",
      "workspace.suspend",
      "Allowed",
      "Refused",
      "Needs admin on this workspace",
      "Failed",
      "The audit log keeps no reason",
      "Not completed",
      "is not listed",
    ]
  ) {
    assertStringIncludes(shown, part);
  }
  assertEquals(
    (html.match(/<tbody>.*<\/tbody>/s)?.[0].match(/<tr>/g) ?? []).length,
    5,
  );
  assertStringIncludes(html, 'href="/dashboard/activity"');
  assertStringIncludes(shown, "All activity");
});

Deno.test("HostView: a workspace name from the audit log is text, never a link", () => {
  const hostile = "<a href=x>javascript:alert(1)";
  const html = render({
    recent: recentOf([row(1, { kind: "allowed" }, hostile)]),
  });
  assertEquals(html.includes(hostile), false);
  assertStringIncludes(html, "&lt;a href=x&gt;javascript:alert(1)");
  assertEquals((html.match(/<a[\s>]/g) ?? []).length, 1);
});

Deno.test("HostView: the recent requests say when they are loading, refused, unreadable or empty", () => {
  assertStringIncludes(
    render({ recent: { kind: "loading" } }),
    "Loading",
  );
  assertStringIncludes(
    text(render({ recent: { kind: "denied" } })),
    "do not allow reading the root",
  );
  assertStringIncludes(
    text(render({ recent: { kind: "failed", message: "timed out" } })),
    "could not be read just now: timed out",
  );
  assertStringIncludes(
    text(render({ recent: recentOf([]) })),
    "No workspace requests in the last 24 hours",
  );
});

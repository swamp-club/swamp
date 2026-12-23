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
import type { AuditEvent } from "../../client/useAuditStream.ts";
import { RequestError } from "../../client/stream.ts";
import {
  type ActivityRead,
  activityReadOfError,
  ActivityView,
} from "./ActivityView.tsx";

const SUSPEND: AuditEvent = {
  id: "e1",
  timestamp: "2026-12-17T11:00:00.000Z",
  instanceId: "root",
  category: "admin",
  stage: "response",
  outcome: "success",
  action: "workspace.suspend",
  resourceKind: "workspace",
  resourceName: "edge-dns",
  principalKind: "user",
  principalId: "alice",
  initiatedBy: "alice",
  sourceIp: "127.0.0.1",
  requestId: "r1",
};

const render = (read: ActivityRead) =>
  renderToStaticMarkup(<ActivityView read={read} onRefresh={() => {}} />);

Deno.test("ActivityView: the feed carries the console's own class, which its header's text size hangs on", () => {
  assertStringIncludes(
    render({
      kind: "read",
      activity: {
        events: [SUSPEND],
        total: 1,
        truncated: false,
        since: "2026-12-16T12:00:00.000Z",
      },
    }),
    'class="act-feed host-console-feed"',
  );
});

const readOf = (
  events: AuditEvent[],
  total = events.length,
  truncated = false,
): ActivityRead => ({
  kind: "read",
  activity: { events, total, truncated, since: "2026-12-16T12:00:00.000Z" },
});

Deno.test("ActivityView: each event is a row, and the page says a terminal's attached start is not here", () => {
  const html = render(readOf([SUSPEND]));
  assertStringIncludes(html, "<h1>Activity</h1>");
  assertStringIncludes(html, "workspace.suspend");
  assertStringIncludes(html, "workspace:edge-dns");
  assertStringIncludes(html, "start is not here");
  assert(!html.includes("Showing the newest"));
});

Deno.test("ActivityView: a window past the cap says how many of how many it shows", () => {
  const html = render(readOf([SUSPEND], 2500));
  assertStringIncludes(html, "Showing the newest 1 of 2,500 events");
});

Deno.test("ActivityView: a window the root read only part of says it holds more", () => {
  const html = render(readOf([SUSPEND], 1, true));
  assertStringIncludes(
    html,
    "Showing the newest 1 events; this window holds more.",
  );
});

Deno.test("ActivityView: an empty read the root cut says so, not that nothing happened", () => {
  const html = render(readOf([], 0, true));
  assertStringIncludes(html, "in the part of the last 24 hours the root read");
  assertStringIncludes(html, "earlier changes may not be shown");
  assert(!html.includes(".swamp/serve.yaml"));
});

Deno.test("ActivityView: no events says so and names where an audit log is set", () => {
  const html = render(readOf([]));
  assertStringIncludes(html, "No workspace changes or sign-ins");
  assertStringIncludes(html, ".swamp/serve.yaml");
});

Deno.test("ActivityView: loading, refused and failed reads each say so, and Refresh waits for a read in flight", () => {
  const loading = render({ kind: "loading" });
  assertStringIncludes(loading, "Loading");
  assertStringIncludes(loading, "disabled");
  assertStringIncludes(
    render({ kind: "denied", message: null }),
    'data-audit-state="denied"',
  );
  assertStringIncludes(
    render({ kind: "failed", message: "socket closed" }),
    "could not be read just now: socket closed",
  );
});

Deno.test("activityReadOfError: a refusal is denied, anything else failed", () => {
  assertEquals(
    activityReadOfError(new RequestError("Access denied", "forbidden")).kind,
    "denied",
  );
  assertEquals(activityReadOfError(new Error("boom")), {
    kind: "failed",
    message: "boom",
  });
});

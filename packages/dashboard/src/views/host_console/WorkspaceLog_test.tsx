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
import {
  LOG_LOADING,
  type LogEvent,
  type LogFilter,
  type LogTail,
  nextLogTail,
} from "../../client/host_console_log.ts";
import { RequestError } from "../../client/stream.ts";
import { WorkspaceLog } from "./WorkspaceLog.tsx";

function render(
  tail: LogTail,
  authMode: string | null = "oauth",
  initialFilter?: LogFilter,
): string {
  return renderToStaticMarkup(
    <WorkspaceLog
      name="edge-dns"
      tail={tail}
      onRetry={() => {}}
      authMode={authMode}
      copy={() => Promise.resolve(true)}
      initialFilter={initialFilter}
    />,
  );
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
}

function reply(
  messages: { message: string; level?: string; source?: string }[],
  extra: { skipped?: number; truncated?: boolean } = {},
): LogEvent {
  return {
    type: "reply",
    payload: {
      data: {
        name: "edge-dns",
        lines: messages.map(({ message, level, source }) => ({
          time: "2026-12-17T10:00:00.000Z",
          source: source ?? "stderr",
          level: level ?? "info",
          message,
        })),
        skipped: extra.skipped ?? 0,
        truncated: extra.truncated ?? false,
        following: true,
      },
    },
  };
}

function failed(code: string, reason?: string): LogEvent {
  return {
    type: "failed",
    error: new RequestError(
      "no",
      code,
      reason === undefined ? undefined : { reason },
    ),
  };
}

function tailOf(...events: LogEvent[]): LogTail {
  return events.reduce(nextLogTail, LOG_LOADING);
}

Deno.test("WorkspaceLog: loading says so", () => {
  const html = render(LOG_LOADING);
  assertStringIncludes(html, "Loading log");
  assertStringIncludes(html, ">Loading<");
});

Deno.test("WorkspaceLog: a denial names the grant and offers no retry", () => {
  const html = render(tailOf(failed("unauthorized")));
  assertStringIncludes(
    text(html),
    "You may not read the log of workspace edge-dns. It needs read on workspace-log:edge-dns.",
  );
  assert(!html.includes("Follow again"));
  assertStringIncludes(html, ">Stopped<");
});

Deno.test("WorkspaceLog: the header names the grant a read needs and that each read is audited, whatever the tail", () => {
  for (
    const tail of [
      LOG_LOADING,
      tailOf(reply([{ message: "up" }])),
      tailOf(failed("unauthorized")),
    ]
  ) {
    const said = text(render(tail));
    assertStringIncludes(
      said,
      "Reading it needs read on workspace-log:edge-dns",
    );
    assertStringIncludes(
      said,
      "admins pass unless a deny refuses them. Each read is audited.",
    );
    assert(!/root admins only/i.test(said), said);
  }
});

Deno.test("WorkspaceLog: an auth mode not yet known takes the grant wording", () => {
  assertStringIncludes(
    text(render(LOG_LOADING, null)),
    "Reading it needs read on workspace-log:edge-dns",
  );
});

Deno.test("WorkspaceLog: in auth mode none the header names no grant and still says reads are audited", () => {
  const said = text(render(tailOf(reply([{ message: "up" }])), "none"));
  assertStringIncludes(
    said,
    "In auth mode none, anyone who can reach the host may read it. Each read is audited.",
  );
  assert(!said.includes("workspace-log:"), said);
});

Deno.test("WorkspaceLog: an unavailable log or a failed read offers Follow again", () => {
  const unavailable = render(tailOf(failed("log_unavailable")));
  assertStringIncludes(unavailable, "cannot confirm which folder");
  assertStringIncludes(unavailable, "Follow again");
  assertStringIncludes(render(tailOf(failed("host_error"))), "Follow again");
});

Deno.test("WorkspaceLog: no lines yet says a workspace that has not run has no log", () => {
  const html = render(tailOf(reply([])));
  assertStringIncludes(html, "No log lines yet");
  assertStringIncludes(html, ">Following<");
  assert(!html.includes('role="log"'));
});

Deno.test("WorkspaceLog: lines show level, source and message, in a box screen readers do not read aloud", () => {
  const html = render(tailOf(reply([
    { message: "listening" },
    { message: "boom", level: "error" },
  ])));
  assertStringIncludes(html, 'role="log"');
  assertStringIncludes(html, 'aria-live="off"');
  assertStringIncludes(html, 'dateTime="2026-12-17T10:00:00.000Z"');
  assertStringIncludes(html, "2026-12-17 10:00:00 UTC");
  assertStringIncludes(html, "listening");
  assertStringIncludes(html, "host-console-log-line is-error");
  assertStringIncludes(html, ">stderr<");
  assertStringIncludes(html, ">Following<");
  assertEquals(html.match(/host-console-log-line[ "]/g)?.length, 2);
});

Deno.test("WorkspaceLog: a message is text, never markup or a link", () => {
  const html = render(tailOf(reply([
    { message: '<a href="https://evil.example">click</a>\x1b[31m red' },
  ])));
  assert(!html.includes("<a "), html);
  assertStringIncludes(html, "&lt;a href=");
  assert(!html.includes("\x1b"));
  assertStringIncludes(html, " red");
});

Deno.test("WorkspaceLog: a level outside the fixed set adds no class", () => {
  const html = render(tailOf(reply([{ message: "m", level: 'x" onclick="' }])));
  assertStringIncludes(html, 'class="host-console-log-line"');
});

Deno.test("WorkspaceLog: notes say what was skipped, cut or no longer kept", () => {
  const html = render(
    tailOf(reply([{ message: "a" }], { skipped: 2, truncated: true })),
  );
  assertStringIncludes(text(html), "2 lines not written by the host");
  assertStringIncludes(text(html), "A limit on the host cut some lines");
});

Deno.test("WorkspaceLog: an ended follow keeps its lines, says why and offers Follow again when it can help", () => {
  for (
    const [reason, expected, retry] of [
      ["lagged", "The log ran ahead of this page.", true],
      ["session_ended", "Your sign-in expired.", true],
      ["access", "You may no longer read the log of workspace edge-dns.", true],
      ["deleted", "Workspace edge-dns was deleted.", false],
      ["owner_changed", "Workspace edge-dns now serves another folder.", false],
    ] as const
  ) {
    const html = render(
      tailOf(reply([{ message: "kept" }]), failed("log_follow_ended", reason)),
    );
    assertStringIncludes(html, "kept");
    assertStringIncludes(text(html), expected);
    assertStringIncludes(html, ">Stopped<");
    assertEquals(html.includes("Follow again"), retry, reason);
  }
});

Deno.test("WorkspaceLog: a screen reader hears the problem once, from the live region", () => {
  const html = render(tailOf(failed("log_unavailable")));
  const said = "cannot confirm which folder";
  assertEquals(html.split(said).length - 1, 2);
  assertStringIncludes(html, 'role="status" aria-live="polite"');
  assert(
    /<p[^>]*aria-hidden="true"[^>]*>[^<]*cannot confirm which folder/.test(
      html,
    ),
    html,
  );
});

Deno.test("WorkspaceLog: a dropped connection after lines says so", () => {
  const html = render(tailOf(reply([{ message: "kept" }]), {
    type: "failed",
    error: new Error("WebSocket closed"),
  }));
  assertStringIncludes(html, "The connection to the host dropped.");
});

const MIXED = tailOf(reply([
  { message: "listening", source: "record" },
  { message: "cannot bind port", source: "stderr" },
  { message: "disk is nearly full", source: "record", level: "warning" },
]));

Deno.test("WorkspaceLog: Problems only keeps stderr and warnings, and says how many lines it shows", () => {
  const html = render(MIXED, "oauth", { find: "", problems: true });
  assert(!html.includes("listening"));
  assertStringIncludes(html, "cannot bind port");
  assertStringIncludes(html, "disk is nearly full");
  assertStringIncludes(text(html), "2 of 3 lines");
  assertStringIncludes(html, "Copy shown lines");
});

Deno.test("WorkspaceLog: a filter that keeps nothing says so, not that there is no log", () => {
  const found = render(MIXED, "oauth", { find: "zebra", problems: false });
  assertStringIncludes(found, "No lines match.");
  assert(!found.includes("No log lines yet"));
  assert(!found.includes("Copy shown lines"));
  const quiet = tailOf(reply([{ message: "up", source: "record" }]));
  assertStringIncludes(
    render(quiet, "oauth", { find: "", problems: true }),
    "No problems in these lines.",
  );
});

Deno.test("WorkspaceLog: find, the filter and copy show only with lines to use them on", () => {
  assertStringIncludes(render(MIXED), 'aria-label="Find in log"');
  assertStringIncludes(render(MIXED), "Copy log");
  assert(!text(render(MIXED)).includes("of 3 lines"));
  for (
    const tail of [LOG_LOADING, tailOf(reply([])), tailOf(failed("forbidden"))]
  ) {
    const html = render(tail);
    assert(!html.includes("Find in log"));
    assert(!html.includes("Copy log"));
  }
});

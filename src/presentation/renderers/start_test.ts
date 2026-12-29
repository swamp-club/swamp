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
import { stripAnsiCode } from "@std/fmt/colors";
import {
  createStartRenderer,
  exposedWarning,
  formatCreated,
  idleWait,
  pageReadyLine,
  sshHint,
  stopHint,
  stoppedLine,
  taskDetail,
} from "./start.ts";

const AT = new Date("2026-12-15T19:10:01.000Z");
const STAMP = "19:10:01 UTC";

Deno.test("formatCreated: the local date and time a task was created", () => {
  // Built from local fields, so the test holds in any time zone.
  const created = new Date(2026, 9, 12, 14, 5).toISOString();
  assertEquals(formatCreated(created), "2026-10-12 14:05");
  assertEquals(formatCreated("not a date"), "not a date");
});

Deno.test("taskDetail: when the task was created, and how far it got", () => {
  const createdAt = new Date(2026, 9, 12, 9, 30).toISOString();
  const base = {
    id: "t",
    title: "List my pods",
    harness: null,
    harnessDisplayName: null,
    createdAt,
    launchedAt: null,
    briefFile: null,
    closedAt: null,
  };
  assertEquals(
    taskDetail({ ...base, step: "agent" }),
    "created 2026-10-12 09:30 · at the agent step",
  );
  assertEquals(
    taskDetail({
      ...base,
      step: "launched",
      harness: "claude",
      harnessDisplayName: "Claude Code",
      launchedAt: createdAt,
    }),
    "created 2026-10-12 09:30 · launched with Claude Code",
  );
});

Deno.test("pageReadyLine: swamp start names itself; swamp dashboard names the repo's dashboard", () => {
  assertEquals(
    pageReadyLine(true, false),
    "Opened swamp start in your browser. If it didn't appear, open:",
  );
  assertEquals(
    pageReadyLine(true, true),
    "Opened this repo's dashboard in your browser. If it didn't appear, open:",
  );
  assertEquals(
    pageReadyLine(false, true),
    "Open this page in your browser to continue:",
  );
});

function captureStdout(run: () => void): string[] {
  const out: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => out.push(stripAnsiCode(msg));
  try {
    run();
  } finally {
    console.log = originalLog;
  }
  return out;
}

Deno.test("pageReady: proxy URLs come before the stop hint, which stays the last line", () => {
  const renderer = createStartRenderer("log", () => AT);
  const url = "http://127.0.0.1:1/dashboard/w/r#token=t";
  assertEquals(
    captureStdout(() =>
      renderer.pageReady(url, false, true, [
        "https://a.example/dashboard/w/r#token=t",
        "https://b.example/dashboard/w/r#token=t",
      ])
    ),
    [
      "",
      `${STAMP} ${pageReadyLine(false, true)}`,
      `  ${url}`,
      "Through your proxy (it must serve HTTPS), open:",
      "  https://a.example/dashboard/w/r#token=t",
      "  https://b.example/dashboard/w/r#token=t",
      "Press Ctrl-C to stop it. Closing this terminal leaves it running.",
    ],
  );
  assertEquals(captureStdout(() => renderer.pageReady(url, false, true)), [
    "",
    `${STAMP} ${pageReadyLine(false, true)}`,
    `  ${url}`,
    "Press Ctrl-C to stop it. Closing this terminal leaves it running.",
  ]);
  assertEquals(
    captureStdout(() =>
      createStartRenderer("json").pageReady(url, false, true, ["https://a/"])
    ),
    [],
  );
});

Deno.test("pageReady: on loopback only, the output is unchanged unless this is an SSH session", () => {
  const renderer = createStartRenderer("log", () => AT);
  const url = "http://127.0.0.1:1/dashboard/start#token=t";
  assertEquals(captureStdout(() => renderer.pageReady(url, false)), [
    "",
    `${STAMP} ${pageReadyLine(false, false)}`,
    `  ${url}`,
    stopHint(false),
  ]);
  assertEquals(
    captureStdout(() =>
      renderer.pageReady(url, false, false, [], {
        exposed: false,
        networkUrls: [],
        sshHint: true,
      })
    ),
    [
      "",
      `${STAMP} ${pageReadyLine(false, false)}`,
      `  ${url}`,
      sshHint(false),
      stopHint(false),
    ],
  );
});

Deno.test("pageReady: served to other machines, lists their URLs and warns before the stop hint", () => {
  const renderer = createStartRenderer("log", () => AT);
  const url = "http://127.0.0.1:8765/dashboard/start#token=t";
  assertEquals(
    captureStdout(() =>
      renderer.pageReady(url, false, false, [], {
        exposed: true,
        networkUrls: [
          "http://devbox:8765/dashboard/start#token=t",
          "http://192.168.1.40:8765/dashboard/start#token=t",
        ],
        sshHint: false,
      })
    ),
    [
      "",
      `${STAMP} ${pageReadyLine(false, false)}`,
      `  ${url}`,
      "From another machine, open:",
      "  http://devbox:8765/dashboard/start#token=t",
      "  http://192.168.1.40:8765/dashboard/start#token=t",
      `! ${exposedWarning(false)}`,
      stopHint(false),
    ],
  );
});

Deno.test("pageReady: served on one network address, warns even with no other URL to list", () => {
  const renderer = createStartRenderer("log", () => AT);
  const url = "http://192.168.1.40:8765/dashboard/start#token=t";
  assertEquals(
    captureStdout(() =>
      renderer.pageReady(url, false, false, [], {
        exposed: true,
        networkUrls: [],
        sshHint: false,
      })
    ),
    [
      "",
      `${STAMP} ${pageReadyLine(false, false)}`,
      `  ${url}`,
      `! ${exposedWarning(false)}`,
      stopHint(false),
    ],
  );
});

Deno.test("sshHint and exposedWarning: name the command that serves the page", () => {
  assertEquals(
    sshHint(false),
    "This page opens only on this machine. To open it from yours, run `swamp start --no-browser --host 0.0.0.0`.",
  );
  assertEquals(
    sshHint(true).includes("`swamp dashboard --no-browser --host 0.0.0.0`"),
    true,
  );
  assertEquals(exposedWarning(false).includes("launches agents"), true);
  assertEquals(exposedWarning(true).includes("workflows"), true);
  assertEquals(exposedWarning(true).includes("unencrypted (HTTP)"), true);
  assertEquals(exposedWarning(false, true).includes("unencrypted"), false);
  assertEquals(exposedWarning(false, true).includes("sign in"), true);
});

Deno.test("stopHint: swamp start says its terminal keeps the page; swamp dashboard says closing it leaves it running", () => {
  assertEquals(
    stopHint(false),
    "This terminal keeps the page running. Press Ctrl-C to stop it.",
  );
  assertEquals(
    stopHint(true),
    "Press Ctrl-C to stop it. Closing this terminal leaves it running.",
  );
});

Deno.test("taskDetail: a closed task says when it was closed", () => {
  const createdAt = new Date(2026, 9, 12, 9, 30).toISOString();
  const closedAt = new Date(2026, 9, 14, 17, 0).toISOString();
  assertEquals(
    taskDetail({
      id: "t",
      title: "List my pods",
      step: "task",
      harness: null,
      harnessDisplayName: null,
      createdAt,
      launchedAt: null,
      briefFile: null,
      closedAt,
    }),
    "created 2026-10-12 09:30 · not started · closed 2026-10-14 17:00",
  );
});

Deno.test("closureHandlers: log names the task and workspace; json prints the result", () => {
  const data = {
    taskId: "t-1",
    workspace: "misty-heron",
    workspacePath: "/w/misty-heron",
    title: "Back up postgres",
    closedAt: "2026-10-14T17:00:00.000Z",
  };
  const event = { kind: "completed" as const, data };
  assertEquals(
    captureStdout(() =>
      createStartRenderer("log").closureHandlers("close").completed(event)
    ),
    ['✓ Closed "Back up postgres" in misty-heron.'],
  );
  assertEquals(
    captureStdout(() =>
      createStartRenderer("log").closureHandlers("reopen").completed({
        kind: "completed",
        data: { ...data, closedAt: null },
      })
    ),
    ['✓ Reopened "Back up postgres" in misty-heron.'],
  );
  assertEquals(
    JSON.parse(
      captureStdout(() =>
        createStartRenderer("json").closureHandlers("close").completed(event)
      ).join("\n"),
    ),
    data,
  );
});

Deno.test("idleWait: seconds under a minute, whole minutes from a minute up", () => {
  assertEquals(idleWait(20), "under a second");
  assertEquals(idleWait(1_000), "1 second");
  assertEquals(idleWait(45_500), "45 seconds");
  assertEquals(idleWait(60_000), "1 minute");
  assertEquals(idleWait(10 * 60_000), "10 minutes");
});

Deno.test("paused: the stop line carries the time, and an idle stop says how long no page was open", () => {
  const renderer = createStartRenderer("log", () => AT);
  assertEquals(captureStdout(() => renderer.paused()), [
    "",
    `${STAMP} Stopped. Run \`swamp start\` to get back to your workspaces.`,
  ]);
  assertEquals(captureStdout(() => renderer.paused(false, 10 * 60_000)), [
    "",
    `${STAMP} Stopped after 10 minutes with no page open. Run \`swamp start\` to get back to your workspaces.`,
  ]);
  assertEquals(captureStdout(() => renderer.paused(true)), [
    "",
    `${STAMP} ${stoppedLine(true)}`,
  ]);
  assertEquals(
    stoppedLine(true),
    "Stopped. Run `swamp dashboard` to open it again.",
  );
  assertEquals(
    captureStdout(() => createStartRenderer("json").paused(false, 1)),
    [],
  );
});

Deno.test("pageReady: with start's own certificate, a trusted name is not called a proxy", () => {
  const lines = captureStdout(() =>
    createStartRenderer("log", () => AT).pageReady(
      "https://100.64.0.1:8765/dashboard/start#token=t",
      false,
      false,
      ["https://studio.example.ts.net:8765/dashboard/start#token=t"],
      { exposed: true, networkUrls: [], sshHint: false, tls: true },
    )
  );
  assertEquals(lines.includes("By name, open:"), true);
  assertEquals(
    lines.some((line) => line.includes("Through your proxy")),
    false,
  );
});

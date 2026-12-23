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
import type { ConsoleWorkspace } from "../../client/host_console_workspaces.ts";
import {
  actionConfirmation,
  type ActionStep,
  IDLE,
} from "../../client/workspace_actions.ts";
import { WorkspaceActions } from "./WorkspaceActions.tsx";

const copy = () => Promise.resolve(true);

const EDGE: ConsoleWorkspace = {
  name: "edge-dns",
  address: "https://host.example/w/edge-dns",
  wanted: "active",
  state: "ready",
  restarts: 0,
  reason: null,
  whose: "host",
  heldBy: "terminal",
  changedAt: null,
  observedAt: null,
  retryAt: null,
  authMode: null,
  approvalExpiresAt: null,
  allowed: { suspend: true, resume: true, delete: true, approve: false },
};

function render(
  workspace: ConsoleWorkspace,
  step: ActionStep = IDLE,
  now = 0,
): string {
  return renderToStaticMarkup(
    <WorkspaceActions
      workspace={workspace}
      step={step}
      onEvent={() => {}}
      copy={copy}
      heading={{ current: null }}
      now={now}
    />,
  );
}

function button(html: string, label: string): string {
  const found = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  assert(found, `no ${label} button in ${html}`);
  return found[0];
}

Deno.test("WorkspaceActions: a ready workspace a terminal holds offers Open, both copies, Keep running, Suspend and Delete", () => {
  const html = render(EDGE);
  assertStringIncludes(html, 'href="/dashboard/w/edge-dns/"');
  for (
    const label of [
      "Copy address",
      "Copy CLI flag",
      "Keep running",
      "Suspend",
      "Delete",
    ]
  ) {
    assert(!button(html, label).includes("disabled"), label);
  }
  assert(!html.includes(">Resume<"));
});

Deno.test("WorkspaceActions: an action the caller may not take is disabled and says why; the operator's repo names the remove command", () => {
  const html = render({
    ...EDGE,
    state: "stopped",
    heldBy: "terminal_closed",
    whose: "operator",
    allowed: { suspend: false, resume: false, delete: false, approve: false },
  });
  const resume = button(html, "Resume");
  assertStringIncludes(resume, "disabled");
  assertStringIncludes(resume, "root&#x27;s admins");
  assert(!html.includes(">Open<"), "not ready, so no Open");
  assert(!html.includes(">Delete<"));
  assertStringIncludes(html, "swamp workspace remove edge-dns");
});

Deno.test("WorkspaceActions: while sending every action is disabled, and a refusal is shown", () => {
  const sending = render(EDGE, { kind: "sending", action: "suspend" });
  assertStringIncludes(button(sending, "Suspend…"), "disabled");
  assertStringIncludes(button(sending, "Delete"), "disabled");
  const refused = render(EDGE, {
    kind: "refused",
    action: "suspend",
    message: "You may not suspend edge-dns.",
  });
  assertStringIncludes(refused, 'role="alert"');
  assertStringIncludes(refused, "You may not suspend edge-dns.");
});

Deno.test("WorkspaceActions: Delete's confirmation waits for the name typed exactly", () => {
  const confirmation = actionConfirmation("delete", EDGE);
  assert(confirmation);
  const typed = (text: string) =>
    render(EDGE, {
      kind: "confirming",
      action: "delete",
      typeName: true,
      typed: text,
    });
  const html = typed("edge");
  assertStringIncludes(html, "Delete edge-dns?");
  assertStringIncludes(
    html,
    'Type <span class="mono">edge-dns</span> to confirm.',
  );
  const submit = (markup: string) =>
    markup.match(/<button type="submit"[^>]*>/)?.[0] ?? "";
  assertStringIncludes(submit(html), "disabled");
  assertEquals(submit(typed("edge-dns")).includes("disabled"), false);
});

Deno.test("WorkspaceActions: Keep running's confirmation says the terminal's swamp serve exits", () => {
  const html = render(EDGE, {
    kind: "confirming",
    action: "keep-running",
    typeName: false,
    typed: "",
  });
  assertStringIncludes(html, "Keep edge-dns running?");
  assertStringIncludes(html, "and exits");
  assert(!html.includes("to confirm."));
});

Deno.test("WorkspaceActions: one primary action, by state, and none while backing off", () => {
  const primary = (html: string) =>
    [...html.matchAll(/<(?:a|button)[^>]*host-console-primary[^>]*>([^<]*)</g)]
      .map((m) => m[1]);
  assertEquals(primary(render(EDGE)), ["Open"]);
  for (const state of ["failed", "stopped"] as const) {
    assertEquals(
      primary(render({ ...EDGE, state, heldBy: "background" })),
      ["Resume"],
      state,
    );
  }
  assertEquals(
    primary(render({ ...EDGE, state: "backoff", heldBy: "background" })),
    [],
  );
});

Deno.test("WorkspaceActions: Delete and the copies sit in a closed menu, and its dialog does not", () => {
  const html = render(EDGE, {
    kind: "confirming",
    action: "delete",
    typeName: true,
    typed: "",
  });
  const menu = html.match(
    /<div[^>]*host-console-more-items"[^>]*hidden=""[^>]*>(.*?)<\/div>/,
  );
  assert(menu, html);
  for (const label of ["Copy address", "Copy CLI flag", "Delete"]) {
    assertStringIncludes(menu[1], `>${label}</button>`);
  }
  assert(!menu[1].includes("Suspend"));
  assert(!menu[1].includes("<dialog"));
  assertStringIncludes(html, "<dialog");
  assertStringIncludes(html, 'aria-expanded="false"');
});

Deno.test("WorkspaceActions: while a change is pending one line takes the actions' place, and the copies stay", () => {
  const changedAt = "2026-11-17T10:00:00.000Z";
  const soon = Date.parse(changedAt) + 5_000;
  const late = Date.parse(changedAt) + 120_000;
  const suspending: ConsoleWorkspace = {
    ...EDGE,
    wanted: "suspended",
    heldBy: "not_running",
    changedAt,
  };
  const html = render(suspending, IDLE, soon);
  assertStringIncludes(
    html,
    "Stopping its serve. Running work gets time to finish.",
  );
  for (
    const label of ["Open", "Suspend", "Resume", "Delete", "Go to its log"]
  ) {
    assert(!html.includes(`>${label}<`), label);
  }
  assertStringIncludes(html, "Copy address");

  const stuck = render(suspending, IDLE, late);
  assertStringIncludes(stuck, "Its serve has still not stopped.");
  assertStringIncludes(stuck, ">Go to its log<");

  const removing: ConsoleWorkspace = { ...suspending, wanted: "deleted" };
  assertStringIncludes(
    render(removing, IDLE, soon),
    "Stopping its serve, then removing its folder.",
  );
  const stopped: ConsoleWorkspace = { ...removing, state: "stopped" };
  assertStringIncludes(render(stopped, IDLE, soon), "Removing its folder");
  // the log says nothing of a removal
  assert(!render(stopped, IDLE, late).includes("Go to its log"));
});

Deno.test("WorkspaceActions: a refusal goes once a change is pending", () => {
  const refused: ActionStep = {
    kind: "refused",
    action: "suspend",
    message: "Not allowed.",
  };
  assertStringIncludes(render(EDGE, refused), "Not allowed.");
  assert(
    !render({ ...EDGE, wanted: "suspended" }, refused).includes("Not allowed."),
  );
});

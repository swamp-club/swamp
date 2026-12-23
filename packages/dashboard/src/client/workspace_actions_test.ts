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

import { assert, assertEquals } from "@std/assert";
import type { ConsoleWorkspace } from "./host_console_workspaces.ts";
import {
  actionConfirmation,
  type ActionStep,
  IDLE,
  inspectorActions,
  newCreateStep,
  newWorkspaceProblem,
  nextActionStep,
  nextCreateStep,
  rowAction,
  settleWatch,
  type WorkspaceAction,
  workspaceActions,
  workspaceAddress,
} from "./workspace_actions.ts";

const ALL = { suspend: true, resume: true, delete: true, approve: false };
const NONE = { suspend: false, resume: false, delete: false, approve: false };

function ws(fields: Partial<ConsoleWorkspace> = {}): ConsoleWorkspace {
  return {
    name: "edge-dns",
    address: "https://host.example/w/edge-dns",
    wanted: "active",
    state: "ready",
    restarts: 0,
    reason: null,
    whose: "host",
    heldBy: "background",
    changedAt: null,
    observedAt: null,
    retryAt: null,
    authMode: null,
    approvalExpiresAt: null,
    allowed: ALL,
    ...fields,
  };
}

const shown = (workspace: ConsoleWorkspace) =>
  workspaceActions(workspace).buttons.map((b) => b.action);

Deno.test("workspaceActions: each action is shown only in the states the design names", () => {
  const cases: [string, Partial<ConsoleWorkspace>, WorkspaceAction[]][] = [
    ["ready in the background", {}, ["suspend", "delete"]],
    ["held by a terminal", { heldBy: "terminal" }, [
      "keep-running",
      "suspend",
      "delete",
    ]],
    ["starting", { state: "starting" }, ["suspend", "delete"]],
    ["backoff", { state: "backoff" }, ["suspend", "delete"]],
    ["stopped", { state: "stopped", wanted: "suspended" }, [
      "resume",
      "delete",
    ]],
    ["failed", { state: "failed" }, ["resume", "delete"]],
    ["failed while a terminal holds it", {
      state: "failed",
      heldBy: "terminal",
    }, ["keep-running", "delete"]],
    ["stopped while a terminal holds it", {
      state: "stopped",
      heldBy: "terminal",
    }, ["keep-running", "delete"]],
    ["terminal closed", {
      state: "stopped",
      heldBy: "terminal_closed",
    }, ["resume", "delete"]],
    ["created and never started", {
      state: null,
      wanted: "suspended",
      heldBy: "not_running",
    }, ["resume", "delete"]],
    ["being removed", { wanted: "deleted", state: "stopped" }, []],
    ["being suspended", { wanted: "suspended", heldBy: "not_running" }, []],
    ["suspended by its terminal and still up", {
      wanted: "suspended",
      heldBy: "stopped_by_terminal",
    }, []],
    ["failed when it was suspended", {
      wanted: "suspended",
      state: "failed",
      heldBy: "not_running",
    }, ["resume", "delete"]],
    ["the operator's repo", { whose: "operator" }, ["suspend"]],
    ["whose cannot be read", { whose: null }, ["suspend"]],
  ];
  for (const [label, fields, expected] of cases) {
    assertEquals(shown(ws(fields)), expected, label);
  }
});

Deno.test("workspaceActions: Open only when ready; the operator's repo names the remove command", () => {
  assertEquals(workspaceActions(ws()).open, true);
  assertEquals(workspaceActions(ws({ state: "starting" })).open, false);
  for (const wanted of ["suspended", "deleted"] as const) {
    assertEquals(workspaceActions(ws({ wanted })).open, false, wanted);
    assertEquals(rowAction(ws({ wanted })), null, wanted);
  }
  assertEquals(workspaceActions(ws()).removeCommand, null);
  assertEquals(
    workspaceActions(ws({ whose: "operator" })).removeCommand,
    "swamp workspace remove edge-dns",
  );
});

Deno.test("workspaceActions: enabled from allowed, with Keep running read from resume, and a reason when not", () => {
  const terminal = ws({ heldBy: "terminal" });
  const enabled = (workspace: ConsoleWorkspace) =>
    Object.fromEntries(
      workspaceActions(workspace).buttons.map((b) => [b.action, b.enabled]),
    );
  assertEquals(enabled(terminal), {
    "keep-running": true,
    suspend: true,
    delete: true,
  });
  assertEquals(
    enabled({
      ...terminal,
      allowed: { suspend: true, resume: false, delete: false, approve: false },
    }),
    { "keep-running": false, suspend: true, delete: false },
  );
  for (const allowed of [NONE, null]) {
    for (const button of workspaceActions({ ...terminal, allowed }).buttons) {
      assertEquals(button.enabled, false);
      assert(button.why !== null && button.why !== "", button.action);
    }
  }
  const operator = workspaceActions(ws({ whose: "operator", allowed: NONE }));
  assert(operator.buttons[0].why?.includes("root's admins"));
  // whose unknown, or a refusal from state, blames neither the root's admins nor grants alone
  for (const whose of [null, "host"] as const) {
    const why = workspaceActions(ws({ whose, allowed: NONE })).buttons[0].why;
    assert(why?.includes("refuse this right now"), why ?? "");
  }
});

Deno.test("actionConfirmation: Keep running and a terminal's Suspend say the terminal exits; Delete needs the name; Resume asks nothing", () => {
  const keep = actionConfirmation("keep-running", ws({ heldBy: "terminal" }));
  assert(keep?.body.join(" ").includes("exits"));
  assert(keep?.body.join(" ").includes("keeps running"));
  const suspendHeld = actionConfirmation("suspend", ws({ heldBy: "terminal" }));
  assert(suspendHeld?.body.join(" ").includes("exits"));
  const suspend = actionConfirmation("suspend", ws());
  assert(!suspend?.body.join(" ").includes("exits"));
  assertEquals(actionConfirmation("delete", ws())?.typeName, true);
  assertEquals(actionConfirmation("suspend", ws())?.typeName, false);
  assertEquals(actionConfirmation("resume", ws()), null);
  for (const action of ["keep-running", "suspend", "delete"] as const) {
    const text = JSON.stringify(actionConfirmation(action, ws()));
    assert(!/\bowners?\b/i.test(text), text);
  }
});

Deno.test("nextActionStep: a confirm sends once, a typed name must match exactly, and only the request's end leaves sending", () => {
  const del = actionConfirmation("delete", ws());
  let step: ActionStep = nextActionStep(
    IDLE,
    { type: "ask", action: "delete", confirmation: del },
    "edge-dns",
  );
  assertEquals(step.kind, "confirming");
  step = nextActionStep(step, { type: "confirm" }, "edge-dns");
  assertEquals(step.kind, "confirming", "nothing typed");
  step = nextActionStep(step, { type: "type", text: "edge-DNS" }, "edge-dns");
  assertEquals(
    nextActionStep(step, { type: "confirm" }, "edge-dns").kind,
    "confirming",
  );
  step = nextActionStep(step, { type: "type", text: "edge-dns" }, "edge-dns");
  step = nextActionStep(step, { type: "confirm" }, "edge-dns");
  assertEquals(step, { kind: "sending", action: "delete" });
  for (
    const event of [
      { type: "confirm" },
      { type: "keep" },
      { type: "ask", action: "suspend", confirmation: null },
    ] as const
  ) {
    assertEquals(nextActionStep(step, event, "edge-dns"), step);
  }
  assertEquals(
    nextActionStep(step, { type: "failed", message: "No." }, "edge-dns"),
    { kind: "refused", action: "delete", message: "No." },
  );
  assertEquals(nextActionStep(step, { type: "done" }, "edge-dns"), IDLE);
});

Deno.test("nextActionStep: Resume sends at once, Cancel returns to idle, and a refusal stays until the next action", () => {
  assertEquals(
    nextActionStep(
      IDLE,
      { type: "ask", action: "resume", confirmation: null },
      "x",
    ),
    { kind: "sending", action: "resume" },
  );
  const asking = nextActionStep(IDLE, {
    type: "ask",
    action: "suspend",
    confirmation: actionConfirmation("suspend", ws()),
  }, "x");
  assertEquals(nextActionStep(asking, { type: "keep" }, "x"), IDLE);
  const refused: ActionStep = {
    kind: "refused",
    action: "suspend",
    message: "No.",
  };
  assertEquals(nextActionStep(refused, { type: "done" }, "x"), refused);
  assertEquals(
    nextActionStep(refused, {
      type: "ask",
      action: "resume",
      confirmation: null,
    }, "x"),
    { kind: "sending", action: "resume" },
  );
});

Deno.test("settleWatch: each action settles on its end state, and one already there settles only after leaving it", () => {
  const list = (fields: Partial<ConsoleWorkspace> | null) =>
    fields === null ? [] : [ws(fields)];
  const suspend = settleWatch(
    { action: "suspend", name: "edge-dns" },
    list({}),
  );
  assertEquals(suspend(list({})), false);
  assertEquals(suspend(list({ state: "stopped" })), true);
  assertEquals(suspend(list({ state: "failed" })), false);
  assertEquals(
    suspend(list({ state: "failed", wanted: "suspended" })),
    true,
    "the host leaves it failed",
  );

  const resumeFailed = settleWatch(
    { action: "resume", name: "edge-dns" },
    list({ state: "failed" }),
  );
  assertEquals(resumeFailed(list({ state: "failed" })), false);
  assertEquals(resumeFailed(list({ state: "starting" })), false);
  assertEquals(resumeFailed(list({ state: "failed" })), true);

  const keep = settleWatch(
    { action: "keep-running", name: "edge-dns" },
    list({ heldBy: "terminal" }),
  );
  assertEquals(keep(list({ heldBy: "terminal" })), false);
  // the terminal's own Ctrl-C may land first, which also ends the wait
  assertEquals(keep(list({ heldBy: "stopped_by_terminal" })), true);

  const del = settleWatch({ action: "delete", name: "edge-dns" }, list({}));
  assertEquals(del(list({ wanted: "deleted" })), false);
  assertEquals(del(list(null)), true);

  const created = settleWatch(
    { action: "create", name: "edge-dns", start: false },
    null,
  );
  assertEquals(created(list(null)), false);
  assertEquals(created(list({ state: null })), true);
  const started = settleWatch(
    { action: "create", name: "edge-dns", start: true },
    null,
  );
  assertEquals(started(list({ state: null })), false);
  assertEquals(started(list({ state: "ready" })), true);
});

Deno.test("newWorkspaceProblem: the server's name rule, and a name already listed", () => {
  assertEquals(newWorkspaceProblem("", []), null);
  assertEquals(newWorkspaceProblem("new-one", [ws()]), null);
  assertEquals(newWorkspaceProblem("edge-dns", [ws()]), "taken");
  for (const bad of ["Edge", "-lead", "has space", "a".repeat(64), "a/b"]) {
    assertEquals(newWorkspaceProblem(bad, null), "invalid", bad);
  }
  assertEquals(newWorkspaceProblem("a".repeat(63), null), null);
});

Deno.test("workspaceAddress: the host address with /w/<name>, with or without a trailing slash", () => {
  assertEquals(
    workspaceAddress("http://127.0.0.1:8080", "billing"),
    "http://127.0.0.1:8080/w/billing",
  );
  assertEquals(
    workspaceAddress("https://swamp.example.com//", "billing"),
    "https://swamp.example.com/w/billing",
  );
});

Deno.test("nextCreateStep: create then start, a refused create keeps the form, and a refused start keeps the workspace", () => {
  let step = nextCreateStep(newCreateStep(), { type: "name", name: "new-one" });
  assertEquals(step, { kind: "editing", name: "new-one", start: true });
  assertEquals(
    nextCreateStep(step, { type: "submit", problem: "invalid" }),
    step,
  );
  step = nextCreateStep(step, { type: "submit", problem: null });
  assertEquals(step.kind, "creating");
  assertEquals(nextCreateStep(step, { type: "submit", problem: null }), step);
  const refused = nextCreateStep(step, { type: "failed", message: "No." });
  assertEquals(refused, {
    kind: "refused",
    name: "new-one",
    start: true,
    message: "No.",
  });
  step = nextCreateStep(step, { type: "created" });
  assertEquals(step, { kind: "starting", name: "new-one" });
  assertEquals(nextCreateStep(step, { type: "started" }), {
    kind: "done",
    name: "new-one",
    start: true,
  });
  assertEquals(nextCreateStep(step, { type: "failed", message: "No." }), {
    kind: "created-not-started",
    name: "new-one",
    message: "No.",
  });

  const unstarted = nextCreateStep(
    nextCreateStep(
      { kind: "editing", name: "new-one", start: true },
      { type: "start", start: false },
    ),
    { type: "submit", problem: null },
  );
  assertEquals(nextCreateStep(unstarted, { type: "created" }), {
    kind: "done",
    name: "new-one",
    start: false,
  });
  assertEquals(
    nextCreateStep(newCreateStep(), { type: "submit", problem: null }).kind,
    "editing",
    "an empty name is never sent",
  );
});

Deno.test("workspaceActions: on a workspace a terminal holds, every action that changes it warns that the terminal's swamp serve exits", () => {
  const states = [
    null,
    "stopped",
    "starting",
    "ready",
    "backoff",
    "failed",
  ] as const;
  const wanteds = ["active", "suspended", null] as const;
  for (const state of states) {
    for (const wanted of wanteds) {
      const workspace = ws({ state, wanted, heldBy: "terminal" });
      for (const { action } of workspaceActions(workspace).buttons) {
        if (action === "delete") continue;
        const confirmation = actionConfirmation(action, workspace);
        assert(
          confirmation?.body.join(" ").includes("exits"),
          `${action} on ${state}, wanted ${wanted}, sends without a warning`,
        );
      }
    }
  }
});

Deno.test("rowAction: Open when ready, Resume where the inspector offers it, else nothing", () => {
  const cases: [string, Partial<ConsoleWorkspace>, "open" | "resume" | null][] =
    [
      ["ready", {}, "open"],
      ["ready in a terminal", { heldBy: "terminal" }, "open"],
      ["failed", { state: "failed" }, "resume"],
      ["suspended", { state: "stopped", wanted: "suspended" }, "resume"],
      ["terminal closed", {
        state: "stopped",
        heldBy: "terminal_closed",
      }, "resume"],
      ["created and never started", {
        state: null,
        wanted: "suspended",
        heldBy: "not_running",
      }, "resume"],
      ["starting", { state: "starting" }, null],
      ["backing off", { state: "backoff" }, null],
      // only Keep running, which warns that the terminal's serve exits, may take it over
      ["failed in a terminal", { state: "failed", heldBy: "terminal" }, null],
      ["being removed", { state: "stopped", wanted: "deleted" }, null],
    ];
  for (const [label, fields, expected] of cases) {
    assertEquals(rowAction(ws(fields))?.kind ?? null, expected, label);
  }
});

Deno.test("rowAction: Resume is enabled only when allowed says so, with the reason when not", () => {
  const resume = (allowed: ConsoleWorkspace["allowed"]) => {
    const action = rowAction(ws({ state: "failed", allowed }));
    assert(action?.kind === "resume");
    return action.button;
  };
  assertEquals(resume(ALL).enabled, true);
  assertEquals(resume(ALL).why, null);
  for (const allowed of [NONE, null]) {
    assertEquals(resume(allowed).enabled, false);
    assert(resume(allowed).why);
  }
});

Deno.test("inspectorActions: the primary, secondary and removed actions for each state and holder", () => {
  const of = (fields: Partial<ConsoleWorkspace>) => {
    const { primary, secondary, remove } = inspectorActions(
      workspaceActions(ws(fields)),
    );
    return [
      primary === null || primary === "open" ? primary : primary.action,
      secondary.map((b) => b.action),
      remove?.action ?? null,
    ];
  };
  assertEquals(of({}), ["open", ["suspend"], "delete"]);
  assertEquals(of({ heldBy: "terminal" }), [
    "open",
    ["keep-running", "suspend"],
    "delete",
  ]);
  assertEquals(of({ heldBy: "terminal_closed" }), [
    "open",
    ["suspend", "resume"],
    "delete",
  ]);
  for (const state of ["failed", "stopped"] as const) {
    assertEquals(of({ state }), ["resume", [], "delete"], state);
  }
  for (const state of ["starting", "backoff"] as const) {
    assertEquals(of({ state }), [null, ["suspend"], "delete"], state);
  }
  assertEquals(of({ state: "failed", whose: "operator" }), [
    "resume",
    [],
    null,
  ]);
  assertEquals(of({ state: "stopped", wanted: "deleted" }), [null, [], null]);
});

Deno.test("inspectorActions: every action offered is placed once", () => {
  for (
    const state of [
      "ready",
      "starting",
      "backoff",
      "failed",
      "stopped",
      null,
    ] as const
  ) {
    for (
      const heldBy of [
        "terminal",
        "terminal_closed",
        "background",
        null,
      ] as const
    ) {
      for (const wanted of ["active", "suspended", "deleted", null] as const) {
        const set = workspaceActions(ws({ state, heldBy, wanted }));
        const { primary, secondary, remove } = inspectorActions(set);
        const placed = [
          ...(primary === null || primary === "open" ? [] : [primary]),
          ...secondary,
          ...(remove === null ? [] : [remove]),
        ];
        assertEquals(
          placed.map((b) => b.action).sort(),
          set.buttons.map((b) => b.action).sort(),
        );
        assertEquals(primary === "open", set.open);
      }
    }
  }
});

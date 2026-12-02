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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import { hasControlCharacter } from "../../domain/control_characters.ts";
import { UserError } from "../../domain/errors.ts";
import type {
  PromotedItem,
  PromoteOutcome,
  PromotePlanData,
  WorkspacePromoteData,
} from "../../libswamp/workspace/promote.ts";
import type { SettledPause } from "../../libswamp/workspace/promotion_pauses.ts";
import {
  createWorkspacePromoteHandlers,
  hostedWorkspaceStepLine,
  pauseLines,
  promoteOutcomeLines,
  promoteQuestionText,
  workspacePromoteLines,
} from "./workspace_promote.ts";

function item(overrides: Partial<PromotedItem> = {}): PromotedItem {
  return {
    key: "behavior:dns",
    kind: "behavior",
    name: "dns",
    state: "new",
    action: "create_and_edit",
    reason: null,
    onServer: true,
    unloadedType: null,
    nameRule: null,
    addsSchedule: false,
    unsentChange: false,
    refusedArguments: [],
    unresolvedSteps: [],
    computedSteps: [],
    incomparable: null,
    ...overrides,
  };
}

function data(
  items: readonly PromotedItem[],
  overrides: Partial<PromotePlanData> = {},
): PromotePlanData & { dryRun: true } {
  return {
    dryRun: true,
    workspace: "edge",
    server: "https://serve.example",
    serverName: "edge",
    address: "https://serve.example/w/edge",
    record: "absent",
    localCopy: {
      status: "compared",
      directory: "/cache/config",
      differing: [],
      missing: [],
    },
    items,
    reloadMayFollow: false,
    replacedExtensions: [],
    refusedSends: [],
    pendingPauses: [],
    creates: false,
    ...overrides,
  };
}

const REPO_TARGET = " --repo-dir '/work/my edge'";

function text(d: WorkspacePromoteData): string {
  return stripAnsiCode(workspacePromoteLines(d, REPO_TARGET).join("\n"));
}

Deno.test("workspacePromoteLines: names each file that differs, and what either remedy can replace", () => {
  assertEquals(text(data([])).includes("datastore sync"), false);
  const out = text(data([], {
    localCopy: {
      status: "compared",
      directory: "/cache/config",
      differing: ["models/a\x1b[31m.yaml"],
      missing: ["workflows/workflow-b.yaml"],
    },
  }));
  assertEquals(hasControlCharacter(out.replaceAll("\n", "")), false);
  assertStringIncludes(out, ".yaml  differs");
  assertStringIncludes(
    out,
    "workflows/workflow-b.yaml  is not in the datastore",
  );
  assertStringIncludes(out, "Copy them aside first");
  assertStringIncludes(out, `swamp datastore sync --pull${REPO_TARGET}\n`);
  assertStringIncludes(out, "in /cache/config\n");
  assertStringIncludes(out, "whole datastore");
  assertStringIncludes(out, "replacing local edits");
  assertStringIncludes(out, `swamp datastore sync --push${REPO_TARGET}\n`);
  assertStringIncludes(out, "may replace newer ones");
  assertStringIncludes(out, "save that one again through swamp");
  const unchecked = text(data([], {
    localCopy: {
      status: "unchecked",
      directory: null,
      differing: [],
      missing: [],
    },
  }));
  assertStringIncludes(unchecked, "The local copy was not compared");
  assertEquals(unchecked.includes("datastore sync"), false);
});

Deno.test("workspacePromoteLines: groups what would be sent, what would not and what is in sync", () => {
  const out = text(data([
    item(),
    item({ name: "c", state: "conflict", action: "none", reason: "conflict" }),
    item({ name: "s", state: "in_sync", action: "none" }),
  ]));
  assertStringIncludes(out, "Would be sent: 1\n+ behavior dns  create");
  assertStringIncludes(out, "Would not be sent: 1\n! behavior c  differs");
  assertStringIncludes(out, "In sync: 1");
});

Deno.test("workspacePromoteLines: names the arguments, steps and codes behind an item", () => {
  const out = text(data([
    item({
      state: "new",
      action: "none",
      reason: "vault_rule",
      refusedArguments: ["globalArguments.token"],
    }),
    item({
      kind: "workflow",
      name: "w",
      action: "none",
      reason: "unresolved_step_id",
      state: null,
      unresolvedSteps: [{
        job: "main",
        step: "run",
        field: "modelIdOrName",
        value: "some-id",
        reason: "not_found",
      }],
    }),
    item({
      name: "x",
      state: null,
      action: "none",
      reason: "cannot_compare",
      incomparable: { reason: "refused", code: "unauthorized", unresolved: [] },
    }),
  ]));
  assertStringIncludes(out, "argument globalArguments.token");
  assertStringIncludes(
    out,
    "job main, step run: modelIdOrName some-id names nothing",
  );
  assertStringIncludes(out, "refused to show it (unauthorized)");
});

Deno.test("workspacePromoteLines: says what follows a pull and that a record was not used", () => {
  const out = text(data([], {
    record: "other_repo",
    reloadMayFollow: true,
    replacedExtensions: ["@acme/old"],
  }));
  assertStringIncludes(out, "reload of the server may follow");
  assertStringIncludes(out, "edits included: @acme/old");
  assertStringIncludes(out, "earlier repository");
});

Deno.test("workspacePromoteLines: no text from either side reaches the terminal raw", () => {
  const bad = "a\u001b]0;x\u0007\u009b";
  const lines = workspacePromoteLines(
    data([
      item({
        name: bad,
        state: null,
        action: "none",
        reason: "cannot_compare",
        refusedArguments: [bad],
        computedSteps: [{ job: bad, step: bad, field: "modelName" }],
        incomparable: {
          reason: "unresolved_step_id",
          code: bad,
          unresolved: [{
            job: bad,
            step: bad,
            field: "modelName",
            value: bad,
            reason: "not_found",
          }],
        },
      }),
    ], {
      replacedExtensions: [bad],
      localCopy: {
        status: "compared",
        directory: bad,
        differing: [bad],
        missing: [bad],
      },
    }),
    REPO_TARGET,
  );
  for (const line of lines) {
    assertEquals(hasControlCharacter(stripAnsiCode(line)), false, line);
  }
});

Deno.test("createWorkspacePromoteHandlers: json is the data, and an error is thrown with its code", async () => {
  const logs: string[] = [];
  const original = console.log;
  console.log = (line: string) => logs.push(line);
  const given = data([item()]);
  const handlers = createWorkspacePromoteHandlers("json", REPO_TARGET);
  try {
    await handlers.completed({ kind: "completed", data: given });
  } finally {
    console.log = original;
  }
  assertEquals(JSON.parse(logs.join("\n")), given);
  const error = assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "already_exists", message: "no" },
      }),
    UserError,
  );
  assertEquals(error.code, "already_exists");
});

Deno.test("workspacePromoteLines: a type that is not loaded is named and is not called a secret", () => {
  const out = text(data([
    item({
      action: "none",
      reason: "type_not_loaded",
      unloadedType: "@acme/edge/dns",
    }),
  ]));
  assertStringIncludes(out, "its type @acme/edge/dns is not loaded here");
  assertStringIncludes(out, "swamp doctor extensions");
  assertEquals(out.includes("sensitive"), false);
});

Deno.test("workspacePromoteLines: a name the server refuses gives the rule and the way out", () => {
  const out = text(data([
    item({
      action: "none",
      reason: "name_refused",
      nameRule: "Workflow name must be lowercase alphanumeric with hyphens.",
    }),
  ]));
  assertStringIncludes(out, "the server would refuse to create it");
  assertStringIncludes(out, "lowercase alphanumeric with hyphens");
  assertStringIncludes(out, "Rename it here");
});

Deno.test("workspacePromoteLines: a conflict is told apart by whether the server has the item", () => {
  const conflict = (onServer: boolean) =>
    text(data([
      item({ state: "conflict", action: "none", reason: "conflict", onServer }),
    ]));
  assertStringIncludes(conflict(true), "differs from the server's");
  assertEquals(conflict(false).includes("the server's"), false);
  assertStringIncludes(conflict(false), "removed on the server");
});

function outcome(
  overrides: Partial<PromotePlanData & PromoteOutcome> = {},
): PromotePlanData & PromoteOutcome & { dryRun: false } {
  return {
    ...data([]),
    dryRun: false,
    workspaceTarget: " --server 'https://serve.example/w/my edge'",
    declined: false,
    created: false,
    resumed: false,
    sent: [],
    newerThere: [],
    reloadRefused: null,
    stopped: null,
    settledPauses: [],
    droppedPauses: [],
    lostPauses: null,
    missingVaultKeys: [],
    uncheckedVaults: [],
    ...overrides,
  };
}

const said = (o: Partial<PromotePlanData & PromoteOutcome> = {}) =>
  stripAnsiCode(promoteOutcomeLines(outcome(o)).join("\n"));

const SENT = {
  key: "workflow:nightly",
  kind: "workflow",
  name: "nightly",
  action: "create_and_edit",
  alreadyPulled: false,
  schedulePaused: true,
} as const;

Deno.test("workspacePromoteLines: an item --send can send says how, and a blocked one does not", () => {
  for (const reason of ["conflict", "removed_there"] as const) {
    assertStringIncludes(
      text(data([item({ action: "none", reason })])),
      "sent only with --send behavior:dns",
    );
  }
  assertEquals(
    text(data([item({ action: "none", reason: "vault_rule" })]))
      .includes("--send"),
    false,
  );
});

Deno.test("workspacePromoteLines: names a refused --send and a pending pause", () => {
  const out = text(data([], {
    refusedSends: [{ key: "behavior:x", reason: "unknown_item" }],
    pendingPauses: ["nightly"],
  }));
  assertStringIncludes(out, "behavior:x  it is not in the workspace");
  assertStringIncludes(out, "nothing is sent");
  assertStringIncludes(out, "! workflow nightly");
  assertStringIncludes(out, "--drop-pause");
});

Deno.test("promoteOutcomeLines: names what was sent, a paused schedule and what was not", () => {
  const out = said({
    sent: [SENT, {
      ...SENT,
      kind: "extension",
      name: "@acme/a",
      action: "pull",
      alreadyPulled: true,
      schedulePaused: false,
    }],
    newerThere: ["extension:@acme/b"],
  });
  assertStringIncludes(out, "Sent: 2\n+ workflow nightly  create");
  assertStringIncludes(
    out,
    "swamp workflow schedule resume nightly --server 'https://serve.example/w/my edge'",
  );
  assertStringIncludes(out, "+ extension @acme/a  already there");
  assertStringIncludes(out, "extension:@acme/b  not sent");
  assertStringIncludes(said(), "Nothing to send.");
  assertStringIncludes(said({ declined: true }), "Nothing was sent.");
});

Deno.test("promoteOutcomeLines: a stop names the item and step, and says when the write may have been done", () => {
  for (const mayHaveLanded of [true, false]) {
    const out = said({
      sent: [SENT],
      stopped: {
        key: "behavior:dns",
        step: "edit",
        code: "unauthorized",
        message: "the serve said no",
        mayHaveLanded,
      },
    });
    assertStringIncludes(out, "Sent: 1");
    assertStringIncludes(out, "Stopped changing behavior:dns");
    assertStringIncludes(out, "the serve said no");
    assertEquals(out.includes("may have done it"), mayHaveLanded);
    assertStringIncludes(out, "Run this again");
  }
  const none = said({
    stopped: {
      key: null,
      step: "reload",
      code: null,
      message: "m",
      mayHaveLanded: false,
    },
  });
  assertEquals(none.includes("Nothing to send"), false);
});

Deno.test("pauseLines: says what became of each pending pause", () => {
  const settled = { workflow: "nightly", reason: null, code: null } as const;
  const lines = (s: SettledPause[], dropped: string[] = []) =>
    stripAnsiCode(pauseLines(s, dropped).join("\n"));
  assertStringIncludes(
    lines([{ ...settled, outcome: "paused" }]),
    "is paused now",
  );
  assertStringIncludes(
    lines([{
      ...settled,
      outcome: "kept",
      reason: "refused",
      code: "unauthorized",
    }]),
    "not known to be paused: the server refused to show it (unauthorized)",
  );
  assertEquals(lines([{ ...settled, outcome: "no_schedule" }]), "");
  assertStringIncludes(lines([], ["w"]), "was dropped");
  assertEquals(
    said({ settledPauses: [{ ...settled, outcome: "paused" }] }).includes(
      "nightly",
    ),
    false,
  );
});

Deno.test("promoteOutcomeLines: names the keys the server's vaults lack, and the vaults not compared", () => {
  const out = said({
    missingVaultKeys: [{ vault: "prod", keys: ["token"] }],
    uncheckedVaults: ["other"],
    reloadRefused: "you may not",
  });
  assertStringIncludes(out, "! vault prod\n    token");
  assertStringIncludes(out, "not compared: other");
  assertStringIncludes(out, "did not reload for this one: you may not");
  assertStringIncludes(
    out,
    "Each promote asks again until its reload succeeds",
  );
});

Deno.test("promoteOutcomeLines: no text from either side reaches the terminal raw", () => {
  const bad = "x\x1b[31m\x07";
  const out = said({
    sent: [{ ...SENT, name: bad }],
    newerThere: [bad],
    reloadRefused: bad,
    stopped: {
      key: bad,
      step: "edit",
      code: null,
      message: bad,
      mayHaveLanded: true,
    },
    missingVaultKeys: [{ vault: bad, keys: [bad] }],
    uncheckedVaults: [bad],
  });
  assertEquals(hasControlCharacter(out.replaceAll("\n", "")), false);
  const pauses = stripAnsiCode(
    pauseLines(
      [{ workflow: bad, outcome: "kept", reason: "refused", code: bad }],
      [bad],
    ).join(""),
  );
  assertEquals(hasControlCharacter(pauses), false);
  const planned = text(data([item({ key: bad, reason: "conflict" })], {
    refusedSends: [{ key: bad, reason: "unknown_item" }],
    pendingPauses: [bad],
  }));
  assertEquals(hasControlCharacter(planned.replaceAll("\n", "")), false);
});

Deno.test("createWorkspacePromoteHandlers: json prints the outcome once, and nothing for the plan", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    const handlers = createWorkspacePromoteHandlers("json", REPO_TARGET);
    await handlers.pauses({ kind: "pauses", settled: [], dropped: ["w"] });
    await handlers.planned({ kind: "planned", data: data([]) });
    await handlers.pauses_lost({ kind: "pauses_lost", ...LOST });
    await handlers.completed({ kind: "completed", data: outcome() });
  } finally {
    console.log = original;
  }
  assertEquals(lines.length, 1);
  const printed: WorkspacePromoteData = JSON.parse(lines[0]);
  assertEquals(printed.dryRun, false);
});

const LOST = {
  serverWorkspace: "old\u001b[2Jedge",
  workspaceTarget: " --server 'https://serve.example/w/old edge'",
  workflows: ["nightly"],
};

Deno.test("createWorkspacePromoteHandlers: lost pauses name the server workspace they were sent to and how to list its schedules", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    const handlers = createWorkspacePromoteHandlers("log", REPO_TARGET);
    await handlers.pauses_lost({ kind: "pauses_lost", ...LOST });
  } finally {
    console.log = original;
  }
  const out = stripAnsiCode(lines.join("\n"));
  assertStringIncludes(out, "nightly");
  assertStringIncludes(out, "may be running");
  assertStringIncludes(
    out,
    "swamp workflow schedule list --server 'https://serve.example/w/old edge'",
  );
  assertEquals(hasControlCharacter(out.replaceAll("\n", "")), false);
});

Deno.test("workspacePromoteLines: says a workspace the server lacks would be created, and nothing of the kind otherwise", () => {
  assertStringIncludes(
    text(data([], { creates: true })),
    "The server has no workspace edge: it would be created and started",
  );
  assertEquals(text(data([])).includes("would be created"), false);
});

Deno.test("hostedWorkspaceStepLine: one line per step, with no control character of the name", () => {
  const lines = (["created", "resumed", "waiting", "ready"] as const).map(
    (step) => stripAnsiCode(hostedWorkspaceStepLine(step, "ed\x1b[2Jge")),
  );
  assertEquals(lines.some((line) => hasControlCharacter(line)), false);
  assertEquals(lines.every((line) => line.startsWith("Workspace ed")), true);
  assertStringIncludes(lines[0], "created");
  assertStringIncludes(lines[1], "asked to start");
  assertStringIncludes(lines[2], "waiting until it is ready");
  assertStringIncludes(lines[3], "ready");
});

Deno.test("promoteQuestionText: names the create or the start the yes covers", () => {
  assertEquals(promoteQuestionText({ kind: "send" }), "Send this?");
  assertStringIncludes(
    promoteQuestionText({ kind: "create", name: "edge" }),
    "Create workspace edge on the server, start it, and send this?",
  );
  assertStringIncludes(
    promoteQuestionText({ kind: "start", name: "edge" }),
    "edge on the server is suspended. Start it",
  );
  assertEquals(
    hasControlCharacter(
      promoteQuestionText({ kind: "start", name: "e\x1b[2Jdge" }),
    ),
    false,
  );
});

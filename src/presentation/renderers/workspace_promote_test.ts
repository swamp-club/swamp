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
  WorkspacePromoteData,
} from "../../libswamp/workspace/promote.ts";
import {
  createWorkspacePromoteHandlers,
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
  overrides: Partial<WorkspacePromoteData> = {},
): WorkspacePromoteData {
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
  assertStringIncludes(out, "Dry run: nothing was sent.");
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

Deno.test("workspacePromoteLines: a conflict is told apart by whether the server has the item", () => {
  const conflict = (onServer: boolean) =>
    text(data([
      item({ state: "conflict", action: "none", reason: "conflict", onServer }),
    ]));
  assertStringIncludes(conflict(true), "differs from the server's");
  assertEquals(conflict(false).includes("the server's"), false);
  assertStringIncludes(conflict(false), "removed on the server");
});

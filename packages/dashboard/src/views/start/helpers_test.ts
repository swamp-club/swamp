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
import {
  agentScreenHeading,
  agentsToggleLabel,
  allTasksLabel,
  backRequest,
  checkStartToken,
  closedLabel,
  contentsLabel,
  contentsNames,
  createdLabel,
  DEFAULT_WORKSPACE_ORDER,
  extraToolsToSend,
  failureStreak,
  FIRST_TASK_IDEAS,
  firstLine,
  formatWorkspaceOrder,
  importNameFromPath,
  importProblem,
  initialAgentPick,
  isHttpsUrl,
  isLongPastSessionsWindow,
  isValidWorkspaceName,
  joinNames,
  keepSuggestion,
  launchChecklist,
  launchChoices,
  launchedLabel,
  launchFailureLine,
  launchOpened,
  locationCheckKey,
  middleEllipsis,
  nameFromFolder,
  navDepth,
  newWorkspaceNameProblem,
  nextWorkspaceOrder,
  orderExamples,
  parseExcludedPaths,
  parsePastSessionsWindow,
  parseTokenFromHash,
  parseWorkspaceOrder,
  PAST_SESSIONS_DEFAULT_WINDOW,
  PAST_SESSIONS_WINDOWS,
  pastSessionsHarnesses,
  pastSessionsWindowLabel,
  pathLabel,
  pickFirstTaskIdea,
  planHistorySync,
  railRequest,
  resumeChecklist,
  resumeGuidance,
  resumeLaunchLabel,
  screenComponentKey,
  setupSummary,
  showExtrasOpen,
  showPastSessions,
  sortWorkspaces,
  splitClosedTasks,
  splitHarnesses,
  splitTask,
  START_EXAMPLES,
  startErrorText,
  swampifyWorkspaceName,
  taskCreatedLabel,
  taskStatusLabel,
  TITLE_MAX,
  toLaunchEvent,
  toLaunchFailure,
  toolDisplayName,
  toolsToAdd,
  toSigninEvent,
  updatedLabel,
  workspaceAgentTags,
  workspaceChooseError,
  workspaceLocationHint,
} from "./helpers.ts";
import type {
  ExamplePrompt,
  StartHarness,
  StartSignals,
  StartStatus,
  TaskSummary,
  WorkspaceSummary,
} from "./types.ts";

Deno.test("parseTokenFromHash: reads the token from the fragment", () => {
  assertEquals(parseTokenFromHash("#token=abc-DEF_123"), "abc-DEF_123");
  assertEquals(parseTokenFromHash("token=xyz"), "xyz");
  assertEquals(parseTokenFromHash("#other=1&token=t"), "t");
});

Deno.test("parseTokenFromHash: returns null without a token", () => {
  assertEquals(parseTokenFromHash(""), null);
  assertEquals(parseTokenFromHash("#"), null);
  assertEquals(parseTokenFromHash("#token="), null);
  assertEquals(parseTokenFromHash("#tok=abc"), null);
});

Deno.test("screenComponentKey: maps every known screen to itself", () => {
  for (
    const screen of [
      "workspace",
      "task",
      "sign_in",
      "blocked",
      "agent",
      "trust",
      "launched",
      "home",
    ]
  ) {
    assertEquals(screenComponentKey(screen), screen);
  }
  // Screens of older versions are unknown now.
  assertEquals(screenComponentKey("resume"), "unknown");
  assertEquals(screenComponentKey("tasks"), "unknown");
});

Deno.test("screenComponentKey: maps unknown values to unknown", () => {
  assertEquals(screenComponentKey("dashboard"), "unknown");
  assertEquals(screenComponentKey(undefined), "unknown");
  assertEquals(screenComponentKey(3), "unknown");
});

const EXAMPLES: ExamplePrompt[] = [
  { id: "pods", signal: "kubeconfig", text: "pods" },
  { id: "aws", signal: "awsConfig", text: "aws" },
  { id: "gha", text: "gha" },
];

function signals(partial: Partial<StartSignals>): StartSignals {
  return {
    kubeconfig: false,
    awsConfig: false,
    gcloudAdc: false,
    claudeTranscripts: false,
    codexSessions: false,
    ...partial,
  };
}

Deno.test("orderExamples: keeps the order when no signal is present", () => {
  assertEquals(
    orderExamples(EXAMPLES, signals({})).map((e) => e.id),
    ["pods", "aws", "gha"],
  );
});

Deno.test("orderExamples: moves examples with a present signal first", () => {
  assertEquals(
    orderExamples(EXAMPLES, signals({ awsConfig: true })).map((e) => e.id),
    ["aws", "pods", "gha"],
  );
  assertEquals(
    orderExamples(EXAMPLES, signals({ kubeconfig: true, awsConfig: true }))
      .map((e) => e.id),
    ["pods", "aws", "gha"],
  );
  assertEquals(
    orderExamples(EXAMPLES, signals({ gcloudAdc: true })).map((e) => e.id),
    ["pods", "aws", "gha"],
  );
});

Deno.test("START_EXAMPLES: distinct cards, each with a first line", () => {
  const ids = START_EXAMPLES.map((e) => e.id);
  assertEquals(new Set(ids).size, ids.length);
  for (const example of START_EXAMPLES) {
    assertEquals(firstLine(example.text) !== "", true, example.id);
  }
});

Deno.test("START_EXAMPLES: a card that needs no account leads unless a signal is present", () => {
  const none = orderExamples(START_EXAMPLES, signals({}));
  assertEquals(none[0].signal, undefined);
  assertEquals(none.some((e) => e.signal === "kubeconfig"), true);

  const kube = orderExamples(START_EXAMPLES, signals({ kubeconfig: true }));
  assertEquals(kube[0].signal, "kubeconfig");
  assertEquals(
    kube.slice(1).filter((e) => e.signal === undefined).map((e) => e.id),
    none.filter((e) => e.signal === undefined).map((e) => e.id),
  );
});

Deno.test("splitTask: takes the first non-empty line as the title", () => {
  assertEquals(splitTask("\n\n  Fix the pods  \n\nIn staging.\nNow."), {
    title: "Fix the pods",
    rest: "In staging.\nNow.",
  });
  assertEquals(splitTask("One line"), { title: "One line", rest: "" });
  assertEquals(splitTask("a\r\nb"), { title: "a", rest: "b" });
});

Deno.test("splitTask: cuts a long title with an ellipsis", () => {
  const long = "x".repeat(TITLE_MAX + 30);
  const { title, rest } = splitTask(`${long}\nmore`);
  assertEquals(title, `${"x".repeat(TITLE_MAX)}…`);
  assertEquals(rest, "more");
  assertEquals(splitTask("y".repeat(TITLE_MAX)).title, "y".repeat(TITLE_MAX));
});

Deno.test("splitTask: returns empty parts for blank text", () => {
  assertEquals(splitTask("  \n \n"), { title: "", rest: "" });
});

Deno.test("firstLine: shows only the first line of an example", () => {
  assertEquals(firstLine("List the VPCs.\n\nFlag any."), "List the VPCs.");
});

Deno.test("toSigninEvent: accepts kind or type and drops extra fields", () => {
  assertEquals(
    toSigninEvent({
      kind: "device_verification",
      userCode: "ABCD-1234",
      verificationUri: "https://x/device",
    }),
    {
      kind: "device_verification",
      userCode: "ABCD-1234",
      verificationUri: "https://x/device",
    },
  );
  assertEquals(toSigninEvent({ type: "completed", username: "u", apiKey: 1 }), {
    kind: "completed",
    username: "u",
  });
  assertEquals(toSigninEvent({ kind: "opening_browser" }), null);
  assertEquals(toSigninEvent(null), null);
});

Deno.test("toLaunchEvent: normalises launch events", () => {
  assertEquals(toLaunchEvent({ kind: "enrolling" }), { kind: "enrolling" });
  assertEquals(
    toLaunchEvent({ type: "launched", method: "copy_command", command: "c" }),
    { kind: "launched", method: "copy_command", command: "c" },
  );
  assertEquals(
    toLaunchEvent({
      kind: "launched",
      method: "macos_terminal",
      command: "c",
      opened: false,
    }),
    { kind: "launched", method: "macos_terminal", command: "c", opened: false },
  );
  assertEquals(toLaunchEvent({ kind: "error" }), {
    kind: "error",
    message: "Launch failed.",
  });
});

Deno.test("launchChecklist: marks steps done, active and pending", () => {
  assertEquals(
    launchChecklist(null).map((s) => s.state),
    ["pending", "pending", "pending", "pending", "pending"],
  );
  assertEquals(
    launchChecklist("brief_written").map((s) => s.state),
    ["done", "done", "active", "pending", "pending"],
  );
  assertEquals(
    launchChecklist("launched").map((s) => s.state),
    ["done", "done", "done", "done", "done"],
  );
});

function workspace(overrides: Partial<WorkspaceSummary>): WorkspaceSummary {
  return {
    name: "w",
    path: "/home/u/.swamp/workspaces/w",
    step: null,
    taskTitle: null,
    harness: null,
    harnessDisplayName: null,
    updatedAt: null,
    running: false,
    imported: false,
    ...overrides,
  };
}

function harness(overrides: Partial<StartHarness>): StartHarness {
  return {
    id: "h",
    displayName: "H",
    binary: "h",
    binaryPath: null,
    found: false,
    trustMode: "unknown",
    launchable: true,
    ...overrides,
  };
}

Deno.test("isValidWorkspaceName: accepts lowercase, digits and dashes", () => {
  for (
    const name of ["a", "first-workspace", "0abc", "a-b-9", "a".repeat(63)]
  ) {
    assertEquals(isValidWorkspaceName(name), true, name);
  }
});

Deno.test("isValidWorkspaceName: refuses other shapes", () => {
  for (
    const name of ["", "-a", "A", "a_b", "a b", "a.b", "a/b", "a".repeat(64)]
  ) {
    assertEquals(isValidWorkspaceName(name), false, name);
  }
});

Deno.test("newWorkspaceNameProblem: explains an invalid or taken name", () => {
  const existing = [workspace({ name: "taken" })];
  assertEquals(newWorkspaceNameProblem("", existing), null);
  assertEquals(newWorkspaceNameProblem("fresh", existing), null);
  assertEquals(
    newWorkspaceNameProblem("Bad", existing),
    "Use lowercase letters, digits and dashes",
  );
  assertEquals(
    newWorkspaceNameProblem("taken", existing)?.startsWith(
      "A workspace with that name exists",
    ),
    true,
  );
});

Deno.test("sortWorkspaces: newest created first by default, unknown times last", () => {
  const sorted = sortWorkspaces([
    workspace({ name: "none" }),
    workspace({ name: "old", createdAt: "2026-01-01T00:00:00Z" }),
    workspace({
      name: "new",
      createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2025-01-01T00:00:00Z",
    }),
    workspace({ name: "bad", createdAt: "not a date" }),
  ]);
  assertEquals(sorted.map((w) => w.name), ["new", "old", "bad", "none"]);
});

Deno.test("sortWorkspaces: oldest first keeps unknown times last", () => {
  const sorted = sortWorkspaces([
    workspace({ name: "none" }),
    workspace({ name: "new", updatedAt: "2026-10-01T00:00:00Z" }),
    workspace({ name: "old", updatedAt: "2026-01-01T00:00:00Z" }),
  ], { key: "updated", dir: "asc" });
  assertEquals(sorted.map((w) => w.name), ["old", "new", "none"]);
});

Deno.test("sortWorkspaces: by name ignores case and reads numbers", () => {
  const names = [
    workspace({ name: "web-10" }),
    workspace({ name: "Billing" }),
    workspace({ name: "web-9" }),
    workspace({ name: "audit" }),
  ];
  assertEquals(
    sortWorkspaces(names, { key: "name", dir: "asc" }).map((w) => w.name),
    ["audit", "Billing", "web-9", "web-10"],
  );
  assertEquals(
    sortWorkspaces(names, { key: "name", dir: "desc" }).map((w) => w.name),
    ["web-10", "web-9", "Billing", "audit"],
  );
});

Deno.test("parseWorkspaceOrder: round-trips a stored order, else newest first", () => {
  const order = { key: "updated", dir: "asc" } as const;
  assertEquals(parseWorkspaceOrder(formatWorkspaceOrder(order)), order);
  assertEquals(parseWorkspaceOrder(null), DEFAULT_WORKSPACE_ORDER);
  assertEquals(parseWorkspaceOrder("name"), DEFAULT_WORKSPACE_ORDER);
  assertEquals(parseWorkspaceOrder("size:asc"), DEFAULT_WORKSPACE_ORDER);
});

Deno.test("nextWorkspaceOrder: the same column flips, a new one starts at its natural order", () => {
  assertEquals(
    nextWorkspaceOrder(DEFAULT_WORKSPACE_ORDER, "created"),
    { key: "created", dir: "asc" },
  );
  assertEquals(
    nextWorkspaceOrder(DEFAULT_WORKSPACE_ORDER, "name"),
    { key: "name", dir: "asc" },
  );
  assertEquals(
    nextWorkspaceOrder({ key: "name", dir: "asc" }, "updated"),
    { key: "updated", dir: "desc" },
  );
});

Deno.test("updatedLabel: relative within a week, else the day", () => {
  const now = new Date("2026-10-11T12:00:00Z");
  assertEquals(updatedLabel(null, now), null);
  assertEquals(updatedLabel("nope", now), null);
  assertEquals(updatedLabel("2026-10-11T11:59:30Z", now), "just now");
  assertEquals(
    updatedLabel("2026-10-11T11:59:00Z", now),
    "1m ago",
  );
  assertEquals(
    updatedLabel("2026-10-11T09:00:00Z", now),
    "3h ago",
  );
  assertEquals(updatedLabel("2026-10-09T12:00:00Z", now), "2d ago");
  assertEquals(updatedLabel("2026-09-01T12:00:00Z", now), "1 Sep");
});

Deno.test("splitHarnesses: found ones launchable first, the rest apart", () => {
  const { available, unavailable } = splitHarnesses([
    harness({ id: "amp", found: true, launchable: false }),
    harness({ id: "claude", found: true, launchable: true }),
    harness({ id: "codex", found: false, launchable: true }),
    harness({ id: "cursor", found: true, launchable: true }),
    harness({ id: "kiro", found: false, launchable: false }),
  ]);
  assertEquals(available.map((h) => h.id), ["claude", "cursor", "amp"]);
  assertEquals(unavailable.map((h) => h.id), ["codex", "kiro"]);
});

Deno.test("importProblem: needs a folder", () => {
  assertEquals(importProblem("", "", []), {
    field: "path",
    message: "Enter the folder to import",
  });
  assertEquals(importProblem("   ", "", [])?.field, "path");
  assertEquals(importProblem("~/code/app", "", []), null);
  assertEquals(importProblem("/abs/app", "  ", ["app"]), null);
});

Deno.test("importProblem: checks the name only when given", () => {
  assertEquals(importProblem("~/a", "Bad Name", [])?.field, "name");
  assertEquals(
    importProblem("~/a", "Bad Name", [])?.message,
    "Use lowercase letters, digits and dashes",
  );
  assertEquals(importProblem("~/a", "taken", ["taken"])?.field, "name");
  assertEquals(
    importProblem("~/a", "taken", ["taken"])?.message.includes("exists"),
    true,
  );
  assertEquals(importProblem("~/a", " fresh ", ["taken"]), null);
});

Deno.test("importProblem: a bad name is reported before an empty folder", () => {
  assertEquals(importProblem("", "Nope!", [])?.field, "name");
});

Deno.test("middleEllipsis: keeps short text and both ends of long text", () => {
  assertEquals(middleEllipsis("short", 10), "short");
  assertEquals(middleEllipsis("abcdefghij", 10), "abcdefghij");
  assertEquals(middleEllipsis("abcdefghijk", 10), "abcde…hijk");
  assertEquals(middleEllipsis("abcdefghijk", 10).length, 10);
  const long = "/Users/someone/code/clients/acme/really-long-project-name/" +
    "infrastructure/swamp";
  const shown = middleEllipsis(long, 60);
  assertEquals(shown.length, 60);
  assertEquals(shown.startsWith("/Users/someone"), true);
  assertEquals(shown.endsWith("infrastructure/swamp"), true);
  assertEquals(middleEllipsis("abc", 1), "…");
  assertEquals(middleEllipsis("abc", 0), "");
});

Deno.test("workspaceChooseError: maps import codes", () => {
  assertEquals(
    workspaceChooseError("not_found", "x").includes("no folder"),
    true,
  );
  assertEquals(
    workspaceChooseError("not_a_repo", "x"),
    "This isn't a swamp folder.",
  );
  assertEquals(
    workspaceChooseError("not_a_repo", "x").includes("repo init"),
    false,
  );
  assertEquals(
    workspaceChooseError("name_taken", "x").includes("already exists"),
    true,
  );
});

Deno.test("workspaceChooseError: maps known codes, else the message", () => {
  assertEquals(
    workspaceChooseError("invalid_name", "x").includes("lowercase"),
    true,
  );
  assertEquals(
    workspaceChooseError("not_a_workspace", "x").includes("isn't a swamp"),
    true,
  );
  assertEquals(workspaceChooseError("other", "Boom"), "Boom");
  assertEquals(
    workspaceChooseError(undefined, ""),
    "Couldn't open that workspace. Try again.",
  );
});

Deno.test("resumeChecklist: leaves out the brief step", () => {
  assertEquals(
    resumeChecklist(null).map((s) => s.step),
    ["checking", "enrolling", "window_opening", "launched"],
  );
  assertEquals(
    resumeChecklist("window_opening").map((s) => s.state),
    ["done", "done", "active", "pending"],
  );
  assertEquals(
    resumeChecklist("launched").map((s) => s.state),
    ["done", "done", "done", "done"],
  );
});

Deno.test("launchedLabel: relative within a week, else the date", () => {
  const now = new Date("2026-10-11T12:00:00Z");
  assertEquals(launchedLabel(undefined, now), null);
  assertEquals(launchedLabel(null, now), null);
  assertEquals(launchedLabel("nope", now), null);
  assertEquals(launchedLabel("2026-10-11T11:59:30Z", now), "launched just now");
  assertEquals(
    launchedLabel("2026-10-11T11:00:00Z", now),
    "launched 1 hour ago",
  );
  assertEquals(
    launchedLabel("2026-10-08T12:00:00Z", now),
    "launched 3 days ago",
  );
  assertEquals(
    launchedLabel("2026-09-01T12:00:00Z", now),
    "launched on 2026-09-01",
  );
});

Deno.test("contentsLabel: pluralises, and says when nothing is built", () => {
  assertEquals(contentsLabel(undefined), null);
  assertEquals(
    contentsLabel({ models: 0, workflows: 0 }),
    "Nothing built yet",
  );
  assertEquals(
    contentsLabel({ models: 1, workflows: 1 }),
    "1 behavior, 1 workflow",
  );
  assertEquals(
    contentsLabel({ models: 3, workflows: 0 }),
    "3 behaviors, 0 workflows",
  );
  assertEquals(
    contentsLabel({ models: 0, workflows: 2 }),
    "0 behaviors, 2 workflows",
  );
});

const CLAUDE = {
  id: "claude",
  displayName: "Claude Code",
  trustMode: "dialog" as const,
  canResume: true,
};

Deno.test("resumeGuidance: earlier session, or a pointer to the task's brief", () => {
  assertEquals(
    resumeGuidance(CLAUDE),
    "Pick up the conversation where you left off. Claude Code opens in a " +
      "new window with your earlier session.",
  );
  assertEquals(
    resumeGuidance(
      { ...CLAUDE, displayName: "Kiro", canResume: false },
      "tasks/2026-10-12-list-pods.md",
    ),
    "Kiro opens in a new window in this workspace. The task is in " +
      "tasks/2026-10-12-list-pods.md if it needs a reminder.",
  );
});

Deno.test("toolDisplayName: maps the nine tool ids, unknown ids as-is", () => {
  assertEquals(toolDisplayName("claude"), "Claude Code");
  assertEquals(toolDisplayName("codex"), "Codex");
  assertEquals(toolDisplayName("cursor"), "Cursor");
  assertEquals(toolDisplayName("opencode"), "OpenCode");
  assertEquals(toolDisplayName("copilot"), "Copilot");
  assertEquals(toolDisplayName("kiro"), "Kiro");
  assertEquals(toolDisplayName("pi"), "Pi");
  assertEquals(toolDisplayName("amp"), "Amp");
  assertEquals(toolDisplayName("antigravity"), "Antigravity");
  assertEquals(toolDisplayName("newtool"), "newtool");
});

Deno.test("joinNames: natural list without an Oxford comma", () => {
  assertEquals(joinNames([]), "");
  assertEquals(joinNames(["A"]), "A");
  assertEquals(joinNames(["A", "B"]), "A and B");
  assertEquals(joinNames(["A", "B", "C"]), "A, B and C");
  assertEquals(joinNames(["A", "B", "C", "D"]), "A, B, C and D");
});

Deno.test("extraToolsToSend: drops the picked agent, enrolled and repeats", () => {
  assertEquals(
    extraToolsToSend(["codex", "claude", "kiro", "codex"], "claude", ["kiro"]),
    ["codex"],
  );
  assertEquals(extraToolsToSend(new Set(["amp"]), "claude", []), ["amp"]);
  assertEquals(extraToolsToSend([], "claude", ["codex"]), []);
});

Deno.test("showExtrasOpen: folds extras only on a first launch with none ticked", () => {
  assertEquals(showExtrasOpen([], []), false);
  assertEquals(showExtrasOpen(undefined, undefined), false);
  assertEquals(showExtrasOpen(["claude"], []), true);
  assertEquals(showExtrasOpen([], ["codex"]), true);
  assertEquals(showExtrasOpen(["claude"], ["codex"]), true);
});

Deno.test("agentScreenHeading: names the one agent, asks to pick among several", () => {
  assertEquals(agentScreenHeading(1, "Claude Code"), {
    heading: "Your agent",
    intro:
      "Swamp found Claude Code on this machine. It opens in a new window and starts on your task.",
  });
  assertEquals(agentScreenHeading(2, "Claude Code"), {
    heading: "Who should do the work?",
    intro:
      "Swamp found 2 agents on this machine. The one you pick opens in a new window and starts on your task.",
  });
  assertEquals(agentScreenHeading(1, undefined), {
    heading: "Who should do the work?",
    intro:
      "Swamp found one agent on this machine. The one you pick opens in a new window and starts on your task.",
  });
  assertEquals(agentScreenHeading(0, undefined), {
    heading: "Who should do the work?",
    intro: null,
  });
});

Deno.test("setupSummary: names every tool, harness first, when more than one", () => {
  assertEquals(setupSummary([], ["claude"], "claude"), null);
  assertEquals(setupSummary(["claude"], undefined, "claude"), null);
  assertEquals(setupSummary(undefined, undefined, undefined), null);
  assertEquals(
    setupSummary(["codex"], ["claude", "cursor"], "claude"),
    "Swamp sets this workspace up for Claude Code, Codex and Cursor. " +
      "Claude Code opens.",
  );
  assertEquals(
    setupSummary(["claude", "codex"], undefined, "codex"),
    "Swamp sets this workspace up for Codex and Claude Code. Codex opens.",
  );
});

Deno.test("workspaceAgentTags: launched agent first, at most three, the rest counted", () => {
  const tags = workspaceAgentTags(
    workspace({
      step: "launched",
      harness: "codex",
      enrolledTools: ["claude", "codex", "copilot", "kiro", "pi"],
    }),
  );
  assertEquals(tags.tags.map((t) => t.name), [
    "Codex",
    "Claude Code",
    "Copilot",
  ]);
  assertEquals(tags.tags[0].launched, true);
  assertEquals(tags.more, 2);
  assertEquals(tags.moreTitle, "Kiro and Pi");
  assertEquals(
    workspaceAgentTags(workspace({ step: null })).tags,
    [],
  );
});

Deno.test("createdLabel: day and month, the year only when it differs", () => {
  const now = new Date(2026, 9, 11, 12);
  assertEquals(
    createdLabel(new Date(2026, 9, 3, 9).toISOString(), now),
    "3 Oct",
  );
  assertEquals(
    createdLabel(new Date(2025, 11, 30, 9).toISOString(), now),
    "30 Dec 2025",
  );
  assertEquals(createdLabel(null, now), null);
  assertEquals(createdLabel("not a date", now), null);
});

function taskSummary(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: crypto.randomUUID(),
    title: "Find failing pods",
    step: "task",
    harness: null,
    harnessDisplayName: null,
    createdAt: "2026-10-01T12:00:00Z",
    launchedAt: null,
    briefFile: null,
    ...overrides,
  };
}

Deno.test("taskStatusLabel: names the step a task that hasn't launched is on", () => {
  const now = new Date("2026-10-11T12:00:00Z");
  assertEquals(
    taskStatusLabel(taskSummary({ step: "task" }), now),
    "Not launched — writing",
  );
  assertEquals(
    taskStatusLabel(taskSummary({ step: "agent" }), now),
    "Not launched — choosing an agent",
  );
  assertEquals(
    taskStatusLabel(taskSummary({ step: "trust" }), now),
    "Not launched — ready to launch",
  );
});

Deno.test("taskStatusLabel: says when a launched task launched", () => {
  const now = new Date("2026-10-11T12:00:00Z");
  const launched = (launchedAt: string | null) =>
    taskStatusLabel(taskSummary({ step: "launched", launchedAt }), now);
  assertEquals(launched("2026-10-11T11:59:30Z"), "Launched just now");
  assertEquals(launched("2026-10-11T09:00:00Z"), "Launched 3 hours ago");
  assertEquals(launched("2026-09-01T12:00:00Z"), "Launched on 2026-09-01");
  assertEquals(launched(null), "Launched");
  assertEquals(launched("nope"), "Launched");
});

Deno.test("allTasksLabel: counts every task", () => {
  assertEquals(allTasksLabel(undefined), null);
  assertEquals(allTasksLabel(0), null);
  assertEquals(allTasksLabel(-1), null);
  assertEquals(allTasksLabel(Number.NaN), null);
  assertEquals(allTasksLabel(1), "All tasks (1)");
  assertEquals(allTasksLabel(4), "All tasks (4)");
});

Deno.test("taskCreatedLabel: always the date and time, how long ago for the last week", () => {
  const now = new Date(2026, 9, 12, 16, 5);
  assertEquals(
    taskCreatedLabel(new Date(2026, 9, 12, 14, 5).toISOString(), now),
    "Created 12 Oct, 14:05 · 2 hours ago",
  );
  assertEquals(
    taskCreatedLabel(new Date(2026, 8, 1, 9, 30).toISOString(), now),
    "Created 1 Sep, 09:30",
  );
  assertEquals(
    taskCreatedLabel(new Date(2025, 11, 30, 23, 0).toISOString(), now),
    "Created 30 Dec 2025, 23:00",
  );
  assertEquals(taskCreatedLabel(null, now), null);
  assertEquals(taskCreatedLabel("nope", now), null);
});

Deno.test("toolsToAdd: ticked tools not yet enrolled, once each", () => {
  assertEquals(toolsToAdd(["codex", "claude", "codex", "amp"], ["claude"]), [
    "codex",
    "amp",
  ]);
  assertEquals(toolsToAdd(new Set(["claude"]), ["claude"]), []);
  assertEquals(toolsToAdd([], []), []);
  assertEquals(toolsToAdd(["", "kiro"], []), ["kiro"]);
});

Deno.test("agentsToggleLabel: counts the enrolled agents", () => {
  assertEquals(agentsToggleLabel(0), "Configured agents (0)");
  assertEquals(agentsToggleLabel(3), "Configured agents (3)");
  assertEquals(agentsToggleLabel(-1), "Configured agents (0)");
  assertEquals(agentsToggleLabel(Number.NaN), "Configured agents (0)");
});

Deno.test("launchChoices: configured, installed agents with the task's first", () => {
  const h = (id: string, found = true, launchable = true) => ({
    id,
    displayName: id,
    binary: id,
    binaryPath: found ? `/bin/${id}` : null,
    found,
    trustMode: "unknown" as const,
    launchable,
  });
  const all = [
    h("claude"),
    h("codex"),
    h("opencode"),
    h("kiro", false),
    h("amp", true, false),
  ];
  assertEquals(
    launchChoices(all, ["codex", "claude", "kiro", "amp"], "claude").map((c) =>
      c.id
    ),
    ["claude", "codex"],
  );
  assertEquals(launchChoices(all, ["claude"], "claude").map((c) => c.id), [
    "claude",
  ]);
  assertEquals(
    launchChoices(all, ["claude", "codex"], "kiro").map((c) => c.id),
    ["kiro", "claude", "codex"],
  );
});

Deno.test("launchOpened: false only when no window opened or a command is offered", () => {
  assertEquals(launchOpened(undefined), true);
  assertEquals(launchOpened({ opened: true, method: "macos_terminal" }), true);
  assertEquals(
    launchOpened({ opened: false, method: "macos_terminal" }),
    false,
  );
  assertEquals(launchOpened({ method: "copy_command" }), false);
});

Deno.test("isHttpsUrl: only https URLs", () => {
  assertEquals(isHttpsUrl("https://swamp.club/device?code=X"), true);
  assertEquals(isHttpsUrl("http://swamp.club/device"), false);
  assertEquals(isHttpsUrl("javascript:alert(1)"), false);
  assertEquals(isHttpsUrl("not a url"), false);
  assertEquals(isHttpsUrl(""), false);
});

Deno.test("startErrorText: friendly text for the shared error codes", () => {
  for (
    const code of [
      "not_signed_in",
      "workspace_missing",
      "task_file_exists",
      "registry_unreadable",
    ]
  ) {
    assertEquals(typeof startErrorText(code), "string");
  }
  assertEquals(startErrorText("other"), null);
  assertEquals(startErrorText(undefined), null);
  assertEquals(
    workspaceChooseError("workspace_missing", "raw"),
    startErrorText("workspace_missing"),
  );
});

Deno.test("contentsNames: models as name · short type, workflows by name, the rest counted", () => {
  assertEquals(
    contentsNames({
      models: 3,
      workflows: 1,
      modelList: [{ name: "github-uptime", type: "@gluware/http-endpoint" }],
      workflowList: ["morning-report"],
    }),
    {
      models: ["github-uptime · http-endpoint"],
      moreModels: 2,
      workflows: ["morning-report"],
      moreWorkflows: 0,
    },
  );
  assertEquals(contentsNames(undefined), null);
});

Deno.test("resumeLaunchLabel: asks for trust until the folder is trusted", () => {
  assertEquals(resumeLaunchLabel(false, true), "Launch agent");
  assertEquals(resumeLaunchLabel(false, false), "Trust folder and launch");
  assertEquals(resumeLaunchLabel(true, false), "Launching…");
});

Deno.test("keepSuggestion: keeps the first suggestion until it is taken", () => {
  assertEquals(keepSuggestion("", "misty-heron", []), "misty-heron");
  assertEquals(
    keepSuggestion("misty-heron", "tidy-tadpole", ["other"]),
    "misty-heron",
  );
  assertEquals(
    keepSuggestion("misty-heron", "tidy-tadpole", ["misty-heron"]),
    "tidy-tadpole",
  );
});

Deno.test("nameFromFolder: lowercases and dashes the folder name like the server", () => {
  assertEquals(nameFromFolder("My Infra"), "my-infra");
  assertEquals(nameFromFolder("__Repo__.v2"), "repo-v2");
  assertEquals(nameFromFolder("!!!"), "workspace");
  assertEquals(nameFromFolder("x".repeat(70)).length, 63);
});

Deno.test("importNameFromPath: names the import after the last folder", () => {
  assertEquals(importNameFromPath("~/code/My Infra"), "my-infra");
  assertEquals(importNameFromPath("/srv/ops-repo/"), "ops-repo");
  assertEquals(importNameFromPath("C:\\work\\Billing"), "billing");
  for (const empty of ["", "  ", "~", "~/", ".", ".."]) {
    assertEquals(importNameFromPath(empty), null, empty);
  }
});

Deno.test("FIRST_TASK_IDEAS: at least 20 distinct ideas, each picked by some draw", () => {
  const ideas = FIRST_TASK_IDEAS.map((idea) => idea.trim());
  assertEquals(ideas.every((idea) => idea !== ""), true);
  assertEquals(new Set(ideas).size, ideas.length);
  assertEquals(ideas.length >= 20, true);
  assertEquals(pickFirstTaskIdea(0), FIRST_TASK_IDEAS[0]);
  assertEquals(pickFirstTaskIdea(0.9999999), FIRST_TASK_IDEAS.at(-1));
  assertEquals(pickFirstTaskIdea(1), FIRST_TASK_IDEAS.at(-1));
});

Deno.test("initialAgentPick: keeps the pick, else the task's agent, else the last picked, else the first", () => {
  const ids = ["claude", "codex", "opencode"];
  assertEquals(initialAgentPick(ids, "opencode", "codex", "codex"), "opencode");
  assertEquals(initialAgentPick(ids, null, "codex", "opencode"), "codex");
  assertEquals(initialAgentPick(ids, null, undefined, "opencode"), "opencode");
  assertEquals(initialAgentPick(ids, null, undefined, undefined), "claude");
  // An agent that can't launch here any more is passed over.
  assertEquals(initialAgentPick(ids, "cursor", "amp", "pi"), "claude");
  assertEquals(initialAgentPick([], null, undefined, "codex"), null);
});

Deno.test("workspaceLocationHint: names the default folder the server reports", () => {
  assertEquals(
    workspaceLocationHint("/Users/alice/dev"),
    "New workspaces go in `/Users/alice/dev` unless you choose another folder. No Git needed.",
  );
  assertEquals(
    workspaceLocationHint(""),
    "Workspaces live in `~/.swamp/workspaces` on this machine. No Git needed.",
  );
});

Deno.test("locationCheckKey: changes with the name or the folder, not surrounding spaces", () => {
  assertEquals(
    locationCheckKey("misty-heron", " ~/dev "),
    locationCheckKey("misty-heron", "~/dev"),
  );
  assertEquals(
    locationCheckKey("misty-heron", "") === locationCheckKey("other", ""),
    false,
  );
  assertEquals(
    locationCheckKey("misty-heron", "") ===
      locationCheckKey("misty-heron", "~/dev"),
    false,
  );
});

const TASK: TaskSummary = {
  id: "t1",
  title: "t",
  step: "agent",
  harness: null,
  harnessDisplayName: null,
  createdAt: "2026-10-03T09:00:00.000Z",
  launchedAt: null,
};

Deno.test("backRequest: each screen goes back one step toward all workspaces", () => {
  const tasks = [TASK];
  assertEquals(backRequest({ screen: "workspace" }), null);
  assertEquals(backRequest({ screen: "home", tasks }), "start.workspace.leave");
  assertEquals(backRequest({ screen: "task" }), "start.workspace.leave");
  assertEquals(
    backRequest({ screen: "task", taskId: "t1", tasks }),
    "start.tasks.show",
  );
  assertEquals(backRequest({ screen: "task", tasks }), "start.new_task.cancel");
  assertEquals(backRequest({ screen: "agent", taskId: "t1" }), "start.back");
  assertEquals(backRequest({ screen: "trust", taskId: "t1" }), "start.back");
  assertEquals(backRequest({ screen: "launched", tasks }), "start.tasks.show");
  assertEquals(
    backRequest({ screen: "handed_off", taskId: "t1", tasks }),
    "start.handoff.leave",
  );
  assertEquals(backRequest({ screen: "sign_in" }), null);
});

Deno.test("backRequest: a launch step goes back where it was reached from", () => {
  const tasks = [TASK];
  for (const screen of ["agent", "trust", "launched", "handed_off"] as const) {
    assertEquals(
      backRequest({ screen, taskId: "t1", tasks, reachedFrom: "kickoff" }),
      "start.workspace.leave",
      screen,
    );
  }
  assertEquals(
    backRequest({ screen: "agent", taskId: "t1", tasks, reachedFrom: "home" }),
    "start.tasks.show",
  );
  assertEquals(
    backRequest({ screen: "trust", taskId: "t1", tasks, reachedFrom: "home" }),
    "start.tasks.show",
  );
  assertEquals(
    backRequest({
      screen: "handed_off",
      taskId: "t1",
      tasks,
      reachedFrom: "home",
    }),
    "start.handoff.leave",
  );
});

Deno.test("navDepth: Back never climbs, and no forward step climbs more than one", () => {
  const tasks = [TASK];
  const cases: Pick<StartStatus, "screen" | "taskId" | "tasks">[] = [
    { screen: "home", tasks },
    { screen: "task" },
    { screen: "task", taskId: "t1", tasks },
    { screen: "task", tasks },
    { screen: "agent", taskId: "t1", tasks },
    { screen: "trust", taskId: "t1", tasks },
    { screen: "launched", taskId: "t1", tasks },
    { screen: "handed_off", taskId: "t1", tasks },
  ];
  const after: Record<
    string,
    { screen: "workspace" | "home" | "task" | "agent" }
  > = {
    "start.workspace.leave": { screen: "workspace" },
    "start.tasks.show": { screen: "home" },
    "start.new_task.cancel": { screen: "home" },
    "start.back": { screen: "task" },
    "start.handoff.leave": { screen: "agent" },
  };
  for (const status of cases) {
    const target = after[backRequest(status) ?? ""];
    const from = navDepth(status);
    const to = navDepth({ ...target, tasks: status.tasks });
    assertEquals(to <= from && to >= from - 1, true, status.screen);
  }
  const forward: [StartStatus["screen"], StartStatus["screen"]][] = [
    ["workspace", "task"],
    ["workspace", "home"],
    ["home", "task"],
    ["task", "agent"],
    ["trust", "launched"],
    ["trust", "handed_off"],
  ];
  for (const [from, to] of forward) {
    const climb = navDepth({ screen: to }) - navDepth({ screen: from });
    assertEquals(climb >= 0 && climb <= 1, true, `${from} to ${to}`);
  }
  assertEquals(navDepth({ screen: "workspace" }), 0);
});

Deno.test("railRequest: only steps behind the screen are links, and a launched task's Task is not", () => {
  assertEquals(railRequest("workspace", "workspace"), null);
  assertEquals(railRequest("workspace", "task"), "start.workspace.leave");
  assertEquals(railRequest("workspace", "launched"), "start.workspace.leave");
  assertEquals(railRequest("task", "task"), null);
  assertEquals(railRequest("task", "agent"), "start.back");
  assertEquals(railRequest("task", "trust"), "start.back");
  assertEquals(railRequest("workspace", "handed_off"), "start.workspace.leave");
  assertEquals(railRequest("task", "handed_off"), "start.back");
  assertEquals(railRequest("task", "handed_off", "kickoff"), null);
  assertEquals(railRequest("task", "agent", "kickoff"), null);
  assertEquals(
    railRequest("workspace", "handed_off", "kickoff"),
    "start.workspace.leave",
  );
  assertEquals(railRequest("task", "launched"), null);
});

Deno.test("pathLabel: home as ~, then the trailing folders that fit", () => {
  assertEquals(
    pathLabel("/home/sam/.swamp/workspaces/web", 40),
    "~/.swamp/workspaces/web",
  );
  assertEquals(
    pathLabel("/Users/sam/code/clients/acme/infra/billing-pipeline", 34),
    "~/…/acme/infra/billing-pipeline",
  );
  assertEquals(
    pathLabel("/srv/data/swamp/workspaces/deep/nested/docs-site", 30),
    "/…/deep/nested/docs-site",
  );
  assertEquals(
    pathLabel("C:\\Users\\sam\\work\\clients\\acme\\web", 18),
    "~\\…\\acme\\web",
  );
  const cut = pathLabel("/home/sam/" + "x".repeat(50), 20);
  assertEquals(cut.length, 20);
  assertEquals(cut.startsWith("~/…/"), true);
});

Deno.test("pathLabel: keeps the drive of a Windows path outside home", () => {
  assertEquals(
    pathLabel("D:\\work\\clients\\acme\\infra\\web", 18),
    "D:\\…\\infra\\web",
  );
});

Deno.test("planHistorySync: up adds one entry, down returns to the nearest one not above", () => {
  assertEquals(planHistorySync([0], 0, 0), { kind: "none" });
  assertEquals(planHistorySync([0], 0, 2), { kind: "push", depth: 2 });
  assertEquals(planHistorySync([0, 1, 2], 2, 1), {
    kind: "go",
    delta: -1,
    to: 1,
  });
  assertEquals(planHistorySync([0, 2], 1, 1), {
    kind: "go",
    delta: -1,
    to: 0,
  });
  assertEquals(planHistorySync([0, 1, 2], 2, 0), {
    kind: "go",
    delta: -2,
    to: 0,
  });
  assertEquals(planHistorySync([0, 1], 1, 0), {
    kind: "go",
    delta: -1,
    to: 0,
  });
});

Deno.test("showPastSessions: whenever Claude Code or Codex history is here, and only then", () => {
  const status = (partial: Partial<StartSignals>) => ({
    signals: signals(partial),
  });
  assertEquals(showPastSessions(status({})), false);
  assertEquals(
    showPastSessions(status({ kubeconfig: true, awsConfig: true })),
    false,
  );
  assertEquals(showPastSessions(status({ claudeTranscripts: true })), true);
  assertEquals(showPastSessions(status({ codexSessions: true })), true);
  assertEquals(
    showPastSessions(status({ claudeTranscripts: true, codexSessions: true })),
    true,
  );
});

Deno.test("pastSessionsHarnesses: offers only harnesses whose history is here", () => {
  assertEquals(pastSessionsHarnesses(signals({})), []);
  assertEquals(pastSessionsHarnesses(signals({ claudeTranscripts: true })), [
    "claude",
  ]);
  assertEquals(pastSessionsHarnesses(signals({ codexSessions: true })), [
    "codex",
  ]);
  assertEquals(
    pastSessionsHarnesses(
      signals({ claudeTranscripts: true, codexSessions: true }),
    ),
    ["claude", "codex"],
  );
});

Deno.test("swampifyWorkspaceName: swampify, else the first free swampify-N", () => {
  assertEquals(swampifyWorkspaceName([]), "swampify");
  assertEquals(swampifyWorkspaceName(["misty-heron"]), "swampify");
  assertEquals(swampifyWorkspaceName(["swampify"]), "swampify-2");
  assertEquals(
    swampifyWorkspaceName(["swampify", "swampify-2", "swampify-4"]),
    "swampify-3",
  );
  assertEquals(swampifyWorkspaceName(["swampify-2"]), "swampify");
});

Deno.test("parseExcludedPaths: one path per line, trimmed, no blanks or repeats", () => {
  assertEquals(parseExcludedPaths(""), []);
  assertEquals(
    parseExcludedPaths("  ~/src/client \r\n\n/srv/a\n~/src/client\n  "),
    ["~/src/client", "/srv/a"],
  );
});

Deno.test("PAST_SESSIONS_WINDOWS: offers the 30-day default", () => {
  assertEquals(PAST_SESSIONS_WINDOWS.includes(30), true);
});

Deno.test("PAST_SESSIONS_WINDOWS: offers 7 to 365 days and all history, 30 by default", () => {
  assertEquals(PAST_SESSIONS_WINDOWS, [7, 30, 90, 180, 365, "all"]);
  assertEquals(PAST_SESSIONS_DEFAULT_WINDOW, 30);
  assertEquals(
    PAST_SESSIONS_WINDOWS.map(pastSessionsWindowLabel),
    [
      "Last 7 days",
      "Last 30 days",
      "Last 90 days",
      "Last 180 days",
      "Last 365 days",
      "All history",
    ],
  );
});

Deno.test("parsePastSessionsWindow: reads each choice back and defaults otherwise", () => {
  for (const w of PAST_SESSIONS_WINDOWS) {
    assertEquals(parsePastSessionsWindow(String(w)), w);
  }
  assertEquals(parsePastSessionsWindow("45"), 30);
  assertEquals(parsePastSessionsWindow(""), 30);
});

Deno.test("isLongPastSessionsWindow: only the windows past 90 days and all history", () => {
  assertEquals(
    PAST_SESSIONS_WINDOWS.filter(isLongPastSessionsWindow),
    [180, 365, "all"],
  );
});

Deno.test("launchFailureLine: lists what was tried and suggests TERMINAL on a desktop that found nothing", () => {
  assertEquals(
    launchFailureLine({
      tried: [
        {
          terminal: "x-terminal-emulator",
          chosen: "default",
          result: "not_found",
        },
        { terminal: "gnome-terminal", chosen: "default", result: "not_found" },
      ],
    }),
    "Couldn't open a terminal. Tried: x-terminal-emulator (not found), gnome-terminal (not found). Set TERMINAL to your terminal, or copy the command.",
  );
});

Deno.test("launchFailureLine: marks terminals that were open and those that failed", () => {
  assertEquals(
    launchFailureLine({
      tried: [
        { terminal: "foot", chosen: "running_here", result: "failed" },
        { terminal: "Ghostty", chosen: "open", result: "couldnt_start" },
      ],
    }),
    "Couldn't open a terminal. Tried: foot (open, exited with an error), Ghostty (open, couldn't start). Copy the command instead.",
  );
});

Deno.test("launchFailureLine: says why when nothing could be tried, and says so again on a repeat", () => {
  assertEquals(
    launchFailureLine({ tried: [], reason: "ssh" }),
    "Couldn't open a terminal. swamp start is running over SSH, so a window would open where you can't see it. Copy the command instead.",
  );
  const container = launchFailureLine(
    {
      tried: [{ terminal: "ptyxis", chosen: "default", result: "not_found" }],
      reason: "container",
    },
    true,
  );
  assertEquals(container.startsWith("Still couldn't open a terminal."), true);
  assertEquals(container.includes("inside a container"), true);
  assertEquals(container.includes("TERMINAL"), false);
  assertEquals(
    launchFailureLine({}),
    "Couldn't open a terminal. Copy the command instead.",
  );
});

Deno.test("failureStreak: a repeat is a launch with no window after one with no window", () => {
  const none = { method: "copy_command", opened: false };
  const window = { method: "linux_terminal", opened: true };
  assertEquals(failureStreak(false, none), { failed: true, repeated: false });
  assertEquals(failureStreak(true, none), { failed: true, repeated: true });
  assertEquals(failureStreak(true, window), { failed: false, repeated: false });
  assertEquals(failureStreak(true, undefined), {
    failed: false,
    repeated: false,
  });
});

Deno.test("toLaunchEvent: carries what a launch tried, dropping malformed entries", () => {
  assertEquals(
    toLaunchEvent({
      kind: "launched",
      method: "copy_command",
      command: "c",
      opened: false,
      tried: [
        { terminal: "foot", chosen: "open", result: "failed" },
        { terminal: "x", chosen: "nope", result: "failed" },
        "junk",
      ],
      reason: "container",
    }),
    {
      kind: "launched",
      method: "copy_command",
      command: "c",
      opened: false,
      tried: [{ terminal: "foot", chosen: "open", result: "failed" }],
      reason: "container",
    },
  );
  assertEquals(toLaunchFailure({ reason: "elsewhere", tried: "x" }), {});
});

Deno.test("taskStatusLabel: a closed task says when it was closed, whatever its step", () => {
  const now = new Date("2026-10-11T12:00:00Z");
  assertEquals(
    taskStatusLabel(
      taskSummary({ step: "agent", closedAt: "2026-10-11T09:00:00Z" }),
      now,
    ),
    closedLabel("2026-10-11T09:00:00Z", now),
  );
  assert(closedLabel("2026-10-11T09:00:00Z", now).startsWith("Closed "));
  assertEquals(closedLabel("not a date", now), "Closed");
});

Deno.test("splitClosedTasks: open and closed tasks, each in the order given", () => {
  const a = taskSummary({ id: "a" });
  const b = taskSummary({ id: "b", closedAt: "2026-10-11T09:00:00Z" });
  const c = taskSummary({ id: "c", closedAt: null });
  const d = taskSummary({ id: "d", closedAt: "2026-10-10T09:00:00Z" });
  const { open, closed } = splitClosedTasks([a, b, c, d]);
  assertEquals(open.map((t) => t.id), ["a", "c"]);
  assertEquals(closed.map((t) => t.id), ["b", "d"]);
});

Deno.test("checkStartToken: 204 is accepted, 401 refused, and anything else or no answer unreachable", async () => {
  const signal = new AbortController().signal;
  const offered: Array<string | null> = [];
  const answer = (status: number | "down"): typeof fetch => (_input, init) => {
    offered.push(new Headers(init?.headers).get("x-swamp-start-token"));
    return status === "down"
      ? Promise.reject(new TypeError("Failed to fetch"))
      : Promise.resolve(
        new Response(status === 204 ? null : "x", { status }),
      );
  };
  assertEquals(await checkStartToken(answer(204), "t", signal), "accepted");
  assertEquals(await checkStartToken(answer(401), "t", signal), "refused");
  assertEquals(await checkStartToken(answer(421), "t", signal), "unreachable");
  assertEquals(
    await checkStartToken(answer("down"), "t", signal),
    "unreachable",
  );
  assertEquals(offered, ["t", "t", "t", "t"]);
});

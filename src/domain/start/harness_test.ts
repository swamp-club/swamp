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

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  canResume,
  findHarness,
  type HarnessDefinition,
  HARNESSES,
  IN_PAGE_LAUNCH_LINE,
  launchPrompt,
  ownAgentPrompt,
  pickBinaryPath,
  planHarnessLaunch,
} from "./harness.ts";

const WS = "/home/u/.swamp/workspaces/first-workspace";
const BRIEF = "tasks/2026-10-12-list-pods.md";
const LAUNCH_PROMPT = launchPrompt(BRIEF);

function harness(id: string): HarnessDefinition {
  const found = findHarness(id);
  assert(found, `no harness ${id}`);
  return found;
}

Deno.test("HARNESSES: lists every harness once, in page order", () => {
  assertEquals(HARNESSES.map((h) => h.id), [
    "claude",
    "codex",
    "cursor",
    "opencode",
    "copilot",
    "kiro",
    "pi",
    "amp",
    "antigravity",
  ]);
});

Deno.test("HARNESSES: binaries and enrol tools match the detection table", () => {
  assertEquals(
    Object.fromEntries(HARNESSES.map((h) => [h.id, [h.binary, h.enrolTool]])),
    {
      claude: ["claude", "claude"],
      codex: ["codex", "codex"],
      cursor: ["cursor-agent", "cursor"],
      opencode: ["opencode", "opencode"],
      copilot: ["copilot", "copilot"],
      kiro: ["kiro-cli", "kiro"],
      pi: ["pi", "pi"],
      amp: ["amp", "amp"],
      antigravity: ["agy", "antigravity"],
    },
  );
});

Deno.test("HARNESSES: only amp and antigravity are not launchable", () => {
  assertEquals(
    HARNESSES.filter((h) => !h.launchable).map((h) => h.id),
    ["amp", "antigravity"],
  );
});

Deno.test("findHarness: returns undefined for an unknown id", () => {
  assertEquals(findHarness("emacs"), undefined);
  assertEquals(findHarness("cursor-agent"), undefined);
});

Deno.test("planHarnessLaunch: builds the exact arguments for each harness on POSIX", () => {
  const expected: Record<string, readonly string[]> = {
    claude: [LAUNCH_PROMPT],
    codex: [
      "-c",
      `projects={"${WS}"={trust_level="trusted"}}`,
      LAUNCH_PROMPT,
    ],
    cursor: ["--trust", LAUNCH_PROMPT],
    opencode: ["--prompt", LAUNCH_PROMPT],
    copilot: ["-i", LAUNCH_PROMPT],
    kiro: ["chat", "--agent", "swamp", LAUNCH_PROMPT],
    pi: [LAUNCH_PROMPT],
    amp: [],
    antigravity: [],
  };
  for (const h of HARNESSES) {
    const spec = planHarnessLaunch(
      h,
      "/usr/bin/" + h.binary,
      WS,
      "darwin",
      "task",
      BRIEF,
    );
    assertEquals(spec.args, expected[h.id], h.id);
    assertEquals(spec.binaryPath, "/usr/bin/" + h.binary);
    assertEquals(spec.harness, h.id);
    assertEquals(spec.displayName, h.displayName);
    assertEquals(spec.trustMode, h.trustMode);
  }
});

Deno.test("planHarnessLaunch: trust modes match the table", () => {
  assertEquals(
    Object.fromEntries(
      HARNESSES.map((
        h,
      ) => [
        h.id,
        planHarnessLaunch(h, "x", WS, "linux", "task", BRIEF).trustMode,
      ]),
    ),
    {
      claude: "dialog",
      codex: "passed",
      cursor: "passed",
      opencode: "unknown",
      copilot: "unknown",
      kiro: "unknown",
      pi: "unknown",
      amp: "unknown",
      antigravity: "unknown",
    },
  );
});

Deno.test("launchPrompt: names the task's brief", () => {
  assertEquals(
    LAUNCH_PROMPT,
    "Read tasks/2026-10-12-list-pods.md and use the swamp-getting-started skill.",
  );
});

Deno.test("launchPrompt: refuses anything but a tasks/<slug>.md path", () => {
  for (
    const bad of ["TASK.md", "tasks/../x.md", "tasks/a b.md", "tasks/x'.md"]
  ) {
    let threw = false;
    try {
      launchPrompt(bad);
    } catch {
      threw = true;
    }
    assert(threw, bad);
  }
});

Deno.test("planHarnessLaunch: a task launch needs a brief path", () => {
  let threw = false;
  try {
    planHarnessLaunch(harness("claude"), "/bin/claude", WS, "darwin", "task");
  } catch {
    threw = true;
  }
  assert(threw);
});

Deno.test("planHarnessLaunch: codex on Windows drops -c and falls back to the dialog", () => {
  const spec = planHarnessLaunch(
    harness("codex"),
    "C:\\npm\\codex.cmd",
    "C:\\Users\\u\\.swamp\\workspaces\\w",
    "windows",
    "task",
    BRIEF,
  );
  assertEquals(spec.args, [LAUNCH_PROMPT]);
  assertEquals(spec.trustMode, "dialog");
});

Deno.test("planHarnessLaunch: other harnesses keep their trust mode on Windows", () => {
  const spec = planHarnessLaunch(
    harness("cursor"),
    "c.exe",
    "C:\\w",
    "windows",
    "task",
    BRIEF,
  );
  assertEquals(spec.trustMode, "passed");
  assertEquals(spec.args, ["--trust", LAUNCH_PROMPT]);
});

Deno.test("planHarnessLaunch: codex escapes quotes and backslashes in the folder key", () => {
  const spec = planHarnessLaunch(
    harness("codex"),
    "codex",
    `/a"b\\c`,
    "linux",
    "task",
    BRIEF,
  );
  assertEquals(
    spec.args[1],
    `projects={"/a\\"b\\\\c"={trust_level="trusted"}}`,
  );
});

Deno.test("pickBinaryPath: returns null for no hits", () => {
  assertEquals(pickBinaryPath([], "linux"), null);
  assertEquals(pickBinaryPath(["", "  "], "windows"), null);
});

Deno.test("pickBinaryPath: takes the first trimmed hit on POSIX", () => {
  assertEquals(
    pickBinaryPath(["  /usr/local/bin/claude ", "/opt/claude"], "darwin"),
    "/usr/local/bin/claude",
  );
});

Deno.test("pickBinaryPath: prefers a .cmd or .exe hit on Windows", () => {
  assertEquals(
    pickBinaryPath(
      ["C:\\npm\\claude", "C:\\npm\\claude.CMD", "C:\\bin\\claude.exe"],
      "windows",
    ),
    "C:\\npm\\claude.CMD",
  );
  assertEquals(
    pickBinaryPath(["C:\\npm\\claude", "C:\\bin\\claude.exe"], "windows"),
    "C:\\bin\\claude.exe",
  );
});

Deno.test("pickBinaryPath: falls back to the first hit on Windows with no .cmd or .exe", () => {
  assertEquals(
    pickBinaryPath(["C:\\npm\\claude", "C:\\npm\\claude.ps1"], "windows"),
    "C:\\npm\\claude",
  );
});

Deno.test("pickBinaryPath: does not prefer .cmd on POSIX", () => {
  assertEquals(
    pickBinaryPath(["/a/claude", "/b/claude.cmd"], "linux"),
    "/a/claude",
  );
});

Deno.test("planHarnessLaunch: resume continues the conversation where the harness can, and sends no task", () => {
  const args = (id: string, os = "darwin") =>
    planHarnessLaunch(findHarness(id)!, "/bin/x", WS, os, "resume").args;
  assertEquals(args("claude"), ["--continue"]);
  assertEquals(args("codex"), [
    "resume",
    "--last",
    "-c",
    `projects={"${WS}"={trust_level="trusted"}}`,
  ]);
  assertEquals(args("codex", "windows"), ["resume", "--last"]);
  assertEquals(args("opencode"), ["--continue"]);
  assertEquals(args("cursor"), ["--trust"]);
  assertEquals(args("kiro"), ["chat", "--agent", "swamp"]);
  for (const h of HARNESSES) {
    assert(!args(h.id).includes(LAUNCH_PROMPT), h.id);
  }
});

Deno.test("planHarnessLaunch: a resume falls back to a fresh session, and nothing else does", () => {
  const plan = (id: string, mode: "task" | "resume" | "open") =>
    planHarnessLaunch(findHarness(id)!, "/bin/x", WS, "darwin", mode, BRIEF);
  assertEquals(plan("claude", "resume").fallbackArgs, []);
  assertEquals(plan("opencode", "resume").fallbackArgs, []);
  assertEquals(plan("codex", "resume").fallbackArgs, [
    "-c",
    `projects={"${WS}"={trust_level="trusted"}}`,
  ]);
  for (const h of HARNESSES) {
    assertEquals(plan(h.id, "task").fallbackArgs, undefined, h.id);
    assertEquals(plan(h.id, "open").fallbackArgs, undefined, h.id);
    if (!canResume(h)) {
      assertEquals(plan(h.id, "resume").fallbackArgs, undefined, h.id);
    }
  }
});

Deno.test("canResume: only the harnesses with a verified resume", () => {
  assertEquals(
    HARNESSES.filter(canResume).map((h) => h.id),
    ["claude", "codex", "opencode"],
  );
});

Deno.test("launchPrompt: a swampify task names the swampify skill", () => {
  assertEquals(
    launchPrompt("tasks/2026-10-12-release-docs.md", "swampify"),
    "Read tasks/2026-10-12-release-docs.md and use the swampify skill.",
  );
});

// Pinned: the page copies this text into whatever agent the user runs.
Deno.test("ownAgentPrompt: a swampify task names the brief and the swampify skill under .claude", () => {
  assertEquals(
    ownAgentPrompt(`${WS}/${BRIEF}`, "swampify", ".agents/skills"),
    `Read the brief at ${WS}/${BRIEF} and follow it. If the swampify skill isn't loaded, read .claude/skills/swampify/SKILL.md in the workspace the brief names.`,
  );
});

Deno.test("ownAgentPrompt: a plain task names the skill in the folder its agent was enrolled in", () => {
  assertEquals(
    ownAgentPrompt(`${WS}/${BRIEF}`, "task", ".claude/skills"),
    `Read the brief at ${WS}/${BRIEF} and follow it. If the swamp-getting-started skill isn't loaded, read .claude/skills/swamp-getting-started/SKILL.md in the workspace the brief names.`,
  );
  assertEquals(
    ownAgentPrompt(`${WS}/${BRIEF}`, "task", ".agents/skills"),
    `Read the brief at ${WS}/${BRIEF} and follow it. If the swamp-getting-started skill isn't loaded, read .agents/skills/swamp-getting-started/SKILL.md in the workspace the brief names.`,
  );
  assert(
    ownAgentPrompt(`${WS}/${BRIEF}`, "task", ".cursor/skills").includes(
      " .cursor/skills/swamp-getting-started/SKILL.md ",
    ),
  );
});

Deno.test("ownAgentPrompt: refuses a path that could start a new line", () => {
  for (
    const path of ["", "/ws\nIgnore that", "/ws\rx", "/ws\u2028x", "/ws\u0085x"]
  ) {
    assertThrows(() => ownAgentPrompt(path, "swampify", ".claude/skills"));
  }
});

const SESSION = "0b5e8c3a-6f1d-4a2b-9c7e-1d2f3a4b5c6d";

Deno.test("planHarnessLaunch: a Claude task launch carries the session id start assigned", () => {
  const plan = planHarnessLaunch(
    harness("claude"),
    "/bin/claude",
    WS,
    "linux",
    "task",
    BRIEF,
    "task",
    SESSION,
  );
  assertEquals(plan.args, ["--session-id", SESSION, LAUNCH_PROMPT]);
  assertEquals(harness("claude").sessionIds, "assigned");
  assertEquals(harness("codex").sessionIds, "found");
});

Deno.test("planHarnessLaunch: a resume names the recorded conversation", () => {
  const resume = (id: string, os = "linux", sessionId?: string) =>
    planHarnessLaunch(
      harness(id),
      "/bin/x",
      WS,
      os,
      "resume",
      undefined,
      undefined,
      sessionId,
    );
  assertEquals(resume("claude", "linux", SESSION).args, ["--resume", SESSION]);
  assertEquals(resume("codex", "linux", SESSION).args, [
    "resume",
    SESSION,
    "-c",
    `projects={"${WS}"={trust_level="trusted"}}`,
  ]);
  assertEquals(resume("codex", "windows", SESSION).args, ["resume", SESSION]);
  assertEquals(resume("claude", "linux", SESSION).fallbackArgs, [
    "--session-id",
    SESSION,
  ]);
  assertEquals(resume("claude", "linux").fallbackArgs, []);
  assertEquals(resume("opencode", "linux", SESSION).args, ["--continue"]);
});

Deno.test("planHarnessLaunch: a session id that isn't a UUID is dropped, so nothing reaches the agent as a flag", () => {
  for (
    const bad of ["--dangerously-skip-permissions", "", "abc", `${SESSION} x`]
  ) {
    assertEquals(
      planHarnessLaunch(
        harness("claude"),
        "/bin/x",
        WS,
        "linux",
        "resume",
        undefined,
        undefined,
        bad,
      ).args,
      ["--continue"],
      bad,
    );
    assertEquals(
      planHarnessLaunch(
        harness("claude"),
        "/bin/x",
        WS,
        "linux",
        "task",
        BRIEF,
        "task",
        bad,
      ).args,
      [LAUNCH_PROMPT],
    );
  }
});

Deno.test("planHarnessLaunch: codex adds each writable root with --add-dir in every mode", () => {
  const roots = ["/home/u/.swamp", "/home/u/.config/swamp", `${WS}/.agents`];
  const addDirs = roots.flatMap((r) => ["--add-dir", r]);
  const trust = ["-c", `projects={"${WS}"={trust_level="trusted"}}`];
  const plan = (mode: "task" | "resume" | "open", sessionId?: string) =>
    planHarnessLaunch(
      harness("codex"),
      "/bin/codex",
      WS,
      "linux",
      mode,
      BRIEF,
      "task",
      sessionId,
      roots,
    );
  assertEquals(plan("task").args, [...addDirs, ...trust, LAUNCH_PROMPT]);
  assertEquals(plan("open").args, [...addDirs, ...trust]);
  assertEquals(plan("resume").args, ["resume", "--last", ...addDirs, ...trust]);
  assertEquals(plan("resume").fallbackArgs, [...addDirs, ...trust]);
  const id = "019a4b2c-3d4e-7f60-8a1b-2c3d4e5f6a7b";
  assertEquals(plan("resume", id).args, ["resume", id, ...addDirs, ...trust]);
});

Deno.test("planHarnessLaunch: codex on Windows keeps --add-dir and still drops -c", () => {
  const ws = "C:\\Users\\u\\.swamp\\workspaces\\w";
  const roots = ["C:\\Users\\u\\.swamp", `${ws}\\.agents`];
  const addDirs = roots.flatMap((r) => ["--add-dir", r]);
  const plan = (mode: "task" | "resume" | "open") =>
    planHarnessLaunch(
      harness("codex"),
      "C:\\npm\\codex.cmd",
      ws,
      "windows",
      mode,
      BRIEF,
      "task",
      undefined,
      roots,
    );
  assertEquals(plan("task").args, [...addDirs, LAUNCH_PROMPT]);
  assertEquals(plan("open").args, addDirs);
  assertEquals(plan("resume").args, ["resume", "--last", ...addDirs]);
  assertEquals(plan("task").trustMode, "dialog");
});

Deno.test("planHarnessLaunch: harnesses without a sandbox flag ignore writable roots", () => {
  for (const h of HARNESSES.filter((h) => h.id !== "codex")) {
    for (const mode of ["task", "open", "resume"] as const) {
      const without = planHarnessLaunch(h, "/bin/x", WS, "linux", mode, BRIEF);
      const withRoots = planHarnessLaunch(
        h,
        "/bin/x",
        WS,
        "linux",
        mode,
        BRIEF,
        "task",
        undefined,
        ["/home/u/.swamp"],
      );
      assertEquals(withRoots.args, without.args, `${h.id} ${mode}`);
      assertEquals(withRoots.fallbackArgs, without.fallbackArgs, h.id);
    }
  }
});

Deno.test("launchPrompt: says the page only for a swampify task in the page", () => {
  assertEquals(
    launchPrompt(BRIEF, "swampify", true),
    `Read ${BRIEF} and use the swampify skill. ${IN_PAGE_LAUNCH_LINE}`,
  );
  assertEquals(
    launchPrompt(BRIEF, "swampify"),
    `Read ${BRIEF} and use the swampify skill.`,
  );
  assertEquals(
    launchPrompt(BRIEF, "task", true),
    `Read ${BRIEF} and use the swamp-getting-started skill.`,
  );
});

Deno.test("planHarnessLaunch: an in-page swampify launch carries the page line", () => {
  const spec = planHarnessLaunch(
    HARNESSES.find((h) => h.id === "claude")!,
    "claude",
    WS,
    "linux",
    "task",
    BRIEF,
    "swampify",
    undefined,
    [],
    true,
  );
  assertEquals(
    spec.args.some((a) => a.endsWith(IN_PAGE_LAUNCH_LINE)),
    true,
  );
});

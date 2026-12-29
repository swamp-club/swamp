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
import { assertPathStringIncludes } from "../../infrastructure/persistence/path_test_helpers.ts";
import { SEPARATOR } from "@std/path";
import {
  GLOBAL_SKILL_DIRS,
  ownSkillPaths,
  recordedSkillsDirs,
  resolveGlobalSkillsDir,
  resolveUniqueGlobalSkillsDirs,
  resolveUniqueLocalSkillsDirs,
} from "./skill_dirs.ts";

Deno.test("GLOBAL_SKILL_DIRS: claude uses vendor-specific path", () => {
  assertEquals(GLOBAL_SKILL_DIRS["claude"], ".claude/skills");
});

Deno.test("GLOBAL_SKILL_DIRS: kiro uses vendor-specific path", () => {
  assertEquals(GLOBAL_SKILL_DIRS["kiro"], ".kiro/skills");
});

Deno.test("GLOBAL_SKILL_DIRS: pi shares .agents/skills", () => {
  assertEquals(GLOBAL_SKILL_DIRS["pi"], ".agents/skills");
});

Deno.test("GLOBAL_SKILL_DIRS: amp/codex/cursor/opencode/copilot/pi/antigravity share .agents/skills", () => {
  assertEquals(GLOBAL_SKILL_DIRS["amp"], ".agents/skills");
  assertEquals(GLOBAL_SKILL_DIRS["codex"], ".agents/skills");
  assertEquals(GLOBAL_SKILL_DIRS["cursor"], ".agents/skills");
  assertEquals(GLOBAL_SKILL_DIRS["opencode"], ".agents/skills");
  assertEquals(GLOBAL_SKILL_DIRS["copilot"], ".agents/skills");
  assertEquals(GLOBAL_SKILL_DIRS["pi"], ".agents/skills");
  assertEquals(GLOBAL_SKILL_DIRS["antigravity"], ".agents/skills");
});

Deno.test("resolveGlobalSkillsDir: returns absolute path under home", () => {
  const dir = resolveGlobalSkillsDir("claude");
  assertEquals(dir !== null, true);
  assertPathStringIncludes(dir!, `.claude${SEPARATOR}skills`);
});

Deno.test("resolveGlobalSkillsDir: returns absolute path under home for pi", () => {
  const dir = resolveGlobalSkillsDir("pi");
  assertEquals(dir !== null, true);
  assertPathStringIncludes(dir!, `.agents${SEPARATOR}skills`);
});

Deno.test("resolveGlobalSkillsDir: returns null for none", () => {
  assertEquals(resolveGlobalSkillsDir("none"), null);
});

Deno.test("resolveGlobalSkillsDir: returns null for unknown tool", () => {
  assertEquals(resolveGlobalSkillsDir("unknown-tool"), null);
});

Deno.test("resolveUniqueGlobalSkillsDirs: deduplicates shared paths", () => {
  const dirs = resolveUniqueGlobalSkillsDirs([
    "claude",
    "codex",
    "cursor",
    "opencode",
    "copilot",
    "kiro",
  ]);
  assertEquals(dirs.length, 3);
  assertPathStringIncludes(dirs[0], `.claude${SEPARATOR}skills`);
  assertPathStringIncludes(dirs[1], `.agents${SEPARATOR}skills`);
  assertPathStringIncludes(dirs[2], `.kiro${SEPARATOR}skills`);
});

Deno.test("resolveUniqueGlobalSkillsDirs: skips none tool", () => {
  const dirs = resolveUniqueGlobalSkillsDirs(["claude", "none"]);
  assertEquals(dirs.length, 1);
});

Deno.test("resolveUniqueGlobalSkillsDirs: empty tools returns empty", () => {
  const dirs = resolveUniqueGlobalSkillsDirs([]);
  assertEquals(dirs.length, 0);
});

Deno.test("resolveUniqueLocalSkillsDirs: deduplicates shared paths", () => {
  const dirs = resolveUniqueLocalSkillsDirs("/repo", [
    "claude",
    "codex",
    "cursor",
    "opencode",
    "copilot",
    "kiro",
  ]);
  assertEquals(dirs.length, 4);
  assertPathStringIncludes(dirs[0], `.claude${SEPARATOR}skills`);
  assertPathStringIncludes(dirs[1], `.agents${SEPARATOR}skills`);
  assertPathStringIncludes(dirs[2], `.cursor${SEPARATOR}skills`);
  assertPathStringIncludes(dirs[3], `.kiro${SEPARATOR}skills`);
});

Deno.test("resolveUniqueLocalSkillsDirs: empty tools returns fallback", () => {
  const dirs = resolveUniqueLocalSkillsDirs("/repo", []);
  assertEquals(dirs.length, 1);
  assertPathStringIncludes(dirs[0], "pulled-extensions");
});

Deno.test("resolveUniqueLocalSkillsDirs: single tool returns one dir", () => {
  const dirs = resolveUniqueLocalSkillsDirs("/repo", ["claude"]);
  assertEquals(dirs.length, 1);
  assertPathStringIncludes(dirs[0], `.claude${SEPARATOR}skills`);
});

Deno.test("resolveUniqueLocalSkillsDirs: pi uses .agents/skills", () => {
  const dirs = resolveUniqueLocalSkillsDirs("/repo", ["pi"]);
  assertEquals(dirs.length, 1);
  assertPathStringIncludes(dirs[0], `.agents${SEPARATOR}skills`);
});

Deno.test("resolveUniqueLocalSkillsDirs: antigravity uses .agents/skills", () => {
  const dirs = resolveUniqueLocalSkillsDirs("/repo", ["antigravity"]);
  assertEquals(dirs.length, 1);
  assertPathStringIncludes(dirs[0], `.agents${SEPARATOR}skills`);
});

Deno.test("resolveUniqueLocalSkillsDirs: unknown tool uses fallback path", () => {
  const dirs = resolveUniqueLocalSkillsDirs("/repo", ["unknown-tool"]);
  assertEquals(dirs.length, 1);
  assertPathStringIncludes(dirs[0], "pulled-extensions");
});

Deno.test("recordedSkillsDirs: returns the tool dir a skill root is recorded under", () => {
  assertEquals(
    recordedSkillsDirs([
      ".swamp/pulled-extensions/@x/y/models/a.ts",
      ".claude/skills/foo",
    ]),
    [".claude/skills"],
  );
});

Deno.test("recordedSkillsDirs: files merged into a shared dir name that dir", () => {
  assertEquals(
    recordedSkillsDirs([".swamp/pulled-extensions/skills/foo/other.md"]),
    [".swamp/pulled-extensions/skills"],
  );
});

Deno.test("recordedSkillsDirs: returns every tool dir once", () => {
  assertEquals(
    recordedSkillsDirs([
      ".claude/skills/foo",
      ".agents/skills/foo",
      ".agents/skills/bar",
    ]).sort(),
    [".agents/skills", ".claude/skills"],
  );
});

Deno.test("recordedSkillsDirs: reads backslash-separated lockfile paths", () => {
  assertEquals(recordedSkillsDirs([".kiro\\skills\\foo"]), [".kiro/skills"]);
});

Deno.test("recordedSkillsDirs: ignores source files and unknown roots", () => {
  assertEquals(
    recordedSkillsDirs([
      "extensions/models/foo.ts",
      ".swamp/pulled-extensions/@x/y/models/a.ts",
      "../outside/skills/foo",
      ".claude/skillsx/foo",
      ".claude/skills",
    ]),
    [],
  );
});

Deno.test("ownSkillPaths: moves another tool's skill path into each of this checkout's dirs", () => {
  assertEquals(
    ownSkillPaths(".claude/skills/foo/SKILL.md", [
      ".kiro/skills",
      ".agents/skills",
    ]),
    [".kiro/skills/foo/SKILL.md", ".agents/skills/foo/SKILL.md"],
  );
  assertEquals(
    ownSkillPaths(".swamp/pulled-extensions/skills/foo", [".kiro/skills"]),
    [".kiro/skills/foo"],
  );
});

Deno.test("ownSkillPaths: reads backslashes in the path and the dirs", () => {
  assertEquals(
    ownSkillPaths(".claude\\skills\\foo", [".kiro\\skills"]),
    [".kiro/skills/foo"],
  );
});

Deno.test("ownSkillPaths: is empty for a path already in an own dir, a source file or no own dirs", () => {
  assertEquals(ownSkillPaths(".kiro/skills/foo", [".kiro/skills"]), []);
  assertEquals(
    ownSkillPaths(".swamp/pulled-extensions/@x/y/models/a.ts", [
      ".kiro/skills",
    ]),
    [],
  );
  assertEquals(ownSkillPaths(".claude/skills/foo", []), []);
});

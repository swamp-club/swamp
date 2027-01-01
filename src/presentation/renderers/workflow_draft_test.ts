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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import fc from "fast-check";
import {
  escapeHiddenCharacters,
  escapeHiddenCharactersInText,
} from "../../domain/control_characters.ts";
import type { WorkflowDraftContent } from "../../domain/workflows/workflow_draft.ts";
import {
  type WorkflowDraftData,
  workflowDraftLines,
} from "./workflow_draft.ts";

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

const text = fc.string({
  unit: fc.oneof(
    fc.constantFrom("\x1b[2J", "\x1b]0;t\x07", "\r", "\n", "\x7f", "\x9b"),
    fc.constantFrom("\u202e", "\u2066", "\u200b", "\u200d", "\ufeff"),
    fc.constantFrom("\u2028", "\u2029", "\u00ad", "\u3164", "\u{e0041}"),
    fc.fullUnicode(),
  ),
});

function draftOf(t: string): WorkflowDraftData {
  return {
    name: t,
    from: t,
    saved: false,
    digest: "d",
    workflow: {
      name: t,
      description: t,
      tags: { [t]: t },
      jobs: [],
      version: 1,
    } as unknown as WorkflowDraftContent,
    warnings: [t],
    runs: [
      { at: t, kind: "behavior", target: t, method: t, computed: false },
      { at: t, kind: "new_behavior", target: t, type: t, computed: true },
      { at: t, kind: "workflow", target: t, computed: false },
    ],
    notices: [{ code: "vault", message: "It reads secrets", at: [t] }],
  };
}

Deno.test("workflowDraftLines: no field can hide, reorder or add a line of the review", () => {
  fc.assert(
    fc.property(text, (t) => {
      // the words below a heading may take lines of their own, always indented
      const lines = stripAnsiCode(workflowDraftLines(draftOf(t)).join("\n"))
        .split("\n");
      for (const line of lines) assert(!HIDDEN.test(line.replace(/\t/g, "")));
      assertEquals(
        lines.filter((line) => line !== "" && !line.startsWith("  ")).length,
        5,
      );
      assertEquals(
        lines.filter((line) => line.startsWith("  !")).length >= 1,
        true,
      );
      assert(lines.at(-1)!.includes("It reads secrets"));
    }),
  );
});

Deno.test("workflowDraftLines: the review ends with swamp's notices, after the method's own words", () => {
  const lines = workflowDraftLines(draftOf("x")).map(stripAnsiCode);
  const method = lines.findIndex((line) => line.startsWith("The method says"));
  const swamp = lines.findIndex((line) => line.startsWith("Before you save"));
  assert(0 < method && method < swamp);
  assertStringIncludes(lines.at(-1)!, "It reads secrets");
});

Deno.test("escapeHiddenCharacters: shows what can't be seen and leaves the rest", () => {
  assertEquals(
    escapeHiddenCharacters("a\u202eb\u200bc\x1b\nd é 漢 🎉"),
    "a\\u{202e}b\\u{200b}c\\x1b\\x0ad é 漢 🎉",
  );
  assertEquals(
    escapeHiddenCharactersInText("a\n\tb\u2028c"),
    "a\n\tb\\u{2028}c",
  );
});

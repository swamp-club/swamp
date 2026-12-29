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
import { isAskingQuestion } from "./agent_question.ts";

const RULE = "─".repeat(60);
// drawn by Claude Code 2.1.358
const FORM = [
  RULE,
  "  Ask · Collective",
  "",
  "  Which collective should the type be filed under?",
  "  ❯ 1. ada",
  "       File the type under the ada collective.",
  "    2. swamp",
  "       File the type under the swamp collective.",
  "    3. Type something else",
  "",
];
const INPUT_BOX = [RULE, "❯", RULE, "   ~/workspaces/cert-watch"];

const ASKING: Record<string, string[]> = {
  "a question": [
    ...FORM,
    "  ↑/↓ to navigate · enter to select · esc to cancel",
    "",
  ],
  "a question beside a tool still running": [
    "  Running 1 shell command · 1m 33s…",
    "  ⎿  $ sleep 110 (1m 32s)",
    "     (ctrl+b to run in background)",
    ...FORM,
    "  ↑/↓ to navigate · enter to select · esc to cancel",
  ],
  "one question of several": [
    ...FORM,
    "  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel",
  ],
  "a question with several answers": [
    "  ❯ 1. [ ] logs",
    "       Next",
    "  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel",
  ],
  "an answer being typed": [
    "  ❯ 3. hel",
    "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel",
  ],
  "a question at 44 columns": [...FORM, "  enter to select · esc to cancel"],
  "a question at 28 columns": [...FORM, "  esc to cancel"],
  "a permission": [
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
  ],
  "a permission at 28 columns": [
    " ❯ 1. Yes",
    "   2. No",
    " tab to am… · esc to cancel",
  ],
  "a plan to approve": [
    "   Would you like to proceed?",
    "   ❯ 1. Yes, and use auto mode",
    "   ctrl+g to edit in Vim · …81ea15c64b14.md · esc to cancel",
  ],
  "a plan at 44 columns": [
    "        feedback",
    "   ctrl+g to edit in Vim · …4bc627b3.md ·",
    "   esc to cancel",
  ],
  "a plan at 28 columns": [
    "   ctrl+g to edit in Vim",
    "   · …6e1e683d.md · esc",
    "   to cancel",
  ],
  "the folder trust prompt": [
    "   Yes, I trust this folder",
    " enter to confirm · esc to cancel",
  ],
  "the older trust prompt": [
    "  2. No, exit",
    "Enter to confirm · Esc to exit",
  ],
};

const NOT_ASKING: Record<string, string[]> = {
  "an empty screen": ["", ""],
  "ready for a message": [
    ...INPUT_BOX,
    "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent",
  ],
  "at work": [
    "✻ Pouncing… (12s · ↓ 250 tokens)",
    ...INPUT_BOX,
    "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 1 agent",
  ],
  "a question with other output below it": [
    ...FORM,
    "  ↑/↓ to navigate · enter to select · esc to cancel",
    ...INPUT_BOX,
    "  ⏸ manual mode on",
  ],
  "a form not fully drawn": FORM,
  "text that ends in the same words": ["⏺ To stop it, press esc to cancel"],
  "text wrapped before the same words": [
    "⏺ To stop it, press esc",
    "to cancel",
  ],
};

for (const [name, rows] of Object.entries(ASKING)) {
  Deno.test(`isAskingQuestion: ${name} is asking`, () => {
    assertEquals(isAskingQuestion(rows), true);
  });
}

for (const [name, rows] of Object.entries(NOT_ASKING)) {
  Deno.test(`isAskingQuestion: ${name} is not asking`, () => {
    assertEquals(isAskingQuestion(rows), false);
  });
}

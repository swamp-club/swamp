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
import { readTrustPrompt, TrustPrompt } from "./trust_prompt.ts";

const NO_FIRST = [
  "",
  "─".repeat(60),
  " Trust this folder?",
  "",
  " /Users/ada/.swamp/workspaces/cert-watch",
  "",
  " Files here can run code without asking. Learn more",
  "",
  " ❯ No, exit",
  "   Yes, I trust this folder",
  "",
  " enter to confirm · esc to cancel",
  "",
];
const YES_PICKED = NO_FIRST.map((row) =>
  row === " ❯ No, exit"
    ? "   No, exit"
    : row === "   Yes, I trust this folder"
    ? " ❯ Yes, I trust this folder"
    : row
);
const READY = [
  "Claude Code v2.1.358",
  "─".repeat(60),
  "❯",
  "─".repeat(60),
  "  ⏵⏵ auto mode on (shift+tab to cycle)",
];
const QUESTION_FORM = [
  "Which collective should this type go under?",
  "❯ 1. ada",
  "  2. swamp",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
];

Deno.test("readTrustPrompt: reads the prompt and the arrow its highlight needs", () => {
  assertEquals(readTrustPrompt(NO_FIRST), { arrowToYes: "\x1b[B" });
  assertEquals(readTrustPrompt(YES_PICKED), { arrowToYes: null });
});

Deno.test("readTrustPrompt: reads the older wording, whose highlight starts on Yes", () => {
  const older = (yes: string, no: string) => [
    "Do you trust the files in this folder?",
    yes,
    no,
    "Enter to confirm · Esc to exit",
  ];
  assertEquals(
    readTrustPrompt(older("❯ 1. Yes, proceed", "  2. No, exit")),
    { arrowToYes: null },
  );
  assertEquals(
    readTrustPrompt(older("  1. Yes, proceed", "❯ 2. No, exit")),
    { arrowToYes: "\x1b[A" },
  );
});

Deno.test("readTrustPrompt: anything else on screen is not the prompt", () => {
  assertEquals(readTrustPrompt([]), null);
  assertEquals(readTrustPrompt(READY), null);
  assertEquals(readTrustPrompt(QUESTION_FORM), null);
  assertEquals(
    readTrustPrompt(["Shall I trust this folder?", ...QUESTION_FORM]),
    null,
  );
  // half drawn: no highlight yet, or an option missing
  assertEquals(
    readTrustPrompt(NO_FIRST.map((row) => row.replace("❯", " "))),
    null,
  );
  assertEquals(readTrustPrompt(NO_FIRST.slice(0, 9)), null);
});

Deno.test("readTrustPrompt: a prompt with other output below it is not being asked", () => {
  assertEquals(readTrustPrompt([...NO_FIRST, ...QUESTION_FORM]), null);
  assertEquals(readTrustPrompt([...YES_PICKED, ...READY]), null);
});

function attached(first: readonly string[]) {
  const seen = { rows: first, sent: [] as string[], asking: [] as boolean[] };
  const prompt = new TrustPrompt({
    read: () => seen.rows,
    send: (keys) => seen.sent.push(keys),
    onAsking: (asking) => seen.asking.push(asking),
  });
  const draw = (rows: readonly string[]) => {
    seen.rows = rows;
    prompt.screenChanged();
  };
  return { ...seen, prompt, draw };
}

Deno.test("TrustPrompt: a prompt passed through while history replays is never reported", () => {
  const { prompt, draw, sent, asking } = attached(NO_FIRST);
  prompt.screenChanged();
  prompt.trust();
  draw(QUESTION_FORM);
  prompt.replayed();
  prompt.trust();
  assertEquals(asking, []);
  assertEquals(sent, []);
});

Deno.test("TrustPrompt: a prompt still open when history ends is reported, and clears with it", () => {
  const { prompt, draw, asking } = attached(NO_FIRST);
  prompt.replayed();
  assertEquals(asking, [true]);
  draw(READY);
  assertEquals(asking, [true, false]);
});

Deno.test("TrustPrompt: Enter goes once, after the screen shows Yes highlighted", () => {
  const { prompt, draw, sent } = attached(NO_FIRST);
  prompt.replayed();
  prompt.trust();
  prompt.trust();
  draw(NO_FIRST);
  assertEquals(sent, ["\x1b[B"]);
  draw(YES_PICKED);
  assertEquals(sent, ["\x1b[B", "\r"]);
  prompt.trust();
  draw(YES_PICKED);
  draw(QUESTION_FORM);
  prompt.trust();
  assertEquals(sent, ["\x1b[B", "\r"]);
});

Deno.test("TrustPrompt: the prompt leaving, or the user typing, drops an unfinished answer", () => {
  const left = attached(NO_FIRST);
  left.prompt.replayed();
  left.prompt.trust();
  left.draw(QUESTION_FORM);
  left.draw(YES_PICKED);
  assertEquals(left.sent, ["\x1b[B"]);

  const typed = attached(NO_FIRST);
  typed.prompt.replayed();
  typed.prompt.trust();
  typed.prompt.userTyped();
  typed.draw(YES_PICKED);
  assertEquals(typed.sent, ["\x1b[B"]);
});

Deno.test("TrustPrompt: a closed terminal asks nothing, even when history ends after it", () => {
  const open = attached(NO_FIRST);
  open.prompt.replayed();
  open.prompt.close();
  open.prompt.trust();
  assertEquals(open.asking, [true, false]);
  assertEquals(open.sent, []);

  const ended = attached(NO_FIRST);
  ended.prompt.close();
  ended.prompt.replayed();
  assertEquals(ended.asking, []);
});

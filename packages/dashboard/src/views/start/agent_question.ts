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

const HINT_ENDS = String.raw`esc to (?:cancel|exit)$`;
const KEY_HINT = new RegExp(`(?:^|· )${HINT_ENDS}`, "i");
// a narrow window wraps the hint, even inside the phrase; a row above it is
// other text, so here only the hint's own separator counts
const WRAPPED_KEY_HINT = new RegExp(`· ${HINT_ENDS}`, "i");

/**
 * Whether Claude Code's screen is asking the user something: a question, a
 * permission, a plan to approve or an open menu. Each draws its key hint last;
 * at any other time the input box and the mode are the last things drawn.
 */
export function isAskingQuestion(rows: readonly string[]): boolean {
  const drawn = rows.map((row) => row.trim()).filter((row) => row !== "");
  return KEY_HINT.test(drawn.at(-1) ?? "") ||
    WRAPPED_KEY_HINT.test(drawn.slice(-2).join(" "));
}

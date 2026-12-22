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

import { type ClickLike, isPlainLeftClick } from "../routes.ts";

/** the cell around a row's action, whose button sends with no confirmation */
export const ROW_ACTION_CELL = "host-console-row-action";

/** Whether a click on a row opens its details: not on a link, a button or near the row's action, nor one that ends a text selection. */
export function opensDetails(
  event: ClickLike,
  target: { closest(selector: string): unknown },
  selectedText: string,
): boolean {
  return isPlainLeftClick(event) && selectedText === "" &&
    target.closest(`a, button, .${ROW_ACTION_CELL}`) === null;
}

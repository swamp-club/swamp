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

import { getColorEnabled } from "@std/fmt/colors";
import {
  escapeControlCharactersInText,
  escapeControlCharactersKeepingColor,
  lastRedraw,
} from "../../domain/control_characters.ts";

/** a type and a method: an extension cannot replace execute, but can add methods beside it */
export function isShellExecute(
  resolved: { modelType: string; methodName: string },
): boolean {
  return resolved.modelType === "command/shell" &&
    resolved.methodName === "execute";
}

export function methodOutputLine(line: string, keepColor: boolean): string {
  const shown = lastRedraw(line);
  return keepColor
    ? escapeControlCharactersKeepingColor(shown, getColorEnabled())
    : escapeControlCharactersInText(shown);
}

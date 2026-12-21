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

import { bold, cyan, dim, green } from "@std/fmt/colors";

/** a person typing bare `swamp` gets one way in; agents and pipes keep help */
export function shouldShowWelcome(
  args: readonly string[],
  interactive: boolean,
): boolean {
  return args.length === 0 && interactive;
}

export function renderWelcome(color: boolean): string {
  const c = (f: (s: string) => string) => (s: string) => color ? f(s) : s;
  return [
    "",
    `  ${
      c(bold)(c(green)("swamp"))
    }  builds repeatable automation with your AI agent`,
    "",
    `  Get started       ${c(cyan)("swamp start")}     ${
      c(dim)("from any folder, for a new or an existing repo")
    }`,
    `  Everything else   ${c(dim)("swamp --help")}`,
    "",
  ].join("\n");
}

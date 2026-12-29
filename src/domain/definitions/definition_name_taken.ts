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

import { UserError } from "../errors.ts";
import { wordedText } from "../behavior_wording.ts";

export const DEFINITION_NAME_TAKEN_CODE = "definition_name_taken";

/** how a local commit, and serve, refuse a create whose name is held */
const NAME_REFUSALS = new Set<unknown>(["name-taken", "key-owned-elsewhere"]);

export function isNameRefusal(error: unknown): boolean {
  return NAME_REFUSALS.has((error as { reason?: unknown } | null)?.reason);
}

/** creates of one name by several checkouts that each found it deleted again */
export const MAX_CREATE_ATTEMPTS = 3;

/**
 * another checkout committed a definition of this name first; the caller looks
 * the name up again and uses that one, so its message is for a holder no
 * lookup finds
 */
export class DefinitionNameTakenError extends UserError {
  constructor(readonly definitionName: string) {
    super(
      wordedText((w) =>
        `Nothing was run: another ${w.noun} already has the name ` +
        `${definitionName}, and this checkout cannot find it. You may not ` +
        `have read access to it, or its file was renamed by hand. Ask for ` +
        `access, or use another name`
      ).text,
      DEFINITION_NAME_TAKEN_CODE,
    );
    this.name = "DefinitionNameTakenError";
  }
}

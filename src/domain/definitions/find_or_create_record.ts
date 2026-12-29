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

import type { Definition } from "./definition.ts";
import {
  DefinitionNameTakenError,
  MAX_CREATE_ATTEMPTS,
} from "./definition_name_taken.ts";

/**
 * the record's definition, created when no lookup finds one. Another checkout
 * may commit the name first, whose definition is then used, as when the first
 * lookup finds it; throws DefinitionNameTakenError when no lookup ever does
 */
export async function findOrCreateRecord(record: {
  readonly find: () => Promise<Definition | null>;
  readonly create: () => Definition;
  readonly save: (created: Definition) => Promise<void>;
}): Promise<{ readonly definition: Definition; readonly created: boolean }> {
  for (let attempt = 1;; attempt++) {
    const found = await record.find();
    if (found) return { definition: found, created: false };
    const definition = record.create();
    try {
      await record.save(definition);
      return { definition, created: true };
    } catch (error) {
      if (
        !(error instanceof DefinitionNameTakenError) ||
        attempt === MAX_CREATE_ATTEMPTS
      ) throw error;
    }
  }
}

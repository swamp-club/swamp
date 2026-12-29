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

import { UserError } from "../domain/errors.ts";
import { wordedUserError } from "../domain/behavior_wording.ts";
import { creationTagsRefusal } from "../domain/models/creation_tags.ts";
import { parseTags } from "../libswamp/data/search.ts";

/** checked here as well, so a request to serve is refused before it is sent */
export function parseCreationTags(
  raw: string[] | undefined,
  flag: string,
): Record<string, string> | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  // parsed one at a time: assigned to one object, a __proto__ key is lost
  const entries = raw.map((entry): [string, string] => {
    parseTags([entry]);
    const eq = entry.indexOf("=");
    return [entry.slice(0, eq), entry.slice(eq + 1)];
  });
  const repeated = entries.find(([key], i) =>
    entries.findIndex(([other]) => other === key) !== i
  );
  if (repeated) {
    throw new UserError(
      `Tag '${repeated[0]}' from ${flag} is given more than once.`,
    );
  }
  const tags = Object.fromEntries(entries);
  const refusal = creationTagsRefusal(tags, () => flag);
  if (refusal) throw wordedUserError(refusal);
  return tags;
}

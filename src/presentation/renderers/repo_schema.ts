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

import type { EventHandlers } from "../../libswamp/stream.ts";
import type { RepoSchemaEvent } from "../../libswamp/repo/schema.ts";
import type { Renderer } from "../renderer.ts";
import type { OutputMode } from "../output/output.ts";
import { UserError } from "../../domain/errors.ts";

class RepoSchemaRenderer implements Renderer<RepoSchemaEvent> {
  handlers(): EventHandlers<RepoSchemaEvent> {
    return {
      completed: (e) => {
        console.log(JSON.stringify(e.data.schema, null, 2));
      },
      error: (e) => {
        throw new UserError(e.error.message);
      },
    };
  }
}

/** both modes print the JSON Schema itself, the document editors and CI read */
export function createRepoSchemaRenderer(
  _mode: OutputMode,
): Renderer<RepoSchemaEvent> {
  return new RepoSchemaRenderer();
}

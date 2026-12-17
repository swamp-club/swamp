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

import { RepoMarkerSchema } from "../../domain/repo/repo_marker_schema.ts";
import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";
import { zodToJsonSchema } from "../types/schema_helpers.ts";

export interface RepoSchemaData {
  /** JSON Schema for .swamp.yaml */
  schema: object;
}

export type RepoSchemaEvent =
  | { kind: "completed"; data: RepoSchemaData }
  | { kind: "error"; error: SwampError };

export async function* repoSchema(
  _ctx: LibSwampContext,
): AsyncIterable<RepoSchemaEvent> {
  yield* withGeneratorSpan(
    "swamp.repo.schema",
    {},
    (async function* () {
      yield {
        kind: "completed",
        data: {
          schema: {
            title: ".swamp.yaml",
            ...zodToJsonSchema(RepoMarkerSchema, { io: "input" }),
          },
        },
      };
    })(),
  );
}

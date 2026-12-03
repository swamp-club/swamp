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

import { parse as parseYaml } from "@std/yaml";
import {
  Definition,
  type DefinitionData,
} from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";

export type DefinitionFileParse =
  | { kind: "definition"; definition: Definition; type: ModelType }
  | { kind: "empty" }
  | { kind: "broken"; error: unknown };

/** the type is the declared `type` field, else the folder path under models/ */
export function parseDefinitionText(
  text: string,
  pathSegments: readonly string[],
): DefinitionFileParse {
  try {
    const data = parseYaml(text) as DefinitionData | null;
    if (!data) return { kind: "empty" };
    const definition = Definition.fromData(data);
    const typeStr = definition.type ?? pathSegments.join("/");
    return { kind: "definition", definition, type: ModelType.create(typeStr) };
  } catch (error) {
    return { kind: "broken", error };
  }
}

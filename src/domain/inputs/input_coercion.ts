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

import type {
  InputsSchema,
  JsonSchemaProperty,
} from "../definitions/definition.ts";

export function coerceInputTypes(
  inputs: Record<string, unknown>,
  schema?: InputsSchema,
): Record<string, unknown> {
  const properties = schema?.properties ?? schema;
  if (!properties) {
    return inputs;
  }

  const result: Record<string, unknown> = { ...inputs };

  for (const [key, value] of Object.entries(result)) {
    if (typeof value !== "string") {
      continue;
    }

    const propSchema = properties[key] as JsonSchemaProperty | undefined;
    if (!propSchema?.type) {
      continue;
    }

    switch (propSchema.type) {
      case "number":
      case "integer": {
        const num = Number(value);
        if (!Number.isNaN(num)) {
          // never truncated: a fractional value must reach validation and fail
          result[key] = num;
        }
        break;
      }
      case "boolean": {
        if (value === "true") {
          result[key] = true;
        } else if (value === "false") {
          result[key] = false;
        }
        break;
      }
      case "array": {
        try {
          const parsed = JSON.parse(value);
          if (Array.isArray(parsed)) {
            result[key] = parsed;
          }
        } catch {
          // Not valid JSON — leave as string for downstream validation
        }
        break;
      }
      case "object": {
        try {
          const parsed = JSON.parse(value);
          if (
            typeof parsed === "object" && parsed !== null &&
            !Array.isArray(parsed)
          ) {
            result[key] = parsed;
          }
        } catch {
          // Not valid JSON — leave as string for downstream validation
        }
        break;
      }
    }
  }

  return result;
}

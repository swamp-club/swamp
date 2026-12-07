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

// exact, for a caller that delivers the value as given: a numeric input takes
// only a finite number's text, a string input reads a number or boolean as
// text, and JSON is never parsed for an array or object input
export function coerceInputTypes(
  inputs: Record<string, unknown>,
  schema?: InputsSchema,
  options: { exact?: boolean } = {},
): Record<string, unknown> {
  const properties = schema?.properties ?? schema;
  if (!properties) {
    return inputs;
  }

  const result: Record<string, unknown> = { ...inputs };

  for (const [key, value] of Object.entries(result)) {
    const propSchema = properties[key] as JsonSchemaProperty | undefined;
    if (
      options.exact && propSchema?.type === "string" &&
      (typeof value === "number" || typeof value === "boolean")
    ) {
      result[key] = String(value);
      continue;
    }
    if (typeof value !== "string") {
      continue;
    }

    if (!propSchema?.type) {
      continue;
    }

    switch (propSchema.type) {
      case "number":
      case "integer": {
        const num = Number(value);
        if (options.exact) {
          if (Number.isFinite(num) && String(num) === value) {
            result[key] = num;
          }
        } else if (!Number.isNaN(num)) {
          result[key] = propSchema.type === "integer" ? Math.trunc(num) : num;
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
        if (options.exact) break;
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
        if (options.exact) break;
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

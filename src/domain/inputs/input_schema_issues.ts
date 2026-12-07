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
import {
  authoredTextForCheck,
  InputValidationService,
  keywordValueProblem,
  NUMBER_KEYWORDS,
  STRING_KEYWORDS,
} from "./input_validation_service.ts";

export interface InputSchemaIssue {
  path: string;
  message: string;
}

export interface InputSchemaIssues {
  errors: InputSchemaIssue[];
  warnings: InputSchemaIssue[];
}

// JSON Schema validation keywords InputValidationService does not apply
const UNENFORCED_KEYWORDS: ReadonlySet<string> = new Set([
  "format",
  "multipleOf",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "patternProperties",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "minContains",
  "maxContains",
  "prefixItems",
  "additionalItems",
  "$ref",
]);

// checked only inside the validator's array and object branches
const CONTAINER_KEYWORDS: ReadonlyMap<string, string> = new Map([
  ["items", "array"],
  ["minItems", "array"],
  ["maxItems", "array"],
  ["uniqueItems", "array"],
  ["properties", "object"],
  ["required", "object"],
  ["additionalProperties", "object"],
]);

export function inputSchemaIssues(
  schema: InputsSchema,
  holdsExpression: (text: string) => boolean,
): InputSchemaIssues {
  const issues: InputSchemaIssues = { errors: [], warnings: [] };
  const properties = isPlainObject(schema.properties)
    ? schema.properties
    : schema;
  for (const [name, property] of Object.entries(properties)) {
    collectIssues(property, `inputs.${name}`, issues, holdsExpression);
  }
  if (isPlainObject(schema.properties)) {
    collectIssues(
      schema.additionalProperties,
      "inputs.additionalProperties",
      issues,
      holdsExpression,
    );
  }
  return issues;
}

function collectIssues(
  node: unknown,
  path: string,
  issues: InputSchemaIssues,
  holdsExpression: (text: string) => boolean,
): void {
  if (!isPlainObject(node)) return;
  const property = node as JsonSchemaProperty;
  const type = typeof property.type === "string" ? property.type : undefined;
  let malformed = false;

  for (const key of Object.keys(property)) {
    if (UNENFORCED_KEYWORDS.has(key)) {
      issues.warnings.push({
        path: `${path}.${key}`,
        message: `${key} is not enforced: a value that breaks it is accepted`,
      });
      continue;
    }
    const scalarType = (STRING_KEYWORDS as readonly string[]).includes(key)
      ? "string"
      : (NUMBER_KEYWORDS as readonly string[]).includes(key)
      ? "number"
      : undefined;
    if (scalarType !== undefined) {
      const problem = keywordValueProblem(key, property[key]);
      if (problem) {
        malformed = true;
        issues.errors.push({
          path: `${path}.${key}`,
          message: `${key} ${problem}`,
        });
        continue;
      }
      if (
        typeof property[key] === "boolean" &&
        typeof property[key === "exclusiveMinimum" ? "minimum" : "maximum"] !==
          "number"
      ) {
        issues.warnings.push({
          path: `${path}.${key}`,
          message: `${key}: ${property[key]} has no ${
            key === "exclusiveMinimum" ? "minimum" : "maximum"
          } to apply to`,
        });
      }
      const applies = scalarType === "string"
        ? type === "string"
        : type === "number" || type === "integer";
      if (type === undefined) {
        issues.warnings.push({
          path: `${path}.${key}`,
          message: `${key} is checked only on ${scalarType} values; declare ` +
            `type: ${scalarType} so other types do not skip it`,
        });
      } else if (!applies) {
        issues.warnings.push({
          path: `${path}.${key}`,
          message: `${key} applies only to ${scalarType} values, so it never ` +
            `applies beside type: ${type}`,
        });
      }
      continue;
    }
    const containerType = CONTAINER_KEYWORDS.get(key);
    if (containerType !== undefined && type !== containerType) {
      issues.warnings.push({
        path: `${path}.${key}`,
        message: `${key} is only checked beside type: ${containerType}`,
      });
    }
  }

  // skip the default so a malformed keyword is not reported twice
  if (!malformed && property.default !== undefined) {
    const errors = new InputValidationService().validateValue(
      "default",
      authoredTextForCheck(property.default, holdsExpression),
      property,
    );
    if (errors.length > 0) {
      issues.errors.push({
        path: `${path}.default`,
        message: `the default does not satisfy its own schema: ${
          errors.map((error) => error.message).join("; ")
        }`,
      });
    }
  }

  if (isPlainObject(property.properties)) {
    for (const [name, child] of Object.entries(property.properties)) {
      collectIssues(
        child,
        `${path}.properties.${name}`,
        issues,
        holdsExpression,
      );
    }
  }
  collectIssues(property.items, `${path}.items`, issues, holdsExpression);
  collectIssues(
    property.additionalProperties,
    `${path}.additionalProperties`,
    issues,
    holdsExpression,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

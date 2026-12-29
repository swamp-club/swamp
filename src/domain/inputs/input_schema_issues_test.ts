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

import { assertEquals } from "@std/assert";
import { inputSchemaIssues } from "./input_schema_issues.ts";
import type { InputsSchema } from "../definitions/definition.ts";
import { containsExpression } from "../expressions/expression_parser.ts";

const issuesOf = (schema: InputsSchema) =>
  inputSchemaIssues(schema, containsExpression);

function paths(issues: { path: string }[]): string[] {
  return issues.map((issue) => issue.path);
}

Deno.test("inputSchemaIssues: a schema using only enforced keywords and annotations has no issues", () => {
  const schema: InputsSchema = {
    type: "object",
    properties: {
      sha: {
        type: "string",
        pattern: "^[0-9a-f]{40}$",
        minLength: 40,
        description: "commit",
        title: "SHA",
        examples: ["abc"],
        $comment: "x",
        deprecated: false,
        "x-vendor": true,
      },
      count: { type: "integer", minimum: 1, exclusiveMaximum: 10, default: 2 },
      tags: { type: "array", items: { type: "string" }, minItems: 1 },
    },
    required: ["sha"],
  };
  assertEquals(issuesOf(schema), { errors: [], warnings: [] });
});

Deno.test("inputSchemaIssues: a pattern that does not compile or is not a string is an error", () => {
  const { errors } = issuesOf({
    properties: {
      a: { type: "string", pattern: "([a-z]" },
      b: { type: "string", pattern: 5 },
    },
  });
  assertEquals(errors, [
    {
      path: "inputs.a.pattern",
      message:
        "pattern is not a valid regular expression, with or without the u flag",
    },
    { path: "inputs.b.pattern", message: "pattern must be a string" },
  ]);
});

Deno.test("inputSchemaIssues: a malformed length or numeric bound is an error", () => {
  const { errors } = issuesOf({
    properties: {
      a: { type: "string", minLength: -1, maxLength: 1.5 },
      b: { type: "number", minimum: "0", exclusiveMinimum: "1" },
    },
  });
  assertEquals(paths(errors), [
    "inputs.a.minLength",
    "inputs.a.maxLength",
    "inputs.b.minimum",
    "inputs.b.exclusiveMinimum",
  ]);
});

Deno.test("inputSchemaIssues: accepts the draft-4 boolean exclusive bounds, and warns when there is no bound to apply them to", () => {
  const { errors, warnings } = issuesOf({
    properties: {
      a: { type: "number", minimum: 0, exclusiveMinimum: true },
      b: { type: "number", exclusiveMaximum: true },
    },
  });
  assertEquals(errors, []);
  assertEquals(warnings, [{
    path: "inputs.b.exclusiveMaximum",
    message: "exclusiveMaximum: true has no maximum to apply to",
  }]);
});

Deno.test("inputSchemaIssues: a default its own property refuses is an error", () => {
  const { errors } = issuesOf({
    properties: {
      branch: { type: "string", pattern: "^[a-z]+$", default: "Main" },
      fine: { type: "string", pattern: "^[a-z]+$", default: "main" },
    },
  });
  assertEquals(errors, [{
    path: "inputs.branch.default",
    message:
      "the default does not satisfy its own schema: default must match the pattern ^[a-z]+$",
  }]);
});

Deno.test("inputSchemaIssues: a malformed keyword is reported once, not again through the default", () => {
  const { errors } = issuesOf({
    properties: { a: { type: "string", pattern: "(", default: "x" } },
  });
  assertEquals(paths(errors), ["inputs.a.pattern"]);
});

Deno.test("inputSchemaIssues: an unenforced validation keyword is a warning", () => {
  const { errors, warnings } = issuesOf({
    properties: {
      email: { type: "string", format: "email" },
      choice: { oneOf: [{ type: "string" }, { type: "number" }] },
    },
  });
  assertEquals(errors, []);
  assertEquals(warnings, [
    {
      path: "inputs.email.format",
      message: "format is not enforced: a value that breaks it is accepted",
    },
    {
      path: "inputs.choice.oneOf",
      message: "oneOf is not enforced: a value that breaks it is accepted",
    },
  ]);
});

Deno.test("inputSchemaIssues: string and numeric keywords on an untyped property warn", () => {
  const { warnings } = issuesOf({
    properties: { branch: { pattern: "^[a-z]+$" }, n: { maximum: 3 } },
  });
  assertEquals(warnings, [
    {
      path: "inputs.branch.pattern",
      message:
        "pattern is checked only on string values; declare type: string so other types do not skip it",
    },
    {
      path: "inputs.n.maximum",
      message:
        "maximum is checked only on number values; declare type: number so other types do not skip it",
    },
  ]);
});

Deno.test("inputSchemaIssues: a keyword beside a type it never applies to warns", () => {
  const { warnings } = issuesOf({
    properties: {
      n: { type: "number", pattern: "^1" },
      s: { type: "string", items: { type: "string" } },
    },
  });
  assertEquals(warnings, [
    {
      path: "inputs.n.pattern",
      message:
        "pattern applies only to string values, so it never applies beside type: number",
    },
    {
      path: "inputs.s.items",
      message: "items is only checked beside type: array",
    },
  ]);
});

Deno.test("inputSchemaIssues: walks nested properties, items and additionalProperties", () => {
  const { errors, warnings } = issuesOf({
    properties: {
      target: {
        type: "object",
        properties: { region: { type: "string", pattern: "(" } },
        additionalProperties: { type: "string", format: "uri" },
      },
      ports: { type: "array", items: { type: "integer", multipleOf: 2 } },
    },
    additionalProperties: { type: "string", format: "date" },
  });
  assertEquals(paths(errors), ["inputs.target.properties.region.pattern"]);
  assertEquals(paths(warnings), [
    "inputs.target.additionalProperties.format",
    "inputs.ports.items.multipleOf",
    "inputs.additionalProperties.format",
  ]);
});

Deno.test("inputSchemaIssues: reads the flat form, a bare map of properties", () => {
  const { errors } = issuesOf({
    sha: { type: "string", pattern: "(" },
  } as InputsSchema);
  assertEquals(paths(errors), ["inputs.sha.pattern"]);
});

Deno.test("inputSchemaIssues: a default written as an expression is not checked as its text", () => {
  assertEquals(
    issuesOf({
      properties: {
        branch: {
          type: "string",
          pattern: "^[a-z]+$",
          maxLength: 8,
          default: "${{ env.BRANCH }}",
        },
      },
    }).errors,
    [],
  );
});

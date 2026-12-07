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
import { coerceInputTypes } from "./input_coercion.ts";
import { InputValidationService } from "./input_validation_service.ts";
import type { InputsSchema } from "../definitions/definition.ts";

Deno.test("coerceInputTypes: coerces string to number", () => {
  const schema: InputsSchema = {
    properties: {
      replicas: { type: "number" },
    },
  };
  const result = coerceInputTypes({ replicas: "3.5" }, schema);
  assertEquals(result, { replicas: 3.5 });
});

Deno.test("coerceInputTypes: coerces string to integer", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "integer" },
    },
  };
  const result = coerceInputTypes({ count: "7" }, schema);
  assertEquals(result, { count: 7 });
});

Deno.test("coerceInputTypes: keeps a fractional integer input fractional", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "integer" },
    },
  };
  const result = coerceInputTypes({ count: "1.9" }, schema);
  assertEquals(result, { count: 1.9 });
});

Deno.test("coerceInputTypes: a fractional integer input fails validation", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "integer" },
    },
  };
  const coerced = coerceInputTypes({ count: "1.9" }, schema);
  const result = new InputValidationService().validate(coerced, schema);
  assertEquals(result.valid, false);
  assertEquals(result.errors[0].message, "count must be an integer");
});

Deno.test("coerceInputTypes: coerces string to boolean", () => {
  const schema: InputsSchema = {
    properties: {
      enabled: { type: "boolean" },
      verbose: { type: "boolean" },
    },
  };
  const result = coerceInputTypes(
    { enabled: "true", verbose: "false" },
    schema,
  );
  assertEquals(result, { enabled: true, verbose: false });
});

Deno.test("coerceInputTypes: non-boolean string stays as string", () => {
  const schema: InputsSchema = {
    properties: {
      flag: { type: "boolean" },
    },
  };
  const result = coerceInputTypes({ flag: "yes" }, schema);
  assertEquals(result, { flag: "yes" });
});

Deno.test("coerceInputTypes: NaN stays as string", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "number" },
    },
  };
  const result = coerceInputTypes({ count: "not-a-number" }, schema);
  assertEquals(result, { count: "not-a-number" });
});

Deno.test("coerceInputTypes: no schema returns inputs unchanged", () => {
  const result = coerceInputTypes({ replicas: "3" });
  assertEquals(result, { replicas: "3" });
});

Deno.test("coerceInputTypes: non-string values are untouched", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "number" },
    },
  };
  const result = coerceInputTypes({ count: 42 }, schema);
  assertEquals(result, { count: 42 });
});

Deno.test("coerceInputTypes: flat schema without properties wrapper", () => {
  const schema: InputsSchema = {
    memory: { type: "number" },
    enabled: { type: "boolean" },
    name: { type: "string" },
  };
  const result = coerceInputTypes(
    { memory: "2048", enabled: "true", name: "test" },
    schema,
  );
  assertEquals(result, { memory: 2048, enabled: true, name: "test" });
});

Deno.test("coerceInputTypes: keys not in schema stay as strings", () => {
  const schema: InputsSchema = {
    properties: {
      known: { type: "number" },
    },
  };
  const result = coerceInputTypes({ known: "5", unknown: "hello" }, schema);
  assertEquals(result, { known: 5, unknown: "hello" });
});

Deno.test("coerceInputTypes: coerces JSON array string to array", () => {
  const schema: InputsSchema = {
    properties: {
      keywords: { type: "array", items: { type: "string" } },
    },
  };
  const result = coerceInputTypes(
    { keywords: '["typescript","retry"]' },
    schema,
  );
  assertEquals(result, { keywords: ["typescript", "retry"] });
});

Deno.test("coerceInputTypes: coerces JSON object string to object", () => {
  const schema: InputsSchema = {
    properties: {
      config: { type: "object" },
    },
  };
  const result = coerceInputTypes(
    { config: '{"port":8080,"host":"localhost"}' },
    schema,
  );
  assertEquals(result, { config: { port: 8080, host: "localhost" } });
});

Deno.test("coerceInputTypes: invalid JSON for array stays as string", () => {
  const schema: InputsSchema = {
    properties: {
      keywords: { type: "array", items: { type: "string" } },
    },
  };
  const result = coerceInputTypes({ keywords: "not-json" }, schema);
  assertEquals(result, { keywords: "not-json" });
});

Deno.test("coerceInputTypes: invalid JSON for object stays as string", () => {
  const schema: InputsSchema = {
    properties: {
      config: { type: "object" },
    },
  };
  const result = coerceInputTypes({ config: "{bad json}" }, schema);
  assertEquals(result, { config: "{bad json}" });
});

Deno.test("coerceInputTypes: JSON null does not coerce to object", () => {
  const schema: InputsSchema = {
    properties: {
      data: { type: "object" },
    },
  };
  const result = coerceInputTypes({ data: "null" }, schema);
  assertEquals(result, { data: "null" });
});

Deno.test("coerceInputTypes: JSON number does not coerce to array", () => {
  const schema: InputsSchema = {
    properties: {
      items: { type: "array" },
    },
  };
  const result = coerceInputTypes({ items: "42" }, schema);
  assertEquals(result, { items: "42" });
});

Deno.test("coerceInputTypes: JSON object does not coerce to array", () => {
  const schema: InputsSchema = {
    properties: {
      items: { type: "array" },
    },
  };
  const result = coerceInputTypes({ items: '{"a":1}' }, schema);
  assertEquals(result, { items: '{"a":1}' });
});

Deno.test("coerceInputTypes: JSON array does not coerce to object", () => {
  const schema: InputsSchema = {
    properties: {
      config: { type: "object" },
    },
  };
  const result = coerceInputTypes({ config: '["a","b"]' }, schema);
  assertEquals(result, { config: '["a","b"]' });
});

Deno.test("coerceInputTypes: already-parsed array is untouched", () => {
  const schema: InputsSchema = {
    properties: {
      keywords: { type: "array", items: { type: "string" } },
    },
  };
  const result = coerceInputTypes({ keywords: ["a", "b"] }, schema);
  assertEquals(result, { keywords: ["a", "b"] });
});

Deno.test("coerceInputTypes: exact converts only a string that is its number's own text", () => {
  const schema: InputsSchema = {
    properties: { n: { type: "number" }, i: { type: "integer" } },
  };
  for (const text of ["3", "-2", "0.5", "1e+21"]) {
    assertEquals(
      coerceInputTypes({ n: text }, schema, { exact: true }).n,
      Number(text),
      text,
    );
  }
  for (const text of ["3.0", "1e0", " 4", "0x5", "007", "", "abc"]) {
    assertEquals(
      coerceInputTypes({ n: text }, schema, { exact: true }).n,
      text,
      text,
    );
  }
});

Deno.test("coerceInputTypes: exact never truncates a fractional value for an integer", () => {
  const schema: InputsSchema = { properties: { i: { type: "integer" } } };
  assertEquals(coerceInputTypes({ i: "3.9" }, schema, { exact: true }).i, 3.9);
});

Deno.test("coerceInputTypes: exact leaves NaN and Infinity as strings", () => {
  const schema: InputsSchema = { properties: { n: { type: "number" } } };
  for (const text of ["NaN", "Infinity", "-Infinity"]) {
    assertEquals(
      coerceInputTypes({ n: text }, schema, { exact: true }).n,
      text,
      text,
    );
  }
});

Deno.test("coerceInputTypes: exact checks a number or boolean against a string input as its text", () => {
  const schema: InputsSchema = {
    properties: { s: { type: "string" }, n: { type: "number" } },
  };
  assertEquals(
    coerceInputTypes({ s: 3, n: 4 }, schema, { exact: true }),
    { s: "3", n: 4 },
  );
  assertEquals(
    coerceInputTypes({ s: true }, schema, { exact: true }).s,
    "true",
  );
  assertEquals(coerceInputTypes({ s: 3 }, schema).s, 3);
});

Deno.test("coerceInputTypes: exact leaves a JSON string for an array or object input unparsed", () => {
  const schema: InputsSchema = {
    properties: { list: { type: "array" }, map: { type: "object" } },
  };
  assertEquals(
    coerceInputTypes({ list: '["a"]', map: '{"a":1}' }, schema, {
      exact: true,
    }),
    { list: '["a"]', map: '{"a":1}' },
  );
  assertEquals(coerceInputTypes({ list: '["a"]' }, schema).list, ["a"]);
});

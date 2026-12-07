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

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  InputValidationService,
  MIXED_INPUT,
  UNRESOLVED_INPUT,
} from "./input_validation_service.ts";
import type { InputsSchema } from "../definitions/definition.ts";
import { setProcessArgumentParsePolicy } from "../untrusted_parse.ts";

const validationService = new InputValidationService();

Deno.test("InputValidationService.validate passes for valid string input", () => {
  const schema: InputsSchema = {
    properties: {
      name: { type: "string" },
    },
  };
  const result = validationService.validate({ name: "test" }, schema);
  assertEquals(result.valid, true);
  assertEquals(result.errors.length, 0);
});

Deno.test("InputValidationService.validate fails for wrong type", () => {
  const schema: InputsSchema = {
    properties: {
      name: { type: "string" },
    },
  };
  const result = validationService.validate({ name: 123 }, schema);
  assertEquals(result.valid, false);
  assertEquals(result.errors.length, 1);
  assertEquals(result.errors[0].path, "name");
  assertEquals(result.errors[0].message, "name must be a string");
});

Deno.test("InputValidationService.validate validates number type", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "number" },
    },
  };

  const validResult = validationService.validate({ count: 42.5 }, schema);
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate({ count: "42" }, schema);
  assertEquals(invalidResult.valid, false);
});

Deno.test("InputValidationService.validate validates integer type", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "integer" },
    },
  };

  const validResult = validationService.validate({ count: 42 }, schema);
  assertEquals(validResult.valid, true);

  const floatResult = validationService.validate({ count: 42.5 }, schema);
  assertEquals(floatResult.valid, false);
  assertEquals(floatResult.errors[0].message, "count must be an integer");
});

Deno.test("InputValidationService.validate validates boolean type", () => {
  const schema: InputsSchema = {
    properties: {
      enabled: { type: "boolean" },
    },
  };

  const validResult = validationService.validate({ enabled: true }, schema);
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate({ enabled: "true" }, schema);
  assertEquals(invalidResult.valid, false);
});

Deno.test("InputValidationService.validate fails for missing required field", () => {
  const schema: InputsSchema = {
    properties: {
      environment: { type: "string" },
    },
    required: ["environment"],
  };

  const result = validationService.validate({}, schema);
  assertEquals(result.valid, false);
  assertEquals(result.errors.length, 1);
  assertEquals(result.errors[0].message, "environment is required");
});

Deno.test("InputValidationService.validate passes when required field present", () => {
  const schema: InputsSchema = {
    properties: {
      environment: { type: "string" },
    },
    required: ["environment"],
  };

  const result = validationService.validate({ environment: "dev" }, schema);
  assertEquals(result.valid, true);
});

Deno.test("InputValidationService.validate passes for valid enum value", () => {
  const schema: InputsSchema = {
    properties: {
      environment: {
        type: "string",
        enum: ["dev", "staging", "production"],
      },
    },
  };

  const result = validationService.validate({ environment: "dev" }, schema);
  assertEquals(result.valid, true);
});

Deno.test("InputValidationService.validate fails for invalid enum value", () => {
  const schema: InputsSchema = {
    properties: {
      environment: {
        type: "string",
        enum: ["dev", "staging", "production"],
      },
    },
  };

  const result = validationService.validate({ environment: "invalid" }, schema);
  assertEquals(result.valid, false);
  assertEquals(result.errors.length, 1);
  assertEquals(
    result.errors[0].message,
    'environment must be one of: "dev", "staging", "production"',
  );
});

Deno.test("InputValidationService.validate validates array type", () => {
  const schema: InputsSchema = {
    properties: {
      items: { type: "array" },
    },
  };

  const validResult = validationService.validate({ items: [1, 2, 3] }, schema);
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate(
    { items: "not-array" },
    schema,
  );
  assertEquals(invalidResult.valid, false);
});

Deno.test("InputValidationService.validate validates array items", () => {
  const schema: InputsSchema = {
    properties: {
      names: {
        type: "array",
        items: { type: "string" },
      },
    },
  };

  const validResult = validationService.validate(
    { names: ["alice", "bob"] },
    schema,
  );
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate(
    { names: ["alice", 123] },
    schema,
  );
  assertEquals(invalidResult.valid, false);
  assertEquals(invalidResult.errors[0].path, "names[1]");
});

Deno.test("InputValidationService.validate validates minItems", () => {
  const schema: InputsSchema = {
    properties: {
      items: {
        type: "array",
        minItems: 2,
      },
    },
  };

  const validResult = validationService.validate({ items: [1, 2] }, schema);
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate({ items: [1] }, schema);
  assertEquals(invalidResult.valid, false);
  assertEquals(
    invalidResult.errors[0].message,
    "items must have at least 2 items",
  );
});

Deno.test("InputValidationService.validate validates maxItems", () => {
  const schema: InputsSchema = {
    properties: {
      items: {
        type: "array",
        maxItems: 3,
      },
    },
  };

  const validResult = validationService.validate({ items: [1, 2, 3] }, schema);
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate(
    { items: [1, 2, 3, 4] },
    schema,
  );
  assertEquals(invalidResult.valid, false);
});

Deno.test("InputValidationService.validate validates uniqueItems", () => {
  const schema: InputsSchema = {
    properties: {
      items: {
        type: "array",
        uniqueItems: true,
      },
    },
  };

  const validResult = validationService.validate({ items: [1, 2, 3] }, schema);
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate(
    { items: [1, 2, 2] },
    schema,
  );
  assertEquals(invalidResult.valid, false);
  assertEquals(invalidResult.errors[0].message, "items must have unique items");
});

Deno.test("InputValidationService.validate validates object type", () => {
  const schema: InputsSchema = {
    properties: {
      config: { type: "object" },
    },
  };

  const validResult = validationService.validate(
    { config: { key: "value" } },
    schema,
  );
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate(
    { config: "string" },
    schema,
  );
  assertEquals(invalidResult.valid, false);
});

Deno.test("InputValidationService.validate validates nested object properties", () => {
  const schema: InputsSchema = {
    properties: {
      config: {
        type: "object",
        properties: {
          host: { type: "string" },
          port: { type: "integer" },
        },
        required: ["host"],
      },
    },
  };

  const validResult = validationService.validate(
    { config: { host: "localhost", port: 8080 } },
    schema,
  );
  assertEquals(validResult.valid, true);

  const missingRequired = validationService.validate(
    { config: { port: 8080 } },
    schema,
  );
  assertEquals(missingRequired.valid, false);
  assertEquals(missingRequired.errors[0].message, "config.host is required");
});

Deno.test("InputValidationService.validate validates additionalProperties false", () => {
  const schema: InputsSchema = {
    properties: {
      name: { type: "string" },
    },
    additionalProperties: false,
  };

  const validResult = validationService.validate({ name: "test" }, schema);
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate(
    { name: "test", extra: "not-allowed" },
    schema,
  );
  assertEquals(invalidResult.valid, false);
  assertEquals(
    invalidResult.errors[0].message,
    "extra is not a valid input property",
  );
});

Deno.test("InputValidationService.applyDefaults applies default values", () => {
  const schema: InputsSchema = {
    properties: {
      environment: { type: "string", default: "dev" },
      count: { type: "integer", default: 1 },
    },
  };

  const result = validationService.applyDefaults({}, schema);
  assertEquals(result.environment, "dev");
  assertEquals(result.count, 1);
});

Deno.test("InputValidationService.applyDefaults preserves provided values", () => {
  const schema: InputsSchema = {
    properties: {
      environment: { type: "string", default: "dev" },
    },
  };

  const result = validationService.applyDefaults(
    { environment: "production" },
    schema,
  );
  assertEquals(result.environment, "production");
});

Deno.test("InputValidationService.getMissingRequiredInputs returns missing fields", () => {
  const schema: InputsSchema = {
    properties: {
      name: { type: "string" },
      environment: { type: "string" },
    },
    required: ["name", "environment"],
  };

  const missing = validationService.getMissingRequiredInputs({}, schema);
  assertEquals(missing.sort(), ["environment", "name"]);
});

Deno.test("InputValidationService.getMissingRequiredInputs excludes fields with defaults", () => {
  const schema: InputsSchema = {
    properties: {
      name: { type: "string" },
      environment: { type: "string", default: "dev" },
    },
    required: ["name", "environment"],
  };

  const missing = validationService.getMissingRequiredInputs({}, schema);
  assertEquals(missing, ["name"]);
});

Deno.test("InputValidationService.getMissingRequiredInputs returns empty when all provided", () => {
  const schema: InputsSchema = {
    properties: {
      name: { type: "string" },
    },
    required: ["name"],
  };

  const missing = validationService.getMissingRequiredInputs(
    { name: "test" },
    schema,
  );
  assertEquals(missing.length, 0);
});

Deno.test("InputValidationService.validate reports multiple errors", () => {
  const schema: InputsSchema = {
    properties: {
      name: { type: "string" },
      count: { type: "integer" },
      environment: {
        type: "string",
        enum: ["dev", "staging", "production"],
      },
    },
    required: ["name", "count", "environment"],
  };

  const result = validationService.validate(
    { name: 123, count: "not-a-number", environment: "invalid" },
    schema,
  );
  assertEquals(result.valid, false);
  assertEquals(result.errors.length, 3);
});

Deno.test("InputValidationService.validate handles complex nested structures", () => {
  const schema: InputsSchema = {
    properties: {
      deployment: {
        type: "object",
        properties: {
          environments: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                replicas: { type: "integer" },
              },
              required: ["name"],
            },
            minItems: 1,
          },
        },
        required: ["environments"],
      },
    },
  };

  const validResult = validationService.validate(
    {
      deployment: {
        environments: [
          { name: "dev", replicas: 1 },
          { name: "staging", replicas: 2 },
        ],
      },
    },
    schema,
  );
  assertEquals(validResult.valid, true);

  const invalidResult = validationService.validate(
    {
      deployment: {
        environments: [{ replicas: 1 }],
      },
    },
    schema,
  );
  assertEquals(invalidResult.valid, false);
});

Deno.test("InputValidationService.validateProvided skips the required check", () => {
  const schema: InputsSchema = {
    properties: {
      environment: { type: "string" },
      replicas: { type: "integer" },
    },
    required: ["environment", "replicas"],
  };

  const result = validationService.validateProvided({ replicas: 3 }, schema);
  assertEquals(result, { valid: true, errors: [] });
  assertEquals(validationService.validate({ replicas: 3 }, schema).errors, [
    { path: "environment", message: "environment is required" },
  ]);
});

Deno.test("InputValidationService.validateProvided reports a wrong type", () => {
  const schema: InputsSchema = {
    properties: { envs: { type: "array", items: { type: "string" } } },
    required: ["envs"],
  };

  const result = validationService.validateProvided({ envs: "a" }, schema);
  assertEquals(result.valid, false);
  assertEquals(result.errors, [{
    path: "envs",
    message: "envs must be a array",
  }]);
});

Deno.test("InputValidationService.validateProvided checks enum values and array items", () => {
  const schema: InputsSchema = {
    properties: {
      environment: { type: "string", enum: ["dev", "prod"] },
      ports: { type: "array", items: { type: "integer" } },
    },
  };

  const result = validationService.validateProvided(
    { environment: "qa", ports: [80, "443"] },
    schema,
  );
  assertEquals(result.errors, [
    {
      path: "environment",
      message: 'environment must be one of: "dev", "prod"',
    },
    { path: "ports[1]", message: "ports[1] must be an integer" },
  ]);
});

Deno.test("InputValidationService.validateProvided refuses an undeclared key only under additionalProperties false", () => {
  const properties: InputsSchema["properties"] = {
    environment: { type: "string" },
  };

  assertEquals(
    validationService.validateProvided({ authKey: "tskey-abc123" }, {
      properties,
    }).valid,
    true,
  );
  assertEquals(
    validationService.validateProvided({ authKey: "tskey-abc123" }, {
      properties,
      additionalProperties: false,
    }).errors,
    [{ path: "authKey", message: "authKey is not a valid input property" }],
  );
});

Deno.test("InputValidationService.validateProvided does not treat Object.prototype names as declared inputs", () => {
  const schema: InputsSchema = {
    properties: { environment: { type: "string" } },
    additionalProperties: false,
  };
  // JSON.parse makes __proto__ an own key, as a parsed --input or WebSocket
  // payload would.
  const inputs = JSON.parse('{"constructor": "x", "__proto__": "y"}');

  const result = validationService.validateProvided(inputs, schema);
  assertEquals(result.errors, [
    {
      path: "constructor",
      message: "constructor is not a valid input property",
    },
    { path: "__proto__", message: "__proto__ is not a valid input property" },
  ]);
  assertEquals(
    validationService.validate(inputs, schema).errors,
    result.errors,
  );
});

Deno.test("InputValidationService.validateProvided supports the flat schema form", () => {
  const schema = {
    replicas: { type: "integer" },
  } as unknown as InputsSchema;

  assertEquals(
    validationService.validateProvided({ replicas: 2 }, schema).valid,
    true,
  );
  assertEquals(
    validationService.validateProvided({ replicas: "2" }, schema).errors,
    [{ path: "replicas", message: "replicas must be an integer" }],
  );
});

Deno.test("InputValidationService.validate does not treat Object.prototype names as present or declared in a nested object", () => {
  const schema: InputsSchema = {
    properties: {
      detail: {
        type: "object",
        additionalProperties: false,
        required: ["valueOf"],
        properties: { valueOf: { type: "integer" as const } },
      },
    },
  };

  // An empty object inherits valueOf, which does not make it supplied.
  assertEquals(
    validationService.validate({ detail: {} }, schema).errors,
    [{ path: "detail.valueOf", message: "detail.valueOf is required" }],
  );
  assertEquals(
    validationService.validate(
      { detail: { valueOf: 1, toString: "x" } },
      schema,
    ).errors,
    [{
      path: "detail.toString",
      message: "detail.toString is not a valid property",
    }],
  );
});

function withUntrustedPolicy(fn: () => void): void {
  const restore = setProcessArgumentParsePolicy("untrusted");
  try {
    fn();
  } finally {
    restore();
  }
}

const arrayOfStrings: InputsSchema = {
  properties: { names: { type: "array", items: { type: "string" } } },
};

Deno.test("InputValidationService.validate reports every failing item under the trusted policy", () => {
  const result = validationService.validate(
    { names: Array(1000).fill(0) },
    arrayOfStrings,
  );
  assertEquals(result.errors.length, 1000);
});

Deno.test("InputValidationService.validate stops at the first failing item under the untrusted policy", () => {
  withUntrustedPolicy(() => {
    const result = validationService.validate(
      { names: Array(100_000).fill(0) },
      arrayOfStrings,
    );
    assertEquals(result.valid, false);
    assertEquals(result.errors, [
      { path: "names[0]", message: "names[0] must be a string" },
    ]);
  });
});

Deno.test("InputValidationService.validate stops at the first failing entry of an object under the untrusted policy", () => {
  const schema: InputsSchema = {
    properties: {
      tags: { type: "object", additionalProperties: { type: "string" } },
    },
  };
  const tags = Object.fromEntries(
    Array.from({ length: 100_000 }, (_, i) => [`k${i}`, 0]),
  );
  withUntrustedPolicy(() => {
    assertEquals(validationService.validate({ tags }, schema).errors.length, 1);
  });
});

Deno.test("InputValidationService.validate stops at the first undeclared input under the untrusted policy", () => {
  const schema: InputsSchema = {
    properties: { name: { type: "string" } },
    additionalProperties: false,
  };
  const inputs = Object.fromEntries(
    Array.from({ length: 100_000 }, (_, i) => [`k${i}`, "x"]),
  );
  withUntrustedPolicy(() => {
    assertEquals(validationService.validate(inputs, schema).errors.length, 1);
  });
});

Deno.test("InputValidationService.validate passes valid input under the untrusted policy", () => {
  withUntrustedPolicy(() => {
    assertEquals(
      validationService.validate({ names: ["a", "b"] }, arrayOfStrings).valid,
      true,
    );
  });
});

const objectArgs: InputsSchema = {
  properties: {
    operation: { type: "string" },
    args: { type: "object", default: {} },
  },
};

Deno.test("InputValidationService.validate refuses a :json key whose base name is a declared input, with the hint", () => {
  const value = '{"password":"hunter2"}';
  for (
    const schema of [objectArgs, { ...objectArgs, additionalProperties: false }]
  ) {
    const result = validationService.validate(
      { operation: "x", "args:json": value },
      schema,
    );
    assertEquals(result.valid, false);
    assertEquals(result.errors.length, 1);
    assertEquals(result.errors[0].path, "args:json");
    assertStringIncludes(result.errors[0].message, "args:json is not an input");
    assertStringIncludes(
      result.errors[0].message,
      "give args its value directly",
    );
    assertEquals(result.errors[0].message.includes("hunter2"), false);
  }
});

Deno.test("InputValidationService.validate refuses a :json key against a schema written without the properties wrapper", () => {
  const schema = {
    args: { type: "object" },
  } as unknown as InputsSchema;
  const result = validationService.validate({ "args:json": "{}" }, schema);
  assertEquals(result.valid, false);
  assertStringIncludes(
    result.errors[0].message,
    "give args its value directly",
  );
});

Deno.test("InputValidationService.validate ignores a :json key whose base name is not declared, unless the schema is strict", () => {
  assertEquals(
    validationService.validate({ "other:json": "{}" }, objectArgs).valid,
    true,
  );
  const strict = validationService.validate(
    { "other:json": "{}" },
    { ...objectArgs, additionalProperties: false },
  );
  assertEquals(strict.errors.map((e) => e.message), [
    "other:json is not a valid input property",
  ]);
});

Deno.test("InputValidationService.validate accepts an input literally declared with a :json name", () => {
  const schema: InputsSchema = {
    properties: {
      args: { type: "object" },
      "args:json": { type: "string" },
    },
    additionalProperties: false,
  };
  assertEquals(
    validationService.validate({ "args:json": "{}" }, schema).valid,
    true,
  );
});

Deno.test("InputValidationService.undeclaredInputs judges keys only, never values", () => {
  const strict: InputsSchema = { ...objectArgs, additionalProperties: false };
  assertEquals(
    validationService.undeclaredInputs(
      { operation: 42, args: "${{ vault.get('v', 'k') }}" },
      strict,
    ),
    [],
  );
  assertEquals(
    validationService.undeclaredInputs({ "args:json": "{}", extra: 1 }, strict)
      .map((e) => e.path),
    ["args:json", "extra"],
  );
  assertEquals(
    validationService.undeclaredInputs({ extra: 1 }, objectArgs),
    [],
  );
});

Deno.test("InputValidationService.undeclaredInputs stops at the first undeclared input under the untrusted policy", () => {
  const inputs = Object.fromEntries(
    Array.from({ length: 1_000 }, (_, i) => [`k${i}:json`, "x"]),
  );
  const schema: InputsSchema = {
    properties: Object.fromEntries(
      Array.from({ length: 1_000 }, (_, i) => [`k${i}`, { type: "object" }]),
    ),
  };
  withUntrustedPolicy(() => {
    assertEquals(
      validationService.undeclaredInputs(inputs, schema).length,
      1,
    );
  });
});

Deno.test("InputValidationService.declaresInput matches own declared inputs only", () => {
  assertEquals(validationService.declaresInput("args", objectArgs), true);
  assertEquals(validationService.declaresInput("args:json", objectArgs), false);
  assertEquals(
    validationService.declaresInput("constructor", objectArgs),
    false,
  );
});

const stringRules: InputsSchema = {
  properties: {
    sha: { type: "string", pattern: "^[0-9a-f]{40}$" },
    branch: { type: "string", pattern: "\\.\\." },
    label: { type: "string", minLength: 2, maxLength: 3 },
  },
};

Deno.test("InputValidationService.validate refuses a string that does not match its pattern", () => {
  const result = validationService.validate({ sha: "deadbeef" }, stringRules);
  assertEquals(result.errors, [
    { path: "sha", message: "sha must match the pattern ^[0-9a-f]{40}$" },
  ]);
  assertEquals(
    validationService.validate({ sha: "a".repeat(40) }, stringRules).valid,
    true,
  );
});

Deno.test("InputValidationService.validate matches a pattern anywhere in the value, as JSON Schema does", () => {
  assertEquals(
    validationService.validate({ branch: "x..y" }, stringRules).valid,
    true,
  );
  assertEquals(
    validationService.validate({ branch: "x.y" }, stringRules).valid,
    false,
  );
});

Deno.test("InputValidationService.validate compiles a pattern with the unicode flag", () => {
  const schema: InputsSchema = {
    properties: { emoji: { type: "string", pattern: "^\\p{Emoji}$" } },
  };
  assertEquals(validationService.validate({ emoji: "🦆" }, schema).valid, true);
  assertEquals(validationService.validate({ emoji: "d" }, schema).valid, false);
});

Deno.test("InputValidationService.validate enforces a pattern that compiles only without the unicode flag", () => {
  const schema: InputsSchema = {
    properties: { phone: { type: "string", pattern: "^\\d{3}\\-\\d{4}$" } },
  };
  assertEquals(
    validationService.validate({ phone: "555-1234" }, schema).valid,
    true,
  );
  assertEquals(
    validationService.validate({ phone: "5551234" }, schema).errors,
    [
      {
        path: "phone",
        message: "phone must match the pattern ^\\d{3}\\-\\d{4}$",
      },
    ],
  );
});

Deno.test("InputValidationService.validate refuses every value when the pattern does not compile", () => {
  const schema: InputsSchema = {
    properties: { name: { type: "string", pattern: "([a-z]" } },
  };
  const result = validationService.validate({ name: "abc" }, schema);
  assertEquals(result.errors, [{
    path: "name",
    message:
      "name cannot be checked: its schema's pattern is not a valid regular expression, with or without the u flag",
  }]);
});

Deno.test("InputValidationService.validate counts minLength and maxLength in code points", () => {
  assertEquals(
    validationService.validate({ label: "a" }, stringRules).errors,
    [{ path: "label", message: "label must be at least 2 characters long" }],
  );
  assertEquals(
    validationService.validate({ label: "abcd" }, stringRules).errors,
    [{ path: "label", message: "label must be at most 3 characters long" }],
  );
  // three astral characters are six UTF-16 code units
  assertEquals(
    validationService.validate({ label: "🦆🦆🦆" }, stringRules).valid,
    true,
  );
});

Deno.test("InputValidationService.validate reports only the length when a value breaks both length and pattern", () => {
  const schema: InputsSchema = {
    properties: { id: { type: "string", maxLength: 4, pattern: "^[0-9]+$" } },
  };
  assertEquals(validationService.validate({ id: "abcdefgh" }, schema).errors, [
    { path: "id", message: "id must be at most 4 characters long" },
  ]);
});

Deno.test("InputValidationService.validate applies string keywords to strings only", () => {
  const schema: InputsSchema = {
    properties: { anything: { pattern: "^x$", minLength: 5 } },
  };
  assertEquals(validationService.validate({ anything: 7 }, schema).valid, true);
  assertEquals(
    validationService.validate({ anything: "y" }, schema).valid,
    false,
  );
});

Deno.test("InputValidationService.validate checks numeric bounds on numbers and integers", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "integer", minimum: 1, maximum: 10 },
      ratio: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
    },
  };
  assertEquals(validationService.validate({ count: 0 }, schema).errors, [
    { path: "count", message: "count must be at least 1" },
  ]);
  assertEquals(validationService.validate({ count: 11 }, schema).errors, [
    { path: "count", message: "count must be at most 10" },
  ]);
  assertEquals(validationService.validate({ ratio: 0 }, schema).errors, [
    { path: "ratio", message: "ratio must be greater than 0" },
  ]);
  assertEquals(validationService.validate({ ratio: 1 }, schema).errors, [
    { path: "ratio", message: "ratio must be less than 1" },
  ]);
  assertEquals(
    validationService.validate({ count: 1, ratio: 0.5 }, schema).valid,
    true,
  );
});

Deno.test("InputValidationService.validate refuses every value when a bound is not a number", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "number", minimum: "0" },
    },
  };
  assertEquals(validationService.validate({ count: 5 }, schema).errors, [{
    path: "count",
    message: "count cannot be checked: its schema's minimum must be a number",
  }]);
});

Deno.test("InputValidationService.validate reads the draft-4 boolean exclusiveMinimum and exclusiveMaximum", () => {
  const schema: InputsSchema = {
    properties: {
      ratio: {
        type: "number",
        minimum: 0,
        exclusiveMinimum: true,
        maximum: 1,
        exclusiveMaximum: false,
      },
    },
  };
  assertEquals(validationService.validate({ ratio: 0 }, schema).errors, [
    { path: "ratio", message: "ratio must be greater than 0" },
  ]);
  assertEquals(validationService.validate({ ratio: 1 }, schema).valid, true);
  assertEquals(validationService.validate({ ratio: 1.5 }, schema).errors, [
    { path: "ratio", message: "ratio must be at most 1" },
  ]);
});

Deno.test("InputValidationService.validate checks const on scalars and objects", () => {
  const schema: InputsSchema = {
    properties: {
      mode: { type: "string", const: "safe" },
      config: { type: "object", const: { a: [1, { b: true }] } },
    },
  };
  assertEquals(validationService.validate({ mode: "fast" }, schema).errors, [
    { path: "mode", message: 'mode must be "safe"' },
  ]);
  assertEquals(
    validationService.validate({ config: { a: [1, { b: true }] } }, schema)
      .valid,
    true,
  );
  assertEquals(
    validationService.validate({ config: { a: [1, { b: false }] } }, schema)
      .errors,
    [{
      path: "config",
      message: "config must be the const value in its input schema",
    }],
  );
});

Deno.test("InputValidationService.validate applies the new keywords in nested properties and array items", () => {
  const schema: InputsSchema = {
    properties: {
      target: {
        type: "object",
        properties: { region: { type: "string", pattern: "^[a-z]+-\\d$" } },
      },
      ports: { type: "array", items: { type: "integer", maximum: 65535 } },
    },
  };
  const result = validationService.validate(
    { target: { region: "us east" }, ports: [80, 70000] },
    schema,
  );
  assertEquals(result.errors.map((e) => e.path), [
    "target.region",
    "ports[1]",
  ]);
});

Deno.test("InputValidationService.validateProvided applies the new keywords", () => {
  const result = validationService.validateProvided(
    { sha: "xyz" },
    stringRules,
  );
  assertEquals(result.valid, false);
});

Deno.test("InputValidationService.validate never puts the refused value in a message", () => {
  const secret = "hunter2-very-secret";
  const schema: InputsSchema = {
    properties: {
      a: { type: "string", pattern: "^x$" },
      b: { type: "string", maxLength: 3 },
      c: { type: "string", const: "x" },
    },
  };
  const result = validationService.validate(
    { a: secret, b: secret, c: secret },
    schema,
  );
  assertEquals(result.errors.length, 3);
  for (const error of result.errors) {
    assertEquals(error.message.includes(secret), false);
  }
});

Deno.test("InputValidationService.validate stops at the first input that breaks a pattern under the untrusted policy", () => {
  withUntrustedPolicy(() => {
    const result = validationService.validate(
      { sha: "x", label: "toolong" },
      stringRules,
    );
    assertEquals(result.errors.map((e) => e.path), ["sha"]);
  });
});

Deno.test("InputValidationService.validate refuses NaN and Infinity for a number input, which no bound comparison would catch", () => {
  const schema: InputsSchema = {
    properties: {
      rate: { type: "number", minimum: 1, maximum: 5 },
      open: { type: "number" },
      loose: {},
    },
  };
  for (const value of [NaN, Infinity, -Infinity]) {
    assertEquals(validationService.validate({ rate: value }, schema).errors, [
      { path: "rate", message: "rate must be a finite number" },
    ]);
  }
  assertEquals(
    validationService.validate({ open: Infinity }, schema).errors,
    [{ path: "open", message: "open must be a finite number" }],
  );
  assertEquals(validationService.validate({ loose: NaN }, schema).valid, true);
});

Deno.test("InputValidationService.validate skips an unresolved value and refuses a mixed one wherever a constraint applies", () => {
  const schema: InputsSchema = {
    properties: {
      branch: { type: "string", pattern: "^[a-z]+$" },
      mode: { type: "string", enum: ["a"] },
      free: { type: "string" },
      count: { type: "integer", minimum: 1 },
    },
  };
  assertEquals(
    validationService.validate({
      branch: UNRESOLVED_INPUT,
      mode: UNRESOLVED_INPUT,
      count: UNRESOLVED_INPUT,
      free: MIXED_INPUT,
    }, schema).valid,
    true,
  );
  const mixed = validationService.validate(
    { branch: MIXED_INPUT, mode: MIXED_INPUT, count: MIXED_INPUT },
    schema,
  );
  assertEquals(mixed.errors.map((e) => e.path), [
    "branch",
    "mode",
    "count",
  ]);
});

Deno.test("InputValidationService.validate lets stand-ins pass an enclosing container's comparisons only when unresolved", () => {
  const schema: InputsSchema = {
    properties: {
      names: { type: "array", uniqueItems: true, items: { type: "string" } },
      fixed: { type: "object", const: { a: "x" } },
    },
  };
  assertEquals(
    validationService.validate({
      names: [UNRESOLVED_INPUT, UNRESOLVED_INPUT, "a"],
      fixed: { a: UNRESOLVED_INPUT },
    }, schema).valid,
    true,
  );
  assertEquals(
    validationService.validate({ names: ["a", UNRESOLVED_INPUT, "a"] }, schema)
      .errors.map((e) => e.message),
    ["names must have unique items"],
  );
  assertEquals(
    validationService.validate({ fixed: { a: MIXED_INPUT } }, schema).errors
      .map((e) => e.path),
    ["fixed"],
  );
  assertEquals(
    validationService.validate({ names: ["a", MIXED_INPUT] }, schema).errors
      .map((e) => e.message),
    [
      "names cannot be checked here: it joins supplied data with text that is resolved later",
    ],
  );
});

Deno.test("InputValidationService.validate refuses a mixed value for a non-string type or a numeric bound", () => {
  const schema: InputsSchema = {
    properties: {
      count: { type: "integer" },
      loose: { maximum: 5 },
      free: {},
    },
  };
  assertEquals(
    validationService.validate(
      { count: MIXED_INPUT, loose: MIXED_INPUT, free: MIXED_INPUT },
      schema,
    ).errors.map((e) => e.path),
    ["count", "loose"],
  );
});

const holds = (text: string) => text.includes("${{");

Deno.test("InputValidationService.defaultsForCheck stands in for a default's expression text, which applyDefaults delivers as written", () => {
  const schema: InputsSchema = {
    properties: {
      branch: { type: "string", pattern: "^[a-z]+$", default: "${{ 'main' }}" },
      tags: { type: "array", default: ["a", "x-${{ env.T }}"] },
      plain: { type: "string", default: "UPPER" },
    },
  };
  assertEquals(
    validationService.defaultsForCheck({ plain: "low" }, schema, holds),
    {
      plain: "low",
      branch: UNRESOLVED_INPUT,
      tags: ["a", UNRESOLVED_INPUT],
    },
  );
  assertEquals(
    validationService.validate(
      validationService.defaultsForCheck({}, schema, holds),
      {
        properties: {
          ...schema.properties,
          plain: { type: "string", pattern: "^[a-z]+$", default: "UPPER" },
        },
      },
    ).errors.map((e) => e.path),
    ["plain"],
  );
  assertEquals(
    validationService.applyDefaults({}, schema).branch,
    "${{ 'main' }}",
  );
});

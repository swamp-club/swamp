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

import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { Environment } from "cel-js";
import {
  CelDataNamespace,
  CelEvaluator,
  coerceBigInts,
  createExtensionCelEnvironment,
} from "./cel_evaluator.ts";
import {
  InvalidExpressionError,
  UnboundExpressionError,
} from "../../domain/expressions/errors.ts";
import { transformHyphenatedModelRefs } from "../../domain/expressions/expression_parser.ts";
import type { ExpressionContext } from "../../domain/expressions/model_resolver.ts";
import type { DataRecord } from "../../domain/data/data_record.ts";
import { attachStepOutputSources } from "../../domain/expressions/step_output_sources.ts";

Deno.test("CelEvaluator: only missing top-level input and env bindings are unbound errors", async () => {
  const evaluator = new CelEvaluator();
  const context = { inputs: { cfg: {} }, env: {}, other: {} };
  for (
    const [expression, unbound] of [
      ["inputs.x", true],
      ['inputs["x"]', true],
      ["env.X", true],
      ['env["X"]', true],
      ["inputs.cfg.nope", false],
      ["other.x", false],
      ["inputs.cfg + 1", false],
    ] as const
  ) {
    const sync = assertThrows(
      () => evaluator.evaluate(expression, context),
      InvalidExpressionError,
    );
    const async = await assertRejects(
      () => evaluator.evaluateAsync(expression, context),
      InvalidExpressionError,
    );
    for (const error of [sync, async]) {
      assertEquals(
        error instanceof UnboundExpressionError,
        unbound,
        expression,
      );
      if (unbound) {
        assertEquals(error.expression, expression);
        assertEquals(error.cause, undefined);
      }
    }
  }
});

Deno.test("createExtensionCelEnvironment: arithmetic overloads work for double/int mixes", () => {
  const env = createExtensionCelEnvironment();
  assertEquals(env.evaluate("a + 2", { a: 1.5 }), 3.5);
  assertEquals(env.evaluate("2 + a", { a: 1.5 }), 3.5);
  assertEquals(env.evaluate("a - 1", { a: 3.5 }), 2.5);
  assertEquals(env.evaluate("a * 2", { a: 1.5 }), 3);
  assertEquals(env.evaluate("a / 2", { a: 5.0 }), 2.5);
  assertEquals(env.evaluate("a % 2", { a: 5.0 }), 1);
});

Deno.test("createExtensionCelEnvironment: unlistedVariablesAreDyn allows ad-hoc context keys", () => {
  const env = createExtensionCelEnvironment();
  assertEquals(env.evaluate("foo + bar", { foo: 1.0, bar: 2.0 }), 3);
});

Deno.test("createExtensionCelEnvironment: mixed-type map literals evaluate correctly", () => {
  const env = createExtensionCelEnvironment();
  const ctx = { s: { name: "host1", address: "10.0.0.1" } };

  assertEquals(
    env.evaluate(
      '{"name": s.name, "address": s.address, "user": "ansible"}',
      ctx,
    ),
    { name: "host1", address: "10.0.0.1", user: "ansible" },
  );
});

Deno.test("createExtensionCelEnvironment: mixed-type list literals evaluate correctly", () => {
  const env = createExtensionCelEnvironment();
  assertEquals(
    env.evaluate('[1, "two", 3.0]', {}),
    [1n, "two", 3.0],
  );
});

Deno.test("createExtensionCelEnvironment: callers can register custom functions", () => {
  const env = createExtensionCelEnvironment();
  env.registerFunction(
    "triple(int): int",
    (x: bigint) => x * 3n,
  );
  assertEquals(env.evaluate("triple(7)"), 21n);
});

Deno.test("createExtensionCelEnvironment: each call returns a fresh, isolated Environment", () => {
  const a = createExtensionCelEnvironment();
  a.registerFunction("only_on_a(): bool", () => true);
  assertEquals(a.evaluate("only_on_a()"), true);

  const b = createExtensionCelEnvironment();
  assertThrows(
    () => b.evaluate("only_on_a()"),
    Error,
  );
});

Deno.test("createExtensionCelEnvironment: does NOT pre-register swamp's internal namespace types", () => {
  const env = createExtensionCelEnvironment();
  assertThrows(
    () =>
      env.evaluate("file.contents('m', 's')", {
        file: { contents: () => null },
      }),
    Error,
  );
});

Deno.test("CelEvaluator evaluates simple property access", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.evaluate("x", { x: 42 });
  assertEquals(result, 42);
});

Deno.test("CelEvaluator evaluates nested property access", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      foo: {
        input: {
          attributes: {
            message: "Hello",
          },
        },
      },
    },
  };
  const result = evaluator.evaluate(
    "model.foo.input.attributes.message",
    context,
  );
  assertEquals(result, "Hello");
});

Deno.test("CelEvaluator evaluates string concatenation", () => {
  const evaluator = new CelEvaluator();
  const context = {
    self: {
      name: "Test",
      version: 1,
    },
  };
  const result = evaluator.evaluate('self.name + " v1"', context);
  assertEquals(result, "Test v1");
});

Deno.test("CelEvaluator evaluates arithmetic expressions", () => {
  const evaluator = new CelEvaluator();
  const context = { a: 10, b: 5 };
  assertEquals(evaluator.evaluate("a + b", context), 15);
  assertEquals(evaluator.evaluate("a - b", context), 5);
  assertEquals(evaluator.evaluate("a * b", context), 50);
});

Deno.test("CelEvaluator evaluates comparison expressions", () => {
  const evaluator = new CelEvaluator();
  const context = { x: 10 };
  assertEquals(evaluator.evaluate("x > 5", context), true);
  assertEquals(evaluator.evaluate("x < 5", context), false);
  assertEquals(evaluator.evaluate("x == 10", context), true);
});

Deno.test("CelEvaluator evaluates conditional expressions", () => {
  const evaluator = new CelEvaluator();
  const context = { cond: true, a: "yes", b: "no" };
  assertEquals(evaluator.evaluate("cond ? a : b", context), "yes");
});

Deno.test("CelEvaluator throws InvalidExpressionError for invalid expressions", () => {
  const evaluator = new CelEvaluator();
  assertThrows(
    () => evaluator.evaluate("nonexistent.property", {}),
    InvalidExpressionError,
  );
});

Deno.test("CelEvaluator validate returns valid for correct syntax", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.validate("x + y");
  assertEquals(result.valid, true);
  assertEquals(result.error, undefined);
});

Deno.test("CelEvaluator validate accepts hyphenated model refs that evaluation accepts", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.validate(
    "model.web-1a.resource.state.main.attributes.id",
  );
  assertEquals(result.valid, true);
});

Deno.test("CelEvaluator validate returns invalid for syntax errors", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.validate("x + + y");
  assertEquals(result.valid, false);
  assertEquals(typeof result.error, "string");
});

Deno.test("CelEvaluator handles model.name.input.attributes pattern", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      source: {
        input: {
          id: "abc-123",
          name: "source",
          version: 1,
          tags: { env: "prod" },
          attributes: {
            text: "Hello World",
            count: 42,
          },
        },
      },
    },
  };

  assertEquals(
    evaluator.evaluate("model.source.input.attributes.text", context),
    "Hello World",
  );
  assertEquals(
    evaluator.evaluate("model.source.input.attributes.count", context),
    42,
  );
  assertEquals(
    evaluator.evaluate("model.source.input.name", context),
    "source",
  );
});

Deno.test("CelEvaluator handles model.name.resource.attributes pattern", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      vpc: {
        input: {
          id: "input-123",
          name: "vpc",
          version: 1,
          tags: {},
          attributes: {},
        },
        resource: {
          id: "resource-456",
          version: 1,
          createdAt: "2024-01-01T00:00:00Z",
          attributes: {
            vpcId: "vpc-abc123",
            cidrBlock: "10.0.0.0/16",
          },
        },
      },
    },
  };

  assertEquals(
    evaluator.evaluate("model.vpc.resource.attributes.vpcId", context),
    "vpc-abc123",
  );
  assertEquals(
    evaluator.evaluate("model.vpc.resource.attributes.cidrBlock", context),
    "10.0.0.0/16",
  );
});

Deno.test("CelEvaluator handles self references", () => {
  const evaluator = new CelEvaluator();
  const context = {
    self: {
      id: "self-123",
      name: "my-model",
      version: 2,
      tags: { type: "test" },
      attributes: {
        enabled: true,
      },
    },
  };

  assertEquals(evaluator.evaluate("self.name", context), "my-model");
  assertEquals(evaluator.evaluate("self.version", context), 2);
  assertEquals(evaluator.evaluate("self.tags.type", context), "test");
  assertEquals(evaluator.evaluate("self.attributes.enabled", context), true);
});

Deno.test("CelEvaluator handles hyphenated model names in resource access", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      "deploy-vpc": {
        resource: {
          attributes: {
            VpcId: "vpc-123",
          },
        },
      },
    },
  };

  assertEquals(
    evaluator.evaluate(
      "model.deploy-vpc.resource.attributes.VpcId",
      context,
    ),
    "vpc-123",
  );
});

Deno.test("CelEvaluator handles hyphenated model names in input access", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      "my-hyphenated-model": {
        input: {
          attributes: {
            name: "test-value",
          },
        },
      },
    },
  };

  assertEquals(
    evaluator.evaluate(
      "model.my-hyphenated-model.input.attributes.name",
      context,
    ),
    "test-value",
  );
});

Deno.test("CelEvaluator handles multiple hyphens in model name", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      "my-very-long-hyphenated-name": {
        resource: {
          id: "resource-id",
        },
      },
    },
  };

  assertEquals(
    evaluator.evaluate(
      "model.my-very-long-hyphenated-name.resource.id",
      context,
    ),
    "resource-id",
  );
});

Deno.test("transformHyphenatedModelRefs transforms hyphenated names", () => {
  assertEquals(
    transformHyphenatedModelRefs("model.deploy-vpc.resource.attributes.VpcId"),
    'model["deploy-vpc"].resource.attributes.VpcId',
  );
});

Deno.test("transformHyphenatedModelRefs leaves non-hyphenated names unchanged", () => {
  assertEquals(
    transformHyphenatedModelRefs("model.vpc.resource.attributes.VpcId"),
    "model.vpc.resource.attributes.VpcId",
  );
});

Deno.test("transformHyphenatedModelRefs handles input references", () => {
  assertEquals(
    transformHyphenatedModelRefs("model.my-model.input.attributes.name"),
    'model["my-model"].input.attributes.name',
  );
});

Deno.test("transformHyphenatedModelRefs handles multiple hyphens", () => {
  assertEquals(
    transformHyphenatedModelRefs("model.a-b-c-d.resource.id"),
    'model["a-b-c-d"].resource.id',
  );
});

Deno.test("transformHyphenatedModelRefs handles resource references", () => {
  assertEquals(
    transformHyphenatedModelRefs(
      "model.proxmox-auth.resource.auth.attributes.ticket",
    ),
    'model["proxmox-auth"].resource.auth.attributes.ticket',
  );
});

Deno.test("transformHyphenatedModelRefs handles file references", () => {
  assertEquals(
    transformHyphenatedModelRefs("model.my-config.file.path"),
    'model["my-config"].file.path',
  );
});

Deno.test("transformHyphenatedModelRefs handles file references with different names", () => {
  assertEquals(
    transformHyphenatedModelRefs("model.my-service.file.entries"),
    'model["my-service"].file.entries',
  );
});

Deno.test("transformHyphenatedModelRefs handles execution references", () => {
  assertEquals(
    transformHyphenatedModelRefs("model.my-task.execution.status"),
    'model["my-task"].execution.status',
  );
});

Deno.test("CelEvaluator handles hyphenated model names in resource access", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      "proxmox-auth": {
        resource: {
          auth: {
            attributes: {
              ticket: "PVE:user@pve:123456789::abc123",
              csrfToken: "12345678:abcdef",
            },
          },
        },
      },
    },
  };

  assertEquals(
    evaluator.evaluate(
      "model.proxmox-auth.resource.auth.attributes.ticket",
      context,
    ),
    "PVE:user@pve:123456789::abc123",
  );
  assertEquals(
    evaluator.evaluate(
      "model.proxmox-auth.resource.auth.attributes.csrfToken",
      context,
    ),
    "12345678:abcdef",
  );
});

Deno.test("CelEvaluator evaluates env variable access", () => {
  const evaluator = new CelEvaluator();
  const context = {
    env: { HOME: "/home/user", USER: "testuser" },
  };
  assertEquals(evaluator.evaluate("env.HOME", context), "/home/user");
  assertEquals(evaluator.evaluate("env.USER", context), "testuser");
});

Deno.test("CelEvaluator evaluates env in string concatenation", () => {
  const evaluator = new CelEvaluator();
  const context = {
    env: { PREFIX: "prod" },
    model: {
      vpc: {
        input: {
          attributes: {
            name: "main",
          },
        },
      },
    },
  };
  const result = evaluator.evaluate(
    'env.PREFIX + "-" + model.vpc.input.attributes.name',
    context,
  );
  assertEquals(result, "prod-main");
});

Deno.test("CelEvaluator handles model.foo.data.bar.attributes.x pattern", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      "my-vpc": {
        input: {
          id: "input-123",
          name: "my-vpc",
          version: 1,
          tags: {},
          attributes: {},
        },
        data: {
          id: "data-123",
          name: "vpc-info",
          version: 2,
          createdAt: "2024-01-01T00:00:00Z",
          attributes: {
            vpcId: "vpc-abc123",
            cidrBlock: "10.0.0.0/16",
          },
          tags: { type: "resource" },
        },
      },
    },
  };

  assertEquals(
    evaluator.evaluate(
      'model["my-vpc"].data.attributes.vpcId',
      context,
    ),
    "vpc-abc123",
  );
  assertEquals(
    evaluator.evaluate(
      'model["my-vpc"].data.version',
      context,
    ),
    2,
  );
});

Deno.test("CelEvaluator evaluates file.contents() with mock file context", () => {
  const evaluator = new CelEvaluator();
  const context = {
    file: {
      contents: (modelName: string, specName: string): string | null => {
        if (modelName === "my-model" && specName === "config") {
          return '{"key": "value"}';
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'file.contents("my-model", "config")',
    context,
  );
  assertEquals(result, '{"key": "value"}');
});

Deno.test("CelEvaluator file.contents() returns null for missing file", () => {
  const evaluator = new CelEvaluator();
  const context = {
    file: {
      contents: (_modelName: string, _specName: string): string | null => {
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'file.contents("missing", "file")',
    context,
  );
  assertEquals(result, null);
});

Deno.test("CelEvaluator file.contents() in string concatenation", () => {
  const evaluator = new CelEvaluator();
  const context = {
    file: {
      contents: (_modelName: string, _specName: string): string | null => {
        return "hello world";
      },
    },
  };

  const result = evaluator.evaluate(
    '"content: " + file.contents("m", "s")',
    context,
  );
  assertEquals(result, "content: hello world");
});

Deno.test("CelEvaluator evaluates data.latest() with mock data context", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (modelName: string, dataName: string) => {
        if (modelName === "vpc" && dataName === "info") {
          return {
            id: "data-1",
            name: "info",
            version: 3,
            attributes: { vpcId: "vpc-123" },
          };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.latest("vpc", "info").attributes.vpcId',
    context,
  );
  assertEquals(result, "vpc-123");
});

Deno.test("CelEvaluator evaluates data.version() with mock data context", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      version: (
        modelName: string,
        dataName: string,
        version: unknown,
      ) => {
        if (modelName === "vpc" && dataName === "info" && version == 1) {
          return {
            id: "data-1",
            name: "info",
            version: 1,
            attributes: { cidr: "10.0.0.0/16" },
          };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.version("vpc", "info", 1).attributes.cidr',
    context,
  );
  assertEquals(result, "10.0.0.0/16");
});

Deno.test("CelEvaluator evaluates data.listVersions() with mock data context", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      listVersions: (modelName: string, dataName: string) => {
        if (modelName === "vpc" && dataName === "info") {
          return [1, 2, 3];
        }
        return [];
      },
    },
  };

  const result = evaluator.evaluate(
    'data.listVersions("vpc", "info")',
    context,
  );
  assertEquals(result, [1, 2, 3]);
});

Deno.test("CelEvaluator evaluates data.findByTag() with mock data context", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      findByTag: (tagKey: string, tagValue: string) => {
        if (tagKey === "env" && tagValue === "prod") {
          return [{ id: "d1", name: "info", version: 1, attributes: {} }];
        }
        return [];
      },
    },
  };

  const result = evaluator.evaluate(
    'data.findByTag("env", "prod")',
    context,
  );
  assertEquals(result, [{
    id: "d1",
    name: "info",
    version: 1,
    attributes: {},
  }]);
});

Deno.test("CelEvaluator evaluates data.findBySpec() with mock data context", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      findBySpec: (modelName: string, specName: string) => {
        if (modelName === "factory" && specName === "subnet") {
          return [
            {
              id: "d1",
              name: "subnet-a",
              version: 1,
              attributes: { cidr: "10.0.1.0/24" },
              tags: { specName: "subnet" },
            },
            {
              id: "d2",
              name: "subnet-b",
              version: 1,
              attributes: { cidr: "10.0.2.0/24" },
              tags: { specName: "subnet" },
            },
          ];
        }
        return [];
      },
    },
  };

  const result = evaluator.evaluate(
    'data.findBySpec("factory", "subnet")',
    context,
  );
  assertEquals(Array.isArray(result), true);
  assertEquals((result as unknown[]).length, 2);
});

Deno.test("CelEvaluator data.findBySpec() returns empty array for no matches", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      findBySpec: (_modelName: string, _specName: string) => {
        return [];
      },
    },
  };

  const result = evaluator.evaluate(
    'data.findBySpec("missing", "spec")',
    context,
  );
  assertEquals(result, []);
});

Deno.test("CelEvaluator receiver method returns null when receiver lacks method", () => {
  const evaluator = new CelEvaluator();
  const context = {
    file: { path: "/some/path" },
  };

  const result = evaluator.evaluate(
    'file.contents("m", "s")',
    context,
  );
  assertEquals(result, null);
});

Deno.test("CelEvaluator data.latest() with single vary dimension", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (modelName: string, dataName: string) => {
        if (modelName === "scanner" && dataName === "result-prod") {
          return { id: "d1", attributes: { count: 5 } };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.latest("scanner", "result", ["prod"]).attributes.count',
    context,
  );
  assertEquals(result, 5);
});

Deno.test("CelEvaluator data.latest() with multiple vary dimensions", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (modelName: string, dataName: string) => {
        if (modelName === "scanner" && dataName === "result-prod-us-east-1") {
          return { id: "d1", attributes: { region: "us-east-1" } };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.latest("scanner", "result", ["prod", "us-east-1"]).attributes.region',
    context,
  );
  assertEquals(result, "us-east-1");
});

Deno.test("CelEvaluator data.latest() with empty vary array falls back to base name", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (modelName: string, dataName: string) => {
        if (modelName === "scanner" && dataName === "result") {
          return { id: "d1", attributes: { value: "base" } };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.latest("scanner", "result", []).attributes.value',
    context,
  );
  assertEquals(result, "base");
});

Deno.test("CelEvaluator data.latest() 2-arg form still works (backward compat)", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (modelName: string, dataName: string) => {
        if (modelName === "vpc" && dataName === "info") {
          return { id: "d1", attributes: { vpcId: "vpc-123" } };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.latest("vpc", "info").attributes.vpcId',
    context,
  );
  assertEquals(result, "vpc-123");
});

Deno.test("CelEvaluator data.version() with vary dimensions", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      version: (
        modelName: string,
        dataName: string,
        version: unknown,
      ) => {
        if (
          modelName === "scanner" && dataName === "result-prod" && version == 2
        ) {
          return { id: "d1", attributes: { env: "prod" } };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.version("scanner", "result", ["prod"], 2).attributes.env',
    context,
  );
  assertEquals(result, "prod");
});

Deno.test("CelEvaluator data.listVersions() with vary dimensions", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      listVersions: (modelName: string, dataName: string) => {
        if (modelName === "scanner" && dataName === "result-staging") {
          return [1, 2, 3];
        }
        return [];
      },
    },
  };

  const result = evaluator.evaluate(
    'data.listVersions("scanner", "result", ["staging"])',
    context,
  );
  assertEquals(result, [1, 2, 3]);
});

Deno.test("CelEvaluator emits deprecation warning for model.X.resource pattern but still evaluates", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      vpc: {
        resource: {
          result: {
            result: {
              attributes: { vpcId: "vpc-123" },
            },
          },
        },
      },
    },
  };

  const result = evaluator.evaluate(
    "model.vpc.resource.result.result.attributes.vpcId",
    context,
  );
  assertEquals(result, "vpc-123");
});

Deno.test("CelEvaluator emits deprecation warning for model[X].file pattern but still evaluates", () => {
  const evaluator = new CelEvaluator();
  const context = {
    model: {
      "my-model": {
        file: {
          config: {
            path: "/tmp/config.json",
          },
        },
      },
    },
  };

  const result = evaluator.evaluate(
    'model["my-model"].file.config.path',
    context,
  );
  assertEquals(result, "/tmp/config.json");
});

Deno.test("CelEvaluator does not emit deprecation warning for data.latest() pattern", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (modelName: string, dataName: string) => {
        if (modelName === "vpc" && dataName === "info") {
          return { id: "d1", attributes: { vpcId: "vpc-123" } };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.latest("vpc", "info").attributes.vpcId',
    context,
  );
  assertEquals(result, "vpc-123");
});

Deno.test("CelEvaluator data.version() converts CEL int (bigint) to number for cache lookup", () => {
  // CEL ints are bigint but data functions use number keys, and Map.get(1n) !==
  // Map.get(1), so CelDataNamespace must convert with Number() first
  const evaluator = new CelEvaluator();

  const versionStore = new Map<number, Record<string, unknown>>();
  versionStore.set(1, { id: "d1", attributes: { value: "first" } });
  versionStore.set(2, { id: "d2", attributes: { value: "second" } });

  const context = {
    data: {
      version: (
        _modelName: string,
        _dataName: string,
        version: number,
      ) => {
        return versionStore.get(version) ?? null;
      },
    },
  };

  const v1 = evaluator.evaluate(
    'data.version("scanner", "result", 1).attributes.value',
    context,
  );
  assertEquals(v1, "first");

  const v2 = evaluator.evaluate(
    'data.version("scanner", "result", 2).attributes.value',
    context,
  );
  assertEquals(v2, "second");

  const varyContext = {
    data: {
      version: (
        _modelName: string,
        dataName: string,
        version: number,
      ) => {
        if (dataName === "result-prod") {
          return versionStore.get(version) ?? null;
        }
        return null;
      },
    },
  };

  const v1Vary = evaluator.evaluate(
    'data.version("scanner", "result", ["prod"], 1).attributes.value',
    varyContext,
  );
  assertEquals(v1Vary, "first");
});

function versionedDataContext(requested: number[] = []) {
  const record = (version: number) => ({
    id: `d${version}`,
    version,
    attributes: { value: `v${version}` },
  });
  return {
    data: {
      latest: (_modelName: string, _dataName: string) => record(3),
      listVersions: (_modelName: string, _dataName: string) => [1, 2, 3],
      version: (_modelName: string, dataName: string, version: number) => {
        requested.push(version);
        if (dataName !== "result" && dataName !== "result-prod") return null;
        return version >= 1 && version <= 3 ? record(version) : null;
      },
    },
  };
}

Deno.test("CelEvaluator data.version() takes the previous version computed from data.latest().version", () => {
  const evaluator = new CelEvaluator();
  const requested: number[] = [];
  const result = evaluator.evaluate(
    'data.version("scanner", "result", data.latest("scanner", "result").version - 1).attributes.value',
    versionedDataContext(requested),
  );
  assertEquals(result, "v2");
  assertStrictEquals(requested[0], 2);
});

Deno.test("CelEvaluator data.version() takes a double version in the vary form", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.evaluate(
    'data.version("scanner", "result", ["prod"], data.latest("scanner", "result").version - 2).attributes.value',
    versionedDataContext(),
  );
  assertEquals(result, "v1");
});

Deno.test("CelEvaluator data.version() takes an element of data.listVersions()", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.evaluate(
    'data.version("scanner", "result", data.listVersions("scanner", "result")[0]).attributes.value',
    versionedDataContext(),
  );
  assertEquals(result, "v1");
});

Deno.test("CelEvaluator data.version() takes a whole-number double literal", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.evaluate(
    'data.version("scanner", "result", 2.0).attributes.value',
    versionedDataContext(),
  );
  assertEquals(result, "v2");
});

Deno.test("CelEvaluator data.version() refuses a fractional version", () => {
  const evaluator = new CelEvaluator();
  const requested: number[] = [];
  const error = assertThrows(
    () =>
      evaluator.evaluate(
        'data.version("scanner", "result", data.latest("scanner", "result").version / 2)',
        versionedDataContext(requested),
      ),
    InvalidExpressionError,
  );
  assertStringIncludes(
    error.message,
    'data.version("scanner", "result", 1.5): the version must be a whole number',
  );
  assertEquals(requested, []);
});

Deno.test("CelEvaluator data.version() refuses a fractional version in the vary form", () => {
  const evaluator = new CelEvaluator();
  const error = assertThrows(
    () =>
      evaluator.evaluate(
        'data.version("scanner", "result", ["prod"], 1.5)',
        versionedDataContext(),
      ),
    InvalidExpressionError,
  );
  assertStringIncludes(error.message, "the version must be a whole number");
});

Deno.test("CelEvaluator.validate: accepts a version computed from data.latest().version", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.validate(
    '"echo prev=" + string(data.version("sh", "result", data.latest("sh", "result").version - 1).version)',
  );
  assertEquals(result.valid, true);
});

Deno.test("CelEvaluator: ternary short-circuits — missing other-branch input does not throw", () => {
  const evaluator = new CelEvaluator();
  const result = evaluator.evaluate(
    `inputs.transport == "lan" ? inputs.lan_host : inputs.tailnet_host`,
    { inputs: { transport: "wan", tailnet_host: "100.64.0.1" } },
  );
  assertEquals(result, "100.64.0.1");
});

Deno.test("CelEvaluator: directly-missing input throws InvalidExpressionError", () => {
  const evaluator = new CelEvaluator();
  assertThrows(
    () => evaluator.evaluate("inputs.cidrBlock", { inputs: {} }),
    InvalidExpressionError,
  );
});

Deno.test("CelEvaluator: .? on null returns null instead of throwing", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) => null,
    },
  };

  const result = evaluator.evaluate(
    'data.latest("model", "instance").?attributes.?payload.?findings',
    context,
  );
  assertEquals(result, null);
});

Deno.test("CelEvaluator: .? on existing record returns the value", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (m: string, d: string) => {
        if (m === "model" && d === "instance") {
          return {
            attributes: { payload: { findings: ["bug1", "bug2"] } },
          };
        }
        return null;
      },
    },
  };

  const result = evaluator.evaluate(
    'data.latest("model", "instance").?attributes.?payload.?findings',
    context,
  );
  assertEquals(result, ["bug1", "bug2"]);
});

Deno.test("CelEvaluator: .? with data.version() returns null for missing version", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      version: (_m: string, _d: string, _v: unknown) => null,
    },
  };

  const result = evaluator.evaluate(
    'data.version("model", "instance", 1).?attributes.?status',
    context,
  );
  assertEquals(result, null);
});

Deno.test("CelEvaluator: .? with vary returns null for missing instance", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) => null,
    },
  };

  const result = evaluator.evaluate(
    'data.latest("model", "instance", ["prod"]).?attributes.?value',
    context,
  );
  assertEquals(result, null);
});

Deno.test("CelEvaluator: .? with .orValue() provides inline default", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) => null,
    },
  };

  const result = evaluator.evaluate(
    'data.latest("model", "instance").?attributes.?payload.?findings.orValue([])',
    context,
  );
  assertEquals(result, []);
});

Deno.test("CelEvaluator: .? with .orValue() returns value when exists", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) => ({
        attributes: { payload: { findings: ["f1"] } },
      }),
    },
  };

  const result = evaluator.evaluate(
    'data.latest("model", "instance").?attributes.?payload.?findings.orValue([])',
    context,
  );
  assertEquals(result, ["f1"]);
});

Deno.test("CelEvaluator: regular . still throws on null (no silent null propagation)", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) => null,
    },
  };

  assertThrows(
    () =>
      evaluator.evaluate(
        'data.latest("model", "instance").attributes',
        context,
      ),
    InvalidExpressionError,
  );
});

Deno.test("CelEvaluator: .? async returns null for missing instance", async () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) => Promise.resolve(null),
    },
  };

  const result = await evaluator.evaluateAsync(
    'data.latest("model", "instance").?attributes.?payload.?findings',
    context,
  );
  assertEquals(result, null);
});

Deno.test("CelEvaluator: .? async returns value when exists", async () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) =>
        Promise.resolve({
          attributes: { payload: { findings: ["f1"] } },
        }),
    },
  };

  const result = await evaluator.evaluateAsync(
    'data.latest("model", "instance").?attributes.?payload.?findings',
    context,
  );
  assertEquals(result, ["f1"]);
});

Deno.test("evaluate: throws InvalidExpressionError when data.latest returns a Promise", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) =>
        Promise.resolve({ attributes: { episodes: [] } }),
    },
  };

  const error = assertThrows(
    () => evaluator.evaluate('data.latest("dedup", "current")', context),
    InvalidExpressionError,
  );
  assertStringIncludes(error.message, "unresolved Promise");
  assertStringIncludes(error.message, "nested-workflows.md");
});

Deno.test("evaluate: throws InvalidExpressionError when data.findBySpec returns a Promise", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      findBySpec: (_m: string, _s: string) => Promise.resolve([]),
    },
  };

  const error = assertThrows(
    () => evaluator.evaluate('data.findBySpec("model", "spec")', context),
    InvalidExpressionError,
  );
  assertStringIncludes(error.message, "unresolved Promise");
});

Deno.test("evaluate: throws InvalidExpressionError when data.findByTag returns a Promise", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      findByTag: (_k: string, _v: string) => Promise.resolve([]),
    },
  };

  const error = assertThrows(
    () => evaluator.evaluate('data.findByTag("key", "value")', context),
    InvalidExpressionError,
  );
  assertStringIncludes(error.message, "unresolved Promise");
});

Deno.test("evaluate: sync data functions that return arrays still work", () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      findBySpec: (_m: string, _s: string) => [
        { name: "a", attributes: { x: 1 } },
      ],
    },
  };

  const result = evaluator.evaluate(
    'data.findBySpec("model", "spec")',
    context,
  );
  assertEquals(Array.isArray(result), true);
  assertEquals((result as unknown[]).length, 1);
});

Deno.test("evaluateAsync: workers.connected() returns filtered worker records", async () => {
  const evaluator = new CelEvaluator();
  const workers = [
    { name: "worker-01", attributes: { status: "idle" } },
    { name: "worker-02", attributes: { status: "busy" } },
  ];
  const context = {
    workers: {
      connected: () => Promise.resolve(workers),
    },
  };

  const result = await evaluator.evaluateAsync(
    "workers.connected()",
    context,
  );
  assertEquals(Array.isArray(result), true);
  assertEquals((result as unknown[]).length, 2);
});

Deno.test("evaluateAsync: workers.connected() returns empty array when no workers", async () => {
  const evaluator = new CelEvaluator();
  const context = {
    workers: {
      connected: () => Promise.resolve([]),
    },
  };

  const result = await evaluator.evaluateAsync(
    "workers.connected()",
    context,
  );
  assertEquals(result, []);
});

Deno.test("evaluate: workers.connected() returns empty array when delegate missing", () => {
  const evaluator = new CelEvaluator();
  const context = {
    workers: {},
  };

  const result = evaluator.evaluate("workers.connected()", context);
  assertEquals(result, []);
});

Deno.test("evaluate: mixed-type map literals with dyn and string values", () => {
  const evaluator = new CelEvaluator();
  const context = {
    s: { name: "host1", address: "10.0.0.1" },
  };

  const result = evaluator.evaluate(
    '{"name": s.name, "address": s.address, "user": "ansible"}',
    context,
  );
  assertEquals(result, { name: "host1", address: "10.0.0.1", user: "ansible" });
});

Deno.test("evaluateAsync: mixed-type map literals with dyn and string values", async () => {
  const evaluator = new CelEvaluator();
  const context = {
    s: { name: "host1", address: "10.0.0.1" },
  };

  const result = await evaluator.evaluateAsync(
    '{"name": s.name, "address": s.address, "user": "ansible"}',
    context,
  );
  assertEquals(result, { name: "host1", address: "10.0.0.1", user: "ansible" });
});

Deno.test("CelEvaluator: data.latest().content.<key> works for JSON resources", () => {
  const evaluator = new CelEvaluator();
  const parsed = { exitCode: 0, stdout: "12929", stderr: "" };
  const context = {
    data: {
      latest: (modelName: string, dataName: string) => {
        if (modelName === "shell-runner" && dataName === "result") {
          return {
            id: "data-1",
            name: "result",
            version: 1,
            contentType: "application/json",
            attributes: parsed,
            content: parsed,
          };
        }
        return null;
      },
    },
  };

  assertEquals(
    evaluator.evaluate(
      'data.latest("shell-runner", "result").content.stdout',
      context,
    ),
    "12929",
  );
  assertEquals(
    evaluator.evaluate(
      'data.latest("shell-runner", "result").content.exitCode',
      context,
    ),
    0,
  );
});

Deno.test("CelEvaluator: content and attributes are interchangeable for JSON resources", () => {
  const evaluator = new CelEvaluator();
  const parsed = { exitCode: 0, stdout: "output" };
  const context = {
    data: {
      latest: (_m: string, _d: string) => ({
        attributes: parsed,
        content: parsed,
      }),
    },
  };

  assertEquals(
    evaluator.evaluate(
      'data.latest("m", "r").content.stdout',
      context,
    ),
    "output",
  );
  assertEquals(
    evaluator.evaluate(
      'data.latest("m", "r").attributes.stdout',
      context,
    ),
    "output",
  );
});

Deno.test("CelEvaluator: .?content.?key optional select works for JSON resources", async () => {
  const evaluator = new CelEvaluator();
  const parsed = { stdout: "hello" };
  const context = {
    data: {
      latest: (_m: string, _d: string) =>
        Promise.resolve({
          attributes: parsed,
          content: parsed,
        }),
    },
  };

  const result = await evaluator.evaluateAsync(
    'data.latest("m", "r").?content.?stdout',
    context,
  );
  assertEquals(result, "hello");
});

Deno.test("CelEvaluator: .?content.?key returns null when data doesn't exist", async () => {
  const evaluator = new CelEvaluator();
  const context = {
    data: {
      latest: (_m: string, _d: string) => Promise.resolve(null),
    },
  };

  const result = await evaluator.evaluateAsync(
    'data.latest("m", "r").?content.?stdout',
    context,
  );
  assertEquals(result, null);
});

Deno.test("coerceBigInts: preserves __proto__ key in objects", () => {
  const data = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(data, "__proto__", {
    value: 42n,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(data, "normal", {
    value: 7n,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  const result = coerceBigInts(data) as Record<string, unknown>;
  assertStrictEquals(Object.hasOwn(result, "__proto__"), true);
  assertEquals(result["__proto__"], 42);
  assertEquals(result["normal"], 7);
});

function modelMethodInputs(
  expression: string,
  context: Record<string, unknown> = {},
): Record<string, unknown> {
  let received: unknown;
  new CelEvaluator().evaluate(expression, {
    ...context,
    modelMethod: {
      method: (_model: string, _method: string, inputs: unknown) => {
        received = inputs;
        return null;
      },
    },
  });
  return received as Record<string, unknown>;
}

{
  Deno.test(`CelEvaluator model.method: ints in the inputs reach the delegate as numbers`, () => {
    const inputs = modelMethodInputs(
      "model.method('m', 'run', {'n': 1, 'l': [1, 2], 'm': {'k': {'j': 3}}})",
    );
    assertEquals(inputs, { n: 1, l: [1, 2], m: { k: { j: 3 } } });
    assertEquals(
      JSON.stringify(inputs),
      '{"n":1,"l":[1,2],"m":{"k":{"j":3}}}',
    );
  });

  Deno.test(`CelEvaluator model.method: other input values reach the delegate unchanged`, () => {
    const inputs = modelMethodInputs(
      "model.method('m', 'run', {'s': 'one', 'd': 2.5, 'b': true, " +
        "'t': timestamp('2026-01-01T00:00:00Z')})",
    );
    assertEquals(inputs.s, "one");
    assertEquals(inputs.d, 2.5);
    assertEquals(inputs.b, true);
    assertEquals(inputs.t, new Date("2026-01-01T00:00:00Z"));
    assertEquals(
      JSON.stringify(inputs.t),
      JSON.stringify("2026-01-01T00:00:00.000Z"),
    );
  });

  Deno.test(`CelEvaluator model.method: a __proto__ key in the inputs stays an own key`, () => {
    // a CEL map literal never yields an own __proto__ key, so the inputs come
    // from the context, as a parsed workflow input would
    const payload = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(payload, "__proto__", {
      value: 42n,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const inputs = modelMethodInputs(
      "model.method('m', 'run', payload)",
      { payload },
    );
    assertStrictEquals(Object.hasOwn(inputs, "__proto__"), true);
    assertStrictEquals(inputs["__proto__"], 42);
  });
}

Deno.test("CelEvaluator.evaluate: a timestamp result is its ISO 8601 string", () => {
  const evaluator = new CelEvaluator();
  assertEquals(
    evaluator.evaluate("timestamp('2026-01-01T00:00:00Z')", {}),
    "2026-01-01T00:00:00.000Z",
  );
});

Deno.test("CelEvaluator.evaluate: a duration result is its CEL string", () => {
  const evaluator = new CelEvaluator();
  assertEquals(evaluator.evaluate("duration('90s')", {}), "90s");
  assertEquals(evaluator.evaluate("duration('1.5s')", {}), "1.5s");
  assertEquals(evaluator.evaluate("duration('1h')", {}), "3600s");
  assertEquals(evaluator.evaluate("duration('1ns')", {}), "0.000000001s");
});

Deno.test("CelEvaluator.evaluate: a negative duration keeps its sign whichever way it was built", () => {
  const evaluator = new CelEvaluator();
  assertEquals(evaluator.evaluate("duration('-1.5s')", {}), "-1.5s");
  assertEquals(
    evaluator.evaluate("duration('1s') - duration('2.5s')", {}),
    "-1.5s",
  );
});

Deno.test("CelEvaluator.evaluate: adding and subtracting negative durations gives the right total", () => {
  const evaluator = new CelEvaluator();
  assertEquals(
    evaluator.evaluate("duration('-1.5s') + duration('-0.6s')", {}),
    "-2.1s",
  );
  assertEquals(
    evaluator.evaluate(
      "duration('-1213479513ns') - duration('554786520488ns')",
      {},
    ),
    "-556.000000001s",
  );
  assertEquals(
    evaluator.evaluate("duration('-0.5s') + duration('1s')", {}),
    "0.5s",
  );
  assertEquals(
    evaluator.evaluate("duration('0.4s') - duration('1.5s')", {}),
    "-1.1s",
  );
  assertEquals(
    evaluator.evaluate("duration('-1.5s') - duration('-1.5s')", {}),
    "0s",
  );
  assertEquals(
    evaluator.evaluate("duration('-0.5s') - duration('0.5s')", {}),
    "-1s",
  );
  assertEquals(
    evaluator.evaluate("duration('1.5s') + duration('0.6s')", {}),
    "2.1s",
  );
});

Deno.test("CelEvaluator.evaluate: equal durations compare equal however they were built", () => {
  const evaluator = new CelEvaluator();
  for (
    const expression of [
      "duration('-1.5s') + duration('-0.6s') == duration('-2.1s')",
      "duration('0ns') - duration('1ns') == duration('-1ns')",
      "duration('-0.5s') + duration('1s') == duration('0.5s')",
      "timestamp('2026-01-01T00:00:01.5Z') - timestamp('2026-01-01T00:00:00Z') + duration('-0.6s') == duration('0.9s')",
      "timestamp('2026-01-01T00:00:00Z') - timestamp('2026-01-01T00:00:01.5Z') == duration('0.4s') - duration('1.9s')",
    ]
  ) {
    assertStrictEquals(evaluator.evaluate(expression, {}), true, expression);
  }
});

Deno.test("CelEvaluator: duration arithmetic is right in any cel-js Environment once loaded", () => {
  const env = new Environment();
  assertStrictEquals(
    env.evaluate("duration('-1.5s') + duration('-0.6s') == duration('-2.1s')"),
    true,
  );
  assertStrictEquals(
    env.evaluate("duration('0ns') - duration('1ns') == duration('-1ns')"),
    true,
  );
});

Deno.test("CelEvaluator.evaluate: a uint result is a number within the safe range", () => {
  const evaluator = new CelEvaluator();
  assertStrictEquals(evaluator.evaluate("1u", {}), 1);
  assertStrictEquals(
    evaluator.evaluate("18446744073709551615u", {}),
    18446744073709551615n,
  );
});

Deno.test("CelEvaluator.evaluate: a bytes result is its base64 string", () => {
  const evaluator = new CelEvaluator();
  assertEquals(evaluator.evaluate("b'abc'", {}), "YWJj");
});

Deno.test("CelEvaluator.evaluate: timestamps nested in maps and lists keep their value", () => {
  const evaluator = new CelEvaluator();
  assertEquals(
    evaluator.evaluate(
      "{'t': timestamp('2026-01-01T00:00:00Z'), 'n': 1, 'l': [duration('2s')]}",
      {},
    ),
    { t: "2026-01-01T00:00:00.000Z", n: 1, l: ["2s"] },
  );
});

Deno.test("CelEvaluator.evaluate: optionals nested in maps and lists unwrap", () => {
  const evaluator = new CelEvaluator();
  assertEquals(evaluator.evaluate("[optional.of(1)]", {}), [1]);
  assertEquals(evaluator.evaluate("{'a': optional.none()}", {}), { a: null });
});

Deno.test("CelEvaluator.evaluateAsync: a timestamp result is its ISO 8601 string", async () => {
  const evaluator = new CelEvaluator();
  assertEquals(
    await evaluator.evaluateAsync("[timestamp('2026-01-01T00:00:00Z')]", {}),
    ["2026-01-01T00:00:00.000Z"],
  );
});

Deno.test("CelEvaluator.evaluate: with typed secrets, a timestamp result is its ISO 8601 string", () => {
  const evaluator = new CelEvaluator();
  assertEquals(
    evaluator.evaluate("{'t': timestamp('2026-01-01T00:00:00Z')}", {}),
    { t: "2026-01-01T00:00:00.000Z" },
  );
});

Deno.test("coerceBigInts: other class instances still rebuild from their own fields", () => {
  class Point {
    constructor(readonly x: bigint, readonly y: number) {}
  }
  const result = coerceBigInts(new Point(2n, 3));
  assertEquals(Object.getPrototypeOf(result), null);
  assertEquals({ ...(result as Record<string, unknown>) }, { x: 2, y: 3 });
});

function missingRecordContext(
  records: Record<string, Record<string, unknown>> = {
    result: { id: "d1", name: "result", version: 1, attributes: { ok: 1 } },
  },
  async = true,
): Record<string, unknown> {
  const lookup = (_modelName: string, dataName: string) =>
    records[dataName] ?? null;
  return {
    data: {
      latest: (m: string, d: string) =>
        async ? Promise.resolve(lookup(m, d)) : lookup(m, d),
      version: (m: string, d: string, _v: number) =>
        async ? Promise.resolve(lookup(m, d)) : lookup(m, d),
    },
  };
}

async function messageFrom(
  evaluator: CelEvaluator,
  expression: string,
  context: Record<string, unknown>,
): Promise<string> {
  try {
    await evaluator.evaluateAsync(expression, context);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`expected ${expression} to throw`);
}

Deno.test("CelEvaluator: explains 'No such key' when data.latest() found no record", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("echo-hi", "nope").attributes.exitCode',
    missingRecordContext(),
  );
  assertStringIncludes(message, "No such key: attributes");
  assertStringIncludes(
    message,
    'data.latest("echo-hi", "nope") found no data record',
  );
  assertStringIncludes(message, ".?attributes");
  assertStringIncludes(
    message,
    'data.latest("echo-hi", "nope").attributes.exitCode',
  );
  assertStringIncludes(message, "^");
});

Deno.test("CelEvaluator: explains 'No such key' for every DataRecord field when data.latest() found no record", async () => {
  // typed against DataRecord's declared keys so a new field fails type checking
  // until listed here, then fails this test until DATA_RECORD_FIELDS lists it
  const fields: Record<DeclaredKeys<DataRecord>, true> = {
    id: true,
    name: true,
    version: true,
    isLatest: true,
    createdAt: true,
    namespace: true,
    attributes: true,
    tags: true,
    modelName: true,
    modelId: true,
    modelType: true,
    specName: true,
    dataType: true,
    contentType: true,
    lifetime: true,
    garbageCollection: true,
    lifecycle: true,
    ownerType: true,
    streaming: true,
    size: true,
    content: true,
    path: true,
    ownerRef: true,
    workflowRunId: true,
    workflowName: true,
    jobName: true,
    stepName: true,
    source: true,
  };
  for (const field of Object.keys(fields)) {
    const message = await messageFrom(
      new CelEvaluator(),
      `data.latest("echo-hi", "nope").${field}`,
      missingRecordContext(),
    );
    assertStringIncludes(
      message,
      'data.latest("echo-hi", "nope") found no data record',
      field,
    );
  }
});

Deno.test("CelEvaluator: explains 'No such key: path' when data.latest() found no record", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("echo-hi", "nope").path',
    missingRecordContext(),
  );
  assertStringIncludes(message, "No such key: path");
  assertStringIncludes(
    message,
    'data.latest("echo-hi", "nope") found no data record',
  );
  assertStringIncludes(message, ".?path");
});

Deno.test("CelEvaluator: explains a missed data.version() lookup with its version", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.version("echo-hi", "nope", 2).attributes.exitCode',
    missingRecordContext(),
  );
  assertStringIncludes(
    message,
    'data.version("echo-hi", "nope", 2) found no data record',
  );
});

Deno.test("CelEvaluator: explains a missed lookup from a synchronous data delegate", () => {
  const evaluator = new CelEvaluator();
  const error = assertThrows(
    () =>
      evaluator.evaluate(
        'data.latest("echo-hi", "nope").attributes.exitCode',
        missingRecordContext(undefined, false),
      ),
    Error,
  );
  assertStringIncludes(
    error.message,
    'data.latest("echo-hi", "nope") found no data record',
  );
});

Deno.test("CelEvaluator: leaves 'No such key' alone for an unknown field on a record that exists", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("echo-hi", "result").attributes.typo',
    missingRecordContext(),
  );
  assertStringIncludes(message, "No such key: typo");
  assertEquals(message.includes("found no data record"), false);
});

Deno.test("CelEvaluator: does not blame a missed optional lookup for an unrelated bad field", async () => {
  // the hint must stay off for a field that is not on DataRecord, otherwise it
  // would suggest making the typo optional
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("m", "nope").?attributes.orValue({}) == {} ' +
      '&& data.latest("m", "result").attributes.typo == 1',
    missingRecordContext(),
  );
  assertStringIncludes(message, "No such key: typo");
  assertEquals(message.includes("found no data record"), false);
});

Deno.test("CelEvaluator: names only the lookup that missed", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("echo-hi", "result").attributes.ok == 1 ' +
      '&& data.latest("echo-hi", "gone").attributes.ok == 1',
    missingRecordContext(),
  );
  assertStringIncludes(
    message,
    'data.latest("echo-hi", "gone") found no data record',
  );
  assertEquals(message.includes('"echo-hi", "result") found no'), false);
});

Deno.test("CelEvaluator: names every lookup when more than one missed", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("m", "gone-a").?attributes.orValue({}) == {} ' +
      '&& data.latest("m", "gone-b").attributes.ok == 1',
    missingRecordContext(),
  );
  assertStringIncludes(message, 'data.latest("m", "gone-a")');
  assertStringIncludes(message, 'data.latest("m", "gone-b")');
});

Deno.test("CelEvaluator: a miss does not leak into a later evaluation", async () => {
  const evaluator = new CelEvaluator();
  const context = missingRecordContext();
  await messageFrom(
    evaluator,
    'data.latest("echo-hi", "nope").attributes.exitCode',
    context,
  );
  const message = await messageFrom(
    evaluator,
    'data.latest("echo-hi", "result").attributes.typo',
    context,
  );
  assertEquals(message.includes("found no data record"), false);
});

Deno.test("CelEvaluator: a miss does not leak through a reused wrapped context", async () => {
  const evaluator = new CelEvaluator();
  const wrapped = {
    data: new CelDataNamespace(
      missingRecordContext()["data"] as Record<string, unknown>,
    ),
  };
  await messageFrom(
    evaluator,
    'data.latest("echo-hi", "nope").attributes.exitCode',
    wrapped,
  );
  const message = await messageFrom(
    evaluator,
    'data.latest("echo-hi", "result").attributes.typo',
    wrapped,
  );
  assertEquals(message.includes("found no data record"), false);
});

Deno.test("CelEvaluator: a resolved lookup still returns its attributes", async () => {
  const result = await new CelEvaluator().evaluateAsync(
    'data.latest("echo-hi", "result").attributes.ok',
    missingRecordContext(),
  );
  assertEquals(result, 1);
});

function specNameContext(
  specInstanceNames: (modelName: string, specName: string) => string[],
): Record<string, unknown> {
  const context = missingRecordContext();
  (context.data as Record<string, unknown>).specInstanceNames =
    specInstanceNames;
  return context;
}

Deno.test("CelEvaluator: names the data written under a spec when data.latest() is passed a spec name", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("mirror", "syncRunSummary").attributes.prCount',
    specNameContext((m, s) =>
      m === "mirror" && s === "syncRunSummary"
        ? ["sync-2026-01-02", "sync-2026-01-01"]
        : []
    ),
  );
  assertStringIncludes(
    message,
    'data.latest("mirror", "syncRunSummary") found no data record',
  );
  assertStringIncludes(
    message,
    '"syncRunSummary" is an output spec name, but data.latest() takes a data name.',
  );
  assertStringIncludes(
    message,
    'mirror has 2 records of spec "syncRunSummary": "sync-2026-01-02", "sync-2026-01-01" (newest first).',
  );
  assertStringIncludes(
    message,
    'data.findBySpec("mirror", "syncRunSummary") to get every record of that spec.',
  );
  assertStringIncludes(message, "^");
});

Deno.test("CelEvaluator: names data.version() in the spec-name hint", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.version("mirror", "summary", 1).attributes.ok',
    specNameContext(() => ["run-1"]),
  );
  assertStringIncludes(
    message,
    '"summary" is an output spec name, but data.version() takes a data name.',
  );
  assertStringIncludes(
    message,
    'mirror has 1 record of spec "summary": "run-1".',
  );
  assertStringIncludes(message, "Pass one of those names to data.version()");
});

Deno.test("CelEvaluator: lists at most three spec instances and counts the rest", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("mirror", "summary").attributes.ok',
    specNameContext(() => ["r5", "r4", "r3", "r2", "r1"]),
  );
  assertStringIncludes(
    message,
    '"r5", "r4", "r3" (newest first), and 2 more.',
  );
  assertEquals(message.includes('"r2"'), false);
});

Deno.test("CelEvaluator: adds no spec-name hint when the name is not a spec", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("echo-hi", "nope").attributes.exitCode',
    specNameContext(() => []),
  );
  assertStringIncludes(message, "found no data record");
  assertEquals(message.includes("output spec name"), false);
});

Deno.test("CelEvaluator: adds no spec-name hint when the data namespace cannot list spec instances", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("echo-hi", "nope").attributes.exitCode',
    missingRecordContext(),
  );
  assertStringIncludes(message, "found no data record");
  assertEquals(message.includes("output spec name"), false);
});

Deno.test("CelEvaluator: adds no spec-name hint for a vary-composed data name", async () => {
  const calls: string[] = [];
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("mirror", "summary", ["dev"]).attributes.ok',
    specNameContext((_m, s) => {
      calls.push(s);
      return ["run-1"];
    }),
  );
  assertStringIncludes(message, "found no data record");
  assertEquals(message.includes("output spec name"), false);
  assertEquals(calls, []);
});

Deno.test("CelEvaluator: keeps the original error when the spec lookup throws", async () => {
  const message = await messageFrom(
    new CelEvaluator(),
    'data.latest("echo-hi", "nope").attributes.exitCode',
    specNameContext(() => {
      throw new Error("catalog unavailable");
    }),
  );
  assertStringIncludes(message, "No such key: attributes");
  assertStringIncludes(
    message,
    'data.latest("echo-hi", "nope") found no data record',
  );
  assertEquals(message.includes("catalog unavailable"), false);
});

Deno.test("CelEvaluator: skips the spec lookup when the expression succeeds", async () => {
  const calls: string[] = [];
  const result = await new CelEvaluator().evaluateAsync(
    'data.latest("echo-hi", "nope").?attributes.?ok.orValue(0)',
    specNameContext((_m, s) => {
      calls.push(s);
      return ["run-1"];
    }),
  );
  assertEquals(result, 0);
  assertEquals(calls, []);
});

Deno.test("CelEvaluator: literal() returns its string unchanged", () => {
  const evaluator = new CelEvaluator();
  assertEquals(
    evaluator.evaluate("literal('{{host.name}}')", {}),
    "{{host.name}}",
  );
  assertEquals(
    evaluator.evaluate("inputs.env + ' on ' + literal('{{host.name}}')", {
      inputs: { env: "prod" },
    }),
    "prod on {{host.name}}",
  );
});

Deno.test("CelEvaluator: literal() text is not rewritten as a hyphenated model reference", () => {
  const evaluator = new CelEvaluator();
  assertEquals(
    evaluator.evaluate("literal('{{ model.my-app.resource.x }}')", {}),
    "{{ model.my-app.resource.x }}",
  );
});

Deno.test("CelEvaluator: now() is the evaluation instant, rendered as its ISO 8601 string", async () => {
  const evaluator = new CelEvaluator();
  for (
    const evaluate of [
      (cel: string) => evaluator.evaluate(cel, {}),
      (cel: string) => evaluator.evaluateAsync(cel, {}),
    ]
  ) {
    const before = Date.now();
    const value = await evaluate("now()");
    const after = Date.now();
    assertEquals(typeof value, "string");
    const instant = Date.parse(value as string);
    assertEquals(new Date(instant).toISOString(), value);
    assertEquals(instant >= before && instant <= after, true);
  }
});

Deno.test("CelEvaluator: now() offsets with duration() and formats with a strftime layout", () => {
  const evaluator = new CelEvaluator();
  const before = new Date();
  const since = evaluator.evaluate(
    "(now() - duration('72h')).format('%Y-%m-%d')",
    {},
  );
  const after = new Date();
  const threeDaysBefore = (d: Date) =>
    new Date(d.getTime() - 72 * 3_600_000).toISOString().slice(0, 10);
  assertEquals(
    [threeDaysBefore(before), threeDaysBefore(after)].includes(since as string),
    true,
  );
  assertEquals(
    evaluator.evaluate("now() - duration('1h') < now()", {}),
    true,
  );
});

Deno.test("CelEvaluator: format reads its layout and zone from bindings", () => {
  const evaluator = new CelEvaluator();
  assertEquals(
    evaluator.evaluate(
      "timestamp(inputs.at).format(inputs.layout, inputs.zone)",
      {
        inputs: {
          at: "2026-07-01T12:00:00Z",
          layout: "%F %H:%M %z",
          zone: "Europe/London",
        },
      },
    ),
    "2026-07-01 13:00 +0100",
  );
});

Deno.test("CelEvaluator: an unsupported format directive or unknown zone is an evaluation error", async () => {
  const evaluator = new CelEvaluator();
  assertThrows(
    () => evaluator.evaluate("now().format('%Q')", {}),
    Error,
    "unsupported directive %Q",
  );
  await assertRejects(
    () => evaluator.evaluateAsync("now().format('%F', 'Mars/Olympus')", {}),
    Error,
    'unknown time zone "Mars/Olympus"',
  );
});

Deno.test("createExtensionCelEnvironment: does NOT pre-register now() or format", () => {
  const env = createExtensionCelEnvironment();
  assertThrows(() => env.evaluate("now()"), Error);
  assertThrows(
    () => env.evaluate("timestamp('2026-01-01T00:00:00Z').format('%F')"),
    Error,
  );
});

Deno.test("createExtensionCelEnvironment: does NOT pre-register literal()", () => {
  const env = createExtensionCelEnvironment();
  assertThrows(() => env.evaluate("literal('x')"), Error);
});

const CEL_JS_CONSTANTS = [
  "bool",
  "bytes",
  "cel",
  "double",
  "google",
  "int",
  "list",
  "map",
  "null_type",
  "optional",
  "string",
  "type",
  "uint",
];

Deno.test("CelEvaluator.evaluate: cel-js constants shadow a context variable of the same name", () => {
  const evaluator = new CelEvaluator();
  for (const name of CEL_JS_CONSTANTS) {
    const sentinel = `sentinel-${name}`;
    let resolved: unknown;
    try {
      resolved = evaluator.evaluate(name, { [name]: sentinel });
    } catch {
      resolved = undefined;
    }
    assertEquals(
      resolved === sentinel,
      false,
      `${name} resolved to the context value; cel-js no longer shadows it`,
    );
  }
});

type DeclaredKeys<T> = keyof {
  [K in keyof T as string extends K ? never : number extends K ? never : K]:
    T[K];
};

Deno.test("CelEvaluator.evaluate: every top-level ExpressionContext key resolves to its context value", () => {
  // typed against ExpressionContext's declared keys so a new field fails type
  // checking until listed here; deferredExpressions is internal but probed to
  // keep the list exhaustive
  const keys: Record<DeclaredKeys<ExpressionContext>, true> = {
    deferredExpressions: true,
    model: true,
    self: true,
    inputs: true,
    workflow: true,
    vault: true,
    env: true,
    data: true,
    workers: true,
    file: true,
    workflowRunId: true,
    run: true,
    steps: true,
    webhook: true,
  };
  const evaluator = new CelEvaluator();
  for (const key of Object.keys(keys)) {
    if (key === "vault") {
      assertThrows(
        () => evaluator.evaluate(key, { [key]: "inert" }),
        InvalidExpressionError,
        "directly",
      );
      continue;
    }
    const sentinel = `sentinel-${key}`;
    assertEquals(
      evaluator.evaluate(key, { [key]: sentinel }),
      sentinel,
      `${key} is shadowed by a cel-js constant`,
    );
  }
});

Deno.test("evaluateAsync: awaits data.prepare before evaluating", async () => {
  const evaluator = new CelEvaluator();
  const calls: string[] = [];
  let resolved = false;
  const context = {
    data: {
      prepare: async (expression: string) => {
        calls.push(expression);
        await Promise.resolve();
        resolved = true;
      },
      listVersions: () => resolved ? [1, 2] : [],
    },
  };

  const expression = 'data.listVersions("new-name", "result")';
  assertEquals(await evaluator.evaluateAsync(expression, context), [1, 2]);
  assertEquals(calls, [expression]);
});

Deno.test("evaluate: does not call data.prepare", () => {
  const evaluator = new CelEvaluator();
  let called = false;
  const context = {
    data: {
      prepare: () => {
        called = true;
        return Promise.resolve();
      },
      listVersions: () => [3],
    },
  };

  assertEquals(
    evaluator.evaluate('data.listVersions("new-name", "result")', context),
    [3],
  );
  assertEquals(called, false);
});

Deno.test("CelEvaluator: reading the outputs of a step that wrote a resource too large to load fails naming it, synchronously and asynchronously", async () => {
  const evaluator = new CelEvaluator();
  const write = attachStepOutputSources(
    { status: "succeeded", outputs: undefined },
    [{
      path: [],
      records: [{
        id: "r-big",
        name: "blob",
        version: 3,
        namespace: "",
        modelName: "big",
        tags: {},
        attributes: {},
        tooLargeToLoad: { bytes: 570_000_048, reason: "text-length" },
      }],
    }],
  );
  const context = { steps: { write } };
  const message =
    "Cannot load big/blob@v3: it is 543.6 MiB (570000048 bytes), more than swamp can load as text";
  assertThrows(
    () => evaluator.evaluate("steps.write.outputs.marker", context),
    InvalidExpressionError,
    message,
  );
  await assertRejects(
    () => evaluator.evaluateAsync("steps.write.outputs.marker", context),
    InvalidExpressionError,
    message,
  );
  assertEquals(evaluator.evaluate("steps.write.status", context), "succeeded");
});

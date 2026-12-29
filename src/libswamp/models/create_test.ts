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
import { z } from "zod";
import { setProcessArgumentParsePolicy } from "../../domain/untrusted_parse.ts";
import { collect } from "../testing.ts";
import {
  findSpan,
  withCapturedSpans,
} from "../../infrastructure/tracing/span_test_helpers.ts";
import { createLibSwampContext } from "../context.ts";
import {
  modelCreate,
  type ModelCreateDeps,
  type ModelCreateEvent,
} from "./create.ts";
import type { ModelDefinition } from "../../domain/models/model.ts";
import { errorPaths } from "../../domain/errors.ts";
import { modelWording } from "../../domain/behavior_wording.ts";

function makeDeps(overrides: Partial<ModelCreateDeps> = {}): ModelCreateDeps {
  return {
    resolveModelType: () =>
      Promise.resolve({
        type: { normalized: "aws/s3-bucket" },
        methods: {},
        resources: {},
      } as unknown as Awaited<
        ReturnType<ModelCreateDeps["resolveModelType"]>
      >),
    findByNameGlobal: () => Promise.resolve(false),
    getModelDef: () => undefined,
    createAndSave: () =>
      Promise.resolve({
        id: "def-1",
        name: "my-model",
      } as unknown as Awaited<
        ReturnType<ModelCreateDeps["createAndSave"]>
      >),
    getPath: () => "/repo/models/my-model/definition.yaml",
    listAvailableTypes: () => ["aws/s3-bucket", "swamp/echo"],
    ...overrides,
  };
}

Deno.test("modelCreate: yields completed on successful creation", async () => {
  const deps = makeDeps();

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "aws/s3-bucket",
      name: "my-model",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "creating" });
  const completed = events[1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.id, "def-1");
  assertEquals(completed.data.name, "my-model");
  assertEquals(completed.data.type, "aws/s3-bucket");
  assertEquals(completed.data.path, "/repo/models/my-model/definition.yaml");
});

Deno.test("modelCreate: a type whose local source failed to load is reported with that source and its error (swamp-club#6316)", async () => {
  const deps = makeDeps({
    resolveModelType: () => Promise.resolve(undefined),
    failedLocalSource: () => ({
      file: "extensions/models/item.ts",
      error: "SyntaxError: Unexpected token",
      sourcePath: "/repo/extensions/models/item.ts",
    }),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "@acme/item",
      name: "my-model",
    }),
  );

  const last = events.at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind !== "error") return;
  assertEquals(
    last.error.message,
    "Behavior type @acme/item is defined by the local source " +
      "extensions/models/item.ts, which could not be loaded: " +
      "SyntaxError: Unexpected token",
  );
  assertEquals(modelWording(last.error)?.startsWith("Model type"), true);
  assertEquals(errorPaths(last.error.cause), [
    "/repo/extensions/models/item.ts",
  ]);
});

Deno.test("modelCreate: yields error for unknown model type", async () => {
  const deps = makeDeps({
    resolveModelType: () => Promise.resolve(undefined),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "unknown/type",
      name: "my-model",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "creating" });
  const last = events[1] as Extract<ModelCreateEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("modelCreate: coerces string global arguments to match schema types", async () => {
  const globalArgsSchema = z.object({
    repo: z.string(),
    issueNumber: z.number(),
  });

  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/typed-args" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: (_type, _name, _version, globalArguments) => {
      assertEquals(
        (globalArguments as Record<string, unknown>)?.issueNumber,
        428,
      );
      return Promise.resolve({
        id: "def-1",
        name: "my-model",
      } as unknown as Awaited<
        ReturnType<ModelCreateDeps["createAndSave"]>
      >);
    },
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/typed-args",
      name: "my-model",
      globalArguments: { repo: "owner/repo", issueNumber: "428" },
    }),
  );

  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
});

Deno.test("modelCreate: yields error when unknown global arg key is passed", async () => {
  const globalArgsSchema = z.object({
    name: z.string(),
  });

  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/strict" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/strict",
      name: "my-model",
      globalArguments: { name: "hello", typoKey: "whatever" },
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "creating" });
  const last = events[1] as Extract<ModelCreateEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
});

Deno.test("modelCreate: accepts all known global arg keys", async () => {
  const globalArgsSchema = z.object({
    name: z.string(),
    count: z.number(),
  });

  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/strict" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: () =>
      Promise.resolve({
        id: "def-1",
        name: "my-model",
      } as unknown as Awaited<
        ReturnType<ModelCreateDeps["createAndSave"]>
      >),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/strict",
      name: "my-model",
      globalArguments: { name: "hello", count: "3" },
    }),
  );

  const last = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(last.kind, "completed");
});

Deno.test("modelCreate: rejects prototype-chain key like 'constructor' as global arg", async () => {
  const globalArgsSchema = z.object({ name: z.string() });

  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/strict" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/strict",
      name: "my-model",
      globalArguments: { name: "hello", constructor: "oops" },
    }),
  );

  const last = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertEquals(last.error.message.includes("constructor"), true);
});

Deno.test("modelCreate: rejects unknown global arg when schema uses .refine()", async () => {
  const globalArgsSchema = z.object({ name: z.string() }).refine(
    (v) => v.name.length > 0,
    { message: "name cannot be empty" },
  );

  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/refined" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/refined",
      name: "my-model",
      globalArguments: { name: "hello", typoKey: "oops" },
    }),
  );

  const last = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertEquals(last.error.message.includes("typoKey"), true);
});

Deno.test("modelCreate: yields error when name already exists", async () => {
  const deps = makeDeps({
    findByNameGlobal: () => Promise.resolve(true),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "aws/s3-bucket",
      name: "existing-model",
    }),
  );

  assertEquals(events.length, 2);
  assertEquals(events[0], { kind: "creating" });
  const last = events[1] as Extract<ModelCreateEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "already_exists");
});

Deno.test("modelCreate: coerces string boolean global arguments", async () => {
  const globalArgsSchema = z.object({
    name: z.string(),
    enabled: z.boolean(),
  });

  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/bool-args" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: (_type, _name, _version, globalArguments) => {
      assertEquals(
        (globalArguments as Record<string, unknown>)?.enabled,
        true,
      );
      return Promise.resolve({
        id: "def-1",
        name: "my-model",
      } as unknown as Awaited<
        ReturnType<ModelCreateDeps["createAndSave"]>
      >);
    },
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/bool-args",
      name: "my-model",
      globalArguments: { name: "test", enabled: "true" },
    }),
  );

  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
});

Deno.test("modelCreate: coerces string values with default-wrapped schema", async () => {
  const globalArgsSchema = z.object({
    cpus: z.number().default(4),
  });

  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/default-args" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: (_type, _name, _version, globalArguments) => {
      assertEquals(
        (globalArguments as Record<string, unknown>)?.cpus,
        8,
      );
      return Promise.resolve({
        id: "def-1",
        name: "my-model",
      } as unknown as Awaited<
        ReturnType<ModelCreateDeps["createAndSave"]>
      >);
    },
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/default-args",
      name: "my-model",
      globalArguments: { cpus: "8" },
    }),
  );

  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
});

Deno.test("modelCreate: coerces Zod v3-style schema global arguments", async () => {
  const v3LikeSchema = {
    _def: {
      typeName: "ZodObject",
      shape: () => ({
        count: {
          _def: {
            typeName: "ZodNumber",
          },
          safeParse: (v: unknown) => {
            if (typeof v === "number") {
              return { success: true, data: v };
            }
            return {
              success: false,
              error: { issues: [{ path: [], message: "expected number" }] },
            };
          },
        },
      }),
    },
    safeParse: (v: unknown) => {
      const obj = v as Record<string, unknown>;
      if (typeof obj.count === "number") {
        return { success: true, data: obj };
      }
      return {
        success: false,
        error: {
          issues: [{
            path: ["count"],
            message: "expected number, received string",
          }],
        },
      };
    },
  };

  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/v3-schema" },
      version: "1.0.0",
      globalArguments: v3LikeSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: (_type, _name, _version, globalArguments) => {
      assertEquals(
        (globalArguments as Record<string, unknown>)?.count,
        42,
      );
      return Promise.resolve({
        id: "def-1",
        name: "my-model",
      } as unknown as Awaited<
        ReturnType<ModelCreateDeps["createAndSave"]>
      >);
    },
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/v3-schema",
      name: "my-model",
      globalArguments: { count: "42" },
    }),
  );

  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
});

Deno.test("modelCreate: refuses a literal value for a sensitive global arg and does not persist", async () => {
  let saved = false;
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/sensitive" },
      version: "1.0.0",
      globalArguments: z.object({
        apiKey: z.string().meta({ sensitive: true }),
        region: z.string(),
      }),
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: () => {
      saved = true;
      return Promise.resolve(
        { id: "def-1", name: "my-model" } as unknown as Awaited<
          ReturnType<ModelCreateDeps["createAndSave"]>
        >,
      );
    },
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/sensitive",
      name: "my-model",
      globalArguments: { apiKey: "SUPERSECRET123", region: "us-east-1" },
    }),
  );

  const last = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertStringIncludes(last.error.message, "apiKey");
  assertStringIncludes(last.error.message, "vault.get");
  // Fail-closed: the definition was never created/persisted.
  assertEquals(saved, false);
});

Deno.test("modelCreate: accepts a vault.get expression for a sensitive global arg", async () => {
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/sensitive" },
      version: "1.0.0",
      globalArguments: z.object({
        apiKey: z.string().meta({ sensitive: true }),
        region: z.string(),
      }),
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/sensitive",
      name: "my-model",
      globalArguments: {
        apiKey: "${{ vault.get('creds', 'apiKey') }}",
        region: "us-east-1",
      },
    }),
  );

  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
});

Deno.test("modelCreate: stores a record global arg given as a JSON string as a map (swamp-club#3286)", async () => {
  let stored: unknown;
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/record-args" },
      version: "1.0.0",
      globalArguments: z.object({
        labels: z.record(z.string(), z.string()).optional(),
      }),
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: (_type, _name, _version, globalArguments) => {
      stored = globalArguments;
      return Promise.resolve(
        { id: "def-1", name: "my-model" } as unknown as Awaited<
          ReturnType<ModelCreateDeps["createAndSave"]>
        >,
      );
    },
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/record-args",
      name: "my-model",
      globalArguments: { labels: '{"env":"prod"}' },
    }),
  );

  assertEquals(events[events.length - 1].kind, "completed");
  assertEquals(stored, { labels: { env: "prod" } });
});

Deno.test("modelCreate: accepts a sensitive record given as a JSON string of vault.get expressions (swamp-club#3286)", async () => {
  let stored: unknown;
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/sensitive-record" },
      version: "1.0.0",
      globalArguments: z.object({
        tokens: z.record(z.string(), z.string()).meta({ sensitive: true })
          .optional(),
      }),
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: (_type, _name, _version, globalArguments) => {
      stored = globalArguments;
      return Promise.resolve(
        { id: "def-1", name: "my-model" } as unknown as Awaited<
          ReturnType<ModelCreateDeps["createAndSave"]>
        >,
      );
    },
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/sensitive-record",
      name: "my-model",
      globalArguments: {
        tokens: `{"a":"\${{ vault.get('creds', 'a') }}"}`,
      },
    }),
  );

  assertEquals(events[events.length - 1].kind, "completed");
  assertEquals(stored, {
    tokens: { a: "${{ vault.get('creds', 'a') }}" },
  });
});

Deno.test("modelCreate: refuses a sensitive record JSON string that mixes a literal with a vault.get expression (swamp-club#3286)", async () => {
  let saved = false;
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/sensitive-record" },
      version: "1.0.0",
      globalArguments: z.object({
        tokens: z.record(z.string(), z.string()).meta({ sensitive: true })
          .optional(),
      }),
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: () => {
      saved = true;
      return Promise.resolve(
        { id: "def-1", name: "my-model" } as unknown as Awaited<
          ReturnType<ModelCreateDeps["createAndSave"]>
        >,
      );
    },
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/sensitive-record",
      name: "my-model",
      globalArguments: {
        tokens: `{"a":"\${{ vault.get('creds', 'a') }}","b":"SUPERSECRET123"}`,
      },
    }),
  );

  const last = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertStringIncludes(last.error.message, "tokens");
  assertEquals(saved, false);
});

Deno.test("modelCreate: accepts a vault.get expression for a CONSTRAINED sensitive field (ADV-3)", async () => {
  // the vault.get sentinel is far shorter than min(20); expression fields must
  // be stripped before schema validation or this is wrongly rejected
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/sensitive-constrained" },
      version: "1.0.0",
      globalArguments: z.object({
        apiKey: z.string().min(20).meta({ sensitive: true }),
      }),
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
  });

  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/sensitive-constrained",
      name: "my-model",
      globalArguments: { apiKey: "${{ vault.get('v', 'k') }}" },
    }),
  );

  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
});

Deno.test("modelCreate: yields validation error for an invalid name without resolving or saving", async () => {
  const cases = [
    { name: "shUpper", rule: "must be lowercase alphanumeric" },
    { name: "a".repeat(65), rule: "must be at most 64 characters" },
    { name: "../escape", rule: "path traversal" },
  ];
  for (const { name, rule } of cases) {
    const calls: string[] = [];
    const deps = makeDeps({
      resolveModelType: () => {
        calls.push("resolveModelType");
        return Promise.resolve(undefined);
      },
      findByNameGlobal: () => {
        calls.push("findByNameGlobal");
        return Promise.resolve(false);
      },
      createAndSave: () => {
        calls.push("createAndSave");
        return Promise.reject(new Error("must not be called"));
      },
    });

    const events = await collect<ModelCreateEvent>(
      modelCreate(createLibSwampContext(), deps, {
        typeArg: "aws/s3-bucket",
        name,
      }),
    );

    assertEquals(events.length, 2, name);
    assertEquals(events[0], { kind: "creating" });
    const last = events[1] as Extract<ModelCreateEvent, { kind: "error" }>;
    assertEquals(last.kind, "error", name);
    assertEquals(last.error.code, "validation_failed", name);
    assertStringIncludes(last.error.message, `Invalid behavior name: ${name}.`);
    assertStringIncludes(last.error.message, rule);
    assertEquals(calls, [], name);
  }
});

Deno.test("modelCreate: records the principal on the span only when given", async () => {
  await withCapturedSpans(async (spans) => {
    await collect<ModelCreateEvent>(
      modelCreate(createLibSwampContext(), makeDeps(), {
        typeArg: "aws/s3-bucket",
        name: "my-model",
        principalId: "user:alice",
      }),
    );
    const span = findSpan(spans, "swamp.model.create");
    assertEquals(span.attributes["model.name"], "my-model");
    assertEquals(span.attributes["auth.principal.id"], "user:alice");
  });
  await withCapturedSpans(async (spans) => {
    await collect<ModelCreateEvent>(
      modelCreate(createLibSwampContext(), makeDeps(), {
        typeArg: "aws/s3-bucket",
        name: "my-model",
      }),
    );
    const span = findSpan(spans, "swamp.model.create");
    assertEquals(span.attributes["auth.principal.id"], undefined);
  });
});

Deno.test("modelCreate: a refinement that echoes a sensitive global argument into an issue beside it is described in Zod's words (swamp-club#3681)", async () => {
  const globalArgsSchema = z.object({
    apiKey: z.string().meta({ sensitive: true }),
    confirm: z.string().optional(),
  }).superRefine((v, ctx) => {
    ctx.addIssue({
      code: "custom",
      path: ["confirm"],
      message: `confirm must equal ${v.apiKey}`,
    });
  });
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/echoing" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
  });
  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/echoing",
      name: "my-model",
      globalArguments: { apiKey: "hunter2-long", confirm: "x" },
    }),
  );
  const last = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertStringIncludes(last.error.message, "confirm: Invalid input");
  assertEquals(last.error.message.includes("hunter2-long"), false);
});

Deno.test("modelCreate: a schema that throws while parsing a sensitive global argument has its message withheld (swamp-club#3681)", async () => {
  const globalArgsSchema = z.object({
    apiKey: z.string().meta({ sensitive: true }).transform((text): string => {
      throw new TypeError(`normalized key rejected: ${text.toUpperCase()}`);
    }),
  });
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/throwing" },
      version: "1.0.0",
      globalArguments: globalArgsSchema,
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
  });
  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/throwing",
      name: "my-model",
      globalArguments: { apiKey: "hunter2-long" },
    }),
  );
  const last = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertEquals(last.error.code, "validation_failed");
  assertStringIncludes(
    last.error.message,
    "the schema threw TypeError while parsing them, and its message is withheld",
  );
  assertEquals(last.error.message.includes("HUNTER2-LONG"), false);
});

async function globalArgumentsError(count: number): Promise<string> {
  const deps = makeDeps({
    getModelDef: () => ({
      type: { normalized: "test/list-globals" },
      version: "1.0.0",
      globalArguments: z.object({ names: z.array(z.string()) }),
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
  });
  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), deps, {
      typeArg: "test/list-globals",
      name: "my-model",
      globalArguments: { names: Array(count).fill({}) },
    }),
  );
  const last = events.at(-1) as Extract<ModelCreateEvent, { kind: "error" }>;
  assertEquals(last.kind, "error");
  return last.error.message;
}

Deno.test("modelCreate: global argument issues are all named under the trusted policy", async () => {
  const message = await globalArgumentsError(3);
  assertStringIncludes(message, "names.0");
  assertStringIncludes(message, "names.2");
});

Deno.test("modelCreate: under the untrusted policy global arguments stop at the first failing element", async () => {
  const restore = setProcessArgumentParsePolicy("untrusted");
  try {
    const message = await globalArgumentsError(100_000);
    assertStringIncludes(message, "names.0");
    assertEquals(message.includes("names.1"), false);
  } finally {
    restore();
  }
});

function requiredGlobalsDeps(
  saved: { globalArguments?: Record<string, unknown> },
): ModelCreateDeps {
  return makeDeps({
    getModelDef: () => ({
      type: { normalized: "@acme/proxmox" },
      version: "2026.12.05.1",
      globalArguments: z.object({
        host: z.string(),
        user: z.string(),
        port: z.number().default(8006),
      }),
      methods: {},
      resources: {},
    } as unknown as ModelDefinition),
    createAndSave: (_type, _name, _version, globalArguments) => {
      saved.globalArguments = globalArguments;
      return Promise.resolve({
        id: "def-1",
        name: "pve",
      } as unknown as Awaited<
        ReturnType<ModelCreateDeps["createAndSave"]>
      >);
    },
  });
}

Deno.test("modelCreate: with no global arguments on a type that requires some, creates and names the missing ones without pinning defaults", async () => {
  const saved: { globalArguments?: Record<string, unknown> } = {};
  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), requiredGlobalsDeps(saved), {
      typeArg: "@acme/proxmox",
      name: "pve",
    }),
  );
  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.missingGlobalArguments, ["host", "user"]);
  assertEquals(saved.globalArguments, undefined);
});

Deno.test("modelCreate: a partial literal global argument set is still refused", async () => {
  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), requiredGlobalsDeps({}), {
      typeArg: "@acme/proxmox",
      name: "pve",
      globalArguments: { user: "root" },
    }),
  );
  const last = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "error" }
  >;
  assertEquals(last.kind, "error");
  assertStringIncludes(
    last.error.message,
    "host: Invalid input: expected string, received undefined",
  );
});

Deno.test("modelCreate: an expression-bearing global argument set names the absent required ones", async () => {
  const saved: { globalArguments?: Record<string, unknown> } = {};
  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), requiredGlobalsDeps(saved), {
      typeArg: "@acme/proxmox",
      name: "pve",
      globalArguments: { user: "${{ inputs.user }}" },
    }),
  );
  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals(completed.data.missingGlobalArguments, ["host"]);
  assertEquals(saved.globalArguments, { user: "${{ inputs.user }}" });
});

Deno.test("modelCreate: a complete global argument set reports nothing missing", async () => {
  const events = await collect<ModelCreateEvent>(
    modelCreate(createLibSwampContext(), requiredGlobalsDeps({}), {
      typeArg: "@acme/proxmox",
      name: "pve",
      globalArguments: { host: "pve.local", user: "root" },
    }),
  );
  const completed = events[events.length - 1] as Extract<
    ModelCreateEvent,
    { kind: "completed" }
  >;
  assertEquals(completed.kind, "completed");
  assertEquals("missingGlobalArguments" in completed.data, false);
});

Deno.test("modelCreate: saves and reports the requested tags, and refuses one it cannot store", async () => {
  const saved: unknown[] = [];
  const deps = makeDeps({
    createAndSave: (_type, name, _version, _globals, tags) => {
      saved.push(tags);
      return Promise.resolve(
        { id: "def-1", name, tags } as unknown as Awaited<
          ReturnType<ModelCreateDeps["createAndSave"]>
        >,
      );
    },
  });
  const create = async (tags: Record<string, string>) =>
    (await collect<ModelCreateEvent>(
      modelCreate(createLibSwampContext(), deps, {
        typeArg: "aws/s3-bucket",
        name: "my-model",
        tags,
      }),
    )).at(-1);

  const completed = await create({ env: "prod" });
  assertEquals(completed?.kind, "completed");
  if (completed?.kind === "completed") {
    assertEquals(completed.data.tags, { env: "prod" });
  }
  assertEquals(saved, [{ env: "prod" }]);

  const refused = await create({ "_swamp.kind": "x" });
  assertEquals(refused?.kind, "error");
  assertEquals(saved.length, 1);
});

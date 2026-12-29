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
  executeReports,
  filterReports,
  sanitizeReportNameForData,
} from "./report_execution_service.ts";
import type { ReportDefinition } from "./report.ts";
import type { ReportContext } from "./report_context.ts";
import type { ReportSelection } from "./report_selection.ts";
import type {
  ReportEventCallback,
  ReportFilterOptions,
} from "./report_execution_service.ts";
import { ReportRegistry } from "./report_registry.ts";
import type { MethodReportContext } from "./report_context.ts";
import { ModelType } from "../models/model_type.ts";
import type { DataHandle } from "../models/model.ts";
import { generateDataId } from "../data/mod.ts";

function makeReport(
  scope: "method" | "model" | "workflow" = "method",
  labels?: string[],
): ReportDefinition {
  return {
    description: `Test ${scope} report`,
    scope,
    labels,
    execute(_context: ReportContext) {
      return Promise.resolve({ markdown: "# Test", json: { test: true } });
    },
  };
}

function makeReportEntry(
  name: string,
  scope: "method" | "model" | "workflow" = "method",
  labels?: string[],
) {
  return { name, report: makeReport(scope, labels) };
}

Deno.test("filterReports - returns model-type default reports when provided", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
  ];
  const result = filterReports(
    reports,
    "method",
    undefined,
    {},
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 2);
});

Deno.test("filterReports - only model-type defaults are candidates", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
    makeReportEntry("c", "method"),
  ];
  const result = filterReports(
    reports,
    "method",
    undefined,
    {},
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 2);
  assertEquals(result.map((r) => r.name).sort(), ["a", "b"]);
});

Deno.test("filterReports - without modelTypeReports only require are candidates", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
  ];
  const result = filterReports(reports, "method", undefined, {});
  assertEquals(result.length, 0);
});

Deno.test("filterReports - require adds to candidates without modelTypeReports", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
  ];
  const selection: ReportSelection = {
    require: ["a"],
  };
  const result = filterReports(reports, "method", selection, {});
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "a");
});

Deno.test("filterReports - filters by scope", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "model"),
    makeReportEntry("c", "workflow"),
  ];
  const result = filterReports(
    reports,
    "method",
    undefined,
    {},
    undefined,
    ["a", "b", "c"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "a");
});

Deno.test("filterReports - definition-level skip always wins", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
  ];
  const selection: ReportSelection = {
    skip: ["a"],
  };
  const result = filterReports(
    reports,
    "method",
    selection,
    {},
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "b");
});

Deno.test("filterReports - definition-level skip wins over require", () => {
  const reports = [
    makeReportEntry("a", "method"),
  ];
  const selection: ReportSelection = {
    require: ["a"],
    skip: ["a"],
  };
  const result = filterReports(
    reports,
    "method",
    selection,
    {},
    undefined,
    ["a"],
  );
  assertEquals(result.length, 0);
});

Deno.test("filterReports - required reports immune to CLI skip flags", () => {
  const reports = [
    makeReportEntry("a", "method", ["cost"]),
    makeReportEntry("b", "method", ["cost"]),
  ];
  const selection: ReportSelection = {
    require: ["a"],
  };
  const filter: ReportFilterOptions = {
    skipReportNames: ["a"],
    skipReportLabels: ["cost"],
  };
  const result = filterReports(
    reports,
    "method",
    selection,
    filter,
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "a");
});

Deno.test("filterReports - skipAllReports still allows required", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
  ];
  const selection: ReportSelection = {
    require: ["a"],
  };
  const filter: ReportFilterOptions = {
    skipAllReports: true,
  };
  const result = filterReports(
    reports,
    "method",
    selection,
    filter,
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "a");
});

Deno.test("filterReports - CLI skip by name", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
  ];
  const filter: ReportFilterOptions = {
    skipReportNames: ["a"],
  };
  const result = filterReports(
    reports,
    "method",
    undefined,
    filter,
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "b");
});

Deno.test("filterReports - CLI skip by label", () => {
  const reports = [
    makeReportEntry("a", "method", ["cost"]),
    makeReportEntry("b", "method", ["audit"]),
  ];
  const filter: ReportFilterOptions = {
    skipReportLabels: ["cost"],
  };
  const result = filterReports(
    reports,
    "method",
    undefined,
    filter,
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "b");
});

Deno.test("filterReports - inclusion filter by name", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
    makeReportEntry("c", "method"),
  ];
  const filter: ReportFilterOptions = {
    reportNames: ["b"],
  };
  const result = filterReports(
    reports,
    "method",
    undefined,
    filter,
    undefined,
    ["a", "b", "c"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "b");
});

Deno.test("filterReports - inclusion filter by label", () => {
  const reports = [
    makeReportEntry("a", "method", ["cost"]),
    makeReportEntry("b", "method", ["audit"]),
    makeReportEntry("c", "method", ["cost", "audit"]),
  ];
  const filter: ReportFilterOptions = {
    reportLabels: ["cost"],
  };
  const result = filterReports(
    reports,
    "method",
    undefined,
    filter,
    undefined,
    ["a", "b", "c"],
  );
  assertEquals(result.length, 2);
  assertEquals(result.map((r) => r.name).sort(), ["a", "c"]);
});

Deno.test("filterReports - method scoping from YAML", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
  ];
  const selection: ReportSelection = {
    require: [
      { name: "a", methods: ["create", "update"] },
      "b",
    ],
  };
  const result = filterReports(
    reports,
    "method",
    selection,
    {},
    "delete",
    ["a", "b"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "b");
});

Deno.test("filterReports - method scoping includes matching method", () => {
  const reports = [
    makeReportEntry("a", "method"),
  ];
  const selection: ReportSelection = {
    require: [{ name: "a", methods: ["create", "update"] }],
  };
  const result = filterReports(
    reports,
    "method",
    selection,
    {},
    "create",
    ["a"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "a");
});

Deno.test("filterReports - require adds reports beyond model-type defaults", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
    makeReportEntry("c", "method"),
  ];
  const selection: ReportSelection = {
    require: ["c"],
  };
  const result = filterReports(
    reports,
    "method",
    selection,
    {},
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 3);
  assertEquals(result.map((r) => r.name).sort(), ["a", "b", "c"]);
});

Deno.test("filterReports - skip removes from model-type defaults", () => {
  const reports = [
    makeReportEntry("a", "method"),
    makeReportEntry("b", "method"),
  ];
  const selection: ReportSelection = {
    skip: ["a"],
  };
  const result = filterReports(
    reports,
    "method",
    selection,
    {},
    undefined,
    ["a", "b"],
  );
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "b");
});

Deno.test("sanitizeReportNameForData - strips @ and replaces / with -", () => {
  assertEquals(
    sanitizeReportNameForData("@adam/cfgmgmt-workflow-summary"),
    "adam-cfgmgmt-workflow-summary",
  );
});

Deno.test("sanitizeReportNameForData - handles backslashes", () => {
  assertEquals(
    sanitizeReportNameForData("@org\\report"),
    "org-report",
  );
});

Deno.test("sanitizeReportNameForData - collapses double dots", () => {
  assertEquals(
    sanitizeReportNameForData("foo..bar"),
    "foo.bar",
  );
});

Deno.test("sanitizeReportNameForData - strips null bytes", () => {
  assertEquals(
    sanitizeReportNameForData("foo\0bar"),
    "foobar",
  );
});

Deno.test("sanitizeReportNameForData - passes through simple names unchanged", () => {
  assertEquals(
    sanitizeReportNameForData("cost-report"),
    "cost-report",
  );
});

Deno.test("sanitizeReportNameForData - handles nested path report names", () => {
  assertEquals(
    sanitizeReportNameForData("@webframp/aws/cost-report"),
    "webframp-aws-cost-report",
  );
});

function createInMemoryDataRepo() {
  const saved: Array<{
    name: string;
    tags: Record<string, string>;
    content: string;
  }> = [];

  return {
    repo: {
      nextId: () => generateDataId(),
      findByName: () => Promise.resolve(null),
      listVersions: () => Promise.resolve([]),
      save: (
        _type: ModelType,
        _modelId: string,
        data: { name: string; tags: Record<string, string> },
        content: Uint8Array,
      ) => {
        saved.push({
          name: data.name,
          tags: { ...data.tags },
          content: new TextDecoder().decode(content),
        });
        return Promise.resolve({ version: 1 });
      },
      findAllForModel: () => Promise.resolve([]),
      findAllGlobal: () => Promise.resolve([]),
      findById: () => Promise.resolve(null),
      append: () => Promise.resolve(),
      stream: async function* () {},
      getContent: () => Promise.resolve(null),
      getPath: () => "",
      getContentPath: () => "",
      delete: () => Promise.resolve(),
      deleteVersion: () => Promise.resolve(),
      gc: () => Promise.resolve({ deleted: 0 }),
    },
    saved,
  };
}

Deno.test("executeReports - varySuffix appends to data names", async () => {
  const registry = new ReportRegistry();
  registry.register("test-report", makeReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: {},
    methodName: "run",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  const selection: ReportSelection = { require: ["test-report"] };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    selection,
    {},
    undefined,
    "run",
    undefined,
    "iteration-1",
  );

  assertEquals(saved.length, 2);
  assertStringIncludes(saved[0].name, "iteration-1");
  assertStringIncludes(saved[1].name, "iteration-1");
  assertEquals(saved[0].name, "report-test-report-iteration-1");
  assertEquals(saved[1].name, "report-test-report-iteration-1-json");
});

Deno.test("executeReports - varySuffix included as tag", async () => {
  const registry = new ReportRegistry();
  registry.register("tag-test", makeReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: {},
    methodName: "run",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["tag-test"] },
    {},
    undefined,
    "run",
    undefined,
    "dev",
  );

  assertEquals(saved[0].tags.varySuffix, "dev");
  assertEquals(saved[1].tags.varySuffix, "dev");
});

function makeReportContext(
  scope: "method" | "model",
  repo: unknown,
  methodName: string,
): ReportContext {
  return {
    scope,
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType: ModelType.create("test/model"),
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: {},
    methodName,
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };
}

Deno.test("executeReports: a method-scope report records the method that wrote it", async () => {
  const registry = new ReportRegistry();
  registry.register("method-tag", makeReport("method"));
  const { repo, saved } = createInMemoryDataRepo();

  await executeReports(
    registry,
    makeReportContext("method", repo, "fetch_files"),
    ModelType.create("test/model"),
    "test-id",
    { require: ["method-tag"] },
    {},
    undefined,
    "fetch_files",
  );

  assertEquals(saved.length, 2);
  assertEquals(saved[0].tags.methodName, "fetch_files");
  assertEquals(saved[1].tags.methodName, "fetch_files");
});

Deno.test("executeReports: a model-scope report carries no method tag", async () => {
  const registry = new ReportRegistry();
  registry.register("model-tag", makeReport("model"));
  const { repo, saved } = createInMemoryDataRepo();

  await executeReports(
    registry,
    makeReportContext("model", repo, "fetch_files"),
    ModelType.create("test/model"),
    "test-id",
    { require: ["model-tag"] },
    {},
    undefined,
    "fetch_files",
  );

  assertEquals(saved.length, 2);
  assertEquals(saved[0].tags.methodName, undefined);
  assertEquals(saved[1].tags.methodName, undefined);
});

Deno.test("executeReports: a missing required method report's error artifact records the method", async () => {
  const registry = new ReportRegistry();
  const { repo, saved } = createInMemoryDataRepo();

  await executeReports(
    registry,
    makeReportContext("method", repo, "fetch_overview"),
    ModelType.create("test/model"),
    "test-id",
    { require: ["absent-report"] },
    {},
    undefined,
    "fetch_overview",
  );

  assertEquals(saved.length, 2);
  assertEquals(saved[0].tags.methodName, "fetch_overview");
});

Deno.test("executeReports - without varySuffix uses base name", async () => {
  const registry = new ReportRegistry();
  registry.register("no-vary", makeReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: {},
    methodName: "run",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["no-vary"] },
    {},
    undefined,
    "run",
  );

  assertEquals(saved[0].name, "report-no-vary");
  assertEquals(saved[1].name, "report-no-vary-json");
  assertEquals(saved[0].tags.varySuffix, undefined);
});

Deno.test("executeReports - varySuffix with scoped report name sanitization", async () => {
  const registry = new ReportRegistry();
  registry.register("@adam/state-report", makeReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: {},
    methodName: "run",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@adam/state-report"] },
    {},
    undefined,
    "run",
    undefined,
    "2",
  );

  assertEquals(saved[0].name, "report-adam-state-report-2");
  assertEquals(saved[1].name, "report-adam-state-report-2-json");
});

Deno.test("executeReports - events include varySuffix data handles", async () => {
  const registry = new ReportRegistry();
  registry.register("event-test", makeReport("method"));

  const { repo } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: {},
    methodName: "run",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  const completedHandles: DataHandle[][] = [];
  const events = {
    onReportStarted: () => {},
    onReportCompleted: (
      _name: string,
      _scope: string,
      _markdown: string,
      _json: Record<string, unknown>,
      dataHandles: DataHandle[],
    ) => {
      completedHandles.push(dataHandles);
    },
    onReportFailed: () => {},
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["event-test"] },
    {},
    events,
    "run",
    undefined,
    "host-a",
  );

  assertEquals(completedHandles.length, 1);
  const handles = completedHandles[0];
  assertEquals(handles.length, 2);
  assertStringIncludes(handles[0].name, "host-a");
  assertStringIncludes(handles[1].name, "host-a");
});

import type { WorkflowReportContext } from "./report_context.ts";
import { modelRegistry } from "../models/model.ts";
import { z } from "zod";

function makeRedactionCapturingReport(
  globalArgs: Record<string, unknown>,
  methodArgs: Record<string, unknown>,
): {
  report: ReportDefinition;
  getResults: () => {
    redactedGlobal: Record<string, unknown>;
    redactedMethod: Record<string, unknown>;
  } | null;
} {
  let capturedResults: {
    redactedGlobal: Record<string, unknown>;
    redactedMethod: Record<string, unknown>;
  } | null = null;

  const report: ReportDefinition = {
    description: "Captures redactSensitiveArgs behavior",
    scope: "method",
    execute(context: ReportContext) {
      if (context.scope !== "method") {
        throw new Error("Expected method context");
      }
      const redact = context.redactSensitiveArgs;
      capturedResults = {
        redactedGlobal: redact ? redact(globalArgs, "global") : globalArgs,
        redactedMethod: redact ? redact(methodArgs, "method") : methodArgs,
      };
      return Promise.resolve({
        markdown: "# Redaction Test",
        json: capturedResults,
      });
    },
  };

  return { report, getResults: () => capturedResults };
}

function registerSensitiveModel(suffix: string): ModelType {
  const typeName = `@test-redact/sensitive-${suffix}`;
  const modelType = ModelType.create(typeName);
  if (!modelRegistry.has(modelType)) {
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({
        region: z.string(),
        apiKey: z.string().meta({ sensitive: true }),
      }),
      methods: {
        deploy: {
          description: "test deploy",
          arguments: z.object({
            target: z.string(),
            password: z.string().meta({ sensitive: true }),
          }),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
  }
  return modelType;
}

Deno.test("buildRedactSensitiveArgs: redacts sensitive global args", async () => {
  const modelType = registerSensitiveModel("global");
  const globalArgs = { region: "us-east-1", apiKey: "sk-secret-12345" };
  const methodArgs = { target: "prod", password: "hunter2" };
  const { report, getResults } = makeRedactionCapturingReport(
    globalArgs,
    methodArgs,
  );

  const registry = new ReportRegistry();
  registry.register("redaction-test-global", report);

  const { repo } = createInMemoryDataRepo();

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs,
    methodArgs,
    methodName: "deploy",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["redaction-test-global"] },
    {},
    undefined,
    "deploy",
  );

  const results = getResults();
  assertEquals(results !== null, true);
  assertEquals(results!.redactedGlobal.apiKey, "***");
  assertEquals(results!.redactedGlobal.region, "us-east-1");
});

Deno.test("buildRedactSensitiveArgs: redacts sensitive method args", async () => {
  const modelType = registerSensitiveModel("method");
  const globalArgs = { region: "us-east-1", apiKey: "sk-secret-12345" };
  const methodArgs = { target: "prod", password: "hunter2" };
  const { report, getResults } = makeRedactionCapturingReport(
    globalArgs,
    methodArgs,
  );

  const registry = new ReportRegistry();
  registry.register("redaction-test-method", report);

  const { repo } = createInMemoryDataRepo();

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs,
    methodArgs,
    methodName: "deploy",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["redaction-test-method"] },
    {},
    undefined,
    "deploy",
  );

  const results = getResults();
  assertEquals(results !== null, true);
  assertEquals(results!.redactedMethod.password, "***");
  assertEquals(results!.redactedMethod.target, "prod");
});

Deno.test("buildRedactSensitiveArgs: returns args unchanged for model without sensitive fields", async () => {
  const typeName = "@test-redact/no-sensitive";
  const modelType = ModelType.create(typeName);
  if (!modelRegistry.has(modelType)) {
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({
        region: z.string(),
      }),
      methods: {
        run: {
          description: "test run",
          arguments: z.object({
            target: z.string(),
          }),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
  }

  const globalArgs = { region: "us-east-1" };
  const methodArgs = { target: "prod" };
  const { report, getResults } = makeRedactionCapturingReport(
    globalArgs,
    methodArgs,
  );

  const registry = new ReportRegistry();
  registry.register("redaction-test-none", report);

  const { repo } = createInMemoryDataRepo();

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs,
    methodArgs,
    methodName: "run",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["redaction-test-none"] },
    {},
    undefined,
    "run",
  );

  const results = getResults();
  assertEquals(results !== null, true);
  assertEquals(results!.redactedGlobal.region, "us-east-1");
  assertEquals(results!.redactedMethod.target, "prod");
});

Deno.test("buildRedactSensitiveArgs: returns args unchanged for workflow scope", async () => {
  const typeName = "@test-redact/workflow-scope";
  const modelType = ModelType.create(typeName);
  if (!modelRegistry.has(modelType)) {
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({
        apiKey: z.string().meta({ sensitive: true }),
      }),
      methods: {
        run: {
          description: "test",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
  }

  const globalArgs = { apiKey: "sk-secret" };
  let capturedResult: Record<string, unknown> | null = null;

  const workflowReport: ReportDefinition = {
    description: "Workflow scope redaction test",
    scope: "workflow",
    execute(context: ReportContext) {
      const redact = context.redactSensitiveArgs;
      capturedResult = redact ? redact(globalArgs, "global") : globalArgs;
      return Promise.resolve({
        markdown: "# Test",
        json: capturedResult,
      });
    },
  };

  const registry = new ReportRegistry();
  registry.register("wf-redact-test", workflowReport);

  const { repo } = createInMemoryDataRepo();

  const context: WorkflowReportContext = {
    scope: "workflow",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as WorkflowReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    workflowId: "wf-1",
    workflowRunId: "run-1",
    workflowName: "test-workflow",
    workflowStatus: "succeeded",
    stepExecutions: [],
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["wf-redact-test"] },
    {},
    undefined,
    undefined,
    undefined,
  );

  assertEquals(capturedResult !== null, true);
  assertEquals(capturedResult!.apiKey, "sk-secret");
});

Deno.test("buildRedactSensitiveArgs: redacts all values when model type not in registry", async () => {
  const unknownType = ModelType.create("@test-redact/unknown-type-fallback");
  const globalArgs = { region: "us-east-1", apiKey: "sk-secret" };
  const methodArgs = { target: "prod" };
  const { report, getResults } = makeRedactionCapturingReport(
    globalArgs,
    methodArgs,
  );

  const registry = new ReportRegistry();
  registry.register("redaction-test-unknown", report);

  const { repo } = createInMemoryDataRepo();

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType: unknownType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs,
    methodArgs,
    methodName: "deploy",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    unknownType,
    "test-id",
    { require: ["redaction-test-unknown"] },
    {},
    undefined,
    "deploy",
  );

  const results = getResults();
  assertEquals(results !== null, true);
  assertEquals(results!.redactedGlobal.region, "***");
  assertEquals(results!.redactedGlobal.apiKey, "***");
  assertEquals(results!.redactedMethod.target, "***");
});

Deno.test("buildRedactSensitiveArgs: redacts all method args when method not found on model", async () => {
  const typeName = "@test-redact/missing-method";
  const modelType = ModelType.create(typeName);
  if (!modelRegistry.has(modelType)) {
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      methods: {
        run: {
          description: "only method",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
  }

  const methodArgs = { token: "api-token-123" };
  const { report, getResults } = makeRedactionCapturingReport(
    {},
    methodArgs,
  );

  const registry = new ReportRegistry();
  registry.register("redaction-test-missing-method", report);

  const { repo } = createInMemoryDataRepo();

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs,
    methodName: "nonexistent",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["redaction-test-missing-method"] },
    {},
    undefined,
    "nonexistent",
  );

  const results = getResults();
  assertEquals(results !== null, true);
  assertEquals(results!.redactedMethod.token, "***");
});

function makeMethodContext(
  repo: ReturnType<typeof createInMemoryDataRepo>["repo"],
  modelType: ModelType,
): MethodReportContext {
  return {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: {},
    methodName: "run",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };
}

function createRegistryWithLazyReport(
  typeName: string,
  scope: "method" | "model" | "workflow" = "method",
): { registry: ReportRegistry; loaderCallCount: { value: number } } {
  const registry = new ReportRegistry();
  registry.registerLazy({
    type: typeName,
    bundlePath: `/tmp/fake-bundles/${typeName}.js`,
    sourcePath: `/tmp/fake-sources/${typeName}.ts`,
    version: "2026.04.11.1",
  });

  const loaderCallCount = { value: 0 };
  registry.setTypeLoader((type) => {
    loaderCallCount.value++;
    registry.promoteFromLazy(type, makeReport(scope));
    return Promise.resolve();
  });

  return { registry, loaderCallCount };
}

Deno.test("executeReports: promotes lazy report named in selection.require", async () => {
  const { registry, loaderCallCount } = createRegistryWithLazyReport(
    "@test/lazy-method",
  );
  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/lazy-method"] },
    {},
    undefined,
    "run",
    undefined,
  );

  assertEquals(loaderCallCount.value, 1);
  assertEquals(summary.failures, 0);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].name, "@test/lazy-method");
  assertEquals(summary.results[0].success, true);
  assertEquals(saved.length, 2);
  assertStringIncludes(saved[0].name, "test-lazy-method");
});

Deno.test("executeReports: promotes lazy report from modelTypeReports defaults", async () => {
  const { registry, loaderCallCount } = createRegistryWithLazyReport(
    "@test/lazy-default",
  );
  const { repo } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    undefined,
    {},
    undefined,
    "run",
    ["@test/lazy-default"],
  );

  assertEquals(loaderCallCount.value, 1);
  assertEquals(summary.failures, 0);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].name, "@test/lazy-default");
  assertEquals(summary.results[0].success, true);
});

Deno.test("executeReports: handles ReportRef object form in require", async () => {
  const { registry, loaderCallCount } = createRegistryWithLazyReport(
    "@test/lazy-ref",
  );
  const { repo } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: [{ name: "@test/lazy-ref", methods: ["run"] }] },
    {},
    undefined,
    "run",
    undefined,
  );

  assertEquals(loaderCallCount.value, 1);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].name, "@test/lazy-ref");
  assertEquals(summary.results[0].success, true);
});

Deno.test("executeReports: ensureTypeLoaded failure fails loudly", async () => {
  const registry = new ReportRegistry();
  registry.registerLazy({
    type: "@test/lazy-broken",
    bundlePath: "/tmp/fake-bundles/broken.js",
    sourcePath: "/tmp/fake-sources/broken.ts",
    version: "2026.04.11.1",
  });
  registry.setTypeLoader(() => {
    return Promise.reject(new Error("bundle import failed"));
  });

  const { repo } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  let caught: Error | undefined;
  try {
    await executeReports(
      registry,
      context,
      modelType,
      "test-id",
      { require: ["@test/lazy-broken"] },
      {},
      undefined,
      "run",
      undefined,
    );
  } catch (err) {
    caught = err as Error;
  }

  assertEquals(caught !== undefined, true);
  assertStringIncludes(caught!.message, "bundle import failed");
});

Deno.test("executeReports: already-loaded reports are not re-promoted", async () => {
  const registry = new ReportRegistry();
  registry.register("@test/already-loaded", makeReport("method"));

  let loaderCalled = false;
  registry.setTypeLoader(() => {
    loaderCalled = true;
    return Promise.reject(new Error("type loader should not be called"));
  });

  const { repo } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/already-loaded"] },
    {},
    undefined,
    "run",
    undefined,
  );

  assertEquals(loaderCalled, false);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].success, true);
});

Deno.test("buildRedactSensitiveArgs: redacts array-typed sensitive method args to ***", async () => {
  const typeName = "@test-redact/sensitive-array";
  const modelType = ModelType.create(typeName);
  if (!modelRegistry.has(modelType)) {
    modelRegistry.register({
      type: modelType,
      version: "2026.01.01.1",
      globalArguments: z.object({}),
      methods: {
        exec: {
          description: "test exec",
          arguments: z.object({
            command: z.array(z.string()).meta({ sensitive: true }),
            name: z.string(),
          }),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      },
    });
  }

  const methodArgs = {
    command: ["sh", "-c", "echo TOKEN_HERE | base64 -d"],
    name: "test-step",
  };
  const { report, getResults } = makeRedactionCapturingReport({}, methodArgs);

  const registry = new ReportRegistry();
  registry.register("redaction-test-array", report);
  const { repo } = createInMemoryDataRepo();

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    globalArgs: {},
    methodArgs,
    methodName: "exec",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["redaction-test-array"] },
    {},
    undefined,
    "exec",
  );

  const results = getResults();
  assertEquals(results !== null, true);
  assertEquals(results!.redactedMethod.command, "***");
  assertEquals(results!.redactedMethod.name, "test-step");
});

function makeThrowingReport(
  scope: "method" | "model" | "workflow" = "method",
  errorMessage = "report threw",
): ReportDefinition {
  return {
    description: `Throwing ${scope} report`,
    scope,
    execute(_context: ReportContext) {
      return Promise.reject(new Error(errorMessage));
    },
  };
}

Deno.test("executeReports: persists fallback error artifact when execute() throws", async () => {
  const registry = new ReportRegistry();
  registry.register(
    "@test/throwing",
    makeThrowingReport("method", "gate tripped"),
  );

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/throwing"] },
    {},
    undefined,
    "run",
  );

  assertEquals(summary.failures, 1);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].success, false);
  assertEquals(summary.results[0].error, "gate tripped");

  assertEquals(saved.length, 2);
  assertEquals(saved[0].name, "report-test-throwing");
  assertEquals(saved[1].name, "report-test-throwing-json");

  assertStringIncludes(saved[0].content, "Report Error: @test/throwing");
  assertStringIncludes(saved[0].content, "gate tripped");

  const json = JSON.parse(saved[1].content);
  assertEquals(json.error, true);
  assertEquals(json.reportName, "@test/throwing");
  assertEquals(json.message, "gate tripped");
});

Deno.test("executeReports: error result includes data handles from fallback", async () => {
  const registry = new ReportRegistry();
  registry.register("@test/throwing-handles", makeThrowingReport("method"));

  const { repo } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/throwing-handles"] },
    {},
    undefined,
    "run",
  );

  assertEquals(summary.results[0].success, false);
  assertEquals(summary.results[0].dataHandles !== undefined, true);
  assertEquals(summary.results[0].dataHandles!.length, 2);
});

Deno.test("executeReports: onReportFailed callback receives data handles", async () => {
  const registry = new ReportRegistry();
  registry.register("@test/throwing-cb", makeThrowingReport("method"));

  const { repo } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  let failedHandles: DataHandle[] | undefined;
  const events = {
    onReportStarted: () => {},
    onReportCompleted: () => {},
    onReportFailed: (
      _name: string,
      _scope: string,
      _error: string,
      dataHandles?: DataHandle[],
    ) => {
      failedHandles = dataHandles;
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/throwing-cb"] },
    {},
    events,
    "run",
  );

  assertEquals(failedHandles !== undefined, true);
  assertEquals(failedHandles!.length, 2);
});

Deno.test("executeReports: unresolvable required report fails loudly", async () => {
  const registry = new ReportRegistry();

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  let failedName: string | undefined;
  let failedError: string | undefined;
  let failedHandles: DataHandle[] | undefined;
  const events = {
    onReportStarted: () => {},
    onReportCompleted: () => {},
    onReportFailed: (
      name: string,
      _scope: string,
      error: string,
      dataHandles?: DataHandle[],
    ) => {
      failedName = name;
      failedError = error;
      failedHandles = dataHandles;
    },
  };

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/missing"] },
    {},
    events,
    "run",
  );

  assertEquals(summary.failures, 1);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].name, "@test/missing");
  assertEquals(summary.results[0].success, false);
  assertStringIncludes(summary.results[0].error!, "Required report not found");

  assertEquals(failedName, "@test/missing");
  assertStringIncludes(failedError!, "Required report not found");
  assertEquals(failedHandles !== undefined, true);

  assertEquals(saved.length, 2);
  assertEquals(saved[0].name, "report-test-missing");
  assertEquals(saved[1].name, "report-test-missing-json");
  assertStringIncludes(saved[0].content, "Required report not found");
});

Deno.test("executeReports: unresolvable require suppressed when emitUnresolvableRequireFailures is false", async () => {
  const registry = new ReportRegistry();

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/missing"] },
    {},
    undefined,
    "run",
    undefined,
    undefined,
    false,
  );

  assertEquals(summary.failures, 0);
  assertEquals(summary.results.length, 0);
  assertEquals(saved.length, 0);
});

Deno.test("executeReports: unresolvable require exempt when also in skip", async () => {
  const registry = new ReportRegistry();

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/missing"], skip: ["@test/missing"] },
    {},
    undefined,
    "run",
  );

  assertEquals(summary.failures, 0);
  assertEquals(summary.results.length, 0);
  assertEquals(saved.length, 0);
});

Deno.test("executeReports: sibling reports still run when a required report is unresolvable", async () => {
  const registry = new ReportRegistry();
  registry.register("@test/present", makeReport("method"));

  const { repo } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/missing", "@test/present"] },
    {},
    undefined,
    "run",
  );

  assertEquals(summary.failures, 1);
  assertEquals(summary.results.length, 2);
  const missing = summary.results.find((r) => r.name === "@test/missing");
  const present = summary.results.find((r) => r.name === "@test/present");
  assertEquals(missing?.success, false);
  assertEquals(present?.success, true);
});

Deno.test("executeReports: unresolvable require failure survives artifact persistence errors", async () => {
  const registry = new ReportRegistry();

  const modelType = ModelType.create("test/model");
  const brokenRepo = {
    nextId: () => generateDataId(),
    findByName: () => Promise.resolve(null),
    listVersions: () => Promise.resolve([]),
    save: () => Promise.reject(new Error("disk full")),
  };
  const context = makeMethodContext(
    // deno-lint-ignore no-explicit-any
    brokenRepo as any,
    modelType,
  );

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["@test/missing"] },
    {},
    undefined,
    "run",
  );

  assertEquals(summary.failures, 1);
  assertEquals(summary.results[0].success, false);
  assertEquals(summary.results[0].dataHandles, undefined);
});

function makeEmptyReport(
  scope: "method" | "model" | "workflow" = "method",
): ReportDefinition {
  return {
    description: `Empty ${scope} report`,
    scope,
    execute(_context: ReportContext) {
      return Promise.resolve({ markdown: "", json: {} });
    },
  };
}

function makeWhitespaceReport(
  scope: "method" | "model" | "workflow" = "method",
): ReportDefinition {
  return {
    description: `Whitespace ${scope} report`,
    scope,
    execute(_context: ReportContext) {
      return Promise.resolve({ markdown: "   \n\t  \n  ", json: {} });
    },
  };
}

Deno.test("executeReports: empty markdown report skips persistence", async () => {
  const registry = new ReportRegistry();
  registry.register("test-empty", makeEmptyReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["test-empty"] },
    {},
    undefined,
    "run",
    undefined,
  );

  assertEquals(summary.failures, 0);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].success, true);
  assertEquals(summary.results[0].dataHandles, []);
  assertEquals(saved.length, 0);
});

Deno.test("executeReports: whitespace-only markdown report skips persistence", async () => {
  const registry = new ReportRegistry();
  registry.register("test-whitespace", makeWhitespaceReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["test-whitespace"] },
    {},
    undefined,
    "run",
    undefined,
  );

  assertEquals(summary.failures, 0);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].success, true);
  assertEquals(summary.results[0].dataHandles, []);
  assertEquals(saved.length, 0);
});

Deno.test("executeReports: non-empty markdown report persists normally", async () => {
  const registry = new ReportRegistry();
  registry.register("test-content", makeReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["test-content"] },
    {},
    undefined,
    "run",
    undefined,
  );

  assertEquals(summary.failures, 0);
  assertEquals(summary.results.length, 1);
  assertEquals(summary.results[0].success, true);
  assertEquals(summary.results[0].dataHandles?.length, 2);
  assertEquals(saved.length, 2);
});

Deno.test("executeReports: empty markdown report fires onReportCompleted with no data handles", async () => {
  const registry = new ReportRegistry();
  registry.register("test-empty", makeEmptyReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const completed: Array<{ name: string; markdown: string; handles: number }> =
    [];
  const events: ReportEventCallback = {
    onReportStarted: () => {},
    onReportCompleted: (name, _scope, markdown, _json, dataHandles) => {
      completed.push({ name, markdown, handles: dataHandles.length });
    },
    onReportFailed: () => {},
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["test-empty"] },
    {},
    events,
    "run",
    undefined,
  );

  assertEquals(completed, [{ name: "test-empty", markdown: "", handles: 0 }]);
  assertEquals(saved.length, 0);
});

Deno.test("executeReports: mixed empty and non-empty reports persist only non-empty", async () => {
  const registry = new ReportRegistry();
  registry.register("test-empty", makeEmptyReport("method"));
  registry.register("test-content", makeReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");
  const context = makeMethodContext(repo, modelType);

  const summary = await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["test-empty", "test-content"] },
    {},
    undefined,
    "run",
    undefined,
  );

  assertEquals(summary.failures, 0);
  assertEquals(summary.results.length, 2);

  const emptyResult = summary.results.find((r) => r.name === "test-empty");
  const contentResult = summary.results.find((r) => r.name === "test-content");
  assertEquals(emptyResult?.dataHandles, []);
  assertEquals(contentResult?.dataHandles?.length, 2);
  assertEquals(saved.length, 2);
});

Deno.test("executeReports - method scope includes modelName tag from definition", async () => {
  const registry = new ReportRegistry();
  registry.register("tag-test", makeReport("method"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("test/model");

  const context: MethodReportContext = {
    scope: "method",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as MethodReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    modelType,
    modelId: "test-id",
    definition: { id: "test-id", name: "my-model", version: 1, tags: {} },
    globalArgs: {},
    methodArgs: {},
    methodName: "run",
    executionStatus: "succeeded",
    dataHandles: [],
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
  };

  await executeReports(
    registry,
    context,
    modelType,
    "test-id",
    { require: ["tag-test"] },
    {},
    undefined,
    "run",
  );

  assertEquals(saved.length, 2);
  assertEquals(saved[0].tags.modelName, "my-model");
  assertEquals(saved[1].tags.modelName, "my-model");
});

Deno.test("executeReports - workflow scope includes modelName tag from workflowName", async () => {
  const registry = new ReportRegistry();
  registry.register("wf-report", makeReport("workflow"));

  const { repo, saved } = createInMemoryDataRepo();
  const modelType = ModelType.create("workflow");

  const context: WorkflowReportContext = {
    scope: "workflow",
    repoDir: "/tmp/test",
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      fatal: () => {},
    } as unknown as WorkflowReportContext["logger"],
    // deno-lint-ignore no-explicit-any
    dataRepository: repo as any,
    // deno-lint-ignore no-explicit-any
    definitionRepository: {} as any,
    workflowId: "wf-123",
    workflowRunId: "run-456",
    workflowName: "my-workflow",
    workflowStatus: "succeeded",
    stepExecutions: [],
  };

  await executeReports(
    registry,
    context,
    modelType,
    "wf-123",
    { require: ["wf-report"] },
    {},
    undefined,
    undefined,
    undefined,
  );

  assertEquals(saved.length, 2);
  assertEquals(saved[0].tags.modelName, "my-workflow");
  assertEquals(saved[1].tags.modelName, "my-workflow");
});

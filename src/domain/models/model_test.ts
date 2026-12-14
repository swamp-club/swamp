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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { z } from "zod";
import { createExtensionCelEnvironment } from "../../infrastructure/cel/cel_evaluator.ts";
import {
  type DataHandle,
  type DataWriter,
  defineModel,
  FileWriterOverridesSchema,
  inferMethodKind,
  isMutatingKind,
  type LazyModelEntry,
  type MethodContext,
  type MethodDefinition,
  type ModelDefinition,
  ModelRegistry,
  resolveMethodKind,
  ResourceWriteOverridesSchema,
} from "./model.ts";
import { ModelType } from "./model_type.ts";
import { createDefinitionId } from "../definitions/definition.ts";
import type { UnifiedDataRepository } from "../data/repositories.ts";
import { SOLO_NAMESPACE } from "../data/namespace.ts";
import type { DefinitionRepository } from "../definitions/repositories.ts";
import { type DataId, generateDataId } from "../data/data_id.ts";
import { getLogger } from "@logtape/logtape";

interface MockWriterResult {
  handle: DataHandle;
  content: Uint8Array;
}

function createMockWriters(): {
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
  createFileWriter: (specName: string, name: string) => DataWriter;
  getResults: () => MockWriterResult[];
} {
  const results: MockWriterResult[] = [];
  const getResults = (): MockWriterResult[] => results;
  let nextId = 1;

  const writeResource = (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<DataHandle> => {
    const dataId = `mock-data-${nextId++}` as DataId;
    const content = new TextEncoder().encode(JSON.stringify(data));
    const handle: DataHandle = {
      name,
      specName,
      kind: "resource",
      dataId,
      version: 1,
      size: content.length,
      tags: {},
      metadata: {
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        streaming: false,
        tags: {},
        ownerDefinition: {
          ownerType: "model-method",
          ownerRef: "test",
        },
      },
    };
    results.push({ handle, content });
    return Promise.resolve(handle);
  };

  const createFileWriter = (specName: string, name: string): DataWriter => {
    const dataId = `mock-data-${nextId++}` as DataId;

    const buildHandle = (content: Uint8Array): DataHandle => ({
      name,
      specName,
      kind: "file",
      dataId,
      version: 1,
      size: content.length,
      tags: {},
      metadata: {
        contentType: "application/octet-stream",
        lifetime: "infinite",
        garbageCollection: 10,
        streaming: false,
        tags: {},
        ownerDefinition: {
          ownerType: "model-method",
          ownerRef: "test",
        },
      },
    });

    return {
      dataId,
      name,
      writeAll(content: Uint8Array): Promise<DataHandle> {
        const handle = buildHandle(content);
        results.push({ handle, content });
        return Promise.resolve(handle);
      },
      writeText(text: string): Promise<DataHandle> {
        const content = new TextEncoder().encode(text);
        const handle = buildHandle(content);
        results.push({ handle, content });
        return Promise.resolve(handle);
      },
      writeLine(_line: string): Promise<void> {
        return Promise.resolve();
      },
      writeStream(
        _stream: ReadableStream<Uint8Array>,
      ): Promise<DataHandle> {
        const content = new Uint8Array();
        const handle = buildHandle(content);
        results.push({ handle, content });
        return Promise.resolve(handle);
      },
      getFilePath(): Promise<string> {
        return Promise.resolve("/tmp/mock");
      },
      finalize(): Promise<DataHandle> {
        const content = new Uint8Array();
        const handle = buildHandle(content);
        results.push({ handle, content });
        return Promise.resolve(handle);
      },
    } as DataWriter;
  };

  return { writeResource, createFileWriter, getResults };
}

function createMockDataRepo(): UnifiedDataRepository {
  return {
    namespace: SOLO_NAMESPACE,
    findAllGlobal: () => Promise.resolve([]),
    findAllForType: () => Promise.resolve([]),
    findByName: () => Promise.resolve(null),
    findById: () => Promise.resolve(null),
    listVersions: () => Promise.resolve([]),
    findAllForModel: () => Promise.resolve([]),
    iterateForModel: async function* () {
      yield* [];
    },
    save: () => Promise.resolve({ version: 1 }),
    append: () => Promise.resolve(),
    stream: async function* () {},
    streamStored: async function* () {},
    getStoredContent: () => Promise.resolve(null),
    getContent: () => Promise.resolve(null),
    ensureContentLocal: () => Promise.resolve("current" as const),
    isContentAcceptedSync: () => true,
    delete: () => Promise.resolve(),
    removeLatestMarker: () => Promise.resolve(),
    nextId: () => generateDataId(),
    getPath: () => "",
    getContentPath: () => "",
    readablePath: () => Promise.resolve(""),
    collectGarbage: () =>
      Promise.resolve({ versionsRemoved: 0, bytesReclaimed: 0 }),
    allocateVersion: () =>
      Promise.resolve({
        version: 1,
        contentPath: "/tmp/mock",
        priorVersions: [],
      }),
    finalizeVersion: () =>
      Promise.resolve({ size: 0, checksum: "mock-checksum" }),
    getLatestVersionSync: () => null,
    findByNameSync: () => null,
    listVersionsSync: () => [],
    getContentSync: () => null,
    getStoredContentSync: () => null,
    findAllForModelSync: () => [],
    findSpecLatestForModelSync: () => [],
    findAllGlobalSync: () => [],
    findByTaggedName: () => Promise.resolve([]),
    rename: () => {
      throw new Error("not implemented");
    },
    saveDeferred: () =>
      Promise.resolve({
        type: ModelType.create("test"),
        modelId: "",
        dataName: "",
        version: 1,
      }),
    finalizeVersionDeferred: () =>
      Promise.resolve({
        receipt: {
          type: ModelType.create("test"),
          modelId: "",
          dataName: "",
          version: 1,
        },
        size: 0,
        checksum: "",
      }),
    advanceLatestMarkers: () => Promise.resolve(),
    rollbackVersions: () => Promise.resolve(),
  };
}

function createMockDefinitionRepo(): DefinitionRepository {
  return {
    findById: () => Promise.resolve(null),
    findAll: () => Promise.resolve([]),
    findByName: () => Promise.resolve(null),
    findByNameGlobal: () => Promise.resolve(null),
    findAllGlobal: () => Promise.resolve([]),
    save: () => Promise.resolve(),
    delete: () => Promise.resolve(),
    nextId: () => createDefinitionId(crypto.randomUUID()),
    getPath: () => "",
  };
}

function createTestContext(modelType: ModelType): {
  context: MethodContext;
  getResults: () => MockWriterResult[];
} {
  const { writeResource, createFileWriter, getResults } = createMockWriters();
  const context: MethodContext = {
    signal: new AbortController().signal,
    repoDir: "/tmp",
    modelType,
    modelId: crypto.randomUUID(),
    globalArgs: {},
    definition: { id: "test-id", name: "test", version: 1, tags: {} },
    methodName: "write",
    logger: getLogger(["test"]),
    dataRepository: createMockDataRepo(),
    definitionRepository: createMockDefinitionRepo(),
    writeResource,
    createFileWriter,
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
    createCelEnvironment: createExtensionCelEnvironment,
  };
  return { context, getResults };
}

function getResultAttributes(
  results: MockWriterResult[],
  index = 0,
): Record<string, unknown> | undefined {
  if (results.length <= index) {
    return undefined;
  }
  const content = new TextDecoder().decode(results[index].content);
  return JSON.parse(content);
}

function createTestModel(typeString: string): ModelDefinition {
  const type = ModelType.create(typeString);
  return {
    type,
    version: "2026.02.09.1",
    globalArguments: z.object({ message: z.string() }),
    resources: {
      "data": {
        description: "Test data",
        schema: z.object({
          message: z.string(),
          timestamp: z.string(),
        }),
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "data" },
      },
    },
    methods: {
      write: {
        description: "Write message to data",
        arguments: z.object({ message: z.string() }),
        execute: async (args: { message: string }, context: MethodContext) => {
          const handle = await context.writeResource!("data", "data", {
            message: args.message,
            timestamp: new Date().toISOString(),
          });
          return { dataHandles: [handle] };
        },
      },
    },
  };
}

Deno.test("ModelRegistry.resetLoadedFlag re-runs the loader on next ensureLoaded", async () => {
  const registry = new ModelRegistry();
  let loadCount = 0;
  registry.setLoader(() => {
    loadCount++;
    return Promise.resolve();
  });

  await registry.ensureLoaded();
  assertEquals(loadCount, 1);

  await registry.ensureLoaded();
  assertEquals(loadCount, 1);

  registry.resetLoadedFlag();
  await registry.ensureLoaded();
  assertEquals(loadCount, 2);
});

Deno.test("ModelRegistry.getOrLoad: answers a registered type without loading, loads extensions for one the index does not know, and answers undefined for one nothing registers (swamp-club#3681)", async () => {
  const registry = new ModelRegistry();
  const known = createTestModel("swamp/known");
  const loadedLater = createTestModel("swamp/loaded-later");
  registry.register(known);
  let loadCount = 0;
  registry.setLoader(() => {
    loadCount++;
    registry.register(loadedLater);
    return Promise.resolve();
  });

  assertEquals(await registry.getOrLoad(known.type), known);
  assertEquals(loadCount, 0);
  assertEquals(await registry.getOrLoad(loadedLater.type), loadedLater);
  assertEquals(loadCount, 1);
  assertEquals(await registry.getOrLoad("swamp/never"), undefined);
  assertEquals(loadCount, 1);
});

Deno.test("ModelRegistry.register adds model to registry", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/echo");

  registry.register(model);
  assertEquals(registry.has("swamp/echo"), true);
});

Deno.test("ModelRegistry.register throws on duplicate type", () => {
  const registry = new ModelRegistry();
  const model1 = createTestModel("swamp/echo");
  const model2 = createTestModel("swamp/echo");

  registry.register(model1);
  assertThrows(
    () => registry.register(model2),
    Error,
    "Behavior type already registered: swamp/echo",
  );
});

Deno.test("ModelRegistry.get returns registered model", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/echo");
  registry.register(model);

  const retrieved = registry.get("swamp/echo");
  assertEquals(retrieved?.type.normalized, "swamp/echo");
  assertEquals(retrieved?.version, "2026.02.09.1");
});

Deno.test("ModelRegistry.get accepts ModelType", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/echo");
  registry.register(model);

  const type = ModelType.create("swamp/echo");
  const retrieved = registry.get(type);
  assertEquals(retrieved?.type.normalized, "swamp/echo");
});

Deno.test("ModelRegistry.get returns undefined for unknown type", () => {
  const registry = new ModelRegistry();
  const retrieved = registry.get("unknown/type");
  assertEquals(retrieved, undefined);
});

Deno.test("ModelRegistry.get normalizes type strings", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("AWS::EC2::VPC");
  registry.register(model);

  const retrieved = registry.get("aws/ec2/vpc");
  assertEquals(retrieved?.type.raw, "AWS::EC2::VPC");
});

Deno.test("ModelRegistry.has returns true for registered types", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/echo");
  registry.register(model);

  assertEquals(registry.has("swamp/echo"), true);
});

Deno.test("ModelRegistry.has returns false for unregistered types", () => {
  const registry = new ModelRegistry();
  assertEquals(registry.has("swamp/echo"), false);
});

Deno.test("ModelRegistry.has normalizes type strings", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("AWS::EC2::VPC");
  registry.register(model);

  assertEquals(registry.has("aws/ec2/vpc"), true);
  assertEquals(registry.has("AWS::EC2::VPC"), true);
});

Deno.test("ModelRegistry.types returns all registered types", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/echo"));
  registry.register(createTestModel("swamp/other"));

  const types = registry.types();
  assertEquals(types.length, 2);
  assertEquals(types.map((t) => t.normalized).sort(), [
    "swamp/echo",
    "swamp/other",
  ]);
});

Deno.test("ModelRegistry.types returns empty array when no models", () => {
  const registry = new ModelRegistry();
  assertEquals(registry.types(), []);
});

Deno.test("ModelRegistry.publicTypes excludes internal models", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/echo"));
  registry.register(createTestModel("swamp/internal"));
  registry.markInternal("swamp/internal");

  assertEquals(registry.types().length, 2);
  const publicTypes = registry.publicTypes();
  assertEquals(publicTypes.length, 1);
  assertEquals(publicTypes[0].normalized, "swamp/echo");
});

Deno.test("ModelRegistry.typesProvidedByExtension: lists loaded and lazy types of that extension only, sorted (swamp-club#3819)", () => {
  const registry = new ModelRegistry();
  registry.registerLazy({
    ...createLazyEntry("@swamp/vercel/deployments/zeta"),
    extensionName: "@swamp/vercel/deployments",
  });
  registry.promoteFromLazy(createTestModel("@swamp/vercel/deployments/zeta"));
  registry.registerLazy({
    ...createLazyEntry("@swamp/vercel/deployments/deployments"),
    extensionName: "@swamp/vercel/deployments",
  });
  registry.registerLazy({
    ...createLazyEntry("@swamp/vercel/projects/projects"),
    extensionName: "@swamp/vercel/projects",
  });
  registry.registerLazy(createLazyEntry("@swamp/vercel/deployments/local"));
  registry.register(createTestModel("swamp/echo"));

  assertEquals(
    registry.typesProvidedByExtension("@swamp/vercel/deployments").map((t) =>
      t.normalized
    ),
    [
      "@swamp/vercel/deployments/deployments",
      "@swamp/vercel/deployments/zeta",
    ],
  );
  assertEquals(registry.typesProvidedByExtension("@swamp/vercel"), []);

  registry.invalidateType("@swamp/vercel/deployments/zeta");
  assertEquals(
    registry.typesProvidedByExtension("@swamp/vercel/deployments").map((t) =>
      t.normalized
    ),
    ["@swamp/vercel/deployments/deployments"],
  );
});

Deno.test("ModelRegistry.typesProvidedByExtension: matches any spelling of the name and skips internal types (swamp-club#3819)", () => {
  const registry = new ModelRegistry();
  registry.registerLazy({
    ...createLazyEntry("@swamp/aws/ec2/instance"),
    extensionName: "@swamp/aws/ec2",
  });
  registry.registerLazy({
    ...createLazyEntry("@swamp/aws/ec2/hidden"),
    extensionName: "@swamp/aws/ec2",
  });
  registry.markInternal("@swamp/aws/ec2/hidden");

  for (
    const spelling of ["@swamp/aws/ec2", "swamp/aws/ec2", "@Swamp/AWS.EC2"]
  ) {
    assertEquals(
      registry.typesProvidedByExtension(spelling).map((t) => t.normalized),
      ["@swamp/aws/ec2/instance"],
    );
  }
});

Deno.test("ModelRegistry.isInternal returns true for internal types", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/echo"));
  registry.register(createTestModel("swamp/internal"));
  registry.markInternal("swamp/internal");

  assertEquals(registry.isInternal("swamp/internal"), true);
  assertEquals(registry.isInternal("swamp/echo"), false);
});

Deno.test("ModelDefinition method can execute", async () => {
  const model = createTestModel("swamp/echo");

  const { context, getResults } = createTestContext(model.type);
  const result = await model.methods.write.execute(
    { message: "hello world" },
    context,
  );

  assertEquals(result.dataHandles !== undefined, true);
  assertEquals(result.dataHandles!.length, 1);

  const attrs = getResultAttributes(getResults());
  assertEquals(attrs?.message, "hello world");
  assertEquals(typeof attrs?.timestamp, "string");
});

// defineModel tests use unique type names to avoid conflicts with other tests
// since they use the global registry

Deno.test("defineModel registers model with global registry", async () => {
  const { modelRegistry } = await import("./model.ts");

  const model = createTestModel("test/define-model-registers");
  defineModel(model);

  assertEquals(modelRegistry.has("test/define-model-registers"), true);
});

Deno.test("defineModel returns the same definition passed in", () => {
  const model = createTestModel("test/define-model-returns");
  const result = defineModel(model);

  assertEquals(result, model);
});

Deno.test("defineModel is idempotent when called with same model", () => {
  const model = createTestModel("test/define-model-idempotent");

  const result1 = defineModel(model);
  const result2 = defineModel(model);

  assertEquals(result1, model);
  assertEquals(result2, model);
});

Deno.test("defineModel: marks the type it registers as built in (swamp-club#2746)", async () => {
  const { modelRegistry } = await import("./model.ts");
  const type = `test/define-model-built-in-${crypto.randomUUID()}`;
  try {
    defineModel(createTestModel(type));

    assertEquals(modelRegistry.isBuiltIn(type), true);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("defineModel: leaves a type registered by another path unmarked (swamp-club#2746)", async () => {
  const { modelRegistry } = await import("./model.ts");
  const type = `test/define-model-preregistered-${crypto.randomUUID()}`;
  try {
    modelRegistry.register(createTestModel(type));
    defineModel(createTestModel(type));

    assertEquals(modelRegistry.isBuiltIn(type), false);
  } finally {
    modelRegistry.invalidateType(type);
  }
});

Deno.test("ModelRegistry.isBuiltIn: false for a type added with register (swamp-club#2746)", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("@test/extension-type"));

  assertEquals(registry.isBuiltIn("@test/extension-type"), false);
});

Deno.test("ModelRegistry.isBuiltIn: the mark survives invalidateType and matches any spelling (swamp-club#2746)", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("command/shell"));
  registry.markBuiltIn("command/shell");

  registry.invalidateType("command/shell");

  assertEquals(registry.isBuiltIn("command/shell"), true);
  assertEquals(registry.isBuiltIn("Command/Shell"), true);
  assertEquals(registry.isBuiltIn(ModelType.create("command/shell")), true);
});

Deno.test("modelRegistry: every type the built-in barrel registers is marked built in (swamp-club#2746)", async () => {
  const { modelRegistry } = await import("./models.ts");
  for (const type of ["command/shell", "swamp/grant", "swamp/worker"]) {
    assertEquals(modelRegistry.isBuiltIn(type), true, type);
  }
});

Deno.test("ModelRegistry.extend adds methods to existing model", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/extend-test");
  registry.register(model);

  registry.extend("swamp/extend-test", {
    read: {
      description: "Read the data",
      arguments: z.object({ message: z.string() }),
      execute: () => Promise.resolve({ dataHandles: [] }),
    },
  });

  const extended = registry.get("swamp/extend-test");
  assertEquals(extended !== undefined, true);
  assertEquals("write" in extended!.methods, true);
  assertEquals("read" in extended!.methods, true);
});

Deno.test("ModelRegistry.extend throws on unregistered type", () => {
  const registry = new ModelRegistry();

  assertThrows(
    () =>
      registry.extend("swamp/nonexistent", {
        read: {
          description: "Read",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      }),
    Error,
    "Cannot extend unregistered behavior type: swamp/nonexistent",
  );
});

Deno.test("ModelRegistry.extend throws on method name conflict", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/conflict-test");
  registry.register(model);

  assertThrows(
    () =>
      registry.extend("swamp/conflict-test", {
        write: {
          description: "Duplicate write",
          arguments: z.object({}),
          execute: () => Promise.resolve({ dataHandles: [] }),
        },
      }),
    Error,
    "Method 'write' already exists on behavior type 'swamp/conflict-test'",
  );
});

Deno.test("ModelRegistry.extend preserves original methods and schema", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/preserve-test");
  registry.register(model);

  const originalSchema = model.globalArguments;

  registry.extend("swamp/preserve-test", {
    read: {
      description: "Read the data",
      arguments: z.object({}),
      execute: () => Promise.resolve({ dataHandles: [] }),
    },
  });

  const extended = registry.get("swamp/preserve-test");
  assertEquals(extended!.globalArguments, originalSchema);
  assertEquals(extended!.version, "2026.02.09.1");
  assertEquals(extended!.methods.write.description, "Write message to data");
});

Deno.test("ModelRegistry.extend - extended methods are callable", async () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/callable-test");
  registry.register(model);

  registry.extend("swamp/callable-test", {
    greet: {
      description: "Greet",
      arguments: z.object({ message: z.string() }),
      execute: async (args: { message: string }, context: MethodContext) => {
        const handle = await context.writeResource!("data", "data", {
          greeting: `Hello, ${args.message}`,
        });
        return { dataHandles: [handle] };
      },
    },
  });

  const extended = registry.get("swamp/callable-test")!;
  const { context, getResults } = createTestContext(extended.type);

  const result = await extended.methods.greet.execute(
    { message: "world" },
    context,
  );
  assertEquals(result.dataHandles !== undefined, true);
  assertEquals(result.dataHandles!.length, 1);

  const attrs = getResultAttributes(getResults());
  assertEquals(attrs?.greeting, "Hello, world");
});

Deno.test("ModelRegistry.register rejects non-CalVer version string", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    type: ModelType.create("test/invalid-version"),
    version: "not-a-calver",
    methods: {},
  };

  assertThrows(
    () => registry.register(model),
    Error,
    'Invalid CalVer version "not-a-calver"',
  );
});

Deno.test("ModelRegistry.register accepts model with CalVer version and valid upgrade chain", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    type: ModelType.create("test/with-upgrades"),
    version: "2026.02.09.1",
    methods: {},
    upgrades: [
      {
        toVersion: "2025.06.01.1",
        description: "Add field",
        upgradeAttributes: (old) => ({ ...old, added: true }),
      },
      {
        toVersion: "2026.02.09.1",
        description: "Rename field",
        upgradeAttributes: (old) => old,
      },
    ],
  };

  registry.register(model);
  assertEquals(registry.has("test/with-upgrades"), true);
});

Deno.test("ModelRegistry.register rejects upgrades not in chronological order", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    type: ModelType.create("test/bad-order"),
    version: "2026.02.09.1",
    methods: {},
    upgrades: [
      {
        toVersion: "2026.02.09.1",
        description: "Later",
        upgradeAttributes: (old) => old,
      },
      {
        toVersion: "2025.06.01.1",
        description: "Earlier",
        upgradeAttributes: (old) => old,
      },
    ],
  };

  assertThrows(
    () => registry.register(model),
    Error,
    "not in chronological order",
  );
});

Deno.test("ModelRegistry.register rejects when last upgrade toVersion doesn't match model version", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    type: ModelType.create("test/mismatch-version"),
    version: "2026.02.09.1",
    methods: {},
    upgrades: [
      {
        toVersion: "2025.06.01.1",
        description: "Only upgrade",
        upgradeAttributes: (old) => old,
      },
    ],
  };

  assertThrows(
    () => registry.register(model),
    Error,
    'Last upgrade toVersion "2025.06.01.1" does not match behavior version "2026.02.09.1"',
  );
});

Deno.test("ModelRegistry.register accepts model with no upgrades", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    type: ModelType.create("test/no-upgrades"),
    version: "2026.02.09.1",
    methods: {},
  };

  registry.register(model);
  assertEquals(registry.has("test/no-upgrades"), true);
});

Deno.test("inferMethodKind - returns explicit kind from definition", () => {
  assertEquals(inferMethodKind("run", { kind: "create" }), "create");
  assertEquals(inferMethodKind("do-something", { kind: "delete" }), "delete");
});

Deno.test("inferMethodKind - infers 'create' from method name", () => {
  assertEquals(inferMethodKind("create"), "create");
  assertEquals(inferMethodKind("Create"), "create");
  assertEquals(inferMethodKind("CREATE"), "create");
});

Deno.test("inferMethodKind - infers 'read' from method names", () => {
  assertEquals(inferMethodKind("get"), "read");
  assertEquals(inferMethodKind("read"), "read");
  assertEquals(inferMethodKind("describe"), "read");
  assertEquals(inferMethodKind("show"), "read");
  assertEquals(inferMethodKind("Get"), "read");
  assertEquals(inferMethodKind("DESCRIBE"), "read");
});

Deno.test("inferMethodKind - infers 'update' from method names", () => {
  assertEquals(inferMethodKind("update"), "update");
  assertEquals(inferMethodKind("patch"), "update");
  assertEquals(inferMethodKind("Update"), "update");
});

Deno.test("inferMethodKind - infers 'delete' from method names", () => {
  assertEquals(inferMethodKind("delete"), "delete");
  assertEquals(inferMethodKind("destroy"), "delete");
  assertEquals(inferMethodKind("remove"), "delete");
  assertEquals(inferMethodKind("Delete"), "delete");
});

Deno.test("inferMethodKind - infers 'list' from method names", () => {
  assertEquals(inferMethodKind("list"), "list");
  assertEquals(inferMethodKind("search"), "list");
  assertEquals(inferMethodKind("find"), "list");
  assertEquals(inferMethodKind("List"), "list");
});

Deno.test("inferMethodKind - returns undefined for unrecognized names", () => {
  assertEquals(inferMethodKind("run"), undefined);
  assertEquals(inferMethodKind("execute"), undefined);
  assertEquals(inferMethodKind("sync"), undefined);
  assertEquals(inferMethodKind("write"), undefined);
});

Deno.test("inferMethodKind - explicit kind overrides name inference", () => {
  assertEquals(inferMethodKind("delete", { kind: "action" }), "action");
  assertEquals(inferMethodKind("create", { kind: "read" }), "read");
});

Deno.test("resolveMethodKind - reports a kind set on the definition as declared", () => {
  assertEquals(resolveMethodKind("probe", { kind: "read" }), {
    kind: "read",
    source: "declared",
  });
  assertEquals(resolveMethodKind("run", { kind: "action" }), {
    kind: "action",
    source: "declared",
  });
});

Deno.test("resolveMethodKind - a declared kind wins over the name and stays declared", () => {
  assertEquals(resolveMethodKind("delete", { kind: "read" }), {
    kind: "read",
    source: "declared",
  });
});

Deno.test("resolveMethodKind - reports a kind found from the name as inferred", () => {
  assertEquals(resolveMethodKind("create"), {
    kind: "create",
    source: "inferred",
  });
  assertEquals(resolveMethodKind("get", {}), {
    kind: "read",
    source: "inferred",
  });
  assertEquals(resolveMethodKind("patch"), {
    kind: "update",
    source: "inferred",
  });
  assertEquals(resolveMethodKind("Destroy"), {
    kind: "delete",
    source: "inferred",
  });
  assertEquals(resolveMethodKind("search"), {
    kind: "list",
    source: "inferred",
  });
});

Deno.test("resolveMethodKind - reports none with no kind for an unrecognized name", () => {
  const resolved = resolveMethodKind("sync", {});
  assertEquals(resolved, { source: "none" });
  assertEquals("kind" in resolved, false);
});

Deno.test("isMutatingKind - returns true for create/update/delete/action/undefined", () => {
  assertEquals(isMutatingKind("create"), true);
  assertEquals(isMutatingKind("update"), true);
  assertEquals(isMutatingKind("delete"), true);
  assertEquals(isMutatingKind("action"), true);
  assertEquals(isMutatingKind(undefined), true);
});

Deno.test("isMutatingKind - returns false for read/list", () => {
  assertEquals(isMutatingKind("read"), false);
  assertEquals(isMutatingKind("list"), false);
});

Deno.test("ModelRegistry.extend adds checks to existing model", () => {
  const registry = new ModelRegistry();
  const model = createTestModel("swamp/extend-checks-test");
  registry.register(model);

  registry.extend("swamp/extend-checks-test", {}, {
    "my-check": {
      description: "A test check",
      execute: () => Promise.resolve({ pass: true }),
    },
  });

  const extended = registry.get("swamp/extend-checks-test");
  assertEquals(extended?.checks !== undefined, true);
  assertEquals("my-check" in extended!.checks!, true);
});

Deno.test("ModelRegistry.extend throws on check name conflict", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    ...createTestModel("swamp/check-conflict"),
    checks: {
      "existing-check": {
        description: "Already exists",
        execute: () => Promise.resolve({ pass: true }),
      },
    },
  };
  registry.register(model);

  assertThrows(
    () =>
      registry.extend("swamp/check-conflict", {}, {
        "existing-check": {
          description: "Duplicate",
          execute: () => Promise.resolve({ pass: true }),
        },
      }),
    Error,
    "Check 'existing-check' already exists on behavior type 'swamp/check-conflict'",
  );
});

Deno.test("ModelRegistry.extend preserves existing checks when adding methods only", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    ...createTestModel("swamp/preserve-checks"),
    checks: {
      "original-check": {
        description: "Original",
        execute: () => Promise.resolve({ pass: true }),
      },
    },
  };
  registry.register(model);

  registry.extend("swamp/preserve-checks", {
    "new-method": {
      description: "A new method",
      arguments: z.object({}),
      execute: () => Promise.resolve({}),
    },
  });

  const extended = registry.get("swamp/preserve-checks");
  assertEquals("original-check" in extended!.checks!, true);
  assertEquals("new-method" in extended!.methods, true);
});

Deno.test("ModelRegistry.extend merges checks from extension with existing checks", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    ...createTestModel("swamp/merge-checks"),
    checks: {
      "check-a": {
        description: "Check A",
        execute: () => Promise.resolve({ pass: true }),
      },
    },
  };
  registry.register(model);

  registry.extend("swamp/merge-checks", {}, {
    "check-b": {
      description: "Check B",
      execute: () => Promise.resolve({ pass: true }),
    },
  });

  const extended = registry.get("swamp/merge-checks");
  assertEquals("check-a" in extended!.checks!, true);
  assertEquals("check-b" in extended!.checks!, true);
});

Deno.test("ModelRegistry.extend: adds resources to existing model", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/extend-resources"));

  registry.extend("swamp/extend-resources", {}, undefined, {
    "audit": {
      description: "Audit results",
      schema: z.object({ findings: z.array(z.string()) }),
      lifetime: "infinite",
      garbageCollection: 5,
    },
  });

  const extended = registry.get("swamp/extend-resources");
  assertEquals("data" in extended!.resources!, true);
  assertEquals("audit" in extended!.resources!, true);
  assertEquals(extended!.resources!["audit"].description, "Audit results");
});

Deno.test("ModelRegistry.extend: throws on resource spec name conflict", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/resource-conflict"));

  assertThrows(
    () => {
      registry.extend("swamp/resource-conflict", {}, undefined, {
        "data": {
          description: "Conflicting resource",
          schema: z.object({ value: z.string() }),
          lifetime: "infinite",
          garbageCollection: 5,
        },
      });
    },
    Error,
    "Resource spec 'data' already exists on behavior type 'swamp/resource-conflict'",
  );
});

Deno.test("ModelRegistry.extend: preserves existing resources when adding methods only", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/preserve-resources"));

  registry.extend("swamp/preserve-resources", {
    extra: {
      description: "Extra method",
      arguments: z.object({}),
      execute: () => Promise.resolve({}),
    },
  });

  const extended = registry.get("swamp/preserve-resources");
  assertEquals("data" in extended!.resources!, true);
  assertEquals(Object.keys(extended!.resources!).length, 1);
});

Deno.test("ModelRegistry.extend: adds resources to model with no existing resources", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    type: ModelType.create("swamp/no-resources"),
    version: "2026.02.09.1",
    methods: {
      noop: {
        description: "No-op",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    },
  };
  registry.register(model);

  registry.extend("swamp/no-resources", {}, undefined, {
    "state": {
      description: "State resource",
      schema: z.object({ value: z.string() }),
      lifetime: "infinite",
      garbageCollection: 3,
    },
  });

  const extended = registry.get("swamp/no-resources");
  assertEquals("state" in extended!.resources!, true);
});

function stubMethod(description: string) {
  return {
    description,
    arguments: z.object({}),
    execute: () => Promise.resolve({ dataHandles: [] }),
  };
}

Deno.test("ModelRegistry.applyExtensionMembers: adds and overrides in one merge", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/apply-members"));
  registry.extend("swamp/apply-members", { probe: stubMethod("old probe") });
  const before = registry.get("swamp/apply-members")!;

  registry.applyExtensionMembers(
    "swamp/apply-members",
    { methods: { extra: stubMethod("extra") } },
    { methods: { probe: stubMethod("new probe") } },
  );

  const after = registry.get("swamp/apply-members")!;
  assertEquals(after.methods.probe.description, "new probe");
  assertEquals(after.methods.extra.description, "extra");
  assertEquals(after.methods.write.description, "Write message to data");
  assertEquals(before.methods.probe.description, "old probe");
  assertEquals("extra" in before.methods, false);
});

Deno.test("ModelRegistry.removeExtensionMembers: removes only the exact definitions passed in", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/remove-members"));
  const extra = stubMethod("extra");
  const kept = stubMethod("kept");
  registry.applyExtensionMembers(
    "swamp/remove-members",
    { methods: { extra, kept } },
    {},
  );
  const baseWrite = registry.get("swamp/remove-members")!.methods.write;
  const before = registry.get("swamp/remove-members")!;

  const removed = registry.removeExtensionMembers("swamp/remove-members", {
    methods: {
      extra,
      // A different object under a base member's name is not removed.
      write: stubMethod("impostor"),
    },
  });

  const after = registry.get("swamp/remove-members")!;
  assertEquals(Object.keys(removed.methods ?? {}), ["extra"]);
  assertEquals("extra" in after.methods, false);
  assertEquals(after.methods.kept, kept);
  assertEquals(after.methods.write, baseWrite);
  assertEquals(before.methods.extra, extra);
});

Deno.test("ModelRegistry.removeExtensionMembers: removes checks and resources and keeps absent sections absent", () => {
  const registry = new ModelRegistry();
  registry.register({
    type: ModelType.create("swamp/remove-sections"),
    version: "2026.02.09.1",
    methods: { noop: stubMethod("noop") },
  });
  const check = {
    description: "policy",
    execute: () => Promise.resolve({ pass: true }),
  };
  registry.applyExtensionMembers("swamp/remove-sections", {
    checks: { policy: check },
  }, {});

  registry.removeExtensionMembers("swamp/remove-sections", {
    checks: { policy: check },
  });

  const after = registry.get("swamp/remove-sections")!;
  assertEquals(after.checks, {});
  assertEquals("resources" in after, false);
});

Deno.test("ModelRegistry.removeExtensionMembers: is a no-op on an unregistered type", () => {
  const registry = new ModelRegistry();
  assertEquals(
    registry.removeExtensionMembers("swamp/remove-missing", {
      methods: { extra: stubMethod("extra") },
    }),
    {},
  );
  assertEquals(registry.get("swamp/remove-missing"), undefined);
});

Deno.test("ModelRegistry.applyExtensionMembers: overrides checks and resources", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/apply-checks"));
  registry.extend("swamp/apply-checks", {}, {
    policy: {
      description: "old policy",
      execute: () => Promise.resolve({ pass: true }),
    },
  });

  registry.applyExtensionMembers("swamp/apply-checks", {}, {
    checks: {
      policy: {
        description: "new policy",
        execute: () => Promise.resolve({ pass: true }),
      },
    },
    resources: {
      data: {
        description: "replaced data",
        schema: z.object({}),
        lifetime: "infinite",
        garbageCollection: 1,
      },
    },
  });

  const after = registry.get("swamp/apply-checks")!;
  assertEquals(after.checks!.policy.description, "new policy");
  assertEquals(after.resources!.data.description, "replaced data");
});

Deno.test("ModelRegistry.applyExtensionMembers: rejects an addition that exists and leaves the type untouched", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/apply-reject-add"));
  const before = registry.get("swamp/apply-reject-add")!;

  assertThrows(
    () =>
      registry.applyExtensionMembers(
        "swamp/apply-reject-add",
        { methods: { fresh: stubMethod("fresh"), write: stubMethod("dup") } },
        {},
      ),
    Error,
    "Method 'write' already exists on behavior type 'swamp/apply-reject-add'",
  );
  const after = registry.get("swamp/apply-reject-add")!;
  assertEquals(after, before);
  assertEquals("fresh" in after.methods, false);
});

Deno.test("ModelRegistry.applyExtensionMembers: rejects an override of a missing member", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/apply-reject-override"));

  assertThrows(
    () =>
      registry.applyExtensionMembers(
        "swamp/apply-reject-override",
        {},
        { methods: { ghost: stubMethod("ghost") } },
      ),
    Error,
    "Method 'ghost' does not exist on behavior type 'swamp/apply-reject-override'",
  );
});

Deno.test("ModelRegistry.applyExtensionMembers: names shared with Object.prototype are own members, not existing ones", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/apply-proto"));
  registry.applyExtensionMembers(
    "swamp/apply-proto",
    { methods: { toString: stubMethod("custom toString") } },
    {},
  );
  assertEquals(
    registry.get("swamp/apply-proto")!.methods["toString"].description,
    "custom toString",
  );
  assertThrows(
    () =>
      registry.applyExtensionMembers("swamp/apply-proto", {}, {
        methods: { valueOf: stubMethod("valueOf") },
      }),
    Error,
    "Method 'valueOf' does not exist",
  );
});

Deno.test("ModelRegistry.applyExtensionMembers: throws on unregistered type", () => {
  const registry = new ModelRegistry();
  assertThrows(
    () => registry.applyExtensionMembers("swamp/apply-none", {}, {}),
    Error,
    "Cannot extend unregistered behavior type: swamp/apply-none",
  );
});

function createLazyEntry(typeString: string): LazyModelEntry {
  return {
    type: ModelType.create(typeString),
    bundlePath: `/repo/.swamp/bundles/${typeString}.js`,
    sourcePath: `/repo/extensions/models/${typeString}.ts`,
    version: "2026.01.15.1",
  };
}

Deno.test("ModelRegistry.registerLazy: adds lazy type to registry", () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));

  assertEquals(registry.has("@myorg/echo"), true);
  assertEquals(registry.isLazy("@myorg/echo"), true);
  assertEquals(registry.get("@myorg/echo"), undefined);
});

Deno.test("ModelRegistry.registerLazy: does not overwrite fully loaded type", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("@myorg/loaded"));
  registry.registerLazy(createLazyEntry("@myorg/loaded"));

  assertEquals(registry.isLazy("@myorg/loaded"), false);
  assertEquals(registry.get("@myorg/loaded")?.version, "2026.02.09.1");
});

Deno.test("ModelRegistry.registerLazy: does not overwrite existing lazy entry", () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));
  registry.registerLazy({
    ...createLazyEntry("@myorg/echo"),
    version: "9999.01.01.1",
  });

  assertEquals(registry.isLazy("@myorg/echo"), true);
});

Deno.test("ModelRegistry.types: includes both loaded and lazy types", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("@myorg/loaded"));
  registry.registerLazy(createLazyEntry("@myorg/lazy"));

  const types = registry.types().map((t) => t.normalized).sort();
  assertEquals(types, ["@myorg/lazy", "@myorg/loaded"]);
});

Deno.test("ModelRegistry.types: does not duplicate promoted lazy types", () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));
  registry.promoteFromLazy(createTestModel("@myorg/echo"));

  const types = registry.types().map((t) => t.normalized);
  assertEquals(types, ["@myorg/echo"]);
  assertEquals(registry.isLazy("@myorg/echo"), false);
  assertEquals(registry.get("@myorg/echo")?.version, "2026.02.09.1");
});

Deno.test("ModelRegistry.has: returns true for lazy types", () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));

  assertEquals(registry.has("@myorg/echo"), true);
  assertEquals(registry.has("@myorg/nonexistent"), false);
});

Deno.test("ModelRegistry.get: returns undefined for lazy types", () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));

  assertEquals(registry.get("@myorg/echo"), undefined);
});

Deno.test("ModelRegistry.ensureTypeLoaded: calls type loader for lazy types", async () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));

  let loadedType: string | null = null;
  registry.setTypeLoader((type) => {
    loadedType = type;
    registry.promoteFromLazy(createTestModel(type));
    return Promise.resolve();
  });

  await registry.ensureTypeLoaded("@myorg/echo");

  assertEquals(loadedType, "@myorg/echo");
  assertEquals(registry.isLazy("@myorg/echo"), false);
  assertEquals(registry.get("@myorg/echo")?.version, "2026.02.09.1");
});

Deno.test("ModelRegistry.ensureTypeLoaded: no-op for already loaded types", async () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("@myorg/loaded"));

  let called = false;
  registry.setTypeLoader(() => {
    called = true;
    return Promise.resolve();
  });

  await registry.ensureTypeLoaded("@myorg/loaded");
  assertEquals(called, false);
});

Deno.test("ModelRegistry.ensureTypeLoaded: no-op for unknown types", async () => {
  const registry = new ModelRegistry();

  let called = false;
  registry.setTypeLoader(() => {
    called = true;
    return Promise.resolve();
  });

  await registry.ensureTypeLoaded("@myorg/nonexistent");
  assertEquals(called, false);
});

Deno.test("ModelRegistry.ensureTypeLoaded: concurrent callers share same promise", async () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));

  let callCount = 0;
  registry.setTypeLoader(async (type) => {
    callCount++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    registry.promoteFromLazy(createTestModel(type));
  });

  await Promise.all([
    registry.ensureTypeLoaded("@myorg/echo"),
    registry.ensureTypeLoaded("@myorg/echo"),
    registry.ensureTypeLoaded("@myorg/echo"),
  ]);

  assertEquals(callCount, 1);
  assertEquals(registry.get("@myorg/echo")?.version, "2026.02.09.1");
});

Deno.test("ModelRegistry.ensureTypeLoaded: concurrent caller waits for extensions during load", async () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));

  // a concurrent caller arriving between promoteFromLazy and extend must wait
  // for the full load to complete
  registry.setTypeLoader(async (type) => {
    registry.promoteFromLazy(createTestModel(type));
    await new Promise((resolve) => setTimeout(resolve, 50));
    registry.extend(type, {
      extension_method: {
        description: "Extension method",
        arguments: z.object({}),
        execute: () => Promise.resolve({}),
      },
    });
  });

  const promise1 = registry.ensureTypeLoaded("@myorg/echo");

  await new Promise((resolve) => setTimeout(resolve, 10));

  await registry.ensureTypeLoaded("@myorg/echo");

  const modelDef = registry.get("@myorg/echo");
  assertEquals(modelDef !== undefined, true);
  assertEquals("extension_method" in modelDef!.methods, true);
  assertEquals("write" in modelDef!.methods, true);

  await promise1;
});

function extensionMethod(): Record<string, MethodDefinition> {
  return {
    addon_method: {
      description: "Added by an extension",
      arguments: z.object({}),
      execute: () => Promise.resolve({}),
    },
  };
}

Deno.test("ModelRegistry.ensureTypeLoaded: attaches extensions to an eagerly registered type", async () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("command/shell"));
  registry.setExtensionAttacher((type) => {
    registry.extend(type, extensionMethod());
    return Promise.resolve();
  });

  await registry.ensureTypeLoaded("command/shell");

  const def = registry.get("command/shell");
  assertEquals("addon_method" in def!.methods, true);
  assertEquals("write" in def!.methods, true);
});

Deno.test("ModelRegistry.ensureTypeLoaded: attaches once per type however often it is called", async () => {
  const registry = new ModelRegistry();
  const types = ["@myorg/a", "@myorg/b", "@myorg/c"];
  for (const type of types) registry.register(createTestModel(type));
  const calls: string[] = [];
  registry.setExtensionAttacher((type) => {
    calls.push(type);
    return Promise.resolve();
  });

  for (let i = 0; i < 50; i++) {
    await registry.ensureTypeLoaded(types[i % types.length]);
  }

  assertEquals(calls.sort(), types);
});

Deno.test("ModelRegistry.ensureTypeLoaded: concurrent callers share one extension attach", async () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("command/shell"));
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  registry.setExtensionAttacher(async (type) => {
    calls++;
    await gate.promise;
    registry.extend(type, extensionMethod());
  });

  const first = registry.ensureTypeLoaded("command/shell");
  const second = registry.ensureTypeLoaded("command/shell").then(() =>
    "addon_method" in registry.get("command/shell")!.methods
  );
  gate.resolve();
  await first;

  assertEquals(await second, true);
  assertEquals(calls, 1);
});

Deno.test("ModelRegistry.ensureTypeLoaded: a failed extension attach leaves the base type usable and retries", async () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("command/shell"));
  let calls = 0;
  registry.setExtensionAttacher((type) => {
    calls++;
    if (calls < 3) {
      return Promise.reject(new Error("database is locked"));
    }
    registry.extend(type, extensionMethod());
    return Promise.resolve();
  });

  await registry.ensureTypeLoaded("command/shell");
  assertEquals("write" in registry.get("command/shell")!.methods, true);
  assertEquals("addon_method" in registry.get("command/shell")!.methods, false);

  await registry.ensureTypeLoaded("command/shell");
  await registry.ensureTypeLoaded("command/shell");
  await registry.ensureTypeLoaded("command/shell");

  assertEquals(calls, 3);
  assertEquals("addon_method" in registry.get("command/shell")!.methods, true);
});

Deno.test("ModelRegistry.ensureTypeLoaded: an attacher that throws synchronously leaves the base type usable", async () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("command/shell"));
  registry.setExtensionAttacher(() => {
    throw new Error("catalog closed");
  });

  await registry.ensureTypeLoaded("command/shell");

  assertEquals("write" in registry.get("command/shell")!.methods, true);
});

Deno.test("ModelRegistry.ensureTypeLoaded: invalidateType re-arms the extension attach", async () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("@myorg/echo"));
  let calls = 0;
  registry.setExtensionAttacher(() => {
    calls++;
    return Promise.resolve();
  });

  await registry.ensureTypeLoaded("@myorg/echo");
  registry.invalidateType("@myorg/echo");
  registry.register(createTestModel("@myorg/echo"));
  await registry.ensureTypeLoaded("@myorg/echo");

  assertEquals(calls, 2);
});

Deno.test("ModelRegistry.ensureTypeLoaded: lazy types, before and after promotion, and unknown types never use the extension attacher", async () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));
  registry.setTypeLoader((type) => {
    registry.promoteFromLazy(createTestModel(type));
    return Promise.resolve();
  });
  let calls = 0;
  registry.setExtensionAttacher(() => {
    calls++;
    return Promise.resolve();
  });

  await registry.ensureTypeLoaded("@myorg/echo");
  await registry.ensureTypeLoaded("@myorg/echo");
  await registry.ensureTypeLoaded("@myorg/nonexistent");

  assertEquals(registry.get("@myorg/echo")?.version, "2026.02.09.1");
  assertEquals(calls, 0);
});

Deno.test("ModelRegistry.ensureTypeLoaded: attaches once the attacher is set later", async () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("command/shell"));

  await registry.ensureTypeLoaded("command/shell");
  assertEquals("addon_method" in registry.get("command/shell")!.methods, false);

  registry.setExtensionAttacher((type) => {
    registry.extend(type, extensionMethod());
    return Promise.resolve();
  });
  await registry.ensureTypeLoaded("command/shell");

  assertEquals("addon_method" in registry.get("command/shell")!.methods, true);
});

Deno.test("ModelRegistry.setExtensionAttacher: a new attacher checks every type again", async () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("command/shell"));
  const calls: string[] = [];
  registry.setExtensionAttacher(() => {
    calls.push("first");
    return Promise.resolve();
  });
  await registry.ensureTypeLoaded("command/shell");

  registry.setExtensionAttacher(() => {
    calls.push("second");
    return Promise.resolve();
  });
  await registry.ensureTypeLoaded("command/shell");
  registry.setExtensionAttacher(null);
  await registry.ensureTypeLoaded("command/shell");

  assertEquals(calls, ["first", "second"]);
});

Deno.test("ModelRegistry.extend: refuses control-plane types", () => {
  const registry = new ModelRegistry();
  for (const type of ["swamp/grant", "@swamp/grant", "swamp/worker"]) {
    registry.register(createTestModel(type));
    assertThrows(
      () => registry.extend(type, extensionMethod()),
      Error,
      "Cannot extend control-plane behavior type",
    );
    assertThrows(
      () =>
        registry.applyExtensionMembers(
          type,
          { methods: extensionMethod() },
          {},
        ),
      Error,
      "Cannot extend control-plane behavior type",
    );
    assertEquals("addon_method" in registry.get(type)!.methods, false);
  }
});

Deno.test("ModelRegistry.ensureTypeLoaded: control-plane types are never extended", async () => {
  const registry = new ModelRegistry();
  const types = ["swamp/grant", "@swamp/grant", "swamp/worker"];
  for (const type of types) registry.register(createTestModel(type));
  let calls = 0;
  registry.setExtensionAttacher(() => {
    calls++;
    return Promise.resolve();
  });

  for (const type of types) await registry.ensureTypeLoaded(type);

  assertEquals(calls, 0);
});

Deno.test("ModelRegistry.ensureTypeLoaded: retries after transient failure", async () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));

  let callCount = 0;
  registry.setTypeLoader((type) => {
    callCount++;
    if (callCount === 1) {
      return Promise.reject(new Error("transient I/O error"));
    }
    registry.promoteFromLazy(createTestModel(type));
    return Promise.resolve();
  });

  let caught = false;
  try {
    await registry.ensureTypeLoaded("@myorg/echo");
  } catch {
    caught = true;
  }
  assertEquals(caught, true);
  assertEquals(callCount, 1);
  assertEquals(registry.get("@myorg/echo"), undefined);

  await registry.ensureTypeLoaded("@myorg/echo");
  assertEquals(callCount, 2);
  assertEquals(registry.get("@myorg/echo")?.version, "2026.02.09.1");
});

Deno.test("ModelRegistry.invalidateType: removes lazy type", () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));
  assertEquals(registry.has("@myorg/echo"), true);

  registry.invalidateType("@myorg/echo");
  assertEquals(registry.has("@myorg/echo"), false);
  assertEquals(registry.isLazy("@myorg/echo"), false);
});

Deno.test("ModelRegistry.invalidateType: removes promoted type", () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));
  registry.promoteFromLazy(createTestModel("@myorg/echo"));
  assertEquals(registry.get("@myorg/echo") !== undefined, true);

  registry.invalidateType("@myorg/echo");
  assertEquals(registry.get("@myorg/echo"), undefined);
  assertEquals(registry.has("@myorg/echo"), false);
});

Deno.test("ModelRegistry.invalidateType: no-op for unknown type", () => {
  const registry = new ModelRegistry();
  registry.invalidateType("@myorg/nonexistent");
  assertEquals(registry.has("@myorg/nonexistent"), false);
});

Deno.test("ModelRegistry.invalidateType: re-register and reload after invalidation", async () => {
  const registry = new ModelRegistry();
  registry.registerLazy(createLazyEntry("@myorg/echo"));
  registry.setTypeLoader((type) => {
    registry.promoteFromLazy(createTestModel(type));
    return Promise.resolve();
  });

  await registry.ensureTypeLoaded("@myorg/echo");
  assertEquals(registry.get("@myorg/echo")?.version, "2026.02.09.1");

  registry.invalidateType("@myorg/echo");
  assertEquals(registry.get("@myorg/echo"), undefined);

  registry.registerLazy({
    ...createLazyEntry("@myorg/echo"),
    sourceFingerprint: "new-fingerprint",
  });
  await registry.ensureTypeLoaded("@myorg/echo");
  assertEquals(registry.get("@myorg/echo")?.version, "2026.02.09.1");
});

Deno.test("ModelRegistry.refreshSources: does nothing without a refresher", async () => {
  assertEquals(await new ModelRegistry().refreshSources(), 0);
});

Deno.test("ModelRegistry.refreshSources: a call during a pass waits for a new pass, shared by its peers", async () => {
  const registry = new ModelRegistry();
  const starts: number[] = [];
  const releases: Array<() => void> = [];
  registry.setSourceRefresher(() => {
    const pass = starts.length + 1;
    starts.push(pass);
    return new Promise<number>((resolve) => releases.push(() => resolve(pass)));
  });

  const first = registry.refreshSources();
  assertEquals(starts.length, 1);
  // Edits made now must not be judged by the pass already running.
  const second = registry.refreshSources();
  const third = registry.refreshSources();
  assertEquals(starts.length, 1);

  releases[0]();
  assertEquals(await first, 1);
  await waitFor(() => starts.length === 2, "the second pass");
  releases[1]();
  // callers sharing a pass get that pass's count
  assertEquals(await Promise.all([second, third]), [2, 2]);
  assertEquals(starts.length, 2);
});

Deno.test("ModelRegistry.refreshSources: a failed pass rejects its callers and does not block the next", async () => {
  const registry = new ModelRegistry();
  let calls = 0;
  registry.setSourceRefresher(() => {
    calls++;
    return calls === 1
      ? Promise.reject(new Error("scan failed"))
      : Promise.resolve(0);
  });

  await assertRejects(() => registry.refreshSources(), Error, "scan failed");
  await registry.refreshSources();
  assertEquals(calls, 2);
});

Deno.test("ModelRegistry.refreshSources: force reaches the refresher, and an unforced call passes none", async () => {
  const registry = new ModelRegistry();
  const seen: Array<boolean | undefined> = [];
  registry.setSourceRefresher((options) => {
    seen.push(options?.force);
    return Promise.resolve(0);
  });

  await registry.refreshSources(undefined, { force: true });
  await registry.refreshSources();

  assertEquals(seen, [true, undefined]);
});

for (const order of [["unforced", "forced"], ["forced", "unforced"]]) {
  Deno.test(`ModelRegistry.refreshSources: a queued pass shared by ${order[0]} then ${order[1]} callers is forced, and the pass after it is not`, async () => {
    const registry = new ModelRegistry();
    const seen: Array<boolean | undefined> = [];
    const releases: Array<() => void> = [];
    registry.setSourceRefresher((options) => {
      seen.push(options?.force);
      return new Promise<number>((resolve) => releases.push(() => resolve(0)));
    });

    const first = registry.refreshSources();
    const queued = order.map((kind) =>
      registry.refreshSources(
        undefined,
        kind === "forced" ? { force: true } : undefined,
      )
    );
    releases[0]();
    await first;
    await waitFor(() => seen.length === 2, "the queued pass");
    const after = registry.refreshSources();
    releases[1]();
    await Promise.all(queued);
    await waitFor(() => seen.length === 3, "the pass after it");
    releases[2]();
    await after;

    assertEquals(seen, [undefined, true, undefined]);
  });
}

Deno.test("ModelRegistry.refreshSources: each pass runs through the given schedule", async () => {
  const registry = new ModelRegistry();
  const order: string[] = [];
  registry.setSourceRefresher(() => {
    order.push("pass");
    return Promise.resolve(4);
  });

  const reloaded = await registry.refreshSources(async (pass) => {
    order.push("lock");
    const count = await pass();
    order.push("unlock");
    return count;
  });

  assertEquals(order, ["lock", "pass", "unlock"]);
  assertEquals(reloaded, 4);
});

Deno.test("ResourceWriteOverridesSchema: accepts every override and strips unknown keys", () => {
  assertEquals(
    ResourceWriteOverridesSchema.parse({
      lifetime: "7d",
      garbageCollection: 3,
      tags: { provider: "claude" },
      fromANewerWorker: true,
    }),
    { lifetime: "7d", garbageCollection: 3, tags: { provider: "claude" } },
  );
  assertEquals(ResourceWriteOverridesSchema.parse({}), {});
});

Deno.test("ResourceWriteOverridesSchema: rejects non-string tags and invalid policies", () => {
  assertEquals(
    ResourceWriteOverridesSchema.safeParse({ tags: { exitCode: 0 } }).success,
    false,
  );
  assertEquals(
    ResourceWriteOverridesSchema.safeParse({ lifetime: "forever" }).success,
    false,
  );
  assertEquals(
    ResourceWriteOverridesSchema.safeParse({ garbageCollection: 0 }).success,
    false,
  );
});

Deno.test("FileWriterOverridesSchema: accepts file overrides and rejects bad types", () => {
  assertEquals(
    FileWriterOverridesSchema.parse({
      contentType: "text/plain",
      lifetime: "1h",
      garbageCollection: "2d",
      streaming: true,
      tags: { probe: "file" },
    }),
    {
      contentType: "text/plain",
      lifetime: "1h",
      garbageCollection: "2d",
      streaming: true,
      tags: { probe: "file" },
    },
  );
  assertEquals(
    FileWriterOverridesSchema.safeParse({ contentType: 5 }).success,
    false,
  );
  assertEquals(
    FileWriterOverridesSchema.safeParse({ streaming: "yes" }).success,
    false,
  );
});

Deno.test("ModelRegistry.register: a field marked both sensitive and secrets: refuse is a schema error (typed-secrets 3.4)", () => {
  const registry = new ModelRegistry();
  const model: ModelDefinition = {
    ...createTestModel("swamp/conflict"),
    methods: {
      run: {
        description: "r",
        arguments: z.object({
          a: z.string().meta({ sensitive: true, secrets: "refuse" }),
        }),
        execute: () => Promise.resolve({}),
      },
    },
  };
  const error = assertThrows(() => registry.register(model), Error);
  assertEquals(
    error.message.startsWith(
      "Behavior type 'swamp/conflict' method 'run' arguments: field 'a' is " +
        'marked both sensitive and secrets: "refuse"',
    ),
    true,
    error.message,
  );
  assertEquals(registry.has("swamp/conflict"), false);
  registry.register({
    ...createTestModel("swamp/fine"),
    globalArguments: z.object({ g: z.string().meta({ sensitive: true }) }),
    methods: {
      run: {
        description: "r",
        arguments: z.object({
          a: z.string().meta({ secrets: "refuse" }),
          b: z.string().meta({ sensitive: true, secrets: "other" }),
        }),
        execute: () => Promise.resolve({}),
      },
    },
  });
  assertEquals(registry.has("swamp/fine"), true);
});

Deno.test("ModelRegistry.extend and applyExtensionMembers: a method with the sensitive and refuse conflict is refused and the type is untouched", () => {
  const registry = new ModelRegistry();
  registry.register(createTestModel("swamp/base"));
  const before = Object.keys(registry.get("swamp/base")!.methods);
  const bad: MethodDefinition = {
    description: "r",
    arguments: z.object({
      a: z.string().meta({ sensitive: true, secrets: "refuse" }),
    }),
    execute: () => Promise.resolve({}),
  };
  assertThrows(
    () => registry.extend("swamp/base", { extra: bad }),
    Error,
    "method 'extra' arguments: field 'a'",
  );
  assertEquals(Object.keys(registry.get("swamp/base")!.methods), before);
  assertThrows(
    () =>
      registry.applyExtensionMembers(
        "swamp/base",
        { methods: { extra: bad } },
        {},
      ),
    Error,
    "method 'extra' arguments: field 'a'",
  );
  assertThrows(
    () =>
      registry.applyExtensionMembers("swamp/base", {}, {
        methods: { [before[0]]: bad },
      }),
    Error,
    `method '${before[0]}' arguments: field 'a'`,
  );
  assertEquals(Object.keys(registry.get("swamp/base")!.methods), before);
});

Deno.test("ModelRegistry.register: a data marker in global arguments is refused; one on a method argument registers", () => {
  const registry = new ModelRegistry();
  const refused: ModelDefinition = {
    ...createTestModel("swamp/data-global"),
    globalArguments: z.object({ a: z.string().meta({ data: true }) }),
  };
  assertThrows(
    () => registry.register(refused),
    Error,
    "Behavior type 'swamp/data-global' global arguments: field 'a' is marked data: true",
  );
  registry.register({
    ...createTestModel("swamp/data-method"),
    methods: {
      run: {
        description: "r",
        arguments: z.object({ a: z.string().meta({ data: true }) }),
        execute: () => Promise.resolve({}),
      },
    },
  });
  assertEquals(registry.has("swamp/data-method"), true);
});

Deno.test("ModelRegistry.lifecycleAttachmentRefusals: lists only attachments with a refusal, by type then source", () => {
  const registry = new ModelRegistry();
  registry.recordLifecycleAttachment("@x/b", {
    sourcePath: "/repo/b.ts",
    owner: "b",
    refusal: "invalid",
  });
  registry.recordLifecycleAttachment("@x/a", {
    sourcePath: "/repo/ok.ts",
    owner: "ok",
  });
  registry.recordLifecycleAttachment("@x/a", {
    sourcePath: "/repo/a.ts",
    owner: "a",
    refusal: "flag off",
  });
  assertEquals(registry.lifecycleAttachmentRefusals(), [
    { type: "@x/a", sourcePath: "/repo/a.ts", refusal: "flag off" },
    { type: "@x/b", sourcePath: "/repo/b.ts", refusal: "invalid" },
  ]);
});

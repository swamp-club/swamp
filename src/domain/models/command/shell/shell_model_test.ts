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
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { assertNotEquals } from "@std/assert/not-equals";
import { join } from "@std/path";
import { createExtensionCelEnvironment } from "../../../../infrastructure/cel/cel_evaluator.ts";
import { createDefinitionId } from "../../../definitions/definition.ts";
import {
  outputLogStream,
  placeShellDataSplices,
  refuseShellSecretDestinations,
  SHELL_DATA_PLACEMENT_REFUSED,
  SHELL_ENVIRONMENT_VALUE_REFUSED,
  SHELL_MODEL_TYPE,
  ShellDataAttributesSchema,
  type ShellInputAttributes,
  ShellInputAttributesSchema,
  shellModel,
} from "./shell_model.ts";
import { UserError } from "../../../errors.ts";
import {
  isLongTextSource,
  markStreamsLongText,
} from "../../long_text_source.ts";
import { StreamingJson } from "../../streaming_json.ts";
import { secretOccurrencesOf } from "../../../vaults/secret_occurrences.ts";
import { SecretDestinationRefusedError } from "../../secret_destinations.ts";
import { extractFieldsWithMetadata } from "../../zod_field_metadata.ts";
import { selectShellStrategy } from "./shell_strategy.ts";
import type { DataHandle, DataWriter, MethodContext } from "../../model.ts";
import { ModelType } from "../../model_type.ts";
import type { UnifiedDataRepository } from "../../../data/repositories.ts";
import { SOLO_NAMESPACE } from "../../../data/namespace.ts";
import type { DefinitionRepository } from "../../../definitions/repositories.ts";
import { type DataId, generateDataId } from "../../../data/data_id.ts";
import { getLogger } from "@logtape/logtape";
import { SecretRedactor } from "../../../secrets/mod.ts";
import { VaultSecretBag } from "../../../vaults/vault_secret_bag.ts";
import { SecretBagRegistry } from "../../../vaults/secret_bag_registry.ts";
import { Definition } from "../../../definitions/definition.ts";
import { extractForeignTemplateFields } from "../../foreign_template_fields.ts";
import { DefaultModelValidationService } from "../../validation_service.ts";
import { waitFor } from "@swamp-club/swamp-testing";
import { setProcessGroupIsolation } from "../../../../infrastructure/process/process_group_policy.ts";
import { isProcessAlive } from "../../../../infrastructure/process/process_kill.ts";
import { withMockedEnv } from "../../../../infrastructure/persistence/path_test_helpers.ts";
import {
  processLockHolderMarker,
  SWAMP_LOCK_HOLDER_TOKENS,
} from "../../../datastore/lock_holder_marker.ts";

const REF = { vaultName: "v", key: "k" };

/**
 * skipped on Windows, where selectShellStrategy returns PowerShellStrategy and
 * POSIX-style commands would not run as written; windowsOnlyTest covers the
 * same behavior
 */
function posixOnlyTest(
  name: string,
  fn: () => Promise<void> | void,
): void {
  Deno.test({ name, ignore: Deno.build.os === "windows", fn });
}

function windowsOnlyTest(
  name: string,
  fn: () => Promise<void> | void,
): void {
  Deno.test({ name, ignore: Deno.build.os !== "windows", fn });
}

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
          definitionHash: "test-hash",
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
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 10,
        streaming: false,
        tags: {},
        ownerDefinition: {
          definitionHash: "test-hash",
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
      async writeStream(
        stream: ReadableStream<Uint8Array>,
      ): Promise<DataHandle> {
        const content = await new Response(stream).bytes();
        const handle = buildHandle(content);
        results.push({ handle, content });
        return handle;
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

function getResultAttributes(
  results: MockWriterResult[],
  namePart: string,
): Record<string, unknown> | undefined {
  const result = results.find((r) => r.handle.name.includes(namePart));
  if (!result) return undefined;
  return JSON.parse(new TextDecoder().decode(result.content));
}

function getOutputLogContent(results: MockWriterResult[]): string {
  const logResult = results.find((r) =>
    r.handle.kind === "file" && r.handle.specName === "log"
  );
  if (!logResult) return "";
  return new TextDecoder().decode(logResult.content);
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

function createTestContext(
  overrides?: Partial<MethodContext>,
): {
  context: MethodContext;
  getResults: () => MockWriterResult[];
} {
  const { writeResource, createFileWriter, getResults } = createMockWriters();
  const context: MethodContext = {
    signal: new AbortController().signal,
    repoDir: "/tmp",
    modelType: SHELL_MODEL_TYPE,
    modelId: crypto.randomUUID(),
    globalArgs: {},
    definition: {
      id: crypto.randomUUID(),
      name: "test-shell",
      version: 1,
      tags: {},
    },
    methodName: "execute",
    logger: getLogger(["test"]),
    dataRepository: createMockDataRepo(),
    definitionRepository: createMockDefinitionRepo(),
    writeResource,
    createFileWriter,
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
    createCelEnvironment: createExtensionCelEnvironment,
    ...overrides,
  };
  return { context, getResults };
}

Deno.test("SHELL_MODEL_TYPE has correct normalized type", () => {
  assertEquals(SHELL_MODEL_TYPE.normalized, "command/shell");
});

Deno.test("shellModel has correct version", () => {
  assertEquals(shellModel.version, "2026.02.09.1");
});

Deno.test("shellModel.type equals SHELL_MODEL_TYPE", () => {
  assertEquals(shellModel.type.equals(SHELL_MODEL_TYPE), true);
});

Deno.test("shellModel: the result keeps five more versions than the log", () => {
  const log = shellModel.files?.["log"]?.garbageCollection;
  const result = shellModel.resources?.["result"]?.garbageCollection;
  assertEquals(typeof log, "number");
  assertEquals(result, (log as number) + 5);
});

Deno.test("ShellInputAttributesSchema: run is declared foreign template text", () => {
  assertEquals(extractForeignTemplateFields(ShellInputAttributesSchema), [
    "run",
  ]);
});

Deno.test("shellModel: validate accepts shell parameter expansion in run with no warning", async () => {
  const definition = Definition.create({
    name: "sh-env",
    methods: { execute: { arguments: { run: 'echo "home is ${HOME}"' } } },
  });
  const { results, warnings } = await new DefaultModelValidationService()
    .validateModel(definition, shellModel, createMockDefinitionRepo());
  const expressionPaths = results.find((r) => r.name === "Expression paths");
  assertEquals(expressionPaths?.passed, true);
  assertEquals(warnings, []);
});

Deno.test("shellModel: validate still checks ${{ }} expressions in run", async () => {
  const definition = Definition.create({
    name: "sh-env",
    // In swamp's own data namespace, so not another templating system's text.
    methods: {
      execute: { arguments: { run: "echo ${{ data.nope('my-model') }}" } },
    },
  });
  const { results } = await new DefaultModelValidationService()
    .validateModel(definition, shellModel, createMockDefinitionRepo());
  const expressionPaths = results.find((r) => r.name === "Expression paths");
  assertEquals(expressionPaths?.passed, false);
  assertStringIncludes(expressionPaths?.error ?? "", "data.nope");
});

Deno.test("ShellInputAttributesSchema validates run command", () => {
  const result = ShellInputAttributesSchema.safeParse({ run: "echo hello" });
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals(result.data.run, "echo hello");
  }
});

Deno.test("ShellInputAttributesSchema validates all optional fields", () => {
  const result = ShellInputAttributesSchema.safeParse({
    run: "echo hello",
    workingDir: "/tmp",
    timeout: 5000,
    env: { FOO: "bar" },
  });
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals(result.data.run, "echo hello");
    assertEquals(result.data.workingDir, "/tmp");
    assertEquals(result.data.timeout, 5000);
    assertEquals(result.data.env, { FOO: "bar" });
  }
});

Deno.test("ShellInputAttributesSchema rejects empty run command", () => {
  const result = ShellInputAttributesSchema.safeParse({ run: "" });
  assertEquals(result.success, false);
});

Deno.test("ShellInputAttributesSchema rejects missing run command", () => {
  const result = ShellInputAttributesSchema.safeParse({});
  assertEquals(result.success, false);
});

Deno.test("ShellInputAttributesSchema rejects negative timeout", () => {
  const result = ShellInputAttributesSchema.safeParse({
    run: "echo hello",
    timeout: -1,
  });
  assertEquals(result.success, false);
});

Deno.test("ShellInputAttributesSchema rejects zero timeout", () => {
  const result = ShellInputAttributesSchema.safeParse({
    run: "echo hello",
    timeout: 0,
  });
  assertEquals(result.success, false);
});

Deno.test("ShellDataAttributesSchema validates correct data", () => {
  const result = ShellDataAttributesSchema.safeParse({
    exitCode: 0,
    executedAt: "2024-01-15T10:30:00.000Z",
    command: "echo hello",
    durationMs: 15,
  });
  assertEquals(result.success, true);
});

Deno.test("ShellDataAttributesSchema validates without durationMs", () => {
  const result = ShellDataAttributesSchema.safeParse({
    exitCode: 0,
    executedAt: "2024-01-15T10:30:00.000Z",
    command: "echo hello",
  });
  assertEquals(result.success, true);
});

Deno.test("ShellDataAttributesSchema rejects invalid timestamp", () => {
  const result = ShellDataAttributesSchema.safeParse({
    stdout: "",
    stderr: "",
    exitCode: 0,
    executedAt: "not-a-date",
    command: "echo hello",
  });
  assertEquals(result.success, false);
});

Deno.test("shellModel has execute method", () => {
  assertEquals("execute" in shellModel.methods, true);
  assertEquals(
    shellModel.methods.execute.description,
    "Execute the shell command and capture stdout, stderr, and exit code",
  );
});

posixOnlyTest("shellModel.methods.execute runs simple command", async () => {
  const args: ShellInputAttributes = { run: "echo hello" };

  const { context, getResults } = createTestContext();
  await shellModel.methods.execute.execute(args, context);

  const attrs = getResultAttributes(getResults(), "result");
  assertEquals(attrs?.exitCode, 0);
  assertEquals(attrs?.command, "echo hello");
  assertEquals(typeof attrs?.executedAt, "string");
  assertEquals(typeof attrs?.durationMs, "number");

  const logContent = getOutputLogContent(getResults());
  assertStringIncludes(logContent, "hello");
});

posixOnlyTest("shellModel.methods.execute captures stderr", async () => {
  const args: ShellInputAttributes = { run: "echo error >&2" };

  const { context, getResults } = createTestContext();
  await shellModel.methods.execute.execute(args, context);

  const attrs = getResultAttributes(getResults(), "result");
  assertEquals(attrs?.exitCode, 0);

  const logContent = getOutputLogContent(getResults());
  assertStringIncludes(logContent, "error");
});

posixOnlyTest(
  "shellModel.methods.execute throws on non-zero exit code",
  async () => {
    const args: ShellInputAttributes = { run: "exit 42" };

    const { context } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
      "Command exited with code 42",
    );
  },
);

// output is written before the failure throw, so a failed step still leaves a
// log

posixOnlyTest(
  "shellModel.methods.execute persists the log when the command fails",
  async () => {
    const args: ShellInputAttributes = {
      run: "echo saying-something; echo and-failing >&2; exit 3",
    };

    const { context, getResults } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
      "Command exited with code 3",
    );

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "saying-something");
    assertStringIncludes(logContent, "and-failing");
  },
);

posixOnlyTest(
  "shellModel.methods.execute persists the result attributes when the command fails",
  async () => {
    const args: ShellInputAttributes = { run: "exit 42" };

    const { context, getResults } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
    );

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 42);
  },
);

posixOnlyTest(
  "shellModel.methods.execute attaches the data handles to the thrown error",
  async () => {
    const args: ShellInputAttributes = { run: "echo before-failing; exit 1" };

    const { context } = createTestContext();
    const error = await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
    );

    // the execution service reads dataHandles off the error to turn them into
    // artifacts on the failed step
    const handles = (error as Error & { dataHandles?: DataHandle[] })
      .dataHandles;
    assertEquals(handles?.length, 2);
    assertEquals(
      handles?.some((h) => h.specName === "log"),
      true,
      "the log handle must reach the failed step",
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute throws on command failure",
  async () => {
    const args: ShellInputAttributes = { run: "false" };

    const { context } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
      "Command exited with code 1",
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute: aborting the step terminates every process it started",
  async () => {
    // aborting must signal the command's whole process group, not only `sh`, or
    // its children keep running after the step reports cancelled
    const previous = setProcessGroupIsolation("always");
    const pidFile = await Deno.makeTempFile({ prefix: "swamp-pid-" });
    const readPid = async () =>
      Number((await Deno.readTextFile(pidFile)).trim());
    try {
      const controller = new AbortController();
      const args: ShellInputAttributes = {
        run: `sleep 30 & echo $! > '${pidFile}'; wait`,
      };
      const { context } = createTestContext({ signal: controller.signal });
      const run = shellModel.methods.execute.execute(args, context);
      await waitFor(
        () => readPid().then((pid) => pid > 0, () => false),
        "grandchild pid file",
      );
      controller.abort();

      await assertRejects(() => run);
      const grandchild = await readPid();
      await waitFor(
        () => !isProcessAlive(grandchild),
        "grandchild to be terminated",
      );
    } finally {
      setProcessGroupIsolation(previous);
      const pid = await readPid().catch(() => 0);
      if (pid > 0) {
        try {
          Deno.kill(pid, "SIGKILL");
        } catch { /* already gone */ }
      }
      await Deno.remove(pidFile).catch(() => {});
    }
  },
);

Deno.test({
  name: "shellModel.methods.execute respects workingDir",
  // Hardcoded POSIX path (`/tmp`) and shell builtin (`pwd`).
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const args: ShellInputAttributes = {
      run: "pwd",
      workingDir: "/tmp",
    };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    // Use realPathSync to handle symlinks (e.g., /tmp -> /private/tmp on macOS)
    const expectedPath = Deno.realPathSync("/tmp");
    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 0);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, expectedPath);
  },
});

posixOnlyTest("shellModel.methods.execute respects env variables", async () => {
  const args: ShellInputAttributes = {
    run: "echo $MY_TEST_VAR",
    env: { MY_TEST_VAR: "test_value" },
  };

  const { context, getResults } = createTestContext();
  await shellModel.methods.execute.execute(args, context);

  const attrs = getResultAttributes(getResults(), "result");
  assertEquals(attrs?.exitCode, 0);

  const logContent = getOutputLogContent(getResults());
  assertStringIncludes(logContent, "test_value");
});

posixOnlyTest(
  "shellModel.methods.execute strips SWAMP_* vars from child env",
  async () => {
    await withMockedEnv(
      { SWAMP_SERVER_TOKEN: "test.leaked-secret" },
      async () => {
        const args: ShellInputAttributes = {
          run: "echo SWAMP_SERVER_TOKEN=$SWAMP_SERVER_TOKEN",
        };

        const { context, getResults } = createTestContext();
        await shellModel.methods.execute.execute(args, context);

        const logContent = getOutputLogContent(getResults());
        assertStringIncludes(logContent, "SWAMP_SERVER_TOKEN=");
        assertEquals(logContent.includes("leaked-secret"), false);
      },
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute passes the nested-swamp vars but no credential",
  async () => {
    await withMockedEnv(
      {
        SWAMP_NESTED_GATE_PASS: "4242.e30.c2ln",
        SWAMP_LOCK_HOLDER_PID: "4242",
        SWAMP_LOCK_ANCESTOR_PIDS: "4141,4242",
        SWAMP_API_KEY: "test.leaked-key",
        SWAMP_API_KEY_FILE: "/test/leaked-key-file",
        SWAMP_SIGNIN_TOKEN: "test.leaked-token",
      },
      async () => {
        const args: ShellInputAttributes = {
          run: '[ "$SWAMP_NESTED_GATE_PASS" = 4242.e30.c2ln ] && ' +
            "echo PASS=$SWAMP_NESTED_GATE_PASS LOCK=$SWAMP_LOCK_HOLDER_PID " +
            "ANCESTORS=$SWAMP_LOCK_ANCESTOR_PIDS " +
            "KEY=$SWAMP_API_KEY$SWAMP_API_KEY_FILE$SWAMP_SIGNIN_TOKEN",
        };

        const { context, getResults } = createTestContext();
        await shellModel.methods.execute.execute(args, context);

        const logContent = getOutputLogContent(getResults());
        assertEquals(
          logContent.trimEnd().endsWith(
            "PASS=4242.***.*** LOCK=4242 ANCESTORS=4141,4242 KEY=",
          ),
          true,
        );
        assertEquals(logContent.includes("leaked"), false);
      },
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute hands the child the locks its run holds",
  async () => {
    await withMockedEnv(
      { [SWAMP_LOCK_HOLDER_TOKENS]: "4141:inherited" },
      async () => {
        const args: ShellInputAttributes = {
          run: "echo TOKENS=$SWAMP_LOCK_HOLDER_TOKENS",
        };

        const { context, getResults } = createTestContext();
        await processLockHolderMarker.runHolding(
          ["step-lock"],
          () => shellModel.methods.execute.execute(args, context),
        );

        const logContent = getOutputLogContent(getResults());
        assertStringIncludes(
          logContent,
          `TOKENS=4141:inherited,${Deno.pid}:step-lock`,
        );
      },
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute takes its run's locks back after the command and before it writes (swamp-club#3111)",
  async () => {
    await withMockedEnv(
      { [SWAMP_LOCK_HOLDER_TOKENS]: undefined },
      async () => {
        const { context, getResults } = createTestContext();
        const writesAtReclaim: number[] = [];
        let generation = 1;
        const locks = {
          lockIds: () => [`step-lock-${generation}`],
          reclaim: () => {
            writesAtReclaim.push(getResults().length);
            generation++;
            return Promise.resolve();
          },
        };

        await processLockHolderMarker.runHolding(
          locks,
          () =>
            shellModel.methods.execute.execute({
              run: "echo TOKENS=$SWAMP_LOCK_HOLDER_TOKENS",
            }, context),
        );

        // The command was lent the nonce the lock had while it ran, and the
        // lock was re-keyed once, before anything was written.
        assertStringIncludes(
          getOutputLogContent(getResults()),
          `TOKENS=${Deno.pid}:step-lock-1`,
        );
        assertEquals(writesAtReclaim, [0]);
      },
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute writes nothing when its run's locks cannot be taken back",
  async () => {
    const { context, getResults } = createTestContext();
    const locks = {
      lockIds: () => ["step-lock"],
      reclaim: () =>
        Promise.reject(new Error("structural command still working")),
    };

    await assertRejects(
      () =>
        processLockHolderMarker.runHolding(
          locks,
          () => shellModel.methods.execute.execute({ run: "echo hi" }, context),
        ),
      Error,
      "structural command still working",
    );
    assertEquals(getResults().length, 0);
  },
);

posixOnlyTest(
  "shellModel.methods.execute: a cancelled step ends its hand-off with its signal and writes nothing when the locks are not taken back (swamp-club#3157)",
  async () => {
    const controller = new AbortController();
    const { context, getResults } = createTestContext({
      signal: controller.signal,
    });
    const started = await Deno.makeTempFile({ prefix: "swamp-started-" });
    try {
      // As the real reclaim does: it rejects once its run is cancelled.
      let given: AbortSignal | undefined;
      const locks = {
        lockIds: () => ["step-lock"],
        reclaim: (signal?: AbortSignal) => {
          given = signal;
          return signal?.aborted
            ? Promise.reject(new DOMException("cancelled", "AbortError"))
            : Promise.resolve();
        },
      };

      const run = processLockHolderMarker.runHolding(
        locks,
        () =>
          shellModel.methods.execute.execute({
            run: `echo up > '${started}'; sleep 30`,
          }, context),
      );
      await waitFor(
        async () => (await Deno.readTextFile(started)).includes("up"),
        "the command to start",
      );
      controller.abort();

      const error = await assertRejects(() => run, DOMException);
      assertEquals(error.name, "AbortError");
      assertEquals(given, controller.signal);
      assertEquals(getResults().length, 0);
    } finally {
      await Deno.remove(started).catch(() => {});
    }
  },
);

posixOnlyTest(
  "shellModel.methods.execute: a command that finished before the cancel ends its hand-off with no signal, so its output is kept",
  async () => {
    const controller = new AbortController();
    const { context, getResults } = createTestContext({
      signal: controller.signal,
    });
    const given: Array<AbortSignal | undefined> = [];
    const locks = {
      lockIds: () => ["step-lock"],
      reclaim: (signal?: AbortSignal) => {
        given.push(signal);
        controller.abort();
        return Promise.resolve();
      },
    };

    await processLockHolderMarker.runHolding(
      locks,
      () => shellModel.methods.execute.execute({ run: "echo done" }, context),
    );

    assertEquals(given, [undefined]);
    assertStringIncludes(getOutputLogContent(getResults()), "done");
  },
);

posixOnlyTest(
  "shellModel.methods.execute: a cancelled step whose locks were taken back still writes its result and log",
  async () => {
    const controller = new AbortController();
    const { context, getResults } = createTestContext({
      signal: controller.signal,
    });
    const started = await Deno.makeTempFile({ prefix: "swamp-started-" });
    try {
      // No structural command at work: the reclaim succeeds though cancelled.
      const locks = {
        lockIds: () => ["step-lock"],
        reclaim: () => Promise.resolve(),
      };
      const run = processLockHolderMarker.runHolding(
        locks,
        () =>
          shellModel.methods.execute.execute({
            run: `echo up > '${started}'; sleep 30`,
          }, context),
      );
      await waitFor(
        async () => (await Deno.readTextFile(started)).includes("up"),
        "the command to start",
      );
      controller.abort();

      await assertRejects(() => run, Error, "Command exited with code -1");
      assertEquals(getResults().length, 2);
    } finally {
      await Deno.remove(started).catch(() => {});
    }
  },
);

posixOnlyTest(
  "shellModel.methods.execute lets explicit user env override the held locks",
  async () => {
    await withMockedEnv(
      { [SWAMP_LOCK_HOLDER_TOKENS]: undefined },
      async () => {
        const args: ShellInputAttributes = {
          run: "echo TOKENS=$SWAMP_LOCK_HOLDER_TOKENS",
          env: { [SWAMP_LOCK_HOLDER_TOKENS]: "user-value" },
        };

        const { context, getResults } = createTestContext();
        await processLockHolderMarker.runHolding(
          ["step-lock"],
          () => shellModel.methods.execute.execute(args, context),
        );

        const logContent = getOutputLogContent(getResults());
        assertStringIncludes(logContent, "TOKENS=user-value");
      },
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute preserves PATH in child env",
  async () => {
    const args: ShellInputAttributes = { run: "echo PATH=$PATH" };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "PATH=/");
  },
);

posixOnlyTest(
  "shellModel.methods.execute merges user env on top of safe base",
  async () => {
    const args: ShellInputAttributes = {
      run: "echo MY_VAR=$MY_VAR && echo PATH=$PATH",
      env: { MY_VAR: "user-value" },
    };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "MY_VAR=user-value");
    assertStringIncludes(logContent, "PATH=/");
  },
);

posixOnlyTest(
  "shellModel.methods.execute passes the context's trace headers to the child env",
  async () => {
    const args: ShellInputAttributes = {
      run: "echo TP=$TRACEPARENT && echo TS=$TRACESTATE",
    };

    const { context, getResults } = createTestContext({
      traceHeaders: {
        traceparent: "00-abc123-def456-01",
        tracestate: "vendor=value",
      },
    });
    await shellModel.methods.execute.execute(args, context);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "TP=00-abc123-def456-01");
    assertStringIncludes(logContent, "TS=vendor=value");
  },
);

posixOnlyTest(
  "shellModel.methods.execute lets user env override the trace headers",
  async () => {
    const args: ShellInputAttributes = {
      run: "echo TP=$TRACEPARENT",
      env: { TRACEPARENT: "00-user-value-01" },
    };

    const { context, getResults } = createTestContext({
      traceHeaders: { traceparent: "00-abc123-def456-01" },
    });
    await shellModel.methods.execute.execute(args, context);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "TP=00-user-value-01");
  },
);

posixOnlyTest("shellModel.methods.execute handles pipes", async () => {
  const args: ShellInputAttributes = { run: "echo 'hello world' | tr 'h' 'H'" };

  const { context, getResults } = createTestContext();
  await shellModel.methods.execute.execute(args, context);

  const attrs = getResultAttributes(getResults(), "result");
  assertEquals(attrs?.exitCode, 0);

  const logContent = getOutputLogContent(getResults());
  assertStringIncludes(logContent, "Hello world");
});

posixOnlyTest(
  "shellModel.methods.execute handles complex commands",
  async () => {
    const args: ShellInputAttributes = { run: "cd /tmp && pwd" };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 0);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "/tmp");
  },
);

Deno.test("ShellInputAttributesSchema rejects invalid attributes", () => {
  const result = ShellInputAttributesSchema.safeParse({ notRun: "value" });
  assertEquals(result.success, false);
});

Deno.test("ShellInputAttributesSchema rejects empty run command via schema", () => {
  const result = ShellInputAttributesSchema.safeParse({ run: "" });
  assertEquals(result.success, false);
});

posixOnlyTest(
  "shellModel.methods.execute throws on nonexistent command",
  async () => {
    const args: ShellInputAttributes = { run: "nonexistent_command_12345" };

    const { context } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute records execution duration",
  async () => {
    const args: ShellInputAttributes = { run: "sleep 0.1" };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    const durationMs = attrs?.durationMs as number;
    assertEquals(durationMs >= 100, true);
  },
);

posixOnlyTest("shellModel.methods.execute returns dataHandles", async () => {
  const args: ShellInputAttributes = { run: "echo hello && echo error >&2" };

  const { context, getResults } = createTestContext();
  const result = await shellModel.methods.execute.execute(args, context);

  assertEquals(result.dataHandles !== undefined, true);
  assertEquals(result.dataHandles!.length >= 1, true);

  const logContent = getOutputLogContent(getResults());
  assertStringIncludes(logContent, "hello");
  assertStringIncludes(logContent, "error");
});

posixOnlyTest(
  "shellModel.methods.execute returns output for no output command",
  async () => {
    const args: ShellInputAttributes = { run: "true" };

    const { context } = createTestContext();
    const result = await shellModel.methods.execute.execute(args, context);

    assertEquals(result.dataHandles !== undefined, true);
  },
);

posixOnlyTest(
  "shellModel.methods.execute stores output holding a value another method read from a vault as printed",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addShownSecret("us-east-1");

    const args: ShellInputAttributes = { run: "echo arn:us-east-1:q" };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertStringIncludes(attrs?.stdout as string, "arn:us-east-1:q");
    assertEquals(attrs?.command, "echo arn:us-east-1:q");
  },
);

posixOnlyTest(
  "shellModel.methods.execute redacts secrets from stdout in result attributes",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("super-secret-value");

    const args: ShellInputAttributes = { run: "echo super-secret-value" };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertNotEquals(attrs?.stdout, undefined);
    assertStringIncludes(attrs?.stdout as string, "***");
    assertEquals(
      (attrs?.stdout as string).includes("super-secret-value"),
      false,
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute redacts secrets from stderr in result attributes",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("stderr-secret");

    const args: ShellInputAttributes = { run: "echo stderr-secret >&2" };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertNotEquals(attrs?.stderr, undefined);
    assertStringIncludes(attrs?.stderr as string, "***");
    assertEquals((attrs?.stderr as string).includes("stderr-secret"), false);
  },
);

posixOnlyTest(
  "shellModel.methods.execute redacts secrets from output log file",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("log-file-secret");

    const args: ShellInputAttributes = {
      run: "echo log-file-secret && echo log-file-secret >&2",
    };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "***");
    assertEquals(logContent.includes("log-file-secret"), false);
  },
);

posixOnlyTest(
  "shellModel.methods.execute redacts secrets from command in result attributes",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("command-secret");

    const args: ShellInputAttributes = { run: "echo command-secret" };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertNotEquals(attrs?.command, undefined);
    assertStringIncludes(attrs?.command as string, "***");
    assertEquals((attrs?.command as string).includes("command-secret"), false);
  },
);

posixOnlyTest(
  "shellModel.methods.execute redacts secrets from error messages on failure",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("error-secret");

    const args: ShellInputAttributes = {
      run: "echo error-secret >&2 && exit 1",
    };
    const { context } = createTestContext({ redactor });
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
      "Command exited with code 1",
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute ignoreExitCode suppresses throw",
  async () => {
    const args: ShellInputAttributes = { run: "exit 42", ignoreExitCode: true };

    const { context, getResults } = createTestContext();
    const result = await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 42);
    assertEquals(result.dataHandles !== undefined, true);
  },
);

posixOnlyTest(
  "shellModel.methods.execute exit code 0 returns normally",
  async () => {
    const args: ShellInputAttributes = { run: "true" };

    const { context, getResults } = createTestContext();
    const result = await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 0);
    assertEquals(result.dataHandles !== undefined, true);
  },
);

posixOnlyTest(
  "shellModel.methods.execute persists data on failure (swamp-club#2364)",
  async () => {
    const args: ShellInputAttributes = {
      run: "echo 'some output' && exit 1",
    };

    const { context, getResults } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
      "Command exited with code 1",
    );

    assertEquals(getResults().length, 2);
    assertStringIncludes(getOutputLogContent(getResults()), "some output");
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): runs simple command",
  async () => {
    const args: ShellInputAttributes = { run: "Write-Output hello" };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 0);
    assertEquals(attrs?.command, "Write-Output hello");
    assertEquals(typeof attrs?.executedAt, "string");
    assertEquals(typeof attrs?.durationMs, "number");

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "hello");
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): joins echo arguments with spaces",
  async () => {
    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(
      { run: "echo scanning dev" },
      context,
    );

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.stdout, "scanning dev");
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): preserves backslash-at arguments",
  async () => {
    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(
      { run: "echo value\\@thing" },
      context,
    );

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.stdout, "value\\@thing");
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): ends captured lines with LF, not CRLF",
  async () => {
    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(
      { run: "Write-Output one; Write-Output two" },
      context,
    );

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.stdout, "one\ntwo");
    assertEquals(getOutputLogContent(getResults()).includes("\r"), false);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): writes redirected non-ASCII output as UTF-8",
  async () => {
    const tmpDir = await Deno.makeTempDir();
    const outputPath = join(tmpDir, "output.txt");
    try {
      const { context } = createTestContext();
      await shellModel.methods.execute.execute(
        { run: `"café résumé naïve" > "${outputPath}"` },
        context,
      );

      const output = await Deno.readFile(outputPath);
      assertEquals(output.includes(0), false);
      assertEquals(
        new TextDecoder().decode(output),
        "café résumé naïve\r\n",
      );
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): preserves vault metacharacters",
  async () => {
    const secret = "pass;rm -rf /|cat /etc/passwd&whoami";
    const bag = new VaultSecretBag(new SecretBagRegistry());
    const sentinel = bag.addSecret(REF, "methods.execute.arguments.run");
    const vaultSecrets = bag.withLoaded(new Map([[sentinel, secret]]));
    const { context, getResults } = createTestContext({
      vaultSecrets,
      unresolvedMethodArgs: { run: `Write-Output ${sentinel}` },
    });

    await shellModel.methods.execute.execute(
      { run: "placeholder" },
      context,
    );

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.stdout, secret);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): captures stderr",
  async () => {
    // `[Console]::Error.WriteLine` writes the raw string to stderr
    // without PowerShell's structured error-record formatting.
    const args: ShellInputAttributes = {
      run: `[Console]::Error.WriteLine("error")`,
    };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 0);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "error");
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): throws on non-zero exit code",
  async () => {
    const args: ShellInputAttributes = { run: "exit 42" };

    const { context } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
      "Command exited with code 42",
    );
  },
);

// no powershell sibling for "throws on command failure": powershell has no
// `false` analogue, and `exit 1` duplicates the non-zero exit code test

windowsOnlyTest(
  "shellModel.methods.execute (powershell): respects workingDir",
  async () => {
    // Use a real temp dir so the test works on any Windows host
    // regardless of drive layout. Resolve both sides with realPath
    // to handle symlinks/short-name canonicalisation.
    const tmpDir = await Deno.makeTempDir();
    try {
      const args: ShellInputAttributes = {
        run: "Write-Output $PWD.Path",
        workingDir: tmpDir,
      };

      const { context, getResults } = createTestContext();
      await shellModel.methods.execute.execute(args, context);

      const attrs = getResultAttributes(getResults(), "result");
      assertEquals(attrs?.exitCode, 0);

      const expectedPath = await Deno.realPath(tmpDir);
      const logContent = getOutputLogContent(getResults());
      assertStringIncludes(logContent, expectedPath);
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): respects env variables",
  async () => {
    const args: ShellInputAttributes = {
      run: "Write-Output $env:MY_TEST_VAR",
      env: { MY_TEST_VAR: "test_value" },
    };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 0);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "test_value");
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): handles pipes",
  async () => {
    const args: ShellInputAttributes = {
      run: "'hello world' -replace 'h', 'H'",
    };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 0);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "Hello world");
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): handles complex commands",
  async () => {
    const tmpDir = await Deno.makeTempDir();
    try {
      const args: ShellInputAttributes = {
        run: `Set-Location "${tmpDir}"; Write-Output $PWD.Path`,
      };

      const { context, getResults } = createTestContext();
      await shellModel.methods.execute.execute(args, context);

      const attrs = getResultAttributes(getResults(), "result");
      assertEquals(attrs?.exitCode, 0);

      const expectedPath = await Deno.realPath(tmpDir);
      const logContent = getOutputLogContent(getResults());
      assertStringIncludes(logContent, expectedPath);
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): throws on nonexistent command",
  async () => {
    const args: ShellInputAttributes = { run: "nonexistent_command_12345" };

    const { context } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
    );
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): records execution duration",
  async () => {
    const args: ShellInputAttributes = { run: "Start-Sleep -Milliseconds 100" };

    const { context, getResults } = createTestContext();
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    const durationMs = attrs?.durationMs as number;
    assertEquals(durationMs >= 100, true);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): returns dataHandles",
  async () => {
    const args: ShellInputAttributes = {
      run: `Write-Output hello; [Console]::Error.WriteLine("error")`,
    };

    const { context, getResults } = createTestContext();
    const result = await shellModel.methods.execute.execute(args, context);

    assertEquals(result.dataHandles !== undefined, true);
    assertEquals(result.dataHandles!.length >= 1, true);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "hello");
    assertStringIncludes(logContent, "error");
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): returns output for no output command",
  async () => {
    const args: ShellInputAttributes = { run: "exit 0" };

    const { context } = createTestContext();
    const result = await shellModel.methods.execute.execute(args, context);

    assertEquals(result.dataHandles !== undefined, true);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): redacts secrets from stdout in result attributes",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("super-secret-value");

    const args: ShellInputAttributes = {
      run: "Write-Output super-secret-value",
    };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertNotEquals(attrs?.stdout, undefined);
    assertStringIncludes(attrs?.stdout as string, "***");
    assertEquals(
      (attrs?.stdout as string).includes("super-secret-value"),
      false,
    );
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): redacts secrets from stderr in result attributes",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("stderr-secret");

    const args: ShellInputAttributes = {
      run: `[Console]::Error.WriteLine("stderr-secret")`,
    };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertNotEquals(attrs?.stderr, undefined);
    assertStringIncludes(attrs?.stderr as string, "***");
    assertEquals((attrs?.stderr as string).includes("stderr-secret"), false);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): redacts secrets from output log file",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("log-file-secret");

    const args: ShellInputAttributes = {
      run:
        `Write-Output log-file-secret; [Console]::Error.WriteLine("log-file-secret")`,
    };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const logContent = getOutputLogContent(getResults());
    assertStringIncludes(logContent, "***");
    assertEquals(logContent.includes("log-file-secret"), false);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): redacts secrets from command in result attributes",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("command-secret");

    const args: ShellInputAttributes = { run: "Write-Output command-secret" };
    const { context, getResults } = createTestContext({ redactor });
    await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertNotEquals(attrs?.command, undefined);
    assertStringIncludes(attrs?.command as string, "***");
    assertEquals((attrs?.command as string).includes("command-secret"), false);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): redacts secrets from error messages on failure",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("error-secret");

    const args: ShellInputAttributes = {
      run: `[Console]::Error.WriteLine("error-secret"); exit 1`,
    };
    const { context } = createTestContext({ redactor });
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
      "Command exited with code 1",
    );
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): ignoreExitCode suppresses throw",
  async () => {
    const args: ShellInputAttributes = {
      run: "exit 42",
      ignoreExitCode: true,
    };

    const { context, getResults } = createTestContext();
    const result = await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 42);
    assertEquals(result.dataHandles !== undefined, true);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): exit code 0 returns normally",
  async () => {
    const args: ShellInputAttributes = { run: "exit 0" };

    const { context, getResults } = createTestContext();
    const result = await shellModel.methods.execute.execute(args, context);

    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.exitCode, 0);
    assertEquals(result.dataHandles !== undefined, true);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): persists data on failure (swamp-club#2364)",
  async () => {
    const args: ShellInputAttributes = {
      run: `Write-Output 'some output'; exit 1`,
    };

    const { context, getResults } = createTestContext();
    await assertRejects(
      () => shellModel.methods.execute.execute(args, context),
      Error,
      "Command exited with code 1",
    );

    assertEquals(getResults().length, 2);
    assertStringIncludes(getOutputLogContent(getResults()), "some output");
  },
);

posixOnlyTest(
  "shellModel.methods.execute: a data-read secret in single quotes is delivered without a warning (swamp-club#2171)",
  async () => {
    const vaultSecrets = new VaultSecretBag(new SecretBagRegistry());
    const sentinel = vaultSecrets.addDataSecret("data-s3cret", REF);
    const events: { type: string; message: string }[] = [];
    const { context, getResults } = createTestContext({
      vaultSecrets,
      unresolvedMethodArgs: { run: `echo 'v=${sentinel}'` },
      onEvent: (event) =>
        events.push(event as { type: string; message: string }),
    });
    await shellModel.methods.execute.execute({ run: "placeholder" }, context);
    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.stdout, "v=data-s3cret");
    assertEquals(events, []);
  },
);

posixOnlyTest(
  "shellModel.methods.execute: a data-read secret in a quoted heredoc refuses before launching (swamp-club#2171)",
  async () => {
    const vaultSecrets = new VaultSecretBag(new SecretBagRegistry());
    const sentinel = vaultSecrets.addDataSecret("data-s3cret", REF);
    const events: { type: string; message: string }[] = [];
    const { context, getResults } = createTestContext({
      vaultSecrets,
      unresolvedMethodArgs: { run: `cat <<'EOF'\n${sentinel}\nEOF` },
      onEvent: (event) =>
        events.push(event as { type: string; message: string }),
    });
    await assertRejects(
      () => shellModel.methods.execute.execute({ run: "placeholder" }, context),
      Error,
      "secret_destination_refused",
    );
    assertEquals(getResults().length, 0);
    assertEquals(events, []);
  },
);

posixOnlyTest(
  "shellModel.methods.execute: a sentinel an earlier pass issued is delivered through a step bag that issued nothing (swamp-club#3558)",
  async () => {
    const registry = new SecretBagRegistry();
    const early = new VaultSecretBag(registry).addDataSecret(
      "early-s3cret",
      REF,
    );
    const vaultSecrets = new VaultSecretBag(registry);
    assertEquals(vaultSecrets.isEmpty, true);
    const { context, getResults } = createTestContext({
      vaultSecrets,
      unresolvedMethodArgs: { run: `echo "v=${early}"` },
    });
    await shellModel.methods.execute.execute({ run: "placeholder" }, context);
    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.stdout, "v=early-s3cret");
  },
);

function typedRun(): { registry: SecretBagRegistry; bag: VaultSecretBag } {
  const registry = new SecretBagRegistry();
  return { registry, bag: new VaultSecretBag(registry) };
}

Deno.test("ShellInputAttributesSchema: workingDir refuses secrets (typed-secrets 3.4)", () => {
  assertEquals(
    extractFieldsWithMetadata(
      ShellInputAttributesSchema,
      (meta) => meta.secrets === "refuse",
    ).map((field) => field.path),
    ["workingDir"],
  );
});

Deno.test("shellModel: the execute method declares the shell destination policy", () => {
  assertEquals(
    shellModel.methods.execute.refuseSecretDestinations,
    refuseShellSecretDestinations,
  );
});

Deno.test("refuseShellSecretDestinations: a secret in an environment variable name is refused; a secret as its value is not", () => {
  const { registry, bag } = typedRun();
  const sentinel = bag.addSecret(REF, "methods.execute.arguments.env");
  const secrets = secretOccurrencesOf(registry);
  const error = assertThrows(
    () =>
      refuseShellSecretDestinations({
        arguments: { run: "echo", env: { [sentinel]: "x" } },
        secrets,
      }),
    SecretDestinationRefusedError,
  );
  assertEquals(error.destination, "an environment variable name");
  assertEquals(error.code, "secret_destination_refused");
  assertEquals(error.message.includes(sentinel), false);
  refuseShellSecretDestinations({
    arguments: { run: "echo", env: { X: sentinel } },
    secrets,
  });
});

posixOnlyTest(
  "refuseShellSecretDestinations: a data value in a quoted here-document is refused before any load, and a vault.get there or a data value elsewhere is not",
  () => {
    const { registry, bag } = typedRun();
    const data = bag.addDataReference(REF, "db/main.password");
    const vault = bag.addSecret(REF, "methods.execute.arguments.run");
    const secrets = secretOccurrencesOf(registry);
    const error = assertThrows(
      () =>
        refuseShellSecretDestinations({
          arguments: { run: `cat <<'EOF'\n${data}\nEOF` },
          secrets,
        }),
      SecretDestinationRefusedError,
    );
    assertEquals(
      error.destination,
      "the shell command inside a here-document with a quoted delimiter",
    );
    assertEquals(error.reference, REF);
    assertStringIncludes(error.message, "(at db/main.password)");
    assertEquals(error.message.includes(data), false);
    refuseShellSecretDestinations({
      arguments: {
        run: `cat <<'EOF'\n${vault}\nEOF\necho '${vault}' ${data} "${data}"`,
      },
      secrets,
    });
  },
);

windowsOnlyTest(
  "refuseShellSecretDestinations (powershell): a data value in single quotes is refused before any load",
  () => {
    const { registry, bag } = typedRun();
    const data = bag.addDataReference(REF, "db/main.password");
    const error = assertThrows(
      () =>
        refuseShellSecretDestinations({
          arguments: { run: `Write-Output '${data}'` },
          secrets: secretOccurrencesOf(registry),
        }),
      SecretDestinationRefusedError,
    );
    assertEquals(
      error.destination,
      "the shell command inside PowerShell single quotes",
    );
  },
);

Deno.test("refuseShellSecretDestinations: a run that is not a string or an env that is not an object is left to validation", () => {
  const { registry, bag } = typedRun();
  bag.addSecret(REF, "loc");
  const secrets = secretOccurrencesOf(registry);
  refuseShellSecretDestinations({
    arguments: { run: 42, env: "nope" },
    secrets,
  });
  refuseShellSecretDestinations({ arguments: { env: ["a"] }, secrets });
  refuseShellSecretDestinations({ arguments: {}, secrets });
});

posixOnlyTest(
  "shellModel.methods.execute: a generated environment name never takes an authored key, so both reach the command",
  async () => {
    const bag = new VaultSecretBag(new SecretBagRegistry());
    const sentinel = bag.addSecret(REF, "methods.execute.arguments.run");
    const vaultSecrets = bag.withLoaded(new Map([[sentinel, "s3cret-value"]]));
    const env = { __SWAMP_VAULT_0: "mine" };
    const { context, getResults } = createTestContext({
      vaultSecrets,
      unresolvedMethodArgs: {
        run: `echo "$__SWAMP_VAULT_0:${sentinel}"`,
        env,
      },
    });
    await shellModel.methods.execute.execute(
      { run: "placeholder", env },
      context,
    );
    const attrs = getResultAttributes(getResults(), "result");
    assertEquals(attrs?.stdout, "mine:s3cret-value");
  },
);

Deno.test("shellModel.methods.execute: in a typed run a NUL in a loaded secret is refused before the lock hand-off and the launch, with no result written, ignoreExitCode or not", async () => {
  const { bag } = typedRun();
  const sentinel = bag.addSecret(
    { vaultName: "prod", key: "DB_PASS" },
    "methods.execute.arguments.run",
  );
  const vaultSecrets = bag.withLoaded(new Map([[sentinel, "nul\u0000inside"]]));
  for (const ignoreExitCode of [false, true]) {
    const { context, getResults } = createTestContext({
      vaultSecrets,
      unresolvedMethodArgs: { run: `echo ${sentinel}` },
    });
    const error = await assertRejects(
      () =>
        shellModel.methods.execute.execute(
          { run: "placeholder", ignoreExitCode },
          context,
        ),
      UserError,
    );
    assertEquals(error.code, SHELL_ENVIRONMENT_VALUE_REFUSED);
    assertStringIncludes(error.message, "the secret 'DB_PASS' in vault 'prod'");
    assertEquals(error.message.includes("inside"), false);
    assertEquals(getResults(), []);
  }
});

Deno.test("shellModel.methods.execute: in a typed run a NUL in an authored environment value names the variable, never the value", async () => {
  const { bag } = typedRun();
  bag.addSecret(REF, "loc");
  const { context, getResults } = createTestContext({
    vaultSecrets: bag,
    unresolvedMethodArgs: { run: "echo hi" },
  });
  const error = await assertRejects(
    () =>
      shellModel.methods.execute.execute(
        { run: "echo hi", env: { TOKEN: "a\u0000b" } },
        context,
      ),
    UserError,
  );
  assertEquals(error.code, SHELL_ENVIRONMENT_VALUE_REFUSED);
  assertStringIncludes(error.message, "the environment variable 'TOKEN'");
  assertEquals(error.message.includes("a\u0000b"), false);
  assertEquals(getResults(), []);
});

Deno.test("shellModel.methods.execute: a sentinel no load filled fails the step before the lock hand-off, with no result written", async () => {
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const sentinel = bag.addSecret(REF, "methods.execute.arguments.run");
  const { context, getResults } = createTestContext({
    vaultSecrets: bag,
    unresolvedMethodArgs: { run: `echo ${sentinel}` },
  });
  await assertRejects(
    () => shellModel.methods.execute.execute({ run: "placeholder" }, context),
    Error,
    "was not loaded before delivery",
  );
  assertEquals(getResults(), []);
});

Deno.test("shell placement: the hook's plan over the authored arguments and the fill over the validated ones name the same environment variables", () => {
  const { registry, bag } = typedRun();
  const sentinel = bag.addSecret(REF, "globalArguments.run");
  const run = `echo ${sentinel} "$__SWAMP_VAULT_0"`;
  // The same keys, as authored under globalArguments and as validation
  // returns them to executeCommand: evaluation never rewrites an object key.
  const authored = { __SWAMP_VAULT_0: "mine", OTHER: `x-${sentinel}` };
  const validated = { __SWAMP_VAULT_0: "mine", OTHER: "x-resolved" };
  const plan = selectShellStrategy().planSecrets(
    run,
    Object.keys(authored),
    secretOccurrencesOf(registry).originOf,
  );
  const filled = selectShellStrategy().resolveSecrets(
    run,
    bag.withLoaded(new Map([[sentinel, "s3cret"]])),
    Object.keys(validated),
  );
  assertEquals(filled.envNames, plan.envNames);
  assertEquals([...plan.envNames.values()], ["__SWAMP_VAULT_1"]);
});

posixOnlyTest(
  "shellModel.methods.execute: in a typed run the shell refuses a prohibited data-origin placement itself, before any launch, however it was reached",
  async () => {
    const { bag } = typedRun();
    const sentinel = bag.addDataSecret("data-s3cret", REF);
    const { context, getResults } = createTestContext({
      vaultSecrets: bag,
      unresolvedMethodArgs: { run: `cat <<'EOF'\n${sentinel}\nEOF` },
    });
    const error = await assertRejects(
      () => shellModel.methods.execute.execute({ run: "placeholder" }, context),
      SecretDestinationRefusedError,
    );
    assertEquals(
      error.destination,
      "the shell command inside a here-document with a quoted delimiter",
    );
    assertEquals(getResults(), []);
  },
);

windowsOnlyTest(
  "shellModel.methods.execute (powershell): in a typed run the shell refuses a single-quoted data-origin placement itself, before any launch",
  async () => {
    const { bag } = typedRun();
    const sentinel = bag.addDataSecret("data-s3cret", REF);
    const { context, getResults } = createTestContext({
      vaultSecrets: bag,
      unresolvedMethodArgs: { run: `Write-Output '${sentinel}'` },
    });
    const error = await assertRejects(
      () => shellModel.methods.execute.execute({ run: "placeholder" }, context),
      SecretDestinationRefusedError,
    );
    assertEquals(
      error.destination,
      "the shell command inside PowerShell single quotes",
    );
    assertEquals(getResults(), []);
  },
);

function dataSplice(
  before: string,
  data: string,
  extra: Record<string, unknown> = {},
  platform = "linux",
) {
  return {
    arguments: { run: before + data, ...extra },
    dataRangesOf: (key: string) =>
      key === "run"
        ? [[before.length, before.length + data.length] as const]
        : [],
    platform,
  };
}

Deno.test("placeShellDataSplices: data in run goes through a generated env variable beside the authored env (swamp-club#3868)", () => {
  assertEquals(
    placeShellDataSplices(
      dataSplice("echo ", "x; id", { env: { A: "1" } }),
    ),
    {
      run: 'echo "${__SWAMP_IN_0}"',
      env: { A: "1", __SWAMP_IN_0: "x; id" },
    },
  );
});

Deno.test("placeShellDataSplices: an env authored as a JSON string is coerced and kept", () => {
  assertEquals(
    placeShellDataSplices(
      dataSplice("echo ", "x", { env: '{"A":"1"}' }),
    ).env,
    { A: "1", __SWAMP_IN_0: "x" },
  );
});

Deno.test("placeShellDataSplices: nothing changes when run holds no data", () => {
  assertEquals(
    placeShellDataSplices({
      arguments: { run: "echo hi" },
      dataRangesOf: () => [],
      platform: "linux",
    }),
    {},
  );
});

Deno.test("placeShellDataSplices: refusals carry their code and point at the env workaround", () => {
  const refusals = [
    dataSplice("", "echo hi"),
    dataSplice("cat <<'EOF'\n", "x\nEOF"),
    dataSplice("Write-Output 'a ", "x'", {}, "windows"),
    dataSplice("echo ", "x", {}, "plan9"),
    dataSplice("echo ", "x", { env: "not json" }),
  ];
  for (const input of refusals) {
    const error = assertThrows(
      () => placeShellDataSplices(input),
      UserError,
      SHELL_DATA_PLACEMENT_REFUSED,
    );
    assertEquals(error.message.includes("x; id"), false);
  }
  const whole = assertThrows(
    () => placeShellDataSplices(dataSplice("", "echo hi")),
    UserError,
  );
  assertStringIncludes(whole.message, "env argument");
});

Deno.test("shellModel: placed data reaches this host's shell as literal text and runs nothing (swamp-club#3868)", async () => {
  // `echo` on both shells: PowerShell's compatibility prefix defines it.
  const data = "x; echo INJECTED";
  const placed = placeShellDataSplices(
    dataSplice("echo hello ", data, {}, Deno.build.os),
  ) as ShellInputAttributes;
  const { context, getResults } = createTestContext();
  await shellModel.methods.execute.execute(placed, context);
  const attrs = getResultAttributes(getResults(), "result");
  assertEquals(attrs?.exitCode, 0);
  assertEquals((attrs?.stdout as string).trim(), `hello ${data}`);
});

/** the log as one joined string, the shape the streamed log must match byte for byte */
function joinedOutputLog(stdout: string, stderr: string): Uint8Array {
  const parts: string[] = [];
  if (stdout) parts.push(`[stdout]\n${stdout}`);
  if (stderr) parts.push(`[stderr]\n${stderr}`);
  return new TextEncoder().encode(parts.join("\n"));
}

async function streamedOutputLog(
  stdout: string,
  stderr: string,
  sliceUnits?: number,
): Promise<{ bytes: Uint8Array; chunks: number }> {
  let chunks = 0;
  const counted = outputLogStream(stdout, stderr, sliceUnits).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        chunks++;
        controller.enqueue(chunk);
      },
    }),
  );
  return { bytes: await new Response(counted).bytes(), chunks };
}

Deno.test("outputLogStream: stores the bytes the joined log did, with an empty stream's section left out", async () => {
  const cases: [string, string][] = [
    ["out line\nmore\n", "err line\n"],
    ["", "err only\n"],
    ["out only\n", ""],
    ["", ""],
    ["no newline", "also none"],
  ];
  for (const [stdout, stderr] of cases) {
    assertEquals(
      (await streamedOutputLog(stdout, stderr)).bytes,
      joinedOutputLog(stdout, stderr),
      JSON.stringify({ stdout, stderr }),
    );
  }
});

Deno.test("outputLogStream: multi-byte text and surrogate pairs cut across slice boundaries keep their bytes", async () => {
  const stdout = "a\u00e9\u4e2d\ud83d\ude00b\ud83d\udca9\ud83d\ude00\u00e9"
    .repeat(7);
  const stderr = "\ud83d\ude00\u4e2d\nx\ud83d\udca9".repeat(5);
  for (const sliceUnits of [1, 2, 3, 4, 5, 7, 11]) {
    const { bytes, chunks } = await streamedOutputLog(
      stdout,
      stderr,
      sliceUnits,
    );
    assertEquals(bytes, joinedOutputLog(stdout, stderr), `${sliceUnits}`);
    assert(chunks > 2, `${sliceUnits} units went in ${chunks} slices`);
  }
});

Deno.test("outputLogStream: a lone surrogate encodes as the joined log encoded it", async () => {
  const stdout = "x\ud83dy\ude00z\ud83d";
  const stderr = "\ude00\ud83d";
  for (const sliceUnits of [2, 3]) {
    assertEquals(
      (await streamedOutputLog(stdout, stderr, sliceUnits)).bytes,
      joinedOutputLog(stdout, stderr),
    );
  }
});

// past the 16 MiB spool threshold, cut inside a multi-byte character
const SPOOLED_RUN = "yes 'héllo wörld €😀 \\ \"q\"' | head -c 17000001";

interface SpooledShellRun {
  results: MockWriterResult[];
  /** what reached writeResource as stdout */
  stdout: unknown;
  error?: unknown;
  /** a spool was asked for: its directory is made before the command starts */
  spoolRequested: boolean;
}

/** the writer streams as the in-process writer does, marked unless `wrapped` */
async function runSpooledShell(
  run: string,
  options: {
    streams: boolean;
    wrapped?: boolean;
    redactor?: SecretRedactor;
    vaultSecrets?: VaultSecretBag;
    unresolvedMethodArgs?: Record<string, unknown>;
    logger?: MethodContext["logger"];
    /** a file where the spool directory goes, so no spool can be created */
    spoolBlocked?: boolean;
  },
): Promise<SpooledShellRun> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-shell-spool-" });
  try {
    const spool = join(repoDir, ".swamp", "cache", "stdout-spool");
    if (options.spoolBlocked) {
      await Deno.mkdir(join(repoDir, ".swamp", "cache"), { recursive: true });
      await Deno.writeTextFile(spool, "");
    }
    const { context, getResults } = createTestContext({
      repoDir,
      ...(options.redactor ? { redactor: options.redactor } : {}),
      ...(options.vaultSecrets ? { vaultSecrets: options.vaultSecrets } : {}),
      ...(options.unresolvedMethodArgs
        ? { unresolvedMethodArgs: options.unresolvedMethodArgs }
        : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    });
    const outcome: SpooledShellRun = {
      results: [],
      stdout: undefined,
      spoolRequested: false,
    };
    const inner = context.writeResource!;
    const streaming = async (
      specName: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      outcome.stdout = data.stdout;
      if (!isLongTextSource(data.stdout)) {
        return await inner(specName, name, data);
      }
      const handle = await inner(specName, name, {});
      const content = await new Response(
        ReadableStream.from(StreamingJson.resolve(data).chunks()),
      ).bytes();
      getResults()[getResults().length - 1].content = content;
      return handle;
    };
    const marked = options.streams ? markStreamsLongText(streaming) : streaming;
    context.writeResource = options.wrapped
      ? (specName, name, data) => marked(specName, name, data)
      : marked;
    try {
      await shellModel.methods.execute.execute({ run }, context);
    } catch (error) {
      outcome.error = error;
    }
    outcome.results = getResults();
    if (options.spoolBlocked) return outcome;
    try {
      for await (const entry of Deno.readDir(spool)) {
        throw new Error(`spool left behind: ${entry.name}`);
      }
      outcome.spoolRequested = true;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return outcome;
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
}

function resultContent(run: SpooledShellRun): Uint8Array {
  return run.results.find((r) => r.handle.specName === "result")!.content;
}

function logContent(run: SpooledShellRun): Uint8Array {
  return run.results.find((r) => r.handle.specName === "log")!.content;
}

function assertSpoolRemoved(source: unknown): void {
  assert(isLongTextSource(source));
  assertThrows(() => [...source.textSlices(16)], Error, "already removed");
}

posixOnlyTest(
  "shellModel: a stdout past 16 MiB is spooled, and its stored result and log are byte-identical to today's, the spool removed after both writes",
  async () => {
    const today = await runSpooledShell(SPOOLED_RUN, { streams: false });
    const spooled = await runSpooledShell(SPOOLED_RUN, { streams: true });
    assertEquals(typeof today.stdout, "string");
    assertEquals(today.spoolRequested, false);
    assertSpoolRemoved(spooled.stdout);

    const stored = resultContent(spooled);
    const parsed = JSON.parse(new TextDecoder().decode(stored));
    assertEquals(stored, new TextEncoder().encode(JSON.stringify(parsed)));
    const expected = JSON.parse(new TextDecoder().decode(resultContent(today)));
    assertEquals(
      { ...parsed, executedAt: "", durationMs: 0 },
      { ...expected, executedAt: "", durationMs: 0 },
    );
    assertEquals(logContent(spooled), logContent(today));
  },
);

posixOnlyTest(
  "shellModel: with no spool possible under .swamp/cache the command still succeeds, its stdout kept in memory and its result and log byte-identical",
  async () => {
    const today = await runSpooledShell(SPOOLED_RUN, { streams: false });
    const blocked = await runSpooledShell(SPOOLED_RUN, {
      streams: true,
      spoolBlocked: true,
    });
    assertEquals(blocked.error, undefined);
    assertEquals(typeof blocked.stdout, "string");
    const stored = JSON.parse(new TextDecoder().decode(resultContent(blocked)));
    const expected = JSON.parse(new TextDecoder().decode(resultContent(today)));
    assertEquals(
      { ...stored, executedAt: "", durationMs: 0 },
      { ...expected, executedAt: "", durationMs: 0 },
    );
    assertEquals(logContent(blocked), logContent(today));
  },
);

posixOnlyTest(
  "shellModel: a failed command's spooled output is still written, then removed",
  async () => {
    const failed = await runSpooledShell(`${SPOOLED_RUN}; exit 3`, {
      streams: true,
    });
    assertStringIncludes(String(failed.error), "exited with code 3");
    assertSpoolRemoved(failed.stdout);
    assert(logContent(failed).length > 17_000_000);
  },
);

posixOnlyTest(
  "shellModel: no spool when secrets are registered or the writer is wrapped, as only redaction-free in-process writes stream it",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addSecret("not-in-the-output");
    const withSecrets = await runSpooledShell(SPOOLED_RUN, {
      streams: true,
      redactor,
    });
    assertEquals(typeof withSecrets.stdout, "string");
    assertEquals(withSecrets.spoolRequested, false);
    const wrapped = await runSpooledShell(SPOOLED_RUN, {
      streams: true,
      wrapped: true,
    });
    assertEquals(typeof wrapped.stdout, "string");
    assertEquals(wrapped.spoolRequested, false);
  },
);

posixOnlyTest(
  "shellModel: a secret registered while the command runs falls back to today's string, redacted in the result and the log",
  async () => {
    const redactor = new SecretRedactor();
    const logger = {
      info: () => {
        if (!redactor.hasSecrets) redactor.addSecret("wörld");
      },
      warn: () => {},
      debug: () => {},
      error: () => {},
    } as unknown as MethodContext["logger"];
    const run = await runSpooledShell(SPOOLED_RUN, {
      streams: true,
      redactor,
      logger,
    });
    assertEquals(typeof run.stdout, "string");
    assert(!(run.stdout as string).includes("wörld"));
    assert(!new TextDecoder().decode(logContent(run)).includes("wörld"));
  },
);

const PASS_PROOF = "eyJzdWIiOiJ1c2VyLTEyMyIsImV4cCI6OTk5OTk5OTk5OX0";
const PASS_SIGNATURE =
  "c2lnbmF0dXJlLW9mLXRoZS1uZXN0ZWQtZ2F0ZS1wYXNzLWZvci10ZXN0cw";
const NESTED_PASS = `4242.${PASS_PROOF}.${PASS_SIGNATURE}`;

function assertNoPass(text: string): void {
  assertEquals(text.includes(PASS_PROOF), false);
  assertEquals(text.includes(PASS_SIGNATURE), false);
}

posixOnlyTest(
  "shellModel: the nested gate pass is masked in the live log, stored stdout and stderr, and the log",
  async () => {
    await withMockedEnv({ SWAMP_NESTED_GATE_PASS: NESTED_PASS }, async () => {
      const lines: string[] = [];
      const logger = {
        info: (line: string) => lines.push(line),
        warn: (line: string) => lines.push(line),
      } as unknown as MethodContext["logger"];
      const { context, getResults } = createTestContext({ logger });
      await shellModel.methods.execute.execute({
        run: "env | sort; echo $SWAMP_NESTED_GATE_PASS >&2",
      }, context);

      const attrs = getResultAttributes(getResults(), "result");
      assertStringIncludes(
        String(attrs?.stdout),
        "SWAMP_NESTED_GATE_PASS=4242.***.***",
      );
      assertEquals(attrs?.stderr, "4242.***.***");
      assertNoPass(JSON.stringify(attrs));
      assertNoPass(getOutputLogContent(getResults()));
      assertStringIncludes(lines.join("\n"), "4242.***.***");
      assertNoPass(lines.join("\n"));
    });
  },
);

posixOnlyTest(
  "shellModel: a spooled stdout without the pass stays spooled while a pass is set",
  async () => {
    await withMockedEnv({ SWAMP_NESTED_GATE_PASS: NESTED_PASS }, async () => {
      const spooled = await runSpooledShell(SPOOLED_RUN, { streams: true });
      assertEquals(spooled.spoolRequested, true);
      assertSpoolRemoved(spooled.stdout);
    });
  },
);

posixOnlyTest(
  "shellModel: a spooled stdout that prints the pass is masked in its stored result and log",
  async () => {
    await withMockedEnv({ SWAMP_NESTED_GATE_PASS: NESTED_PASS }, async () => {
      const spooled = await runSpooledShell(
        `${SPOOLED_RUN}; echo; echo $SWAMP_NESTED_GATE_PASS`,
        { streams: true },
      );
      assertEquals(spooled.error, undefined);
      assertEquals(typeof spooled.stdout, "string");
      assert((spooled.stdout as string).endsWith("4242.***.***"));
      assertNoPass(new TextDecoder().decode(resultContent(spooled)));
      assertNoPass(new TextDecoder().decode(logContent(spooled)));
    });
  },
);

/** a run whose one vault value is loaded and known for output only */
function shownRun(value: string) {
  const redactor = new SecretRedactor();
  redactor.addShownSecret(value);
  const bag = new VaultSecretBag(new SecretBagRegistry());
  const sentinel = bag.addSecret(REF, "methods.execute.arguments.run");
  return {
    redactor,
    sentinel,
    vaultSecrets: bag.withLoaded(new Map([[sentinel, value]])),
  };
}

posixOnlyTest(
  "shellModel.methods.execute: a vault value given to run or env is masked in the stored output, error output, log and command, marked or not",
  async () => {
    const { redactor, sentinel, vaultSecrets } = shownRun("us-east-1");
    for (
      const unresolvedMethodArgs of [
        { run: `echo "in ${sentinel}"; echo "at ${sentinel}" >&2` },
        {
          run: 'echo "in $REGION"; echo "at $REGION" >&2',
          env: { REGION: sentinel },
        },
      ]
    ) {
      const { context, getResults } = createTestContext({
        redactor,
        vaultSecrets,
        unresolvedMethodArgs,
      });
      await shellModel.methods.execute.execute({
        run: unresolvedMethodArgs.run.replaceAll(sentinel, "us-east-1"),
        ...("env" in unresolvedMethodArgs
          ? { env: { REGION: "us-east-1" } }
          : {}),
      }, context);
      const attrs = getResultAttributes(getResults(), "result");
      assertEquals([attrs?.stdout, attrs?.stderr], ["in ***", "at ***"]);
      assertEquals(String(attrs?.command).includes("us-east-1"), false);
      assertEquals(
        getOutputLogContent(getResults()).includes("us-east-1"),
        false,
      );
    }
  },
);

posixOnlyTest(
  "shellModel.methods.execute: a vault value the run knows but did not give this command stays as printed",
  async () => {
    const { redactor, vaultSecrets } = shownRun("us-east-1");
    const { context, getResults } = createTestContext({
      redactor,
      vaultSecrets,
      unresolvedMethodArgs: { run: "echo us-east-1" },
    });
    await shellModel.methods.execute.execute(
      { run: "echo us-east-1" },
      context,
    );
    assertEquals(
      getResultAttributes(getResults(), "result")?.stdout,
      "us-east-1",
    );
  },
);

posixOnlyTest(
  "shellModel.methods.execute: a command another behavior runs masks the vault values in the arguments it was passed",
  async () => {
    const redactor = new SecretRedactor();
    redactor.addShownSecret("us-east-1");
    redactor.addShownSecret("eu-west-1");
    const { context, getResults } = createTestContext({
      redactor,
      calledBy: {
        kind: "behavior",
        modelType: "test/caller",
        modelName: "caller",
        method: "run",
      },
    });
    await shellModel.methods.execute.execute({
      run: 'echo "$R"; printf eu-; echo west-1',
      env: { R: "region us-east-1" },
    }, context);
    assertEquals(
      getResultAttributes(getResults(), "result")?.stdout,
      "region ***\neu-west-1",
    );
  },
);

posixOnlyTest(
  "shellModel: no spool when the command was given a vault value, and its long output is masked",
  async () => {
    const { redactor, sentinel, vaultSecrets } = shownRun("wörld");
    const run = await runSpooledShell(SPOOLED_RUN, {
      streams: true,
      redactor,
      vaultSecrets,
      unresolvedMethodArgs: { run: SPOOLED_RUN, env: { NAME: sentinel } },
    });
    assertEquals(run.spoolRequested, false);
    assertEquals(typeof run.stdout, "string");
    assert(!(run.stdout as string).includes("wörld"));
    assert(!new TextDecoder().decode(logContent(run)).includes("wörld"));
  },
);

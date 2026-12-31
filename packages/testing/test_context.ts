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
  CalledBy,
  DataHandle,
  DataHandleMetadata,
  DataWriter,
  DefinitionInfo,
  IterateResourceOptions,
  LogLevel,
  MethodContext,
  MethodExecutionEvent,
  ReadResourcePathsOptions,
  ResourceWriteOverrides,
} from "./types.ts";
import { createExtensionCelEnvironment } from "./_cel_environment.ts";
import { arrayAtPath, pruneToPaths } from "./_resource_paths.ts";

/** A resource captured by the test context's writeResource. */
export interface WrittenResource {
  specName: string;
  name: string;
  data: Record<string, unknown>;
  /** The write options, when the method passed any. */
  overrides?: ResourceWriteOverrides;
  handle: DataHandle;
}

/** A file captured by the test context's createFileWriter. */
export interface WrittenFile {
  specName: string;
  name: string;
  content: Uint8Array;
  /**
   * The written text, for files written with `writeText`, or with `writeLine`
   * and then `finalize`. Unset for `writeAll` and `writeStream`, whose bytes
   * need not be text — decode `content` for those.
   */
  text?: string;
  handle: DataHandle;
}

/** A log entry captured by the test context's logger. */
export interface CapturedLog {
  level: LogLevel;
  message: string;
  args: unknown[];
}

/**
 * Options for creating a test context.
 *
 * `TGlobalArgs` is the type of `globalArgs`. It accepts any object type,
 * including interfaces, and is usually inferred from the `globalArgs` option.
 */
export interface ModelTestContextOptions<
  TGlobalArgs extends object = Record<string, unknown>,
> {
  /** Global arguments passed to the execute function (default: {}). */
  globalArgs?: TGlobalArgs;
  /** Definition metadata overrides. */
  definition?: Partial<DefinitionInfo>;
  /** Method name (default: "run"). */
  methodName?: string;
  /** Repository directory path (default: "/tmp/swamp-test"). */
  repoDir?: string;
  /** Abort signal (default: never-aborted). */
  signal?: AbortSignal;
  /**
   * Pre-seed stored resources so `readResource` returns them.
   *
   * Keys are **instance names** (the `name` parameter from `writeResource`,
   * not the `specName`). For example, if your model writes with
   * `writeResource("state", "main", data)`, seed with `{ "main": data }`.
   */
  storedResources?: Record<string, Record<string, unknown>>;
  /**
   * Optional callback for domain events emitted during execution.
   * If provided, this is set as context.onEvent AND events are captured
   * for inspection via getEvents().
   */
  onEvent?: (event: MethodExecutionEvent) => void;
  /** W3C trace headers to expose as context.traceHeaders (default: unset). */
  traceHeaders?: Record<string, string>;
  /** The serve instance to expose as context.serve, as a share collection sees it (default: unset). */
  serve?: { instanceId: string };
  /** The caller to expose as context.calledBy, as a run started by runModel sees it (default: unset). */
  calledBy?: CalledBy;
  /** What serve checked, to expose as context.initiatorChecked (default: unset, as in every local run). */
  initiatorChecked?: { client: string };
  /** The app and link that started the run, to expose as context.initiatorLinked (default: unset). */
  initiatorLinked?: { app: string; link: string; consentedAt: string };
  /**
   * Stub for context.findResource (default: no records and nothing invalid).
   */
  findResource?: MethodContext["findResource"];
}

/** The return value from createModelTestContext. */
export interface ModelTestContextResult<
  TGlobalArgs extends object = Record<string, unknown>,
> {
  /** The MethodContext to pass to your execute function. */
  context: MethodContext<TGlobalArgs>;
  /** Returns all resources written via writeResource during execution. */
  getWrittenResources(): WrittenResource[];
  /** Returns all files written via createFileWriter during execution. */
  getWrittenFiles(): WrittenFile[];
  /** Returns all log entries captured during execution. */
  getLogs(): CapturedLog[];
  /** Returns log entries filtered by level. */
  getLogsByLevel(level: LogLevel): CapturedLog[];
  /** Returns all events emitted via context.onEvent during execution. */
  getEvents(): MethodExecutionEvent[];
}

/**
 * Creates a test context for unit testing extension model execute functions.
 *
 * The returned context has in-memory implementations of writeResource,
 * readResource, and createFileWriter. All written data and log output
 * can be inspected via the returned helper functions.
 *
 * ```typescript
 * import { createModelTestContext } from "@swamp-club/swamp-testing";
 * import { model } from "./my_model.ts";
 *
 * Deno.test("run method writes expected resource", async () => {
 *   const { context, getWrittenResources } = createModelTestContext({
 *     globalArgs: { message: "hello" },
 *   });
 *
 *   await model.methods.run.execute({}, context);
 *
 *   const resources = getWrittenResources();
 *   assertEquals(resources.length, 1);
 *   assertEquals(resources[0].data.message, "HELLO");
 * });
 * ```
 *
 * `context.globalArgs` takes the type of the `globalArgs` option, so an
 * interface-typed value comes back as that interface. A type argument given
 * without a `globalArgs` value still yields an empty object at runtime.
 */
export function createModelTestContext<
  TGlobalArgs extends object = Record<string, unknown>,
>(
  options?: ModelTestContextOptions<TGlobalArgs>,
): ModelTestContextResult<TGlobalArgs> {
  const writtenResources: WrittenResource[] = [];
  const writtenFiles: WrittenFile[] = [];
  const logs: CapturedLog[] = [];
  const events: MethodExecutionEvent[] = [];
  let nextId = 1;

  const storedResources = new Map<string, Record<string, unknown>>(
    Object.entries(options?.storedResources ?? {}),
  );

  const definition: DefinitionInfo = {
    id: options?.definition?.id ?? crypto.randomUUID(),
    name: options?.definition?.name ?? "test-instance",
    version: options?.definition?.version ?? 1,
    tags: options?.definition?.tags ?? {},
  };

  function makeMetadata(
    kind: "resource" | "file",
    contentType?: string,
  ): DataHandleMetadata {
    return {
      contentType: contentType ??
        (kind === "resource" ? "application/json" : "application/octet-stream"),
      lifetime: "infinite",
      garbageCollection: 10,
      streaming: false,
      tags: { type: kind },
      ownerDefinition: {
        ownerType: "model-method",
        ownerRef: `${definition.name}/${options?.methodName ?? "run"}`,
      },
    };
  }

  function allocateDataId(): string {
    return `test-data-${nextId++}`;
  }

  function makeHandle(
    specName: string,
    name: string,
    kind: "resource" | "file",
    size: number,
    dataId: string,
    contentType?: string,
  ): DataHandle {
    return {
      name,
      specName,
      kind,
      dataId,
      version: 1,
      size,
      tags: {},
      metadata: makeMetadata(kind, contentType),
    };
  }

  const writeResource = (
    specName: string,
    name: string,
    data: Record<string, unknown>,
    overrides?: ResourceWriteOverrides,
  ): Promise<DataHandle> => {
    const content = new TextEncoder().encode(JSON.stringify(data));
    const handle = makeHandle(
      specName,
      name,
      "resource",
      content.length,
      allocateDataId(),
    );
    writtenResources.push({
      specName,
      name,
      data,
      ...(overrides ? { overrides } : {}),
      handle,
    });
    // Also store so subsequent readResource calls can find it
    storedResources.set(name, data);
    return Promise.resolve(handle);
  };

  const readResource = (
    instanceName: string,
    _version?: number,
  ): Promise<Record<string, unknown> | null> => {
    if (typeof _version === "string") {
      throw new Error(
        `readResource(instanceName, version?) received a string as version: "${_version}". ` +
          `Unlike writeResource(specName, name, data), readResource does not take a specName — ` +
          `the first argument is the instance name (the "name" from writeResource). ` +
          `Use readResource("${_version}") instead of readResource("${instanceName}", "${_version}").`,
      );
    }
    if (typeof _version === "object" && _version !== null) {
      throw new Error(
        `readResource("${instanceName}", version?) takes a version number, not an object. ` +
          `To read only some places use readResourcePaths("${instanceName}", paths, { version }).`,
      );
    }
    const data = storedResources.get(instanceName) ?? null;
    return Promise.resolve(data ? structuredClone(data) : null);
  };

  // swamp refuses a bare version here too, rather than read the latest
  const assertReadOptions = (call: string, options: unknown): void => {
    if (options === undefined) return;
    if (typeof options === "object" && options !== null) return;
    throw new Error(
      `${call} takes its version as an option: pass { version } as the last argument`,
    );
  };

  const readResourcePaths = (
    instanceName: string,
    paths: readonly string[],
    options?: ReadResourcePathsOptions,
  ): Promise<Record<string, unknown> | null> => {
    try {
      // checked before the lookup, as swamp refuses a malformed path unread
      pruneToPaths({}, paths);
      assertReadOptions(`readResourcePaths("${instanceName}")`, options);
      const data = storedResources.get(instanceName);
      if (!data) return Promise.resolve(null);
      return Promise.resolve(
        pruneToPaths(structuredClone(data), paths) as Record<string, unknown>,
      );
    } catch (error) {
      return Promise.reject(error);
    }
  };

  const iterateResource = async function* (
    instanceName: string,
    path: string,
    options?: IterateResourceOptions,
  ): AsyncGenerator<unknown> {
    assertReadOptions(`iterateResource("${instanceName}")`, options);
    const data = storedResources.get(instanceName);
    const items = arrayAtPath(data ?? {}, path);
    for (const item of items ?? []) yield structuredClone(item);
  };

  const createFileWriter = (specName: string, name: string): DataWriter => {
    const dataId = allocateDataId();
    const lines: string[] = [];

    function capture(content: Uint8Array, text?: string): DataHandle {
      const handle = makeHandle(specName, name, "file", content.length, dataId);
      writtenFiles.push({ specName, name, content, text, handle });
      return handle;
    }

    return {
      dataId,
      name,
      writeAll(content: Uint8Array): Promise<DataHandle> {
        return Promise.resolve(capture(content));
      },
      writeText(text: string): Promise<DataHandle> {
        return Promise.resolve(
          capture(new TextEncoder().encode(text), text),
        );
      },
      writeLine(line: string): Promise<void> {
        lines.push(line);
        return Promise.resolve();
      },
      async writeStream(
        stream: ReadableStream<Uint8Array>,
        _options?: { onLine?: (line: string) => void },
      ): Promise<DataHandle> {
        const chunks: Uint8Array[] = [];
        const reader = stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        const totalLength = chunks.reduce((sum, c) => sum + c.length, 0);
        const merged = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        return capture(merged);
      },
      getFilePath(): Promise<string> {
        return Promise.resolve(`/tmp/swamp-test/${dataId}`);
      },
      finalize(): Promise<DataHandle> {
        const text = lines.join("\n");
        return Promise.resolve(capture(new TextEncoder().encode(text), text));
      },
    };
  };

  function captureLog(level: LogLevel, message: string, args: unknown[]) {
    logs.push({ level, message, args });
  }

  const logger = {
    debug(message: string, ...args: unknown[]) {
      captureLog("debug", message, args);
    },
    info(message: string, ...args: unknown[]) {
      captureLog("info", message, args);
    },
    warn(message: string, ...args: unknown[]) {
      captureLog("warning", message, args);
    },
    warning(message: string, ...args: unknown[]) {
      captureLog("warning", message, args);
    },
    error(message: string, ...args: unknown[]) {
      captureLog("error", message, args);
    },
    fatal(message: string, ...args: unknown[]) {
      captureLog("fatal", message, args);
    },
  };

  const onEvent = (event: MethodExecutionEvent) => {
    events.push(event);
    options?.onEvent?.(event);
  };

  const context: MethodContext<TGlobalArgs> = {
    signal: options?.signal ?? new AbortController().signal,
    repoDir: options?.repoDir ?? "/tmp/swamp-test",
    globalArgs: options?.globalArgs ?? ({} as TGlobalArgs),
    definition,
    methodName: options?.methodName ?? "run",
    traceHeaders: options?.traceHeaders,
    ...(options?.serve ? { serve: options.serve } : {}),
    ...(options?.calledBy ? { calledBy: options.calledBy } : {}),
    ...(options?.initiatorChecked
      ? { initiatorChecked: options.initiatorChecked }
      : {}),
    ...(options?.initiatorLinked
      ? { initiatorLinked: options.initiatorLinked }
      : {}),
    logger,
    writeResource,
    readResource,
    readResourcePaths,
    iterateResource,
    createFileWriter,
    readModelData: () => Promise.resolve([]),
    findResource: options?.findResource ??
      (() => Promise.resolve({ records: [], invalid: [] })),
    createCelEnvironment: createExtensionCelEnvironment,
    onEvent,
  };

  return {
    context,
    getWrittenResources: () => [...writtenResources],
    getWrittenFiles: () => [...writtenFiles],
    getLogs: () => [...logs],
    getLogsByLevel: (level: LogLevel) => logs.filter((l) => l.level === level),
    getEvents: () => [...events],
  };
}

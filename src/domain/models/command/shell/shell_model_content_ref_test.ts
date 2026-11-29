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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import fc from "fast-check";
import { getLogger } from "@logtape/logtape";
import { SecretRedactor } from "../../../secrets/mod.ts";
import {
  outputLogStream,
  SHELL_MODEL_TYPE,
  shellModel,
  STORED_LOG_PAST_BYTES,
} from "./shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  CONTENT_REF_TAG,
  formatStoredLog,
  readRef,
  resolveLog,
} from "../../../data/log_content_ref.ts";
import {
  createFileWriterFactory,
  createResourceWriter,
  SENSITIVE_FIELDS_TAG,
} from "../../data_writer.ts";
import { carryLongTextStreaming } from "../../long_text_source.ts";
import type { DataWriter, MethodContext } from "../../model.ts";
import type { Data } from "../../../data/data.ts";
import { STDOUT_SPOOL_PAST_BYTES } from "../../../../infrastructure/process/process_executor.ts";
import { CatalogStore } from "../../../../infrastructure/persistence/catalog_store.ts";
import { catalogDbPath } from "../../../../infrastructure/persistence/repository_factory.ts";
import { FileSystemUnifiedDataRepository } from "../../../../infrastructure/persistence/unified_data_repository.ts";
import { createExtensionCelEnvironment } from "../../../../infrastructure/cel/cel_evaluator.ts";
import { createDefinitionId } from "../../../definitions/definition.ts";
import type { DefinitionRepository } from "../../../definitions/repositories.ts";

const BEHAVIOR = "big-output";

/** POSIX commands only; the reference is the same on every shell */
function posixOnlyTest(name: string, fn: () => Promise<void>): void {
  Deno.test({ name, ignore: Deno.build.os === "windows", fn });
}

function definitionRepo(): DefinitionRepository {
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

interface ShellRun {
  error?: unknown;
  result: Data;
  log: Data;
  resultStdout: string;
  resultStderr: string;
  /** the log's bytes as stored */
  storedLog: Uint8Array;
  /** the log as it was written before references, from the result's own text */
  todaysLog: Uint8Array;
  /** S0's resolution of the stored log, or the stored log when it holds no reference */
  readLog(): Promise<Uint8Array>;
}

interface RunOptions {
  stderr?: string;
  exitCode?: number;
  behaviorName?: string;
  /** a secret registered for the run, as a vault-using step has */
  secret?: string;
  /** a writer as a context without the stamp hands out */
  plainFileWriter?: boolean;
  /** what the method's repository finds for the result's catalog record */
  catalogRecord?: (found: Data | null) => Data | null;
  /** changes the result handle as another context's writeResource might */
  resultHandle?: (
    handle: Awaited<ReturnType<NonNullable<MethodContext["writeResource"]>>>,
  ) => void;
}

/** runs `cat` of the given stdout through the real writers into a filesystem repo */
async function runShell(
  dir: string,
  stdout: string,
  options: RunOptions = {},
): Promise<ShellRun> {
  const repoDir = await Deno.makeTempDir({ dir, prefix: "repo-" });
  const outFile = join(repoDir, "stdout.bin");
  const errFile = join(repoDir, "stderr.bin");
  await Deno.writeTextFile(outFile, stdout);
  await Deno.writeTextFile(errFile, options.stderr ?? "");
  const run = `cat '${outFile}'; cat '${errFile}' >&2; exit ${
    options.exitCode ?? 0
  }`;
  const catalog = new CatalogStore(catalogDbPath(repoDir));
  const repo = new FileSystemUnifiedDataRepository(
    repoDir,
    undefined,
    catalog,
  );
  const modelId = crypto.randomUUID();
  const behaviorName = options.behaviorName ?? BEHAVIOR;
  const redactor = options.secret === undefined ? undefined : (() => {
    const r = new SecretRedactor();
    r.addSecret(options.secret!);
    return r;
  })();
  const { writeResource } = createResourceWriter(
    repo,
    SHELL_MODEL_TYPE,
    modelId,
    shellModel.resources!,
    undefined,
    undefined,
    undefined,
    undefined,
    BEHAVIOR,
    undefined,
    undefined,
    undefined,
    redactor,
  );
  const { createFileWriter } = createFileWriterFactory(
    repo,
    SHELL_MODEL_TYPE,
    modelId,
    shellModel.files!,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    BEHAVIOR,
  );
  const adjust = options.resultHandle;
  const context: MethodContext = {
    signal: new AbortController().signal,
    repoDir,
    modelType: SHELL_MODEL_TYPE,
    modelId,
    globalArgs: {},
    definition: {
      id: crypto.randomUUID(),
      name: behaviorName,
      version: 1,
      tags: {},
    },
    methodName: "execute",
    logger: getLogger(["test"]),
    ...(redactor ? { redactor } : {}),
    dataRepository: options.catalogRecord
      ? Object.assign(Object.create(repo), {
        findByName: async (
          ...args: Parameters<typeof repo.findByName>
        ) => options.catalogRecord!(await repo.findByName(...args)),
      })
      : repo,
    definitionRepository: definitionRepo(),
    writeResource: adjust
      ? carryLongTextStreaming(
        writeResource,
        async (specName, name, data, overrides) => {
          const handle = await writeResource(specName, name, data, overrides);
          adjust(handle);
          return handle;
        },
      )
      : writeResource,
    createFileWriter: options.plainFileWriter
      ? (specName, name, overrides) => {
        const w = createFileWriter(specName, name, overrides);
        return {
          dataId: w.dataId,
          name: w.name,
          writeAll: (c) => w.writeAll(c),
          writeText: (t) => w.writeText(t),
          writeLine: (l) => w.writeLine(l),
          writeStream: (s, o) => w.writeStream(s, o),
          getFilePath: () => w.getFilePath(),
          finalize: () => w.finalize(),
        } satisfies DataWriter;
      }
      : createFileWriter,
    extensionFile: () => {
      throw new Error("extensionFile not stubbed in this test");
    },
    createCelEnvironment: createExtensionCelEnvironment,
  };
  let error: unknown;
  try {
    await shellModel.methods.execute.execute({ run }, context);
  } catch (e) {
    error = e;
  }
  try {
    const result =
      (await repo.findByName(SHELL_MODEL_TYPE, modelId, "result"))!;
    const log = (await repo.findByName(SHELL_MODEL_TYPE, modelId, "log"))!;
    const resultBytes = (await repo.getStoredContent(
      SHELL_MODEL_TYPE,
      modelId,
      "result",
      result.version,
    ))!;
    const parsed = JSON.parse(new TextDecoder().decode(resultBytes));
    const storedLog = (await repo.getStoredContent(
      SHELL_MODEL_TYPE,
      modelId,
      "log",
      log.version,
    ))!;
    const todaysLog = await new Response(
      outputLogStream(parsed.stdout, parsed.stderr),
    ).bytes();
    // resolved before the repo goes; a refusal is the reader's to see
    let resolved: Promise<Uint8Array> = Promise.resolve(storedLog);
    if (Object.hasOwn(log.tags, CONTENT_REF_TAG)) {
      try {
        resolved = Promise.resolve(
          await new Response(
            (await resolveLog(
              {
                type: SHELL_MODEL_TYPE,
                modelId,
                tags: log.tags,
                stored: storedLog,
              },
              repo,
            )).stream(),
          ).bytes(),
        );
      } catch (refusal) {
        resolved = Promise.reject(refusal);
        resolved.catch(() => {});
      }
    }
    return {
      error,
      result,
      log,
      resultStdout: parsed.stdout,
      resultStderr: parsed.stderr,
      storedLog,
      todaysLog,
      readLog: () => resolved,
    };
  } finally {
    catalog.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-shell-ref-" });
  try {
    return await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** asserts the run stored a reference log naming its result, in S0's format */
function assertReferenced(run: ShellRun, behaviorName = BEHAVIOR): void {
  const ref = readRef(run.log.tags);
  assert(ref !== undefined, "the log carries no content reference");
  assertEquals(ref.kind, CONTENT_REF_KIND_SHELL_STDOUT);
  assertEquals(ref.modelType, SHELL_MODEL_TYPE.normalized);
  assertEquals(ref.dataId, run.result.id);
  assertEquals(ref.name, run.result.name);
  assertEquals(ref.version, run.result.version);
  assertEquals(ref.sha256, run.result.checksum);
  assertEquals(ref.logicalSize, run.todaysLog.byteLength);
  assertEquals(
    run.storedLog,
    formatStoredLog(ref, run.resultStderr, behaviorName),
  );
}

/** asserts the run stored the whole log, as before references */
function assertInline(run: ShellRun): void {
  assertEquals(Object.hasOwn(run.log.tags, CONTENT_REF_TAG), false);
  assertEquals(run.storedLog, run.todaysLog);
}

// text JSON must escape, and a key the result's other fields could hold
const awkward = fc.string({
  unit: fc.oneof(
    fc.fullUnicode(),
    fc.constantFrom('"', "\\", "\n", "\t", "\u0001", '"stdout":', "é", "😀"),
  ),
  maxLength: 40,
});

/** stdout of exactly `bytes` UTF-8 bytes, ending in the generated text */
function stdoutOf(bytes: number, tail: string): string {
  const tailBytes = utf8Length(tail);
  if (tailBytes >= bytes) return "x".repeat(bytes);
  return "x".repeat(bytes - tailBytes) + tail;
}

posixOnlyTest(
  "shellModel: stdout past 64 KiB stores a log referencing the result, whose resolution is the whole log byte for byte; at or below it the log is today's",
  async () => {
    await withDir(async (dir) => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: -4, max: 4 }),
          awkward,
          fc.oneof(fc.constant(""), awkward),
          async (offset, tail, stderr) => {
            const stdout = stdoutOf(STORED_LOG_PAST_BYTES + offset, tail);
            const run = await runShell(dir, stdout, { stderr });
            assertEquals(run.error, undefined);
            // the executor drops one trailing newline from what it captured
            assertEquals(run.resultStdout, stdout.replace(/\n$/, ""));
            if (utf8Length(run.resultStdout) > STORED_LOG_PAST_BYTES) {
              assertReferenced(run);
            } else {
              assertInline(run);
            }
            assertEquals(await run.readLog(), run.todaysLog);
          },
        ),
        { numRuns: 30 },
      );
    });
  },
);

posixOnlyTest(
  "shellModel: a stdout spooled past 16 MiB stores the reference log, whose resolution is the whole log byte for byte",
  async () => {
    const bulk = 'héllo wörld €😀 \\ "q"\n';
    await withDir(async (dir) => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(-1, 1),
          awkward,
          fc.oneof(fc.constant(""), awkward),
          async (offset, tail, stderr) => {
            const target = STDOUT_SPOOL_PAST_BYTES + offset;
            const head = bulk.repeat(
              Math.floor((target - utf8Length(tail)) / utf8Length(bulk)),
            );
            const stdout = stdoutOf(target, head + tail);
            const run = await runShell(dir, stdout, { stderr });
            assertEquals(run.error, undefined);
            assertReferenced(run);
            assert(run.storedLog.byteLength < 4096);
            assertEquals(await run.readLog(), run.todaysLog);
          },
        ),
        { numRuns: 4 },
      );
    });
  },
);

posixOnlyTest(
  "shellModel: a failed command still writes its result and the reference log",
  async () => {
    await withDir(async (dir) => {
      const run = await runShell(dir, "y".repeat(STORED_LOG_PAST_BYTES * 2), {
        stderr: "boom",
        exitCode: 3,
      });
      assertStringIncludes(String(run.error), "exited with code 3");
      assertReferenced(run);
      assertEquals(await run.readLog(), run.todaysLog);
    });
  },
);

posixOnlyTest(
  "shellModel: empty stdout writes today's log, however long stderr is",
  async () => {
    await withDir(async (dir) => {
      const run = await runShell(dir, "", {
        stderr: "e".repeat(STORED_LOG_PAST_BYTES * 2),
      });
      assertInline(run);
    });
  },
);

posixOnlyTest(
  "shellModel: the whole log is written when the reference could not be resolved or written",
  async () => {
    const stdout = "z".repeat(STORED_LOG_PAST_BYTES * 2);
    await withDir(async (dir) => {
      // a writer without swamp's stamp, as a remote worker's
      assertInline(await runShell(dir, stdout, { plainFileWriter: true }));
      // a run with secrets, whose result the writer redacts again
      assertInline(
        await runShell(dir, `${stdout}"sec\nret"`, { secret: 'sec\nret"' }),
      );
      // no checksum reported and no catalog record to take it from
      assertInline(
        await runShell(dir, stdout, {
          resultHandle: (handle) => delete handle.sha256,
          catalogRecord: () => null,
        }),
      );
      // a catalog record without a checksum
      assertInline(
        await runShell(dir, stdout, {
          resultHandle: (handle) => delete handle.sha256,
          catalogRecord: (found) =>
            found &&
            Object.assign(Object.create(Object.getPrototypeOf(found)), found, {
              checksum: undefined,
            }),
        }),
      );
      // a result whose catalog record is not the one the handle names
      assertInline(
        await runShell(dir, stdout, {
          resultHandle: (handle) => {
            delete handle.sha256;
            handle.dataId = "another-id" as typeof handle.dataId;
          },
        }),
      );
      // a result the resolver refuses to show
      assertInline(
        await runShell(dir, stdout, {
          resultHandle: (handle) => {
            handle.tags[SENSITIVE_FIELDS_TAG] = "*";
          },
        }),
      );
      // a behavior name that would break the reference line
      assertInline(
        await runShell(dir, stdout, { behaviorName: "bad\u0007name" }),
      );
    });
  },
);

posixOnlyTest(
  "shellModel: a checksum the result's save reported is the one the reference records",
  async () => {
    await withDir(async (dir) => {
      const reported = "a".repeat(64);
      const run = await runShell(dir, "r".repeat(STORED_LOG_PAST_BYTES * 2), {
        resultHandle: (handle) => {
          handle.sha256 = reported;
        },
      });
      assertEquals(readRef(run.log.tags)?.sha256, reported);
    });
  },
);

posixOnlyTest(
  "shellModel: the 64 KiB threshold counts the UTF-8 bytes of multi-byte stdout, not its characters",
  async () => {
    await withDir(async (dir) => {
      for (const char of ["é", "€", "😀"]) {
        const bytes = utf8Length(char);
        const atLimit = char.repeat(Math.floor(STORED_LOG_PAST_BYTES / bytes)) +
          "x".repeat(STORED_LOG_PAST_BYTES % bytes);
        assertEquals(utf8Length(atLimit), STORED_LOG_PAST_BYTES);
        assertInline(await runShell(dir, atLimit));
        assertReferenced(await runShell(dir, `${atLimit}x`));
      }
    });
  },
);

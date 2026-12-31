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
} from "@std/assert";
import { join } from "@std/path";
import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import type { DefinitionRepository } from "../src/domain/definitions/repositories.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { InProcessExecutor } from "../src/domain/models/in_process_executor.ts";
import type {
  DataWriter,
  MethodContext,
  ModelDefinition,
} from "../src/domain/models/model.ts";
import type { MethodExecutionEvent } from "../src/domain/models/method_events.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { SecretRedactor } from "../src/domain/secrets/secret_redactor.ts";
import { createExtensionCelEnvironment } from "../src/infrastructure/cel/cel_evaluator.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { computeChecksum } from "../src/domain/models/checksum.ts";

const MODEL_TYPE = ModelType.create("test/file-writer-masking");
const SECRET = "made-up-secret\nof two lines";
const CLEAR = `one\n  made-up-secret\n  of two lines\nend\n`;
const MASKED = "one\n  ***\nend\n";
const encoder = new TextEncoder();

const file = {
  contentType: "text/plain",
  lifetime: "infinite" as const,
  garbageCollection: 20,
};
const modelDef: ModelDefinition = {
  type: MODEL_TYPE,
  version: "2026.01.01.1",
  files: { out: file, kept: { ...file, maskSecrets: false } },
  methods: {},
};

type Save = (writer: DataWriter, text: string) => Promise<unknown>;
const writeLines: Save = async (writer, text) => {
  for (const line of text.trimEnd().split("\n")) await writer.writeLine(line);
};
const writePath: Save = async (writer, text) =>
  await Deno.writeTextFile(await writer.getFilePath(), text);

const FINISHED: Record<string, Save> = {
  writeAll: (writer, text) => writer.writeAll(encoder.encode(text)),
  writeText: (writer, text) => writer.writeText(text),
  writeStream: (writer, text) =>
    writer.writeStream(
      ReadableStream.from(
        [...encoder.encode(text)].map((b) => new Uint8Array([b])),
      ),
    ),
  "writeLine and finalize": async (writer, text) => {
    await writeLines(writer, text);
    await writer.finalize();
  },
  "getFilePath and finalize": async (writer, text) => {
    await writePath(writer, text);
    await writer.finalize();
  },
};
const UNFINISHED: Record<string, Save> = {
  "writeLine alone": writeLines,
  "getFilePath alone": writePath,
};

interface Outcome {
  status: string;
  error?: string;
  warnings: string[];
  repo: FileSystemUnifiedDataRepository;
  modelId: string;
  /** every file's text under the version folders, temporary ones too */
  onDisk: Map<string, string>;
  handles: { size: number; sha256?: string }[];
}

async function run(
  method: (context: MethodContext) => Promise<unknown>,
  { deferred = false, redactor = redactorOf(SECRET) }: {
    deferred?: boolean;
    redactor?: SecretRedactor;
  },
  check: (outcome: Outcome) => Promise<void> | void,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-file-masking-" });
  await Deno.mkdir(join(repoDir, ".swamp"));
  const catalog = new CatalogStore(join(repoDir, ".swamp", "catalog.db"));
  try {
    const repo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    const definition = Definition.create({
      name: "masking",
      methods: { test: { arguments: {} } },
    });
    const warnings: string[] = [];
    const result = await new InProcessExecutor(
      { execute: (_definition, m, context) => m.execute({}, context) },
      definition,
      {
        description: "Writes a file",
        rollbackOnFailure: deferred,
        arguments: z.object({}),
        execute: async (_args, context) => {
          await method(context);
          return {};
        },
      },
      modelDef,
      {
        repoDir,
        modelType: MODEL_TYPE,
        modelId: definition.id,
        globalArgs: {},
        definition: {
          id: definition.id,
          name: definition.name,
          version: 1,
          tags: {},
        },
        methodName: "test",
        logger: getLogger(["test"]),
        dataRepository: repo,
        definitionRepository: {} as DefinitionRepository,
        signal: new AbortController().signal,
        extensionFile: () => {
          throw new Error("extensionFile not stubbed");
        },
        createCelEnvironment: createExtensionCelEnvironment,
        redactor,
        onEvent: (event: MethodExecutionEvent) => {
          if (event.type === "vault_value_stored_warning") {
            warnings.push(event.message);
          }
        },
      } as MethodContext,
      "test",
    ).execute({
      protocolVersion: 1,
      modelType: MODEL_TYPE.normalized,
      modelId: definition.id,
      methodName: "test",
      globalArgs: {},
      methodArgs: {},
      definitionMeta: {
        id: definition.id,
        name: definition.name,
        version: 1,
        tags: {},
      },
    });
    const onDisk = new Map<string, string>();
    const walk = async (dir: string) => {
      for await (const entry of Deno.readDir(dir)) {
        const path = join(dir, entry.name);
        if (entry.isDirectory) await walk(path);
        else if (!entry.name.startsWith("catalog.db")) {
          onDisk.set(path, await Deno.readTextFile(path));
        }
      }
    };
    await walk(join(repoDir, ".swamp"));
    await check({
      status: result.status,
      error: result.status === "error" ? result.error : undefined,
      ...{ warnings, repo, modelId: definition.id, onDisk },
      handles: result.outputs.flatMap((output) =>
        output.kind === "persisted" ? [output.handle] : []
      ),
    });
  } finally {
    catalog.close();
    await Deno.remove(repoDir, { recursive: true }).catch((error) => {
      // Windows refuses while another process holds a file for a moment
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function redactorOf(...secrets: string[]): SecretRedactor {
  const redactor = new SecretRedactor();
  for (const secret of secrets) redactor.addSecret(secret);
  return redactor;
}

async function stored({ repo, modelId }: Outcome, name = "a") {
  const content = await repo.getContent(MODEL_TYPE, modelId, name);
  return content && new TextDecoder().decode(content);
}

function assertNowhereInClear({ onDisk }: Outcome) {
  for (const [path, text] of onDisk) {
    assert(!text.includes("made-up-secret"), path);
    assert(!path.endsWith(".tmp"), path);
  }
}

for (const deferred of [false, true]) {
  const kind = deferred ? "with rollbackOnFailure" : "saved at once";
  for (const [name, save] of Object.entries(FINISHED)) {
    Deno.test(`file masking: ${name}, ${kind}`, () =>
      run(
        (context) => save(context.createFileWriter!("out", "a"), CLEAR),
        { deferred },
        async (outcome) => {
          assertEquals([outcome.status, outcome.error], ["success", undefined]);
          assertEquals(await stored(outcome), MASKED);
          assertNowhereInClear(outcome);
          assertEquals(outcome.warnings.length, 1);
          assertStringIncludes(outcome.warnings[0], "File 'a' held a value");
          const bytes = encoder.encode(MASKED);
          const checksum = await computeChecksum(bytes);
          assertEquals(outcome.handles.map(({ size }) => size), [bytes.length]);
          const { sha256 = checksum } = outcome.handles[0];
          assertEquals(sha256, checksum);
          const record = await outcome.repo.findByName(
            ...[MODEL_TYPE, outcome.modelId, "a"] as const,
          );
          assertEquals([record?.size, record?.checksum], [
            bytes.length,
            checksum,
          ]);
        },
      ));
  }
  for (const [name, save] of Object.entries(UNFINISHED)) {
    Deno.test(`file masking: ${name}, ${kind}, is masked when the method ends`, () =>
      run(
        (context) => save(context.createFileWriter!("out", "a"), CLEAR),
        { deferred },
        (outcome) => {
          assertEquals([outcome.status, outcome.error], ["success", undefined]);
          assert([...outcome.onDisk.values()].includes(MASKED));
          assertNowhereInClear(outcome);
          assertEquals(outcome.warnings.length, 1);
        },
      ));
  }
}

Deno.test("file masking: lines left by a method that fails are masked too", () =>
  run(
    async (context) => {
      await writeLines(context.createFileWriter!("out", "a"), CLEAR);
      throw new Error("the method failed");
    },
    {},
    (outcome) => {
      assertEquals(outcome.error, "the method failed");
      assertNowhereInClear(outcome);
    },
  ));

Deno.test("file masking: what a method adds after it ended is dropped, and does not fail", async () => {
  let writer: DataWriter;
  await run(
    async (context) => {
      writer = context.createFileWriter!("out", "a");
      await writer.writeLine("first");
    },
    {},
    async (outcome) => {
      await writer.writeLine(SECRET);
      // it never settles; the time only bounds how long an error may take
      const path = await Promise.race([
        writer.getFilePath(),
        new Promise((resolve) => setTimeout(resolve, 20, "no path")),
      ]);
      assertEquals(path, "no path");
      const [file] = [...outcome.onDisk].find(([, text]) =>
        text === "first\n"
      )!;
      assertEquals(await Deno.readTextFile(file), "first\n");
    },
  );
});

for (const [name, save] of Object.entries({ ...FINISHED, ...UNFINISHED })) {
  Deno.test(`file masking: maskSecrets false keeps the value and says so, ${name}`, () =>
    run(
      (context) => save(context.createFileWriter!("kept", "a"), CLEAR),
      {},
      (outcome) => {
        assertEquals(outcome.status, "success");
        assert([...outcome.onDisk.values()].includes(CLEAR));
        assertEquals(outcome.warnings, [
          "File 'a' stores a value marked sensitive in clear, because it sets `maskSecrets: false`.",
        ]);
      },
    ));
}

Deno.test("file masking: a secret learned after the file was opened is masked", async () => {
  const redactor = new SecretRedactor();
  await run(
    async (context) => {
      const writer = context.createFileWriter!("out", "a");
      await writer.writeLine("before");
      redactor.addSecret(SECRET);
      await writeLines(writer, CLEAR);
      await writer.finalize();
    },
    { redactor },
    async (outcome) => assertEquals(await stored(outcome), `before\n${MASKED}`),
  );
});

Deno.test("file masking: a file without the secret keeps its bytes", async () => {
  const text = "\ufeffnothing to hide\r\nmade-up\r\n";
  for (
    const save of Object.values(FINISHED).filter((s) =>
      s !== FINISHED["writeLine and finalize"]
    )
  ) {
    await run(
      (context) => save(context.createFileWriter!("out", "a"), text),
      {},
      (outcome) => {
        assert(
          [...outcome.onDisk.values()].includes(text.slice(1)) ||
            [...outcome.onDisk.values()].includes(text),
        );
        assertEquals(outcome.warnings, []);
        assertEquals(outcome.handles[0].size, encoder.encode(text).length);
      },
    );
  }
});

Deno.test("file masking: a save that the method does not wait for is not refused", async () => {
  let saved: Promise<unknown> | undefined;
  await run(
    async (context) => {
      const writer = context.createFileWriter!("out", "a");
      const text = new TransformStream<Uint8Array, Uint8Array>();
      saved = writer.writeStream(text.readable);
      const input = text.writable.getWriter();
      await input.write(encoder.encode(CLEAR));
      setTimeout(() => void input.close(), 50);
    },
    {},
    async (outcome) => {
      await saved;
      assertEquals(await stored(outcome), MASKED);
    },
  );
});

Deno.test("file masking: a finalize that the method does not wait for is masked before it becomes the latest", async () => {
  let saved: Promise<unknown> | undefined;
  await run(
    async (context) => {
      const writer = context.createFileWriter!("out", "a");
      await writePath(writer, CLEAR);
      saved = writer.finalize();
    },
    { deferred: true },
    async (outcome) => {
      await saved;
      assertEquals(await stored(outcome), MASKED);
      assertEquals(outcome.warnings.length, 1);
    },
  );
});

Deno.test("file masking: a line that the method does not wait for is masked", () =>
  run(
    (context) => {
      const repo = context.dataRepository;
      const allocate = repo.allocateVersion.bind(repo);
      repo.allocateVersion = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return await allocate(...args);
      };
      void context.createFileWriter!("out", "a").writeLine("a made-up-secret");
      return Promise.resolve();
    },
    { redactor: redactorOf("made-up-secret") },
    (outcome) => assert([...outcome.onDisk.values()].includes("a ***\n")),
  ));

const SAVED_WHOLE = ["writeAll", "writeStream"] as const;
for (const deferred of [false, true]) {
  for (const fails of [false, true]) {
    for (const [before, start] of Object.entries(UNFINISHED)) {
      for (const save of SAVED_WHOLE) {
        const how = `${before} and then ${save}${
          deferred ? ", with rollbackOnFailure" : ""
        }${fails ? ", in a method that fails" : ""}`;
        Deno.test(`file masking: one writer used two ways leaves nothing in clear, ${how}`, () =>
          run(
            async (context) => {
              const writer = context.createFileWriter!("out", "a");
              await start(writer, CLEAR);
              await FINISHED[save](writer, `again ${CLEAR}`);
              if (fails) throw new Error("the method failed");
            },
            { deferred },
            async (outcome) => {
              assertEquals(outcome.status, fails ? "error" : "success");
              assertNowhereInClear(outcome);
              if (!fails) {
                assertEquals(await stored(outcome), `again ${MASKED}`);
              }
            },
          ));
      }
    }
  }
}

for (const save of ["finalize", "writeAll", "writeStream"] as const) {
  Deno.test(`file masking: a line not waited for around ${save} is never in clear`, async () => {
    const late: Promise<unknown>[] = [];
    await run(
      async (context) => {
        const writer = context.createFileWriter!("out", "a");
        await writer.writeLine("first");
        const line = () =>
          late.push(
            writer.writeLine(`made-up-secret ${"x".repeat(1 << 20)}`)
              .catch(() => {}),
          );
        line();
        const saved = save === "finalize"
          ? writer.finalize()
          : FINISHED[save](writer, "whole");
        line();
        await saved;
        line();
      },
      { redactor: redactorOf("made-up-secret") },
      async (outcome) => {
        await Promise.all(late);
        const path = outcome.repo.getContentPath(
          ...[MODEL_TYPE, outcome.modelId, "a"] as const,
          1,
        );
        for (const version of [1, 2]) {
          const text = await Deno.readTextFile(
            path.replace(/1([\\/]raw)$/, `${version}$1`),
          ).catch(() => "");
          assert(!text.includes("made-up-secret"), `version ${version}`);
        }
        assertNowhereInClear(outcome);
      },
    );
  });
}

class FailingRedactor extends SecretRedactor {
  override redactStored(): string {
    throw new Error("disk trouble");
  }
}

for (const deferred of [false, true]) {
  for (const [name, save] of Object.entries({ ...FINISHED, ...UNFINISHED })) {
    Deno.test(`file masking: a file that cannot be checked leaves nothing, ${name}${deferred ? " with rollbackOnFailure" : ""}`, () => {
      const redactor = new FailingRedactor();
      redactor.addSecret(SECRET);
      return run(
        (context) => save(context.createFileWriter!("out", "a"), CLEAR),
        { deferred, redactor },
        async (outcome) => {
          assertEquals(await stored(outcome), null);
          assertNowhereInClear(outcome);
          const endsWell = name in UNFINISHED && !deferred;
          assertEquals(outcome.status, endsWell ? "success" : "error");
          if (!endsWell) assertStringIncludes(outcome.error!, "disk trouble");
        },
      );
    });
  }
}

for (const deferred of [false, true]) {
  Deno.test(`file masking: a replaced version that cannot be checked is removed${deferred ? ", with rollbackOnFailure" : ""}`, () => {
    // "whole" is the only text it can check
    class ChecksWhole extends SecretRedactor {
      override redactStored(text: string): string {
        if (text !== "whole") throw new Error("disk trouble");
        return super.redactStored(text);
      }
    }
    const redactor = new ChecksWhole();
    redactor.addSecret(SECRET);
    return run(
      async (context) => {
        const writer = context.createFileWriter!("out", "a");
        await writePath(writer, CLEAR);
        await writer.writeText("whole");
      },
      { deferred, redactor },
      async (outcome) => {
        assertEquals(outcome.status, "success");
        assertEquals(await stored(outcome), "whole");
        assertNowhereInClear(outcome);
        assert(outcome.warnings.some((w) => w.includes("so it was removed")));
      },
    );
  });
}

/** the first version is slow to begin; settles once it is asked for */
function delayFirstVersion(context: MethodContext): Promise<void> {
  const repo = context.dataRepository;
  const allocate = repo.allocateVersion.bind(repo);
  const begun = Promise.withResolvers<void>();
  repo.allocateVersion = async (...args) => {
    repo.allocateVersion = allocate;
    begun.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    return await allocate(...args);
  };
  return begun.promise;
}

for (const name of ["writeAll", "writeText", "writeStream"]) {
  const save = FINISHED[name];
  Deno.test(`file masking: a slow line that ${name} overtakes is masked`, () =>
    run(
      async (context) => {
        const begun = delayFirstVersion(context);
        const writer = context.createFileWriter!("out", "a");
        writer.writeLine("a made-up-secret");
        await begun;
        await save(writer, "whole");
      },
      { redactor: redactorOf("made-up-secret") },
      (outcome) => {
        assertEquals(outcome.status, "success");
        const texts = [...outcome.onDisk.values()];
        assert(texts.includes("whole"));
        assert(!texts.some((text) => text.includes("made-up-secret")));
      },
    ));
}

Deno.test("file masking: a slow line does not take the place of a stream", () =>
  run(
    async (context) => {
      const begun = delayFirstVersion(context);
      const writer = context.createFileWriter!("out", "a");
      writer.writeLine("a made-up-secret");
      await begun;
      await writer.writeStream(
        new ReadableStream({
          async start(controller) {
            await new Promise((resolve) => setTimeout(resolve, 60));
            controller.enqueue(encoder.encode("whole"));
            controller.close();
          },
        }),
      );
    },
    { redactor: redactorOf("made-up-secret") },
    async (outcome) => {
      assertEquals(outcome.error, undefined);
      assertEquals(await stored(outcome), "whole");
      assert([...outcome.onDisk.values()].includes("a ***\n"));
    },
  ));

Deno.test("file masking: finalize waits for a slow line", () =>
  run(
    async (context) => {
      const begun = delayFirstVersion(context);
      const writer = context.createFileWriter!("out", "a");
      writer.writeLine("a made-up-secret");
      await begun;
      await writer.finalize();
    },
    { redactor: redactorOf("made-up-secret") },
    async (outcome) => {
      assertEquals(outcome.status, "success");
      assertEquals(await stored(outcome), "a ***\n");
    },
  ));

Deno.test("file masking: a line sent while finalize runs is dropped, and does not fail", () =>
  run(
    async (context) => {
      const repo = context.dataRepository;
      const finish = repo.finalizeVersion.bind(repo);
      let late: Promise<unknown> | undefined;
      const writer = context.createFileWriter!("out", "a");
      repo.finalizeVersion = async (...args) => {
        late = writer.writeLine("a made-up-secret");
        await new Promise((resolve) => setTimeout(resolve, 30));
        return await finish(...args);
      };
      await writer.writeLine("first");
      await writer.finalize();
      await late;
    },
    { redactor: redactorOf("made-up-secret") },
    async (outcome) => {
      assertEquals(outcome.error, undefined);
      assertEquals(await stored(outcome), "first\n");
    },
  ));

Deno.test("file masking: a line sent while a stream is saved is dropped, a path is of its own, and neither fails", () =>
  run(
    async (context) => {
      const writer = context.createFileWriter!("out", "a");
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await writer.writeLine("a made-up-secret");
          await Deno.writeTextFile(
            await writer.getFilePath(),
            "b made-up-secret",
          );
          controller.enqueue(encoder.encode("whole"));
          controller.close();
        },
      }, { highWaterMark: 0 }); // read only once the save has its version
      await writer.writeStream(stream);
    },
    { redactor: redactorOf("made-up-secret") },
    async (outcome) => {
      assertEquals(outcome.error, undefined);
      assertEquals(await stored(outcome), "whole");
      const texts = [...outcome.onDisk.values()];
      assert(texts.includes("b ***"));
      assert(!texts.some((text) => text.includes("made-up-secret")));
    },
  ));

Deno.test("file masking: a line that fails does not fail the next one", () =>
  run(
    async (context) => {
      const repo = context.dataRepository;
      const allocate = repo.allocateVersion.bind(repo);
      repo.allocateVersion = () => {
        repo.allocateVersion = allocate;
        return Promise.reject(new Error("disk trouble"));
      };
      const writer = context.createFileWriter!("out", "a");
      const failing = assertRejects(
        () => writer.writeLine("lost"),
        Error,
        "disk trouble",
      );
      await writer.writeLine("kept");
      await failing;
      await writer.finalize();
    },
    {},
    async (outcome) => {
      assertEquals(outcome.error, undefined);
      assertEquals(await stored(outcome), "kept\n");
    },
  ));

Deno.test("file masking: two paths asked for together are one version", () =>
  run(
    async (context) => {
      delayFirstVersion(context);
      const writer = context.createFileWriter!("out", "a");
      const paths = await Promise.all([
        writer.getFilePath(),
        writer.getFilePath(),
      ]);
      assertEquals(paths[0], paths[1]);
      await Deno.writeTextFile(paths[0], "made-up-secret");
      await writer.finalize();
    },
    { redactor: redactorOf("made-up-secret") },
    async (outcome) => {
      assertEquals(outcome.error, undefined);
      assertEquals(await stored(outcome), "***");
    },
  ));

Deno.test("file masking: with rollbackOnFailure, an earlier version that cannot be checked is removed", () => {
  const redactor = new FailingRedactor();
  redactor.addSecret(SECRET);
  return run(
    async (context) => {
      const writer = context.createFileWriter!("out", "a");
      await writePath(writer, CLEAR);
      const broken = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.error(new Error("cut off")),
      });
      await writer.writeStream(broken).catch(() => {});
    },
    { deferred: true, redactor },
    (outcome) => {
      assertNowhereInClear(outcome);
      assertEquals(outcome.status, "success");
      assert(outcome.warnings.some((w) => w.includes("so it was removed")));
    },
  );
});

Deno.test("file masking: a file that cannot be checked or removed does not keep the others from being masked", () => {
  class FailsOnBad extends SecretRedactor {
    override redactStored(text: string): string {
      if (text.startsWith("bad")) throw new Error("disk trouble");
      return super.redactStored(text);
    }
  }
  const redactor = new FailsOnBad();
  redactor.addSecret("made-up-secret");
  return run(
    async (context) => {
      context.dataRepository.rollbackVersions = () =>
        Promise.reject(new Error("cannot remove"));
      for (const name of ["bad", "good"]) {
        const writer = context.createFileWriter!("out", name);
        await writePath(writer, `${name} made-up-secret`);
      }
    },
    { redactor },
    (outcome) => {
      assertEquals(outcome.status, "error");
      const texts = [...outcome.onDisk.values()];
      assert(texts.includes("good ***"));
    },
  );
});

const AFTER_LINES: Record<string, Save> = {
  "nothing more": () => Promise.resolve(),
  writeAll: FINISHED.writeAll,
  writeStream: FINISHED.writeStream,
  finalize: (writer) => writer.finalize(),
};
for (const deferred of [false, true]) {
  for (const [name, save] of Object.entries(AFTER_LINES)) {
    Deno.test(`file masking: lines not waited for go in order into one version, then ${name}${deferred ? ", with rollbackOnFailure" : ""}`, () =>
      run(
        async (context) => {
          const writer = context.createFileWriter!("out", "a");
          for (const line of ["a", "key one", "key two", "b"]) {
            void writer.writeLine(line);
          }
          await save(writer, "whole");
        },
        { deferred, redactor: redactorOf("key one\nkey two") },
        async (outcome) => {
          assertEquals(outcome.error, undefined);
          const texts = [...outcome.onDisk.values()];
          assert(texts.includes("a\n***\nb\n"), JSON.stringify(texts));
          assert(!texts.some((text) => /key (one|two)/.test(text)));
          if (name !== "nothing more") {
            assertEquals(
              await stored(outcome),
              name === "finalize" ? "a\n***\nb\n" : "whole",
            );
          }
        },
      ));
  }
}

const THEN_FAILS: Record<string, Save> = {
  "getFilePath and then writeText": async (writer, text) => {
    await writePath(writer, text);
    await writer.writeText("whole");
  },
  "lines and then writeAll": async (writer, text) => {
    await writeLines(writer, text);
    await FINISHED.writeAll(writer, "whole");
  },
  "lines not waited for": (writer, text) => {
    for (const line of text.split("\n")) void writer.writeLine(line);
    return Promise.resolve();
  },
  ...FINISHED,
  ...UNFINISHED,
};
for (const secrets of [[SECRET], []]) {
  for (const [name, save] of Object.entries(THEN_FAILS)) {
    Deno.test(`file masking: rollbackOnFailure leaves no file of a method that fails, ${name}${secrets.length ? "" : ", with no secret"}`, () =>
      run(
        async (context) => {
          await save(context.createFileWriter!("out", "a"), CLEAR);
          throw new Error("the method failed");
        },
        { deferred: true, redactor: redactorOf(...secrets) },
        (outcome) => {
          assertStringIncludes(outcome.error!, "the method failed");
          assertEquals([...outcome.onDisk.keys()], []);
        },
      ));
  }
}

Deno.test("file masking: with rollbackOnFailure, a file that cannot be removed is masked", () =>
  run(
    async (context) => {
      // as the repository does: a failed removal is only logged
      context.dataRepository.rollbackVersions = () => Promise.resolve();
      await writePath(context.createFileWriter!("out", "a"), CLEAR);
      throw new Error("the method failed");
    },
    { deferred: true },
    (outcome) => assertEquals([...outcome.onDisk.values()], [MASKED]),
  ));

Deno.test("file masking: a method that catches the failed save still leaves nothing in clear", () => {
  const redactor = new FailingRedactor();
  redactor.addSecret(SECRET);
  return run(
    async (context) => {
      const writer = context.createFileWriter!("out", "a");
      await writePath(writer, CLEAR);
      await writer.finalize().catch(() => {});
    },
    { deferred: true, redactor },
    async (outcome) => {
      assertEquals(outcome.status, "error");
      assertEquals(await stored(outcome), null);
      assertNowhereInClear(outcome);
    },
  );
});

Deno.test({
  name:
    "file masking: the masked file keeps the permissions the method gave it",
  ignore: Deno.build.os === "windows",
  fn: () =>
    run(
      async (context) => {
        const writer = context.createFileWriter!("out", "a");
        const path = await writer.getFilePath();
        await Deno.writeTextFile(path, CLEAR);
        await Deno.chmod(path, 0o400);
        await writer.finalize();
      },
      {},
      async (outcome) => {
        const path = [...outcome.onDisk].find(([, text]) =>
          text === MASKED
        )![0];
        assertEquals((await Deno.stat(path)).mode! & 0o777, 0o400);
      },
    ),
});

Deno.test("file masking: a read-only file is replaced", () =>
  run(
    async (context) => {
      const writer = context.createFileWriter!("out", "a");
      const path = await writer.getFilePath();
      await Deno.writeTextFile(path, CLEAR);
      await Deno.chmod(path, 0o444);
      await writer.finalize();
    },
    {},
    async (outcome) => assertEquals(await stored(outcome), MASKED),
  ));

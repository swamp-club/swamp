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

import "../src/domain/models/models.ts";
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { ensureDir } from "@std/fs";
import { ModelType } from "../src/domain/models/model_type.ts";
import { ModelOutput } from "../src/domain/models/model_output.ts";
import {
  Definition,
  type DefinitionId,
} from "../src/domain/definitions/definition.ts";
import {
  createModelOutputLogsDeps,
  modelOutputLogs,
  type ModelOutputLogsEvent,
} from "../src/libswamp/models/output_logs.ts";
import {
  createDataGetDeps,
  dataGet,
  type DataGetEvent,
} from "../src/libswamp/data/get.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { DataQueryService } from "../src/domain/data/data_query_service.ts";
import { ModelResolver } from "../src/domain/expressions/model_resolver.ts";
import { RunSensitiveValues } from "../src/domain/secrets/mod.ts";
import { CelEvaluator } from "../src/infrastructure/cel/cel_evaluator.ts";
import {
  ResourceLoadGuard,
  ResourceTooLargeToLoadError,
} from "../src/domain/data/resource_load_guard.ts";
import {
  type ContentRef,
  ContentRefError,
  readRef,
} from "../src/domain/data/log_content_ref.ts";
import {
  type ReferencedRun,
  writeReferencedRun,
} from "../src/domain/data/referenced_log_test_helpers.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  createModelOutputDataDeps,
  modelOutputData,
  type ModelOutputDataEvent,
} from "../src/libswamp/models/output_data.ts";
import { fromData } from "../src/domain/data/data_record_mapper.ts";
import { createResourceReader } from "../src/domain/models/data_writer.ts";
import { modelMethodResourceResult } from "../src/domain/workflows/model_method_result.ts";
import { createDataRepositoryAttributeReader } from "../src/domain/workflows/step_output_resolver.ts";

await initializeLogging({});

const type = ModelType.create("repro/shell-ref");
const decoder = new TextDecoder();

const STDOUT = Array.from(
  { length: 600 },
  (_, i) => `row ${i} "q" \\ é 😀\n`,
).join("");
const STDERR = "warn: slow\n";

interface Fixture {
  repoDir: string;
  dataRepo: FileSystemUnifiedDataRepository;
  catalog: CatalogStore;
  definitionRepo: YamlDefinitionRepository;
  sh: Definition;
  write: (
    editRef?: (ref: ContentRef) => ContentRef,
  ) => Promise<ReferencedRun>;
}

async function withFixture(
  fn: (f: Fixture) => Promise<void>,
  loadGuard?: ResourceLoadGuard,
): Promise<void> {
  const repoDir = await Deno.makeTempDir({ prefix: "swamp-ref-readers-" });
  const catalog = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    await ensureDir(join(repoDir, ".swamp", "data"));
    await ensureDir(join(repoDir, "models"));
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      false,
      {},
      loadGuard,
    );
    const definitionRepo = new YamlDefinitionRepository(repoDir);
    const sh = Definition.create({ name: "sh", globalArguments: {} });
    await definitionRepo.save(type, sh);
    await fn({
      repoDir,
      dataRepo,
      catalog,
      definitionRepo,
      sh,
      write: (editRef) =>
        writeReferencedRun(dataRepo, type, sh.id, STDOUT, STDERR, {
          behaviorName: "sh",
          ...(editRef ? { editRef } : {}),
        }),
    });
  } finally {
    catalog.close();
    if (Deno.build.os === "windows") {
      await Deno.remove(repoDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(repoDir, { recursive: true });
    }
  }
}

const orphan = (ref: ContentRef): ContentRef => ({
  ...ref,
  sha256: "0".repeat(64),
});

async function dataGetContent(f: Fixture): Promise<unknown> {
  return (await dataGetData(f, true)).content;
}

async function dataGetData(f: Fixture, includeContent: boolean) {
  const events = await collect<DataGetEvent>(dataGet(
    createLibSwampContext(),
    createDataGetDeps(
      f.repoDir,
      undefined,
      f.dataRepo,
      undefined,
      f.definitionRepo,
      f.catalog,
    ),
    {
      modelIdOrName: "sh",
      dataName: "log",
      includeContent,
      repoDir: f.repoDir,
    },
  ));
  const done = events[events.length - 1];
  if (done.kind !== "completed") throw new Error(`got ${done.kind}`);
  return done.data;
}

const LOG_QUERY = 'modelName == "sh" && name == "log"';

Deno.test("referenced log: data get shows the log as written before references", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    assertEquals(await dataGetContent(f), decoder.decode(run.expected));
  });
});

Deno.test("referenced log: data get without content shows an orphaned log's stored path rather than failing", async () => {
  await withFixture(async (f) => {
    const run = await f.write(orphan);
    const data = await dataGetData(f, false);
    const stored = f.dataRepo.getContentPath(
      type,
      f.sh.id,
      "log",
      run.logVersion,
    );
    assertEquals(
      await Deno.readFile(join(f.repoDir, data.contentPath)),
      await Deno.readFile(stored),
    );
  });
});

Deno.test("referenced log: data get of a log whose result is gone fails clearly", async () => {
  await withFixture(async (f) => {
    await f.write(orphan);
    await assertRejects(
      () => dataGetContent(f),
      ContentRefError,
      "which is no longer stored",
    );
  });
});

Deno.test("referenced log: data.query content reads the resolved log, async and sync", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    const dqs = new DataQueryService(f.catalog, f.dataRepo);
    const expected = [decoder.decode(run.expected)];
    assertEquals(await dqs.query(LOG_QUERY, { select: "content" }), expected);
    assertEquals(dqs.querySync(LOG_QUERY, { select: "content" }), expected);
  });
});

Deno.test("referenced log: one orphaned log shows its stored pointer in a query instead of failing it", async () => {
  await withFixture(async (f) => {
    const run = await f.write(orphan);
    const dqs = new DataQueryService(f.catalog, f.dataRepo);
    const stored = [decoder.decode(run.stored)];
    assertEquals(await dqs.query(LOG_QUERY, { select: "content" }), stored);
    assertEquals(dqs.querySync(LOG_QUERY, { select: "content" }), stored);
    const pointer = `${LOG_QUERY} && content.contains("[swamp:stdout-ref v1]")`;
    assertEquals(await dqs.query(pointer, { select: "name" }), ["log"]);
    assertEquals(dqs.querySync(pointer, { select: "name" }), ["log"]);
  });
});

Deno.test("referenced log: CEL data.latest(...).content reads the resolved log", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    const resolver = new ModelResolver(f.definitionRepo, {
      repoDir: f.repoDir,
      dataRepo: f.dataRepo,
      dataQueryService: new DataQueryService(f.catalog, f.dataRepo),
    });
    const ctx = await resolver.buildContext(new RunSensitiveValues());
    assertEquals(
      await new CelEvaluator().evaluateAsync(
        'data.latest("sh", "log").content',
        ctx as unknown as Record<string, unknown>,
      ),
      decoder.decode(run.expected),
    );
  });
});

async function outputLogLines(f: Fixture, logVersion: number) {
  const output = ModelOutput.create({
    definitionId: f.sh.id as DefinitionId,
    methodName: "execute",
    provenance: {
      definitionHash: "abc",
      modelVersion: "1",
      triggeredBy: "manual",
    },
  });
  output.markRunning();
  output.addDataArtifact({
    dataId: crypto.randomUUID(),
    name: "log",
    version: logVersion,
    tags: { type: "log" },
  });
  output.markSucceeded();
  const events = await collect<ModelOutputLogsEvent>(modelOutputLogs(
    createLibSwampContext(),
    {
      ...createModelOutputLogsDeps(f.repoDir, undefined, f.dataRepo),
      matchOutputByPartialId: () =>
        Promise.resolve({
          status: "found" as const,
          match: { output, type },
        }),
    },
    { outputIdArg: output.id },
  ));
  const done = events[events.length - 1];
  if (done.kind === "error") throw done.error;
  if (done.kind !== "completed") throw new Error(`got ${done.kind}`);
  return done.data.lines;
}

Deno.test("referenced log: behavior output logs shows the resolved log's lines", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    const lines = await outputLogLines(f, run.logVersion);
    assertEquals(
      lines,
      // output logs shows non-empty lines
      decoder.decode(run.expected).split("\n").filter((line) => line !== ""),
    );
  });
});

// a heap of 30000 bytes refuses an item past a third of it: the stored log
// passes, the resolved one does not
const logicalGuard = () =>
  new ResourceLoadGuard({
    heapLimitBytes: () => 30_000,
    heapUsedBytes: () => 0,
  }, 50);

Deno.test("referenced log: the load guard judges a referenced log on its logical size, before reading it", async () => {
  await withFixture(async (f) => {
    // orphaned, so only a refusal decided before the read is a size refusal
    const run = await f.write(orphan);
    const stored = (await f.dataRepo.findByName(type, f.sh.id, "log"))!.size!;
    assertEquals(stored * 3 < 30_000, true);
    assertEquals(run.ref.logicalSize * 3 > 30_000, true);
    await assertRejects(
      () => dataGetContent(f),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
    const dqs = new DataQueryService(f.catalog, f.dataRepo);
    await assertRejects(
      () => dqs.query(LOG_QUERY, { select: "content" }),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
    assertThrows(
      () => dqs.querySync(LOG_QUERY, { select: "content" }),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
    await assertRejects(
      () => outputLogLines(f, run.logVersion),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
  }, logicalGuard());
});

Deno.test("referenced log: expression, query predicate, resource and step reads judge a referenced log on its logical size", async () => {
  await withFixture(async (f) => {
    const run = await f.write(orphan);
    const resolver = new ModelResolver(f.definitionRepo, {
      repoDir: f.repoDir,
      dataRepo: f.dataRepo,
      dataQueryService: new DataQueryService(f.catalog, f.dataRepo),
    });
    const ctx = await resolver.buildContext(new RunSensitiveValues());
    await assertRejects(
      () =>
        new CelEvaluator().evaluateAsync(
          'data.latest("sh", "log").content',
          ctx as unknown as Record<string, unknown>,
        ),
      Error,
      "log@v1",
    );
    const dqs = new DataQueryService(f.catalog, f.dataRepo);
    assertThrows(
      () => dqs.querySync(`${LOG_QUERY} && content.contains("row")`),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
    await assertRejects(
      () => createResourceReader(f.dataRepo, type, f.sh.id)("log"),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
    await assertRejects(
      () => modelMethodResourceResult(f.dataRepo, type, f.sh.id, "log", "sh"),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
    const log = (await f.dataRepo.findByName(type, f.sh.id, "log"))!;
    await assertRejects(
      () =>
        createDataRepositoryAttributeReader(f.dataRepo)({
          dataId: log.id,
          name: "log",
          version: run.logVersion,
          modelType: type.normalized,
          modelId: f.sh.id,
          modelName: "sh",
          specName: "log",
          contentType: "text/plain",
          tags: log.tags,
          size: log.size,
        }),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
  }, logicalGuard());
});

Deno.test("referenced log: the stale-row check of an unpopulated catalog keeps an orphaned log, checked on its stored bytes", async () => {
  await withFixture(async (f) => {
    await f.write(orphan);
    f.catalog.invalidate();
    const dqs = new DataQueryService(f.catalog, f.dataRepo);
    const record = await dqs.getLatestRecord("sh", "log");
    assertEquals(record?.name, "log");
  });
});

Deno.test("referenced log: a renamed log keeps its stored bytes and reference, and still resolves", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    await f.dataRepo.rename(type, f.sh.id, "log", "log-renamed");
    const renamed = (await f.dataRepo.findByName(
      type,
      f.sh.id,
      "log-renamed",
    ))!;
    assertEquals(
      await f.dataRepo.getStoredContent(type, f.sh.id, "log-renamed"),
      run.stored,
    );
    assertEquals(readRef(renamed.tags), run.ref);
    assertEquals(
      await f.dataRepo.getContent(type, f.sh.id, "log-renamed"),
      run.expected,
    );
  });
});

Deno.test("referenced log: renaming the result still resolves the log, by the old name's versions and digest", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    await f.dataRepo.rename(type, f.sh.id, "result", "result-renamed");
    assertEquals(
      await f.dataRepo.getContent(type, f.sh.id, "log"),
      run.expected,
    );
    assertEquals(
      f.dataRepo.getContentSync(type, f.sh.id, "log"),
      run.expected,
    );
  });
});

async function outputData(f: Fixture, logVersion: number) {
  const output = ModelOutput.create({
    definitionId: f.sh.id as DefinitionId,
    methodName: "execute",
    provenance: {
      definitionHash: "abc",
      modelVersion: "1",
      triggeredBy: "manual",
    },
  });
  output.markRunning();
  output.addDataArtifact({
    dataId: crypto.randomUUID(),
    name: "log",
    version: logVersion,
    tags: { type: "file" },
  });
  output.markSucceeded();
  const events = await collect<ModelOutputDataEvent>(modelOutputData(
    createLibSwampContext(),
    {
      ...createModelOutputDataDeps(f.repoDir, undefined, f.dataRepo),
      matchOutputByPartialId: () =>
        Promise.resolve({
          status: "found" as const,
          match: { output, type },
        }),
    },
    { outputIdArg: output.id, name: "log" },
  ));
  const done = events[events.length - 1];
  if (done.kind === "error") throw done.error;
  return done;
}

Deno.test("referenced log: behavior output data and the record mapper judge a referenced log on its logical size", async () => {
  await withFixture(async (f) => {
    const run = await f.write(orphan);
    await assertRejects(
      () => outputData(f, run.logVersion),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
    const log = (await f.dataRepo.findByName(type, f.sh.id, "log"))!;
    await assertRejects(
      () => fromData(log, type, f.sh.id, f.dataRepo, { modelName: "sh" }),
      ResourceTooLargeToLoadError,
      "log@v1",
    );
  }, logicalGuard());
});

Deno.test("referenced log: the record mapper reads the resolved log", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    const log = (await f.dataRepo.findByName(type, f.sh.id, "log"))!;
    const record = await fromData(log, type, f.sh.id, f.dataRepo, {
      modelName: "sh",
    });
    assertEquals(record?.content, decoder.decode(run.expected));
  });
});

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
} from "../src/domain/data/log_content_ref.ts";
import {
  type ReferencedRun,
  writeReferencedRun,
} from "../src/domain/data/referenced_log_test_helpers.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";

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
      includeContent: true,
      repoDir: f.repoDir,
    },
  ));
  const done = events[events.length - 1];
  if (done.kind !== "completed") throw new Error(`got ${done.kind}`);
  return done.data.content;
}

const LOG_QUERY = 'modelName == "sh" && name == "log"';

Deno.test("referenced log: data get shows the log as written before references", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    assertEquals(await dataGetContent(f), decoder.decode(run.expected));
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
    const records = await dqs.query(LOG_QUERY) as Array<{ content: unknown }>;
    assertEquals(records.map((r) => r.content), expected);
    const syncRecords = dqs.querySync(LOG_QUERY) as Array<
      { content: unknown }
    >;
    assertEquals(syncRecords.map((r) => r.content), expected);
  });
});

Deno.test("referenced log: one orphaned log shows its stored pointer in a query instead of failing it", async () => {
  await withFixture(async (f) => {
    const run = await f.write(orphan);
    const dqs = new DataQueryService(f.catalog, f.dataRepo);
    const stored = [decoder.decode(run.stored)];
    assertEquals(await dqs.query(LOG_QUERY, { select: "content" }), stored);
    assertEquals(dqs.querySync(LOG_QUERY, { select: "content" }), stored);
    const records = await dqs.query(LOG_QUERY) as Array<{ content: unknown }>;
    assertEquals(records.map((r) => r.content), stored);
    const syncRecords = dqs.querySync(LOG_QUERY) as Array<
      { content: unknown }
    >;
    assertEquals(syncRecords.map((r) => r.content), stored);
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
    tags: { type: "file" },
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
  if (done.kind !== "completed") throw new Error(`got ${done.kind}`);
  return done.data.lines;
}

Deno.test("referenced log: behavior output logs shows the resolved log's lines", async () => {
  await withFixture(async (f) => {
    const run = await f.write();
    const lines = await outputLogLines(f, run.logVersion);
    assertEquals(
      lines,
      decoder.decode(run.expected).replace(/\n$/, "").split("\n"),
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

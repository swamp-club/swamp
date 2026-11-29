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

import { assert, assertEquals, assertExists } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { RunSensitiveValues } from "../secrets/mod.ts";
import { ModelResolver } from "./model_resolver.ts";
import { Definition } from "../definitions/definition.ts";
import { Data } from "../data/data.ts";
import { ModelType } from "../models/model_type.ts";
import { outputLogStream } from "../models/command/shell/shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  contentRefTags,
  digestStream,
  formatStoredLog,
} from "../data/log_content_ref.ts";
import { DataQueryService } from "../data/data_query_service.ts";
import type { DataRecord } from "../data/data_record.ts";
import { YamlDefinitionRepository } from "../../infrastructure/persistence/yaml_definition_repository.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { FileSystemResolvedCopyStore } from "../../infrastructure/persistence/resolved_copy_store.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

await initializeLogging({});

const type = ModelType.create("command/shell");
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const STDOUT = Array.from({ length: 4000 }, (_, i) => `line ${i} "é"\n`)
  .join("");
const STDERR = "warn: slow\n";

const owner = {
  ownerType: "model-method" as const,
  ownerRef: "command/shell:execute",
};

interface Fixture {
  readonly repoDir: string;
  readonly copiesDir: string;
  readonly dataRepo: FileSystemUnifiedDataRepository;
  readonly resolver: ModelResolver;
  readonly modelId: string;
  readonly ref: ContentRef;
  readonly logVersion: number;
  readonly stored: Uint8Array;
  readonly expected: string;
}

async function withReferencedLog(
  fn: (f: Fixture) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-readable-path-" });
  const repoDir = join(dir, "repo");
  const copiesDir = join(dir, "copies");
  await ensureDir(join(repoDir, ".swamp", "data"));
  await ensureDir(join(repoDir, "models"));
  await ensureDir(join(repoDir, "vaults"));
  const catalog = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    const defRepo = new YamlDefinitionRepository(repoDir);
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    dataRepo.useResolvedCopyStore(new FileSystemResolvedCopyStore(copiesDir));
    const model = Definition.create({ name: "sh", globalArguments: {} });
    await defRepo.save(type, model);

    const { version: resultVersion } = await dataRepo.save(
      type,
      model.id,
      Data.create({
        name: "result",
        contentType: "application/json",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: { type: "resource", specName: "result", modelName: "sh" },
        ownerDefinition: owner,
      }),
      encoder.encode(
        JSON.stringify({ exitCode: 0, stdout: STDOUT, stderr: STDERR }),
      ),
    );
    const result = (await dataRepo.findByName(type, model.id, "result"))!;
    const logical = await digestStream(outputLogStream(STDOUT, STDERR));
    const ref: ContentRef = {
      kind: CONTENT_REF_KIND_SHELL_STDOUT,
      modelType: type.normalized,
      modelId: model.id,
      dataId: result.id,
      name: "result",
      version: resultVersion,
      sha256: result.checksum!,
      logicalSize: logical.size,
      logicalSha256: logical.sha256,
    };
    const stored = formatStoredLog(ref, STDERR, "sh");
    const { version: logVersion } = await dataRepo.save(
      type,
      model.id,
      Data.create({
        name: "log",
        contentType: "text/plain",
        lifetime: "infinite",
        garbageCollection: 10,
        tags: {
          type: "file",
          specName: "log",
          modelName: "sh",
          ...contentRefTags(ref),
        },
        ownerDefinition: owner,
      }),
      stored,
    );
    const dqs = new DataQueryService(catalog, dataRepo);
    await dqs.query('name == ""');
    const resolver = new ModelResolver(defRepo, {
      repoDir,
      dataRepo,
      dataQueryService: dqs,
    });
    await fn({
      repoDir,
      copiesDir,
      dataRepo,
      resolver,
      modelId: model.id,
      ref,
      logVersion,
      stored,
      expected: await new Response(outputLogStream(STDOUT, STDERR)).text(),
    });
  } finally {
    catalog.close();
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function inCopies(f: Fixture, path: string): boolean {
  return path.startsWith(f.copiesDir);
}

Deno.test("ModelResolver: data.latest().path of a referenced log reads the whole log, and the stored path keeps the pointer", async () => {
  await withReferencedLog(async (f) => {
    const ctx = await f.resolver.buildContext(new RunSensitiveValues());
    const record = await ctx.data!.latest("sh", "log");
    assertExists(record);
    assert(inCopies(f, record.path), record.path);
    assertEquals(await Deno.readTextFile(record.path), f.expected);
    assertEquals(
      await Deno.readFile(
        f.dataRepo.getContentPath(type, f.modelId, "log", f.logVersion),
      ),
      f.stored,
    );
  });
});

Deno.test("ModelResolver: file.contents of a referenced log reads the whole log", async () => {
  await withReferencedLog(async (f) => {
    const ctx = await f.resolver.buildContext(new RunSensitiveValues());
    await ctx.data!.prepare!('file.contents("sh", "log")');
    assertEquals(ctx.file!.contents("sh", "log"), f.expected);
  });
});

Deno.test("ModelResolver: a model's file record of a referenced log names the resolved copy, with its stored size", async () => {
  await withReferencedLog(async (f) => {
    const ctx = await f.resolver.buildContext(new RunSensitiveValues());
    await ctx.data!.prepare!("model.sh.file.log.log.path");
    const file = ctx.model.sh.file!.log.log;
    assert(inCopies(f, file.path), file.path);
    assertEquals(await Deno.readTextFile(file.path), f.expected);
    assertEquals(file.size, f.stored.byteLength);
  });
});

Deno.test("ModelResolver: data.query records of a referenced log name the resolved copy", async () => {
  await withReferencedLog(async (f) => {
    const ctx = await f.resolver.buildContext(new RunSensitiveValues());
    const records = await ctx.data!.query('name == "log"') as DataRecord[];
    assertEquals(records.length, 1);
    assertEquals(await Deno.readTextFile(records[0].path), f.expected);
  });
});

Deno.test("ModelResolver: a log whose output is gone keeps its stored path instead of failing the lookup", async () => {
  await withReferencedLog(async (f) => {
    await f.dataRepo.delete(type, f.modelId, "result", f.ref.version);
    const ctx = await f.resolver.buildContext(new RunSensitiveValues());
    const record = await ctx.data!.latest("sh", "log");
    assertExists(record);
    assertEquals(
      record.path,
      f.dataRepo.getContentPath(type, f.modelId, "log", f.logVersion),
    );
    assertEquals(
      decoder.decode(await Deno.readFile(record.path)),
      decoder.decode(f.stored),
    );
  });
});

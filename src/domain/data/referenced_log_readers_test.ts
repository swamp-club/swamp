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
import { Data } from "./data.ts";
import { ModelType, type ModelTypeInput } from "../models/model_type.ts";
import type { DataHandle } from "../models/model.ts";
import { outputLogStream } from "../models/command/shell/shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  contentRefTags,
  digestStream,
  formatStoredLog,
} from "./log_content_ref.ts";
import { fromFileHandle } from "./data_record_mapper.ts";
import { DataQueryService } from "./data_query_service.ts";
import type { ContentAvailability } from "./repositories.ts";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../../infrastructure/persistence/unified_data_repository.ts";
import { FileSystemResolvedCopyStore } from "../../infrastructure/persistence/resolved_copy_store.ts";
import { initializeLogging } from "../../infrastructure/logging/logger.ts";

await initializeLogging({});

const type = ModelType.create("command/shell");
const encoder = new TextEncoder();
const STDOUT = Array.from({ length: 3000 }, (_, i) => `out ${i} "é"\n`).join(
  "",
);
const STDERR = "warn\n";

/** records every content it is asked to make local */
class EnsureRecordingRepository extends FileSystemUnifiedDataRepository {
  readonly ensured: Array<[string, number | undefined]> = [];

  override ensureContentLocal(
    type: ModelTypeInput,
    modelId: string,
    dataName: string,
    version?: number,
    knownSize?: number,
  ): Promise<ContentAvailability> {
    this.ensured.push([dataName, version]);
    return super.ensureContentLocal(
      type,
      modelId,
      dataName,
      version,
      knownSize,
    );
  }
}

interface Fixture {
  readonly copiesDir: string;
  readonly catalog: CatalogStore;
  readonly repo: EnsureRecordingRepository;
  readonly modelId: string;
  readonly ref: ContentRef;
  readonly logVersion: number;
  readonly stored: Uint8Array;
  readonly expected: string;
}

function owned(
  name: string,
  contentType: string,
  tags: Record<string, string>,
) {
  return Data.create({
    name,
    contentType,
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { modelName: "sh", specName: name, ...tags },
    ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
  });
}

async function withReferencedLog(
  fn: (f: Fixture) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-referenced-readers-" });
  const repoDir = join(dir, "repo");
  const copiesDir = join(dir, "copies");
  await ensureDir(join(repoDir, ".swamp", "data"));
  const catalog = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    const repo = new EnsureRecordingRepository(repoDir, undefined, catalog);
    repo.useResolvedCopyStore(new FileSystemResolvedCopyStore(copiesDir));
    const modelId = crypto.randomUUID();
    const { version: resultVersion } = await repo.save(
      type,
      modelId,
      owned("result", "application/json", { type: "resource" }),
      encoder.encode(
        JSON.stringify({ exitCode: 0, stdout: STDOUT, stderr: STDERR }),
      ),
    );
    const result = (await repo.findByName(type, modelId, "result"))!;
    const logical = await digestStream(outputLogStream(STDOUT, STDERR));
    const ref: ContentRef = {
      kind: CONTENT_REF_KIND_SHELL_STDOUT,
      modelType: type.normalized,
      modelId,
      dataId: result.id,
      name: "result",
      version: resultVersion,
      sha256: result.checksum!,
      logicalSize: logical.size,
      logicalSha256: logical.sha256,
    };
    const stored = formatStoredLog(ref, STDERR, "sh");
    const { version: logVersion } = await repo.save(
      type,
      modelId,
      owned("log", "text/plain", { type: "file", ...contentRefTags(ref) }),
      stored,
    );
    await fn({
      copiesDir,
      catalog,
      repo,
      modelId,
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

function logHandle(f: Fixture): DataHandle {
  return {
    dataId: f.ref.dataId,
    name: "log",
    specName: "log",
    kind: "file",
    version: f.logVersion,
    size: f.stored.byteLength,
    tags: contentRefTags(f.ref),
    metadata: {
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: {},
      ownerDefinition: { ownerType: "model-method", ownerRef: "run" },
    },
  } as unknown as DataHandle;
}

Deno.test("fromFileHandle: a step's referenced log file reads the whole log, with the stored size", async () => {
  await withReferencedLog(async (f) => {
    const record = await fromFileHandle(logHandle(f), type, f.modelId, f.repo);
    assertExists(record);
    assert(record.path.startsWith(f.copiesDir), record.path);
    assertEquals(await Deno.readTextFile(record.path), f.expected);
    assertEquals(record.size, f.stored.byteLength);
  });
});

Deno.test("fromFileHandle: a step's log whose output is gone names its stored file", async () => {
  await withReferencedLog(async (f) => {
    await f.repo.delete(type, f.modelId, "result", f.ref.version);
    const record = await fromFileHandle(logHandle(f), type, f.modelId, f.repo);
    assertExists(record);
    assertEquals(
      record.path,
      f.repo.getContentPath(type, f.modelId, "log", f.logVersion),
    );
  });
});

Deno.test("DataQueryService: a lookup that makes a referenced log local makes its result local too", async () => {
  await withReferencedLog(async (f) => {
    const dqs = new DataQueryService(f.catalog, f.repo);
    await dqs.query('name == ""');
    f.repo.ensured.length = 0;
    const record = await dqs.getLatestRecord("sh", "log");
    assertExists(record);
    assertEquals(f.repo.ensured, [
      ["log", f.logVersion],
      ["result", f.ref.version],
    ]);
  });
});

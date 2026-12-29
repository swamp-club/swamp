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

import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { isAbsolute, join } from "@std/path";
import { Data } from "../src/domain/data/data.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { outputLogStream } from "../src/domain/models/command/shell/shell_model.ts";
import {
  CONTENT_REF_KIND_SHELL_STDOUT,
  type ContentRef,
  contentRefTags,
  digestStream,
  formatStoredLog,
} from "../src/domain/data/log_content_ref.ts";
import {
  createDataGetDeps,
  dataGet,
  type DataGetEvent,
} from "../src/libswamp/data/get.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { collect } from "../src/libswamp/testing.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { FileSystemUnifiedDataRepository } from "../src/infrastructure/persistence/unified_data_repository.ts";
import { FileSystemResolvedCopyStore } from "../src/infrastructure/persistence/resolved_copy_store.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

const type = ModelType.create("command/shell");
const encoder = new TextEncoder();
const STDOUT = Array.from({ length: 5000 }, (_, i) => `row ${i} "q" \\\n`)
  .join("");
const STDERR = "warn: slow\n";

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

Deno.test("data get: reading the file its Path names gives the whole referenced log", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-data-get-path-" });
  const repoDir = join(dir, "repo");
  const copiesDir = join(dir, "copies");
  await ensureDir(join(repoDir, ".swamp", "data"));
  await ensureDir(join(repoDir, "models"));
  const catalog = new CatalogStore(join(repoDir, "_catalog.db"));
  try {
    const dataRepo = new FileSystemUnifiedDataRepository(
      repoDir,
      undefined,
      catalog,
    );
    dataRepo.useResolvedCopyStore(new FileSystemResolvedCopyStore(copiesDir));
    const definitionRepo = new YamlDefinitionRepository(repoDir);
    const model = Definition.create({ name: "sh", globalArguments: {} });
    await definitionRepo.save(type, model);

    const { version: resultVersion } = await dataRepo.save(
      type,
      model.id,
      owned("result", "application/json", { type: "resource" }),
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
    await dataRepo.save(
      type,
      model.id,
      owned("log", "text/plain", { type: "file", ...contentRefTags(ref) }),
      formatStoredLog(ref, STDERR, "sh"),
    );

    const events = await collect<DataGetEvent>(
      dataGet(
        createLibSwampContext(),
        createDataGetDeps(
          repoDir,
          undefined,
          dataRepo,
          undefined,
          definitionRepo,
          catalog,
        ),
        {
          modelIdOrName: "sh",
          dataName: "log",
          includeContent: false,
          repoDir,
        },
      ),
    );
    const completed = events.at(-1);
    assert(completed?.kind === "completed", JSON.stringify(completed));
    const path = completed.data.contentPath;
    assert(isAbsolute(path) && path.startsWith(copiesDir), path);
    assertEquals(
      await Deno.readTextFile(path),
      await new Response(outputLogStream(STDOUT, STDERR)).text(),
    );
  } finally {
    catalog.close();
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
});

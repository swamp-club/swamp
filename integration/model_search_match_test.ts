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
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { WorkspaceRegistryFileRepository } from "../src/infrastructure/persistence/workspace_registry_file_repository.ts";
import { YamlDefinitionRepository } from "../src/infrastructure/persistence/yaml_definition_repository.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import {
  modelSearch,
  type ModelSearchData,
} from "../src/libswamp/models/search.ts";
import { consumeStream } from "../src/libswamp/stream.ts";
import { findCurrentWorkspace } from "../src/libswamp/workspace/current_workspace.ts";
import { initializeTestRepo } from "./test_helpers.ts";

await initializeLogging({});

const SHELL = ModelType.create("command/shell");

async function withRegisteredRepo(
  fn: (
    repo: YamlDefinitionRepository,
    registry: WorkspaceRegistryFileRepository,
    repoDir: string,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-search-match-" }),
  );
  try {
    const repoDir = join(dir, "infra");
    await initializeTestRepo(repoDir);
    const registry = new WorkspaceRegistryFileRepository(join(dir, "config"));
    await registry.update((r) =>
      r.register({
        name: "infra",
        path: repoDir,
        createdAt: "2026-12-01T00:00:00.000Z",
      })
    );
    await fn(new YamlDefinitionRepository(repoDir), registry, repoDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function search(
  repo: YamlDefinitionRepository,
  registry: WorkspaceRegistryFileRepository,
  repoDir: string,
  query: string,
): Promise<ModelSearchData> {
  let data: ModelSearchData | undefined;
  await consumeStream(
    modelSearch(createLibSwampContext(), {
      findAllGlobal: () => repo.findAllGlobal(),
      currentWorkspace: () => findCurrentWorkspace(registry, repoDir),
    }, { query }),
    {
      resolving: () => {},
      completed: (e) => {
        data = e.data;
      },
      error: (e) => {
        throw new Error(e.error.message);
      },
    },
  );
  return data!;
}

Deno.test("modelSearch: definitions on disk match by description, tags and the repo's registered workspace", async () => {
  await withRegisteredRepo(async (repo, registry, repoDir) => {
    const web = Definition.create({
      name: "prod-web",
      description: "Serves the storefront",
      globalArguments: {},
      tags: { env: "prod" },
    });
    await repo.save(SHELL, web);
    await repo.save(
      SHELL,
      Definition.create({
        name: "prod-db",
        globalArguments: {},
        tags: { env: "prod" },
      }),
    );

    assertEquals(
      (await search(repo, registry, repoDir, "storefront prod")).results,
      [{
        id: web.id,
        name: "prod-web",
        type: SHELL.normalized,
        description: "Serves the storefront",
        tags: { env: "prod" },
        workspace: "infra",
      }],
    );
    assertEquals(
      (await search(repo, registry, repoDir, "workspace:infra tag:env=prod"))
        .results.map((r) => r.name).sort(),
      ["prod-db", "prod-web"],
    );
    assertEquals(
      (await search(repo, registry, repoDir, "workspace:other")).results,
      [],
    );
  });
});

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
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import type { DoctorDatastoresData } from "../src/libswamp/datastores/doctor_datastores.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { renameSecondTime } from "../src/infrastructure/persistence/second_rename_test_helpers.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import type { ConnectionContext } from "../src/serve/handlers/shared.ts";
import {
  createServeCtx,
  errorFrame,
  sendRequest,
  type ServeRepo,
} from "./serve_request_harness.ts";
import { dataOf, json } from "./serve_upstream_fixtures.ts";

await initializeLogging({});

const TYPE = ModelType.create("test/doctored");

async function withServed(
  { format, named }: { format: 2 | 3; named: boolean },
  fn: (repo: ServeRepo) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-serve-doctor-" }),
  );
  try {
    const repoDir = join(dir, "repo");
    const homeDir = join(dir, "home");
    await Deno.mkdir(repoDir);
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(repoDir), { tools: [] });
    if (format === 3) {
      const path = join(dir, "datastore");
      await initializeV3Datastore(path, "test");
      const marker = join(repoDir, ".swamp.yaml");
      await Deno.writeTextFile(
        marker,
        `${
          (await Deno.readTextFile(marker)).trimEnd()
        }\ndatastore:\n  type: filesystem\n  path: ${JSON.stringify(path)}\n${
          named ? "  format: 3\n" : ""
        }`,
      );
    }
    const opened = await requireInitializedRepoUnlocked({
      repoDir,
      outputMode: "json",
    });
    try {
      await fn({
        repoDir: opened.repoDir,
        repoContext: opened.repoContext,
        datastoreConfig: opened.datastoreConfig,
        datastoreResolver: opened
          .datastoreResolver as ConnectionContext["datastoreResolver"],
        modelType: TYPE,
      });
    } finally {
      opened.repoContext.catalogStore.close();
    }
  } finally {
    await closeV3Datastores();
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

async function doctor(repo: ServeRepo): Promise<DoctorDatastoresData> {
  const frames = await sendRequest(createServeCtx(repo), {
    type: "doctor.datastores",
    id: crypto.randomUUID(),
    payload: {},
  });
  assertEquals(errorFrame(frames), undefined, JSON.stringify(frames));
  const reply = frames.find((frame) => frame.type === "doctor.datastores");
  return reply!.payload!.data as DoctorDatastoresData;
}

const failed = (data: DoctorDatastoresData) =>
  data.healthFindings.filter((f) => !f.passed).map((f) => f.check);

for (
  const [kind, format, named] of [
    ["format 2", 2, false],
    ["format 3", 3, true],
    ["format 3 that .swamp.yaml does not name", 3, false],
  ] as const
) {
  Deno.test(`serve doctor datastores: on ${kind} it runs every check that applies, and finds a name renamed twice (swamp-club#6535)`, async () => {
    await withServed({ format, named }, async (repo) => {
      const { unifiedDataRepo: data } = repo.repoContext;
      const definition = Definition.create({
        name: "demo",
        globalArguments: {},
      });
      const write = (fn: () => Promise<unknown>) =>
        runInRootUnitOfWork(repo.repoContext, { flush: undefined }, fn);
      await write(() => data.save(TYPE, definition.id, dataOf("old"), json(1)));

      const healthy = await doctor(repo);
      assertEquals(healthy.checksNotRun, []);
      assertEquals(failed(healthy), []);
      const names = healthy.healthFindings.map((f) => f.check);
      for (
        const check of [
          "catalog_completeness",
          "mixed_kind_names",
          "rename_markers",
          ...(format === 3
            ? ["v3_directories"]
            : ["unreadable_versions", "orphaned_logs"]),
        ]
      ) assert(names.includes(check), `${check} in ${names}`);

      await write(() => data.rename(TYPE, definition.id, "old", "now"));
      await write(() =>
        renameSecondTime(data, TYPE, definition.id, "old", "copy")
      );
      const damaged = await doctor(repo);
      assert(failed(damaged).includes("rename_markers"));
      const [finding] = damaged.renameDamageFinding!.findings;
      assertEquals(
        [finding.oldName, finding.currentName, finding.copyName],
        ["old", "now", "copy"],
      );
    });
  });
}

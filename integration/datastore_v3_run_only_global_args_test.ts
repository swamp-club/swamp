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

/**
 * Affinity pinning baseline (swamp-club#4271), through the fleet harness:
 * the worker that runs an affinity group's first step keeps the group, a
 * pinned worker that drains or drops fails the group's next step, and
 * releasing the key frees it. Fleet fan-out binds each lane's affinity key
 * at plan time; these rows must not change for workflows that do not fan
 * out. Placement for each status is pinned in
 * src/domain/remote/scheduler_test.ts ("placement table").
 */

import "../src/domain/models/models.ts";
import { assertEquals } from "@std/assert";
import { z } from "zod";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import {
  closeV3Datastores,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { runCli, UNSET_ENV } from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

async function cli(repoDir: string, args: string[]): Promise<string> {
  try {
    return (await withMockedEnv(
      UNSET_ENV,
      () => runCli({ args: [...args, "--repo-dir", repoDir, "--json"] }),
    )).join("\n");
  } finally {
    await closeV3Datastores();
  }
}

Deno.test({
  name:
    "v3 managed config: an argument given for one run commits no definition, and another checkout still reads the authored one",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const type = ModelType.create(
      `@test-args/run-only-${crypto.randomUUID().slice(0, 8)}`,
    );
    const ranWith: Record<string, unknown>[] = [];
    modelRegistry.register({
      type,
      version: "2026.12.30.1",
      globalArguments: z.object({ v: z.string(), w: z.string() }),
      methods: {
        go: {
          description: "records its global arguments",
          arguments: z.object({}),
          execute: (_args, context) => {
            ranWith.push({ ...context.globalArgs });
            return Promise.resolve({ dataHandles: [] });
          },
        },
      },
    });
    try {
      await withV3RowRepos({ managedConfig: true }, async (repos) => {
        const { repoA, repoB, a } = repos;
        const run = (repoDir: string, name: string, inputs: string[]) =>
          cli(repoDir, [
            "model",
            "method",
            "run",
            type.normalized,
            "go",
            name,
            ...inputs.flatMap((input) => ["--input", input]),
          ]);
        const globals = async (repoDir: string, name: string) =>
          JSON.parse(await cli(repoDir, ["model", "get", name]))
            .globalArguments;
        const committedDefinitions = async (name: string, id: string) => {
          const config = a.datastoreConfig;
          if (isCustomDatastoreConfig(config)) throw new Error("filesystem");
          const v3 = v3DatastoreFor(repoA, config);
          await v3.catchUp();
          const keys = await Promise.all(
            [
              partitionOf({ kind: "definition", id }),
              partitionOf({ kind: "model", type, id }),
              partitionOf({ kind: "config", definitionKind: "model", name }),
            ].map((partition) =>
              v3.readModel.liveKeysUnder(v3.namespace, partition, "")
            ),
          );
          return keys.flat().filter((key) =>
            /^(config\/models|auto-definitions)\//.test(key)
          );
        };

        await cli(repoA, [
          "model",
          "create",
          type.normalized,
          "job",
          "--global-arg",
          "v=authored",
          "--global-arg",
          "w=kept",
        ]);
        const { id } = JSON.parse(await cli(repoA, ["model", "get", "job"]));
        const authored = [`config/models/${type.normalized}/job.yaml`];
        assertEquals(await committedDefinitions("job", id), authored);

        await run(repoA, "job", ["v=given"]);
        await run(repoB, "job", []);
        assertEquals(ranWith, [
          { v: "given", w: "kept" },
          { v: "authored", w: "kept" },
        ]);
        assertEquals(await committedDefinitions("job", id), authored);
        for (const repoDir of [repoA, repoB]) {
          assertEquals(await globals(repoDir, "job"), {
            v: "authored",
            w: "kept",
          });
        }

        await run(repoA, "made", ["v=one", "w=x"]);
        await run(repoA, "made", ["v=two", "w=x"]);
        assertEquals(await globals(repoB, "made"), { v: "two", w: "x" });
        const made = JSON.parse(await cli(repoA, ["model", "get", "made"]));
        assertEquals(await committedDefinitions("made", made.id), [
          `auto-definitions/${type.normalized}/made.yaml`,
        ]);
      });
    } finally {
      modelRegistry.invalidateType(type);
    }
  },
});

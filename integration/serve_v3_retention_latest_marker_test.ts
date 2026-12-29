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
import { assert, assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import { Data } from "../src/domain/data/data.ts";
import { putOp } from "../src/domain/datastore_v3/op.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import { createIntent, modelRef } from "../src/domain/datastore_v3/intent.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import {
  base64,
  modelCommit,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import {
  closeV3Datastores,
  holdV3Writer,
  v3DatastoreConfigOf,
  v3DatastoreFor,
  V3MaintenanceTimer,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import type { V3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { currentUnitOfWork } from "../src/infrastructure/persistence/unit_of_work_scope.ts";
import { checkpointFrom } from "../src/infrastructure/datastore_v3/commit_log_unit_of_work.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { serveRetentionBatch } from "../src/serve/retention_batch.ts";
import type { RowRepos } from "./usecase_sync_fixtures.ts";
import { withV3RowRepos } from "./usecase_v3_fixtures.ts";

await initializeLogging({});

const MODEL = crypto.randomUUID();

function inRoot<T>(repos: RowRepos, fn: () => Promise<T>): Promise<T> {
  return runInRootUnitOfWork(repos.a.repoContext, { flush: undefined }, fn);
}

async function save(
  repos: RowRepos,
  name: string,
  times: number,
): Promise<void> {
  const id = crypto.randomUUID();
  for (let i = 0; i < times; i++) {
    await inRoot(repos, () =>
      repos.a.repoContext.unifiedDataRepo.save(
        repos.modelType,
        MODEL,
        Data.create({
          name,
          id,
          contentType: "application/json",
          lifetime: "infinite",
          garbageCollection: 10,
          tags: { type: "resource" },
          ownerDefinition: { ownerType: "manual", ownerRef: "test" },
        }),
        new TextEncoder().encode(JSON.stringify({ i })),
      ));
  }
}

const keyOf = (repos: RowRepos, name: string) =>
  `data/${repos.modelType.normalized}/${MODEL}/${name}/latest`;

const markerPath = (repos: RowRepos, name: string) =>
  join(swampPath(repos.a.repoDir), ...keyOf(repos, name).split("/"));

async function handleOf(repos: RowRepos): Promise<V3Datastore> {
  const location = await v3DatastoreConfigOf(
    repos.a.repoDir,
    repos.a.datastoreConfig,
  );
  return v3DatastoreFor(repos.a.repoDir, location);
}

/** a version newer than any commit, as a run saves before its unit commits */
const UNCOMMITTED = "99";

Deno.test("serve retention: the catch-up after a batch leaves a data name's latest marker alone, whenever the name was created (swamp-club#6365)", async () => {
  await withV3RowRepos({}, async (repos) => {
    const v3 = await handleOf(repos);
    await save(repos, "old", 2);
    await v3.catchUp();
    await save(repos, "old", 20);
    await save(repos, "new", 20);
    for (const name of ["old", "new"]) {
      await Deno.writeTextFile(markerPath(repos, name), UNCOMMITTED);
    }
    assert(v3.readModel.cursor() < v3.commitStore.highWaterMark().cursor);

    await serveRetentionBatch({
      gated: (fn) => fn(),
      unit: (fn) => inRoot(repos, fn),
      v3: () => v3,
    })(() => Promise.resolve());

    assertEquals(
      v3.readModel.cursor(),
      v3.commitStore.highWaterMark().cursor,
    );
    for (const name of ["old", "new"]) {
      assertEquals(
        await Deno.readTextFile(markerPath(repos, name)),
        UNCOMMITTED,
        name,
      );
    }
  });
});

Deno.test("serve retention: a member's forwarded commit still reaches serve's files (swamp-club#6365)", async () => {
  await withV3RowRepos({}, async (repos) => {
    await closeV3Datastores();
    await holdV3Writer(
      await v3DatastoreConfigOf(repos.a.repoDir, repos.a.datastoreConfig),
      repos.a.repoDir,
      { retakeLost: true },
    );
    const v3 = await handleOf(repos);
    await v3.catchUp();
    await Deno.mkdir(dirname(markerPath(repos, "shared")), { recursive: true });
    await Deno.writeTextFile(markerPath(repos, "shared"), "1");
    const partition = partitionOf({
      kind: "model",
      type: repos.modelType,
      id: MODEL,
    });
    await v3.appendForwarded({
      partition,
      txnId: crypto.randomUUID(),
      expectedSeq: 0,
      principal: "user:member",
      ops: [
        await putOp({
          intent: createIntent({
            kind: "data.save",
            model: modelRef(repos.modelType, MODEL),
            name: "shared",
            version: 2,
          }),
          key: RecordKey.create(keyOf(repos, "shared")),
          inline: base64("2"),
        }),
      ],
    });
    await v3.catchUp();
    assertEquals(await Deno.readTextFile(markerPath(repos, "shared")), "2");
  });
});

Deno.test("serve retention: a catch-up puts back the commit of a unit that then dropped a later save over it (swamp-club#6365)", async () => {
  await withV3RowRepos({}, async (repos) => {
    const v3 = await handleOf(repos);
    await v3.catchUp();
    await assertRejects(
      () =>
        runInRootUnitOfWork(repos.a.repoContext, {
          flush: undefined,
          pushWhen: "completed",
        }, async () => {
          await save(repos, "new", 1);
          await checkpointFrom(currentUnitOfWork()!);
          await Deno.writeTextFile(markerPath(repos, "new"), UNCOMMITTED);
          await save(repos, "other", 1);
          throw new Error("the run failed");
        }),
      Error,
      "the run failed",
    );
    assert(v3.droppedWork() !== undefined);
    await v3.catchUp();
    assertEquals(await Deno.readTextFile(markerPath(repos, "new")), "1");
  });
});

for (const serving of [true, false]) {
  Deno.test(`v3 compaction: ${serving ? "a serve's read model is caught up before a fold passes it, so no base is loaded over its files" : "a command's compaction does no catch-up"} (swamp-club#6365)`, async () => {
    await withV3RowRepos({}, async (repos) => {
      const v3 = await handleOf(repos);
      await v3.catchUp();
      const booted = v3.readModel.cursor();
      await save(repos, "new", 5);
      const fence = v3.commitStore.writerFence();
      await Promise.all(
        Array.from({ length: 3_100 }, (_, i) =>
          v3.commitStore.append(
            modelCommit(i + 1, [versionOp("filler", i + 1)], {
              txnId: crypto.randomUUID(),
              at: "2020-01-01T00:00:00.000Z",
              ...(fence === undefined ? {} : { fence }),
            }),
          )),
      );
      await Deno.writeTextFile(markerPath(repos, "new"), UNCOMMITTED);
      const timer = new V3MaintenanceTimer(v3, 60 * 60 * 1000);
      if (serving) timer.start();

      const report = await v3.compactIfDue(AbortSignal.timeout(60_000));

      await timer.stop();
      assert(report !== undefined && report.point > booted);
      if (!serving) {
        assertEquals(v3.readModel.cursor(), booted);
        return;
      }
      assert(v3.readModel.cursor() >= report.point);
      assertEquals(
        await Deno.readTextFile(markerPath(repos, "new")),
        UNCOMMITTED,
      );
    });
  });
}

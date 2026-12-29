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
import { createInMemoryRemote } from "@swamp-club/swamp-testing";
import type { DataRecord } from "../src/domain/data/data_record.ts";
import {
  WORKER_MODEL_TYPE,
  WORKER_STATE_DATA_NAME,
  workerDefinitionName,
  type WorkerEnrollment,
  WorkerStateSchema,
} from "../src/domain/models/worker/worker_model.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  repoUnitOfWorkFactory,
  runInRootUnitOfWork,
} from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  configureTestDatastore,
  registerTestDatastoreType,
} from "../src/infrastructure/testing/test_datastore_type.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { requireInitializedRepoUnlocked } from "../src/cli/repo_context.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import { createWorkerModelRunDeps } from "../src/libswamp/worker/run_deps.ts";

await initializeLogging({});

const WORKER = "pool-worker";

type Clone = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>> & {
  dir: string;
};

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-pulled-delete-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

async function openClone(dir: string, typeName: string): Promise<Clone> {
  await Deno.mkdir(dir, { recursive: true });
  const homeDir = join(dir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(dir), { tools: [] });
  await configureTestDatastore(dir, typeName);
  const ctx = await requireInitializedRepoUnlocked({
    repoDir: dir,
    outputMode: "json",
  });
  return { ...ctx, dir };
}

async function write(
  clone: Clone,
  methodName: "enroll" | "set_status",
  inputs: Record<string, unknown>,
): Promise<void> {
  const deps = await createWorkerModelRunDeps(clone.dir, clone.repoContext, {
    definitionType: WORKER_MODEL_TYPE,
  });
  const libCtx = createLibSwampContext({
    openUnitOfWork: repoUnitOfWorkFactory(clone.repoContext),
  });
  for await (
    const event of modelMethodRun(libCtx, deps, {
      modelIdOrName: workerDefinitionName(WORKER),
      methodName,
      inputs,
      lastEvaluated: false,
      typeArg: WORKER_MODEL_TYPE.normalized,
      definitionName: workerDefinitionName(WORKER),
      skipAllReports: true,
    })
  ) {
    if (event.kind === "error") throw new Error(JSON.stringify(event.error));
  }
}

function enrollment(instanceUuid: string): WorkerEnrollment {
  return {
    instanceUuid,
    tokenName: WORKER,
    workerName: WORKER,
    labels: {},
    platform: "linux",
    arch: "x86_64",
    swampVersion: "1.0.0",
    protocolVersion: 6,
    capacity: 1,
  };
}

async function pull(clone: Clone): Promise<void> {
  await clone.syncService!.pullChanged({
    subdirs: ["data", "auto-definitions"],
  });
}

async function readRecord(clone: Clone): Promise<string[]> {
  const records = await clone.repoContext.dataQueryService.query(
    `modelType == "${WORKER_MODEL_TYPE.normalized}" && name == "${WORKER_STATE_DATA_NAME}"`,
    { loadAttributes: true },
  ) as DataRecord[];
  return records.map((r) => {
    const parsed = WorkerStateSchema.safeParse(r.attributes);
    return `v${r.version} ${
      parsed.success ? parsed.data.instanceUuid : "unreadable"
    }`;
  });
}

// as a behavior rewriting data that data delete removed
async function deleteAndRewrite(
  owner: Clone,
  peer: Clone,
  afterPull: (clone: Clone) => Promise<void>,
): Promise<{ beforeRewrite: string[]; afterRewrite: string[]; again: string }> {
  const first = crypto.randomUUID();
  const again = crypto.randomUUID();
  await write(owner, "enroll", { ...enrollment(first) });
  for (const status of ["busy", "idle"] as const) {
    await write(owner, "set_status", { status });
  }
  await owner.syncService!.pushChanged();
  await pull(peer);
  await afterPull(peer);
  assertEquals(await readRecord(peer), [`v3 ${first}`]);

  const def = await owner.repoContext.definitionRepo.findByName(
    WORKER_MODEL_TYPE,
    workerDefinitionName(WORKER),
  );
  assert(def !== null);
  await runInRootUnitOfWork(
    owner.repoContext,
    { flush: undefined },
    () =>
      owner.repoContext.unifiedDataRepo.delete(
        WORKER_MODEL_TYPE,
        def.id,
        WORKER_STATE_DATA_NAME,
      ),
  );
  await owner.syncService!.pushChanged();
  await pull(peer);
  await afterPull(peer);
  const beforeRewrite = await readRecord(peer);

  await write(owner, "enroll", { ...enrollment(again) });
  await owner.syncService!.pushChanged();
  await pull(peer);
  await afterPull(peer);
  return { beforeRewrite, afterRewrite: await readRecord(peer), again };
}

for (
  const [path, afterPull] of [
    [
      "a rebuild after the pull",
      (clone: Clone) => {
        clone.repoContext.catalogStore.invalidate();
        return Promise.resolve();
      },
    ],
    [
      "a type refresh after the pull",
      (clone: Clone) =>
        clone.repoContext.dataQueryService.refreshTypes([WORKER_MODEL_TYPE]),
    ],
  ] as const
) {
  Deno.test(`catalog after a pulled delete (${path}): the deleted record is gone and one written again under the same id reads as the new version`, async () => {
    const remote = createInMemoryRemote();
    const { typeName, dispose } = registerTestDatastoreType(remote);
    try {
      await withTempDir(async (dir) => {
        const owner = await openClone(join(dir, "owner"), typeName);
        const peer = await openClone(join(dir, "peer"), typeName);
        try {
          // the peer's catalog is populated before the first pull, as serve's is
          await readRecord(peer);
          const { beforeRewrite, afterRewrite, again } = await deleteAndRewrite(
            owner,
            peer,
            afterPull,
          );
          assertEquals(beforeRewrite, []);
          assertEquals(afterRewrite, [`v1 ${again}`]);
        } finally {
          owner.repoContext.catalogStore.close();
          peer.repoContext.catalogStore.close();
        }
      });
    } finally {
      dispose();
    }
  });
}

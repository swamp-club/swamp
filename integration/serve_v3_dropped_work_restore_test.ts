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
import {
  requireInitializedRepoUnlocked,
  tryAcquireModelLock,
} from "../src/cli/repo_context.ts";
import { SqliteReadModel } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { workflowStepLockHook } from "../src/cli/commands/workflow_run.ts";
import type { StepLockHook } from "../src/domain/workflows/execution_service.ts";
import { Data } from "../src/domain/data/data.ts";
import type { ModelType } from "../src/domain/models/model_type.ts";
import type { RepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { runInRootUnitOfWork } from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import { createStepLockHook } from "../src/serve/deps.ts";
import {
  endCommand,
  MEMBER,
  serveEnv,
  withClientEnv,
  withScratch,
} from "./serve_upstream_fixtures.ts";
import { assertCheckoutsAgree, withV3RowRepos } from "./usecase_v3_fixtures.ts";
import { AppendFault, refuseData } from "./v3_dropped_work_fixtures.ts";

async function saveNext(
  repoContext: RepositoryContext,
  type: ModelType,
  id: string,
): Promise<number> {
  const count = (await latest(repoContext, type, id) ?? 0) + 1;
  await repoContext.unifiedDataRepo.save(
    type,
    id,
    Data.create({
      name: "d",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 10,
      tags: { type: "resource" },
      ownerDefinition: { ownerType: "manual", ownerRef: "test" },
    }),
    new TextEncoder().encode(JSON.stringify({ count })),
  );
  return count;
}

async function run(
  repoContext: RepositoryContext,
  hook: StepLockHook,
  type: ModelType,
  id: string,
): Promise<number> {
  let count = 0;
  await runInRootUnitOfWork(
    repoContext,
    { flush: undefined, pushWhen: "completed" },
    async () => {
      const lock = await hook(type.normalized, id);
      try {
        count = await saveNext(repoContext, type, id);
      } finally {
        await lock.flush();
      }
    },
  );
  return count;
}

async function latest(
  repoContext: RepositoryContext,
  type: ModelType,
  id: string,
): Promise<number | null> {
  const content = await repoContext.unifiedDataRepo.getContent(type, id, "d");
  return content === null
    ? null
    : JSON.parse(new TextDecoder().decode(content)).count;
}

async function assertNextBuildsOnTheCommit(
  repoContext: RepositoryContext,
  hook: StepLockHook,
  type: ModelType,
  id: string,
  fault: AppendFault,
): Promise<void> {
  assertEquals(await run(repoContext, hook, type, id), 1);
  refuseData(fault);
  await assertRejects(() => run(repoContext, hook, type, id));
  assert(fault.failed > 0, "the commit was refused");
  fault.refuses = () => false;
  assertEquals(await latest(repoContext, type, id), 1);
  assertEquals(await run(repoContext, hook, type, id), 2);
}

for (const serveAddress of [undefined, "https://serve.test"]) {
  Deno.test({
    name:
      `v3 dropped work: a serve that keeps running builds on the last commit after a refused one (${
        serveAddress === undefined ? "unclaimed" : "claimed"
      })`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      using fault = new AppendFault();
      await withV3RowRepos(
        serveAddress === undefined ? {} : { serveAddress },
        async (repos, datastorePath) => {
          const { repoContext, datastoreConfig } = repos.a;
          const hook = createStepLockHook(
            repos.repoA,
            repoContext,
            datastoreConfig,
            undefined,
            undefined,
          );
          await assertNextBuildsOnTheCommit(
            repoContext,
            hook,
            repos.modelType,
            crypto.randomUUID(),
            fault,
          );
          if (serveAddress === undefined) {
            await assertCheckoutsAgree(repos, datastorePath, "serve");
          }
        },
      );
    },
  });
}

Deno.test({
  name:
    "v3 dropped work: serve's single attempt at a behavior's lock puts back what an earlier release could not, and reads another run's open work as busy",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    using fault = new AppendFault();
    await withV3RowRepos({}, async (repos) => {
      const { repoContext, datastoreConfig } = repos.a;
      const type = repos.modelType;
      const id = crypto.randomUUID();
      const hook = createStepLockHook(
        repos.repoA,
        repoContext,
        datastoreConfig,
        undefined,
        undefined,
      );
      assertEquals(await run(repoContext, hook, type, id), 1);
      const attempt = () =>
        tryAcquireModelLock(
          datastoreConfig,
          { modelType: type.normalized, modelId: id },
          repos.repoA,
        );
      const restore = SqliteReadModel.prototype.restoreDropped;
      try {
        SqliteReadModel.prototype.restoreDropped = () =>
          Promise.reject(new Error("the disk failed"));
        refuseData(fault);
        await assertRejects(() => run(repoContext, hook, type, id));
        fault.refuses = () => false;
        assertEquals(await latest(repoContext, type, id), 2);
        await assertRejects(attempt, Error, "the disk failed");
        SqliteReadModel.prototype.restoreDropped = () => Promise.resolve(false);
        assertEquals(await attempt(), undefined);
      } finally {
        SqliteReadModel.prototype.restoreDropped = restore;
      }
      const release = await attempt();
      assert(release !== undefined, "the lock is free");
      assertEquals(await latest(repoContext, type, id), 1);
      refuseData(fault);
      await assertRejects(() =>
        runInRootUnitOfWork(
          repoContext,
          { flush: undefined },
          () => saveNext(repoContext, type, id),
        )
      );
      fault.refuses = () => false;
      assertEquals(await latest(repoContext, type, id), 2);
      await release();
      assertEquals(await latest(repoContext, type, id), 1);
    });
  },
});

Deno.test({
  name:
    "v3 dropped work: a member builds on the last commit after serve refused one",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    using fault = new AppendFault();
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: MEMBER });
      const member = await scratch.client("member");
      await withClientEnv(
        scratch,
        serveEnv(serve, "alice-token"),
        ["workflow", "run"],
        async () => {
          try {
            const { repoContext, datastoreConfig } =
              await requireInitializedRepoUnlocked({
                repoDir: member.repoDir,
                outputMode: "json",
              });
            const hook = workflowStepLockHook(
              member.repoDir,
              repoContext,
              datastoreConfig,
              undefined,
            );
            await assertNextBuildsOnTheCommit(
              repoContext,
              hook,
              serve.modelType,
              crypto.randomUUID(),
              fault,
            );
          } finally {
            await endCommand();
          }
        },
      );
    });
  },
});

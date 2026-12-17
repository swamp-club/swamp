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

import { assertEquals } from "@std/assert";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { MethodContext } from "../src/domain/models/model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { LIFECYCLE_LIMITED_TAG } from "../src/domain/models/lifecycle.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import {
  createRepositoryContext,
  type RepositoryContext,
} from "../src/infrastructure/persistence/repository_factory.ts";
import { createModelMethodRunDeps } from "../src/serve/deps.ts";
import { createLibSwampContext } from "../src/libswamp/context.ts";
import { modelMethodRun } from "../src/libswamp/models/run.ts";
import {
  createModelLifecycleSetDeps,
  modelLifecycleSet,
} from "../src/libswamp/models/lifecycle_set.ts";
import { collect } from "../src/libswamp/testing.ts";
import { initializeTestRepo } from "./test_helpers.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

async function withRepo<T>(
  dir: string,
  fn: (repo: RepositoryContext) => Promise<T>,
): Promise<T> {
  const repo = createRepositoryContext({ repoDir: dir });
  try {
    return await fn(repo);
  } finally {
    repo.catalogStore.close();
  }
}

Deno.test("lifecycle limits: the fourth retry lands in needs_attention, tagged, and lifecycle set starts the count again", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lifecycle-limit-" });
  const type = ModelType.create(
    `@test/deploy-${crypto.randomUUID().slice(0, 8)}`,
  );
  const retryTags: Array<Record<string, string> | undefined> = [];
  const noop = () => Promise.resolve({});
  withMockedEnv({}, () => {
    modelRegistry.register({
      type,
      version: "2026.12.17.1",
      methods: {
        fail: { description: "Fail", arguments: z.object({}), execute: noop },
        retry: {
          description: "Retry",
          arguments: z.object({}),
          execute: (_args: unknown, context: MethodContext) => {
            retryTags.push(context.runtimeTags);
            return Promise.resolve({});
          },
        },
      },
      lifecycle: {
        states: ["deploying", "failed", "deployed", "needs_attention"],
        initial: "deploying",
        final: ["deployed", "needs_attention"],
        transitions: {
          fail: { from: ["deploying"], to: "failed" },
          retry: {
            from: ["failed"],
            to: "deploying",
            limit: { times: 3, then: "needs_attention" },
          },
        },
      },
    });
  });
  try {
    await initializeTestRepo(dir);
    await withRepo(dir, (repo) =>
      repo.definitionRepo.save(
        type,
        Definition.create({ name: "deploy", type: type.normalized }),
      ));
    const run = (method: string) =>
      withRepo(dir, async (repo) => {
        const deps = await createModelMethodRunDeps(dir, repo, {});
        const events = await collect(
          modelMethodRun(createLibSwampContext(), deps, {
            modelIdOrName: "deploy",
            methodName: method,
            inputs: {},
            lastEvaluated: false,
          }),
        );
        assertEquals(events.filter((e) => e.kind === "error"), []);
      });
    const latest = () =>
      withRepo(dir, async (repo) => {
        const found = await repo.definitionRepo.findByNameGlobal("deploy");
        const id = found!.definition.id;
        const versions = await repo.unifiedDataRepo.listVersions(
          type,
          id,
          "_lifecycle",
        );
        const bytes = await repo.unifiedDataRepo.getContent(
          type,
          id,
          "_lifecycle",
          Math.max(...versions),
        );
        return { id, record: JSON.parse(new TextDecoder().decode(bytes!)) };
      });

    for (let i = 1; i <= 3; i++) {
      await run("fail");
      await run("retry");
      const { record } = await latest();
      assertEquals([record.state, record.counts], ["deploying", { retry: i }]);
    }
    await run("fail");
    await run("retry");
    const { id, record } = await latest();
    assertEquals(
      [record.state, record.previousState, record.limited, record.counts],
      ["needs_attention", "failed", true, { retry: 3 }],
    );
    assertEquals(
      retryTags.map((tags) => tags?.[LIFECYCLE_LIMITED_TAG]),
      [undefined, undefined, undefined, "true"],
    );

    await withRepo(dir, (repo) =>
      collect(modelLifecycleSet(
        createLibSwampContext(),
        createModelLifecycleSetDeps(repo.definitionRepo, repo.unifiedDataRepo),
        { modelType: type, modelId: id, state: "failed" },
      )));
    assertEquals((await latest()).record.counts, undefined);
    await run("retry");
    const after = (await latest()).record;
    assertEquals([after.state, after.counts], ["deploying", { retry: 1 }]);
  } finally {
    modelRegistry.invalidateType(type);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

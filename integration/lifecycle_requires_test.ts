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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { z } from "zod";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { MethodContext } from "../src/domain/models/model.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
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
  createModelLifecycleCheckDeps,
  modelLifecycleCheck,
  type ModelLifecycleCheckData,
} from "../src/libswamp/models/lifecycle_check.ts";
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

Deno.test("lifecycle conditions: the gate refuses a false condition before the body, runs a true one, and checks nothing it need not", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lifecycle-requires-" });
  const type = ModelType.create(
    `@test/review-${crypto.randomUUID().slice(0, 8)}`,
  );
  const bodies: string[] = [];
  const ran = (name: string) => () => {
    bodies.push(name);
    return Promise.resolve({ dataHandles: [] });
  };
  const anyArgs = z.object({}).passthrough();
  try {
    withMockedEnv({}, () => {
      modelRegistry.register({
        type,
        version: "2026.12.17.1",
        resources: {
          review: {
            description: "the review's findings",
            schema: z.object({ blocking: z.number() }),
            lifetime: "infinite",
            garbageCollection: 10,
          },
        },
        methods: {
          submit: {
            description: "Submit",
            arguments: anyArgs,
            execute: ran("submit"),
          },
          record: {
            description: "Record the review",
            arguments: z.object({ blocking: z.number() }),
            execute: async (args: unknown, context: MethodContext) => {
              bodies.push("record");
              const handle = await context.writeResource!("review", "review", {
                blocking: (args as { blocking: number }).blocking,
              });
              return { dataHandles: [handle] };
            },
          },
          approve: {
            description: "Approve",
            arguments: anyArgs,
            execute: ran("approve"),
          },
          note: {
            description: "Add a note",
            arguments: z.object({ ok: z.boolean() }),
            execute: ran("note"),
          },
          bounce: {
            description: "Send back",
            arguments: anyArgs,
            execute: ran("bounce"),
          },
          show: {
            description: "Show",
            kind: "read",
            arguments: anyArgs,
            execute: ran("show"),
          },
        },
        lifecycle: {
          states: ["draft", "in_review", "approved", "attention"],
          initial: "draft",
          final: ["approved", "attention"],
          transitions: {
            submit: { from: ["draft"], to: "in_review" },
            record: { from: "*" },
            approve: {
              from: ["in_review"],
              to: "approved",
              requires: {
                when: "${{ self.data.review.attributes.blocking == 0 }}",
                message: "The review still has blocking findings.",
              },
            },
            note: { from: ["in_review"], requires: { when: "${{ args.ok }}" } },
            bounce: {
              from: ["in_review"],
              to: "draft",
              limit: { times: 1, then: "attention" },
              requires: { when: "${{ !has(lifecycle.counts.bounce) }}" },
            },
          },
        },
      });
    });
    await initializeTestRepo(dir);
    await withRepo(dir, async (repo) => {
      for (const name of ["change", "change-2"]) {
        await repo.definitionRepo.save(
          type,
          Definition.create({ name, type: type.normalized }),
        );
      }
    });

    let reviewReads = 0;
    const run = (
      method: string,
      args: Record<string, unknown> = {},
      behavior = "change",
    ) =>
      withRepo(dir, async (repo) => {
        const found = await repo.definitionRepo.findByNameGlobal(behavior);
        const definition = found!.definition;
        for (const [key, value] of Object.entries(args)) {
          definition.setMethodArgument(method, key, value);
        }
        await repo.definitionRepo.save(type, definition);
        const findByName = repo.unifiedDataRepo.findByName.bind(
          repo.unifiedDataRepo,
        );
        repo.unifiedDataRepo.findByName = (t, id, name, version) => {
          if (name === "review") reviewReads++;
          return findByName(t, id, name, version);
        };
        const deps = await createModelMethodRunDeps(dir, repo, {});
        const events = await collect(
          modelMethodRun(createLibSwampContext(), deps, {
            modelIdOrName: behavior,
            methodName: method,
            inputs: {},
            lastEvaluated: false,
          }),
        );
        const error = events.find((e) => e.kind === "error");
        return error?.kind === "error" ? error.error : undefined;
      });

    const check = (method: string) =>
      withRepo(dir, async (repo) => {
        const found = await repo.definitionRepo.findByNameGlobal("change");
        const events = await collect(modelLifecycleCheck(
          createLibSwampContext(),
          createModelLifecycleCheckDeps(
            repo.definitionRepo,
            repo.unifiedDataRepo,
          ),
          { modelType: type, modelId: found!.definition.id, method },
        ));
        const done = events.find((e) => e.kind === "completed");
        return done?.kind === "completed"
          ? done.data
          : undefined as unknown as ModelLifecycleCheckData;
      });

    // wrong_state wins before the condition, which would fail with no review
    assertEquals((await check("approve")).code, "wrong_state");
    assertEquals((await run("approve"))?.code, "wrong_state");
    assertEquals(await run("submit"), undefined);
    assertEquals(reviewReads, 0);

    assertEquals(await run("record", { blocking: 2 }), undefined);
    const checked = await check("approve");
    assertEquals(
      [checked.allowed, checked.code, checked.condition?.result],
      [false, "requires_not_met", "not_met"],
    );
    assertEquals((await check("show")).allowed, true);
    const refused = await run("approve");
    assertEquals(refused?.code, "requires_not_met");
    assertStringIncludes(refused!.message, "blocking findings");
    assert(!bodies.includes("approve"));
    assert(reviewReads > 0);

    // a state-keeping transition is checked, with the run's arguments
    assertEquals((await run("note", { ok: false }))?.code, "requires_not_met");
    assertEquals(await run("note", { ok: true }), undefined);
    // a read method is never checked
    assertEquals(await run("show"), undefined);

    assertEquals(await run("record", { blocking: 0 }), undefined);
    const passing = await check("approve");
    assertEquals(
      [passing.allowed, passing.to, passing.condition?.result],
      [true, "approved", "met"],
    );
    assertEquals(await run("approve"), undefined);

    // the first bounce meets its condition; the second, redirected by its
    // limit, skips the now-false condition and reaches then
    assertEquals(await run("submit", {}, "change-2"), undefined);
    assertEquals(await run("bounce", {}, "change-2"), undefined);
    assertEquals(await run("submit", {}, "change-2"), undefined);
    assertEquals(await run("bounce", {}, "change-2"), undefined);

    assertEquals(
      bodies.filter((b) => b !== "record"),
      [
        "submit",
        "note",
        "show",
        "approve",
        "submit",
        "bounce",
        "submit",
        "bounce",
      ],
    );
  } finally {
    modelRegistry.invalidateType(type);
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

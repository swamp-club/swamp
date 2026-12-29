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

import { assert, assertEquals, assertRejects } from "@std/assert";
import type { MarkDirtyHook } from "../../domain/datastore/datastore_sync_service.ts";
import type { UnitOfWork } from "../../domain/datastore/unit_of_work.ts";
import {
  bindCommitLogEngine,
  type CommitLogEngine,
  type CommitLogRootRunOptions,
  type OpenUnitAppend,
  repoUnitOfWorkFactory,
  runInRootUnitOfWork,
} from "./repo_unit_of_work.ts";
import {
  AutoDefinitionChanges,
  recordKeyOf,
} from "../../domain/datastore_v3/repository_changes.ts";
import {
  AppendUnrecordedError,
  type TypedChange,
} from "../../domain/datastore_v3/commit_log_unit_of_work.ts";
import { DefinitionNameTakenError } from "../../domain/definitions/definition_name_taken.ts";
import {
  commitCreated,
  commitNowOrStage,
  currentUnitOfWork,
  runInUnitOfWork,
} from "./unit_of_work_scope.ts";
import { typedRecordingUnitOfWork } from "./test_helpers/staged_change_helpers.ts";
import { createRepositoryContext } from "./repository_factory.ts";
import { typedStagers, unitOfWorkBinding } from "./unit_of_work_binding.ts";
import { createLegacyUnitOfWork } from "./legacy_unit_of_work.ts";

function fakeEngine() {
  const calls: string[] = [];
  let open = 0;
  const engine: CommitLogEngine & { calls: string[] } = {
    calls,
    openUnit(): UnitOfWork {
      calls.push("openUnit");
      return createLegacyUnitOfWork(undefined, { flush: undefined });
    },
    hasOpenUnit: () => open > 0,
    checkpointOpenUnit: () => Promise.resolve("no-unit"),
    committedBeforeThrowing: () => false,
    async runRoot<T>(
      options: CommitLogRootRunOptions<T>,
      fn: (
        root: Parameters<CommitLogEngine["runRoot"]>[1] extends
          (root: infer R) => unknown ? R : never,
      ) => Promise<T>,
    ): Promise<T> {
      calls.push(`runRoot${options.reconcileRuns ? "+reconcile" : ""}`);
      open++;
      try {
        return await fn({
          stage: () => Promise.resolve(),
          staged: () => [],
          checkpoint: () => {
            calls.push("checkpoint");
            return Promise.resolve();
          },
        });
      } finally {
        open--;
        calls.push("ended");
      }
    },
  };
  return engine;
}

Deno.test("runInRootUnitOfWork: a v3 context's root goes through its engine, and the flush runs after it ends", async () => {
  const engine = fakeEngine();
  const outcomes: boolean[] = [];
  const value = await runInRootUnitOfWork({ commitLog: engine }, {
    flush: (outcome) => {
      engine.calls.push("flush");
      outcomes.push(outcome.completed);
      return Promise.resolve();
    },
    checkpoint: () => Promise.resolve(3),
    commitLog: { reconcileRuns: true },
  }, async (root) => {
    assertEquals(await root.checkpoint(), 3);
    return "done";
  });
  assertEquals(value, "done");
  assertEquals(engine.calls, [
    "runRoot+reconcile",
    "checkpoint",
    "ended",
    "flush",
  ]);
  assertEquals(outcomes, [true]);
});

Deno.test("runInRootUnitOfWork: a v3 root that throws still flushes, unless it pushes only on success", async () => {
  for (const pushWhen of ["always", "completed"] as const) {
    const engine = fakeEngine();
    const flushed: boolean[] = [];
    await assertRejects(
      () =>
        runInRootUnitOfWork({ commitLog: engine }, {
          flush: (outcome) => {
            flushed.push(outcome.completed);
            return Promise.resolve();
          },
          pushWhen,
        }, () => Promise.reject(new Error("failed"))),
      Error,
      "failed",
    );
    assertEquals(flushed, pushWhen === "always" ? [false] : []);
  }
});

Deno.test("runInRootUnitOfWork: a v3 root nested in another with its own push is refused", async () => {
  const engine = fakeEngine();
  await runInRootUnitOfWork(
    { commitLog: engine },
    { flush: undefined },
    async () => {
      await assertRejects(
        () =>
          runInRootUnitOfWork({ commitLog: engine }, {
            flush: () => Promise.resolve(),
          }, () => Promise.resolve()),
        Error,
        "opened inside another",
      );
    },
  );
});

Deno.test("runInRootUnitOfWork: a bare hook bound to an engine opens the engine's root", async () => {
  const engine = fakeEngine();
  const hook: MarkDirtyHook = () => Promise.resolve();
  bindCommitLogEngine(hook, engine);
  await runInRootUnitOfWork(
    { markDirty: hook },
    { flush: undefined },
    () => Promise.resolve(),
  );
  assertEquals(engine.calls, ["runRoot+reconcile", "ended"]);
  repoUnitOfWorkFactory({ markDirty: hook })();
  assertEquals(engine.calls.at(-1), "openUnit");
});

Deno.test("createRepositoryContext: a v3 context gets a hook of its own, marked and bound to its engine", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-v3-context-" });
  try {
    const engine = fakeEngine();
    let runRepoOf: (() => unknown) | undefined;
    const context = createRepositoryContext({
      repoDir: dir,
      commitLog: (_hook, runRepo) => {
        runRepoOf = runRepo;
        return engine;
      },
    });
    assert(context.markDirty !== undefined);
    assert(unitOfWorkBinding.requiresUnit(context.markDirty));
    assertEquals(context.commitLog, engine);
    assertEquals(runRepoOf!(), context.workflowRunRepo);
    const other = createRepositoryContext({
      repoDir: dir,
      commitLog: () => fakeEngine(),
    });
    assert(other.markDirty !== context.markDirty);
    const v2 = createRepositoryContext({ repoDir: dir });
    assertEquals(v2.markDirty, undefined);
    assertEquals(v2.commitLog, undefined);
    for (const c of [context, other, v2]) c.catalogStore.close();
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

async function commitNowThrough(
  append: (() => Promise<OpenUnitAppend>) | undefined,
): Promise<{ appended: number; staged: number }> {
  const { markDirty, uow, batches } = typedRecordingUnitOfWork();
  const appended: (readonly TypedChange[])[] = [];
  bindCommitLogEngine(markDirty, {
    ...fakeEngine(),
    ...(append === undefined ? {} : {
      appendToOpenUnit: (changes: readonly TypedChange[]) => {
        appended.push(changes);
        return append();
      },
    }),
  });
  const change = new AutoDefinitionChanges(crypto.randomUUID()).write(
    recordKeyOf(["auto-definitions", "test", "a.yaml"]),
    new Uint8Array([1]),
  );
  await runInUnitOfWork(uow, () => commitNowOrStage(markDirty, [change]));
  for (const batch of [...appended, ...batches]) assertEquals(batch, [change]);
  return { appended: appended.length, staged: batches.length };
}

for (const outcome of ["committed", "queued", "excluded"] as const) {
  Deno.test(`commitNowOrStage: an append that comes back ${outcome} is never staged as well`, async () => {
    assertEquals(
      await commitNowThrough(() => Promise.resolve(outcome)),
      { appended: 1, staged: 0 },
    );
  });
}

for (const outcome of ["no-unit", "unsupported"] as const) {
  Deno.test(`commitNowOrStage: an append that comes back ${outcome} is staged`, async () => {
    assertEquals(
      await commitNowThrough(() => Promise.resolve(outcome)),
      { appended: 1, staged: 1 },
    );
  });
}

Deno.test("commitNowOrStage: an append that fails is staged and does not throw", async () => {
  assertEquals(
    await commitNowThrough(() => Promise.reject(new Error("unreachable"))),
    { appended: 1, staged: 1 },
  );
});

Deno.test("commitNowOrStage: an engine that takes no direct append gets the change staged", async () => {
  assertEquals(await commitNowThrough(undefined), { appended: 0, staged: 1 });
});

Deno.test("commitNowOrStage: a context with no hook does nothing", async () => {
  await commitNowOrStage(undefined, []);
});

for (
  const { reason, thrown } of [
    { reason: "name-taken", thrown: DefinitionNameTakenError },
    { reason: "key-owned-elsewhere", thrown: DefinitionNameTakenError },
    { reason: "forbidden", thrown: Error },
  ]
) {
  Deno.test(`commitCreated: a create refused as ${reason} throws and is never staged`, async () => {
    const { markDirty, uow, batches } = typedRecordingUnitOfWork();
    const claimed: unknown[] = [];
    const refusal = Object.assign(new Error(`refused: ${reason}`), { reason });
    bindCommitLogEngine(markDirty, {
      ...fakeEngine(),
      appendToOpenUnit: (_changes, options) => {
        claimed.push(options?.claimsName);
        return Promise.reject(new AppendUnrecordedError(refusal, true));
      },
    });
    const change = new AutoDefinitionChanges(crypto.randomUUID()).write(
      recordKeyOf(["auto-definitions", "test", "a.yaml"]),
      new Uint8Array([1]),
    );
    const error = await assertRejects(
      () => runInUnitOfWork(uow, () => commitCreated(markDirty, "a", [change])),
      thrown,
    );
    if (thrown === Error) assertEquals(error, refusal);
    assertEquals(claimed, ["a"]);
    assertEquals(batches, []);
  });
}

function newDefinition(): TypedChange {
  return new AutoDefinitionChanges(crypto.randomUUID()).write(
    recordKeyOf(["auto-definitions", "test", "a.yaml"]),
    new Uint8Array([1]),
  );
}

for (const outcome of ["no-unit", "unsupported", undefined] as const) {
  Deno.test(`commitCreated: a create ${outcome === undefined ? "the engine takes no direct append for" : `that comes back ${outcome}`} throws and is never staged`, async () => {
    const { markDirty, uow, batches } = typedRecordingUnitOfWork();
    bindCommitLogEngine(markDirty, {
      ...fakeEngine(),
      ...(outcome === undefined
        ? {}
        : { appendToOpenUnit: () => Promise.resolve(outcome) }),
    });
    await assertRejects(
      () =>
        runInUnitOfWork(
          uow,
          () => commitCreated(markDirty, "a", [newDefinition()]),
        ),
      Error,
      "could not be committed on its own",
    );
    assertEquals(batches, []);
  });
}

Deno.test("commitCreated: commits through the v3 unit around an unbound one, as staging does", async () => {
  const { markDirty, uow, batches } = typedRecordingUnitOfWork();
  typedStagers.register(
    uow,
    (changes) => Promise.resolve(void batches.push(changes)),
    () => uow,
  );
  const through: unknown[] = [];
  bindCommitLogEngine(markDirty, {
    ...fakeEngine(),
    appendToOpenUnit: (_changes, options) => {
      through.push([currentUnitOfWork() === uow, options?.claimsName]);
      return Promise.resolve("committed");
    },
  });
  await runInUnitOfWork(uow, () =>
    runInUnitOfWork(
      createLegacyUnitOfWork(undefined, { flush: undefined }),
      () => commitCreated(markDirty, "a", [newDefinition()]),
    ));
  assertEquals(through, [[true, "a"]]);
  assertEquals(batches, []);
});

Deno.test("commitCreated: with no hook inside an open unit it throws and is never staged", async () => {
  const { uow, batches } = typedRecordingUnitOfWork();
  await assertRejects(
    () =>
      runInUnitOfWork(
        uow,
        () => commitCreated(undefined, "a", [newDefinition()]),
      ),
    Error,
    "could not be committed on its own",
  );
  assertEquals(batches, []);
});

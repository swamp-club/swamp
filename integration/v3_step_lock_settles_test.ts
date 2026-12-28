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
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import fc from "fast-check";
import { z } from "zod";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  createModelLock,
  requireInitializedRepoUnlocked,
} from "../src/cli/repo_context.ts";
import { workflowStepLockHook } from "../src/cli/commands/workflow_run.ts";
import { StepWritesRefusedError } from "../src/domain/datastore/datastore_sync_service.ts";
import { LockTimeoutError } from "../src/domain/datastore/distributed_lock.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import {
  endCommand,
  MEMBER,
  serveEnv,
  withClientEnv,
  withScratch,
} from "./serve_upstream_fixtures.ts";
import { Data } from "../src/domain/data/data.ts";
import { CommitRejectedError } from "../src/domain/datastore_v3/partition.ts";
import type { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import {
  checkpointOpenUnitOfWork,
  openUnitKeptFor,
  runInRootUnitOfWork,
} from "../src/infrastructure/persistence/repo_unit_of_work.ts";
import {
  createStepLockHook,
  executeWorkflowWithLocks,
} from "../src/serve/deps.ts";
import { createConnectionTeardown } from "../src/serve/connection.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { Job } from "../src/domain/workflows/job.ts";
import { Step } from "../src/domain/workflows/step.ts";
import { StepTask } from "../src/domain/workflows/step_task.ts";
import { Workflow } from "../src/domain/workflows/workflow.ts";
import { getRegisteredLockKeys } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import {
  registerShutdownHandler,
  resetCommandStopForTesting,
} from "../src/infrastructure/process/shutdown_handlers.ts";
import type { Commit } from "../src/domain/datastore_v3/commit.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { closeV3Datastores } from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { type ProcessHostHandle, startProcessHost } from "./process_host.ts";
import { assertCheckoutsAgree, withV3RowRepos } from "./usecase_v3_fixtures.ts";
import type { RowRepos } from "./usecase_sync_fixtures.ts";
import {
  localWriterHost,
  type LocalWriterMessage,
  type LocalWriterRequest,
  type StepAction,
} from "./v3_local_writer_host.ts";

class Process implements Disposable {
  readonly messages: LocalWriterMessage[] = [];
  readonly #host: ProcessHostHandle<LocalWriterRequest>;

  constructor(name: string) {
    this.#host = startProcessHost(
      name,
      localWriterHost,
      (message) => this.messages.push(message),
    );
  }

  send(request: LocalWriterRequest): void {
    this.#host.postMessage(request);
  }

  async seen<M extends LocalWriterMessage>(
    test: (message: LocalWriterMessage) => message is M,
    description: string,
  ): Promise<M> {
    await waitFor(
      () => this.messages.some((m) => test(m) || "failed" in m),
      description,
      { timeoutMs: 60_000 },
    );
    const failed = this.messages.find((m) => "failed" in m);
    if (failed !== undefined) throw new Error(JSON.stringify(failed));
    return this.messages.find(test)!;
  }

  async open(repoDir: string, type: string): Promise<void> {
    this.send({ kind: "open", repoDir, type });
    await this.seen((m) => "opened" in m, "opened");
  }

  async ended(id: string): Promise<string | undefined> {
    const message = await this.seen(
      (m): m is Extract<LocalWriterMessage, { ended: string }> =>
        "ended" in m && m.ended === id,
      `run ${id} ended`,
    );
    return message.error;
  }

  async paused(id: string): Promise<void> {
    await this.seen(
      (m): m is Extract<LocalWriterMessage, { paused: string }> =>
        "paused" in m && m.paused === id,
      `run ${id} paused`,
    );
  }

  written(
    id: string,
  ): Promise<Extract<LocalWriterMessage, { written: string }>> {
    return this.seen(
      (m): m is Extract<LocalWriterMessage, { written: string }> =>
        "written" in m && m.written === id,
      `write ${id}`,
    );
  }

  caughtUp(): number {
    return this.messages.filter((m) => "caughtUp" in m).length;
  }

  counts(id: string): number[] {
    return this.messages.flatMap((m) =>
      "stepped" in m && m.stepped === id ? [m.count] : []
    );
  }

  async close(): Promise<void> {
    this.send({ kind: "close" });
    await this.seen((m) => "closed" in m, "closed");
  }

  [Symbol.dispose](): void {
    this.#host.terminate();
  }
}

/** fails every append `refuses` picks, before it reaches the store */
class AppendFault implements Disposable {
  readonly #original = SqliteCommitStore.prototype.append;
  failed = 0;
  error: () => Error = () => new Error("the disk is full");
  refuses: (commit: Commit) => boolean = () => false;

  constructor() {
    // deno-lint-ignore no-this-alias
    const fault = this;
    const original = this.#original;
    SqliteCommitStore.prototype.append = function (commit) {
      if (!fault.refuses(commit)) return original.call(this, commit);
      fault.failed++;
      return Promise.reject(fault.error());
    };
  }

  [Symbol.dispose](): void {
    SqliteCommitStore.prototype.append = this.#original;
  }
}

function countData(): Data {
  return Data.create({
    name: "d",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    tags: { type: "resource" },
    ownerDefinition: { ownerType: "manual", ownerRef: "test" },
  });
}

const savesData = (commit: Commit) =>
  commit.ops.some((op) => "key" in op && op.key.toString().startsWith("data/"));

function test(
  name: string,
  fn: (
    repos: RowRepos,
    datastorePath: string,
    fault: AppendFault,
  ) => Promise<void>,
): void {
  Deno.test({
    name: `v3 step lock: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      using fault = new AppendFault();
      await withV3RowRepos({}, async (repos, datastorePath) => {
        await closeV3Datastores();
        await withMockedEnv(
          { SWAMP_LOCK_TIMEOUT_MS: "20000" },
          () => fn(repos, datastorePath, fault),
        );
      });
    },
  });
}

async function latestCount(
  process: Process,
  modelId: string,
  id: string,
): Promise<number | null> {
  const before = process.caughtUp();
  process.send({ kind: "catchUp" });
  await waitFor(() => process.caughtUp() > before, "caught up", {
    timeoutMs: 60_000,
  });
  process.send({ kind: "read", id, modelId, data: "d" });
  const message = await process.seen(
    (m): m is Extract<LocalWriterMessage, { read: string }> =>
      "read" in m && m.read === id,
    `read ${id}`,
  );
  return message.content === null ? null : JSON.parse(message.content).count;
}

/** the behavior both checkouts write, its definition shared by the datastore */
async function seeded(process: Process): Promise<string> {
  process.send({
    kind: "write",
    id: "seed",
    model: "m",
    data: "d",
    lock: true,
  });
  return (await process.written("seed")).modelId;
}

for (const where of ["the same checkout", "another checkout"] as const) {
  test(
    `a step's writes are committed before another process of ${where} takes its lock`,
    async (repos, datastorePath) => {
      const type = repos.modelType.normalized;
      using a = new Process("a");
      using c = new Process("c");
      await a.open(repos.repoA, type);
      const modelId = await seeded(a);
      a.send({
        kind: "steps",
        id: "a",
        model: "m",
        data: "d",
        actions: ["save"],
        pause: true,
      });
      await a.paused("a");
      await c.open(
        where === "the same checkout" ? repos.repoA : repos.repoB,
        type,
      );
      c.send({
        kind: "steps",
        id: "c",
        model: "m",
        modelId,
        data: "d",
        actions: ["save"],
      });
      assertEquals(await c.ended("c"), undefined);
      a.send({ kind: "resume", id: "a" });
      assertEquals(await a.ended("a"), undefined);
      assertEquals([...a.counts("a"), ...c.counts("c")], [2, 3]);
      assertEquals(await latestCount(c, modelId, "end"), 3);
      await a.close();
      await c.close();
      await assertCheckoutsAgree(repos, datastorePath, where);
    },
  );

  for (const action of ["save", "delete"] as const) {
    test(
      `a ${action} whose commit fails keeps the lock from a process of ${where} until the run commits it`,
      async (repos, datastorePath, fault) => {
        const type = repos.modelType.normalized;
        using a = new Process("a");
        using c = new Process("c");
        await a.open(repos.repoA, type);
        const modelId = await seeded(a);
        a.send({
          kind: "steps",
          id: "first",
          model: "m",
          data: "d",
          actions: ["save"],
        });
        assertEquals(await a.ended("first"), undefined);
        await c.open(
          where === "the same checkout" ? repos.repoA : repos.repoB,
          type,
        );
        fault.refuses = savesData;
        a.send({
          kind: "steps",
          id: "a",
          model: "m",
          data: "d",
          actions: [action],
          pause: true,
        });
        await a.paused("a");
        assert(fault.failed > 0, "the step's commit was refused");
        c.send({
          kind: "steps",
          id: "c",
          model: "m",
          modelId,
          data: "d",
          actions: ["save"],
        });
        await waitFor(
          () => {
            c.send({ kind: "phase" });
            return c.messages.some((m) =>
              "ended" in m || ("phase" in m && m.phase === "waiting_for_lock")
            );
          },
          "c waits for the lock, or got past it",
          { timeoutMs: 20_000 },
        );
        assertEquals(c.counts("c"), []);
        fault.refuses = () => false;
        a.send({ kind: "resume", id: "a" });
        assertEquals(await a.ended("a"), undefined);
        assertEquals(await c.ended("c"), undefined);
        const expected = action === "save" ? 4 : 2;
        assertEquals(c.counts("c"), [expected]);
        assertEquals(await latestCount(c, modelId, "end"), expected);
        await a.close();
        await c.close();
        await assertCheckoutsAgree(repos, datastorePath, `${action} ${where}`);
      },
    );
  }
}

test(
  "steps of one run see each other's writes, and a waiting sibling retries the commit its lock is kept for",
  async (repos, datastorePath, fault) => {
    using a = new Process("a");
    await a.open(repos.repoA, repos.modelType.normalized);
    const modelId = await seeded(a);
    let failures = 1;
    fault.refuses = (commit) => savesData(commit) && failures-- > 0;
    a.send({
      kind: "steps",
      id: "a",
      model: "m",
      data: "d",
      actions: ["both", "save", "both"],
    });
    assertEquals(await a.ended("a"), undefined);
    assertEquals(fault.failed, 1);
    assertEquals(a.counts("a"), [2, 3, 4, 5, 6]);
    assertEquals(await latestCount(a, modelId, "end"), 6);
    await a.close();
    await assertCheckoutsAgree(repos, datastorePath, "one run");
  },
);

for (const end of ["discard", "commit"] as const) {
  test(
    `a kept lock is released when the run ends without its writes landing (${end})`,
    async (repos, _path, fault) => {
      const type = repos.modelType.normalized;
      using a = new Process("a");
      using c = new Process("c");
      await a.open(repos.repoA, type);
      const modelId = await seeded(a);
      await c.open(repos.repoB, type);
      fault.refuses = savesData;
      a.send({
        kind: "steps",
        id: "a",
        model: "m",
        data: "d",
        actions: ["save"],
        ...(end === "discard" ? { discard: true } : {}),
      });
      assertStringIncludes(
        (await a.ended("a"))!,
        end === "discard" ? "the run was discarded" : "the disk is full",
      );
      fault.refuses = () => false;
      c.send({
        kind: "steps",
        id: "c",
        model: "m",
        modelId,
        data: "d",
        actions: ["save"],
      });
      assertEquals(await c.ended("c"), undefined);
      assertEquals(c.counts("c"), [2]);
      await a.close();
      await c.close();
    },
  );
}

test(
  "a refused commit fails the step without naming serve, and frees the lock",
  async (repos, _path, fault) => {
    const type = repos.modelType.normalized;
    using a = new Process("a");
    using c = new Process("c");
    await a.open(repos.repoA, type);
    const modelId = await seeded(a);
    await c.open(repos.repoB, type);
    fault.error = () => new CommitRejectedError("version-live", "taken");
    fault.refuses = savesData;
    a.send({
      kind: "steps",
      id: "a",
      model: "m",
      data: "d",
      actions: ["save"],
    });
    const error = await a.ended("a");
    assertStringIncludes(error!, "refused what this step wrote");
    assert(!error!.includes("Serve"));
    fault.refuses = () => false;
    c.send({
      kind: "steps",
      id: "c",
      model: "m",
      modelId,
      data: "d",
      actions: ["save"],
    });
    assertEquals(await c.ended("c"), undefined);
    assertEquals(c.counts("c"), [2]);
    await a.close();
    await c.close();
  },
);

Deno.test({
  name:
    "v3 step lock: a step whose writes commit succeeds after an earlier step of its run on the behavior was refused",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    using fault = new AppendFault();
    fault.error = () => new CommitRejectedError("version-live", "taken");
    await withV3RowRepos({}, async ({ a, modelType, repoA }) => {
      const { repoContext, datastoreConfig } = a;
      const id = crypto.randomUUID();
      const hook = workflowStepLockHook(
        repoA,
        repoContext,
        datastoreConfig,
        undefined,
      );
      const step = async () => {
        const lock = await hook(modelType.normalized, id);
        await repoContext.unifiedDataRepo.save(
          modelType,
          id,
          countData(),
          new TextEncoder().encode("{}"),
        );
        await lock.flush();
      };
      await assertRejects(
        () =>
          runInRootUnitOfWork(repoContext, { flush: undefined }, async () => {
            fault.refuses = savesData;
            await assertRejects(step, StepWritesRefusedError);
            fault.refuses = () => false;
            await step();
            fault.refuses = savesData;
            await assertRejects(step, StepWritesRefusedError);
          }),
        Error,
        "taken",
      );
    });
  },
});

test(
  "an unlocked save that commits after a newer version leaves the newer one latest in a fresh checkout",
  async (repos, datastorePath) => {
    const type = repos.modelType.normalized;
    using a = new Process("a");
    await a.open(repos.repoA, type);
    const write = { kind: "write", model: "m", data: "d" } as const;
    a.send({ ...write, id: "older", pause: true });
    await a.paused("older");
    a.send({ ...write, id: "newer" });
    const newer = await a.seen(
      (m): m is Extract<LocalWriterMessage, { written: string }> =>
        "written" in m && m.written === "newer",
      "newer",
    );
    a.send({ kind: "resume", id: "older" });
    await a.written("older");
    await a.close();
    using c = new Process("c");
    await c.open(repos.repoB, type);
    assertEquals(await latestCount(c, newer.modelId, "end"), newer.count);
    await c.close();
    await assertCheckoutsAgree(repos, datastorePath, "unlocked");
  },
);

for (const serveAddress of [undefined, "https://serve.test"]) {
  Deno.test({
    name:
      `v3 step lock: serve's own step keeps the lock it would lease to a member until its writes commit (${
        serveAddress === undefined ? "unclaimed" : "claimed"
      })`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      using fault = new AppendFault();
      await withV3RowRepos(
        serveAddress === undefined ? {} : { serveAddress },
        async ({ a, modelType, repoA }) => {
          const { repoContext, datastoreConfig } = a;
          const id = crypto.randomUUID();
          const leasable = async () => {
            const lock = await createModelLock(
              datastoreConfig,
              modelType.normalized,
              id,
            ) as FileLock;
            const taken = await lock.tryAcquire();
            if (taken) await lock.release();
            return taken;
          };
          const hook = createStepLockHook(
            repoA,
            repoContext,
            datastoreConfig,
            undefined,
            undefined,
          );
          await runInRootUnitOfWork(
            repoContext,
            { flush: undefined },
            async () => {
              const lock = await hook(modelType.normalized, id);
              await repoContext.unifiedDataRepo.save(
                modelType,
                id,
                countData(),
                new TextEncoder().encode("{}"),
              );
              fault.refuses = savesData;
              await lock.flush();
              assert(fault.failed > 0);
              assertEquals(await leasable(), false);
              fault.refuses = () => false;
              await checkpointOpenUnitOfWork(repoContext);
              assertEquals(await leasable(), true);
            },
          );
        },
      );
    },
  });
}

Deno.test({
  name:
    "v3 step lock: a member's step whose commit serve could not take keeps its lease until the run commits it",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    using fault = new AppendFault();
    await withScratch(async (scratch) => {
      const serve = await scratch.serve({ grants: MEMBER });
      const member = await scratch.client("member");
      const id = crypto.randomUUID();
      const partition = partitionOf({
        kind: "model",
        type: serve.modelType,
        id,
      });
      await withClientEnv(
        scratch,
        { ...serveEnv(serve, "alice-token"), SWAMP_LOCK_TIMEOUT_MS: "1000" },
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
            await runInRootUnitOfWork(
              repoContext,
              { flush: undefined },
              async () => {
                const lock = await hook(serve.modelType.normalized, id);
                await repoContext.unifiedDataRepo.save(
                  serve.modelType,
                  id,
                  countData(),
                  new TextEncoder().encode("{}"),
                );
                fault.refuses = savesData;
                await lock.flush();
                assert(fault.failed > 0);
                assertEquals(openUnitKeptFor(repoContext, partition), true);
                const other = await createModelLock(
                  datastoreConfig,
                  serve.modelType.normalized,
                  id,
                );
                await assertRejects(() => other.acquire(), LockTimeoutError);
                fault.refuses = () => false;
                await checkpointOpenUnitOfWork(repoContext);
                assertEquals(openUnitKeptFor(repoContext, partition), false);
                await other.acquire();
                await other.release();
              },
            );
          } finally {
            await endCommand();
          }
        },
      );
    });
  },
});

Deno.test({
  name:
    "v3 step lock: a lock named for something other than an id is taken and released",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withV3RowRepos({}, async ({ a, modelType, repoA }) => {
      const hook = createStepLockHook(
        repoA,
        a.repoContext,
        a.datastoreConfig,
        undefined,
        undefined,
      );
      for (let turn = 0; turn < 2; turn++) {
        await runInRootUnitOfWork(
          a.repoContext,
          { flush: undefined },
          async () =>
            await (await hook(modelType.normalized, "by-name")).flush(),
        );
      }
    });
  },
});

/**
 * replays the log: each save must build on the latest committed before it, and
 * only a delete may lower latest; null once every version is deleted
 */
async function assertSavesInOrder(
  datastorePath: string,
): Promise<number | null> {
  const store = SqliteCommitStore.open(join(datastorePath, "commits.db"));
  try {
    const counts = new Map<number, number>();
    let latest = 0;
    for (const { commit } of await store.changesSince(0, 100_000)) {
      for (const op of commit.ops) {
        if (
          op.kind === "tombstone" && op.key.toString().endsWith("/d/latest")
        ) {
          assertEquals(op.intent.kind, "data.delete", "latest was removed");
          latest = 0;
        }
        if (op.kind !== "put" || !("inline" in op.content)) continue;
        const key = op.key.toString();
        const raw = key.match(/\/d\/(\d+)\/raw$/);
        if (raw !== null) {
          const version = Number(raw[1]);
          const { count } = JSON.parse(atob(op.content.inline));
          assertEquals(
            count,
            (counts.get(latest) ?? 0) + 1,
            `version ${version} was not built on version ${latest}`,
          );
          counts.set(version, count);
        } else if (key.endsWith("/d/latest")) {
          const next = Number(atob(op.content.inline));
          assert(
            next >= latest || op.intent.kind === "data.delete",
            `a ${op.intent.kind} moved latest from ${latest} to ${next}`,
          );
          latest = next;
        }
      }
    }
    return counts.get(latest) ?? null;
  } finally {
    await store.close();
  }
}

test(
  "over random schedules with commits that fail once, every save builds on the last one committed",
  async (repos, datastorePath, fault) => {
    const type = repos.modelType.normalized;
    const processes = [
      new Process("a"),
      new Process("same-checkout"),
      new Process("other-checkout"),
    ];
    try {
      await processes[0].open(repos.repoA, type);
      const modelId = await seeded(processes[0]);
      await processes[1].open(repos.repoA, type);
      await processes[2].open(repos.repoB, type);
      const run = fc.record({
        process: fc.integer({ min: 0, max: 2 }),
        actions: fc.array(
          fc.constantFrom<StepAction>("save", "save", "delete", "both"),
          { minLength: 1, maxLength: 3 },
        ),
      });
      await fc.assert(
        fc.asyncProperty(
          fc.array(run, { minLength: 2, maxLength: 5 }),
          fc.array(fc.boolean(), { maxLength: 12 }),
          async (runs, failures) => {
            const pending = [...failures];
            const failed = new Set<string>();
            // a retry carries the same txnId, so every commit lands in the end
            fault.refuses = (commit) => {
              if (!savesData(commit) || failed.has(commit.txnId)) return false;
              if (pending.shift() !== true) return false;
              failed.add(commit.txnId);
              return true;
            };
            const ids = runs.map(() => crypto.randomUUID());
            for (const [i, { process, actions }] of runs.entries()) {
              processes[process].send({
                kind: "steps",
                id: ids[i],
                model: "m",
                modelId,
                data: "d",
                actions: ["save", ...actions],
              });
            }
            for (const [i, { process }] of runs.entries()) {
              assertEquals(await processes[process].ended(ids[i]), undefined);
            }
            fault.refuses = () => false;
            const latest = await assertSavesInOrder(datastorePath);
            for (const process of processes) {
              assertEquals(
                await latestCount(process, modelId, crypto.randomUUID()),
                latest,
              );
            }
          },
        ),
        {
          numRuns: 14,
          examples: [
            // leaves no version, so the next save starts the count again
            [[{ process: 0, actions: ["delete", "delete", "delete"] }], []],
            [
              [
                { process: 2, actions: ["delete", "delete", "delete"] },
                { process: 0, actions: ["delete", "both"] },
                { process: 2, actions: ["delete", "both"] },
              ],
              [false, true, false, true, true, true, true, false],
            ],
          ],
        },
      );
      for (const process of processes) await process.close();
      await assertCheckoutsAgree(repos, datastorePath, "random schedules");
    } finally {
      for (const process of processes) process[Symbol.dispose]();
    }
  },
);

/** how a run is told to end, each through the code that tells it */
const STOPS = {
  "a cancel": (run: AbortController) => run.abort(),
  "a client disconnect": (run: AbortController) =>
    createConnectionTeardown({
      ctx: {},
      activeRequests: new Map([["run", run]]),
      activeSubscriptions: new Set(),
      subscriptionTimers: new Map(),
      sessionTimeout: null,
    })(),
  "a shutdown signal": (run: AbortController) => {
    let stop = () => {};
    const handle = registerShutdownHandler(
      { handler: () => run.abort(), stopsCatchUps: true },
      {
        os: "windows",
        listenForStopRequests: (handler) => {
          stop = handler;
          return () => {};
        },
      },
    );
    try {
      stop();
    } finally {
      handle.dispose();
    }
  },
};

for (const [how, stop] of Object.entries(STOPS)) {
  for (const lands of [true, false]) {
    Deno.test({
      name: `v3 step lock: a run ended by ${how} releases a kept lock ${
        lands ? "once its writes commit" : "when its writes never commit"
      }`,
      sanitizeOps: false,
      sanitizeResources: false,
      fn: async () => {
        using fault = new AppendFault();
        const type = ModelType.create(`test/stopped-${crypto.randomUUID()}`);
        await withV3RowRepos({}, async ({ a, repoA }, datastorePath) => {
          const { repoContext, datastoreConfig } = a;
          const run = new AbortController();
          modelRegistry.register({
            type,
            version: "2026.01.01.1",
            globalArguments: z.object({}),
            resources: {
              d: {
                description: "a count",
                schema: z.object({ count: z.number() }),
                lifetime: "infinite",
                garbageCollection: 10,
              },
            },
            methods: {
              touch: {
                description: "is told to end, then writes",
                arguments: z.object({}),
                execute: async (_args, context) => {
                  stop(run);
                  const handle = await context.writeResource!("d", "d", {
                    count: 1,
                  });
                  return { dataHandles: [handle] };
                },
              },
            },
          });
          const definition = Definition.create({
            name: "stopped",
            type: type.normalized,
          });
          const lockHeld = () =>
            getRegisteredLockKeys().some((key) => key.includes(definition.id));
          await runInRootUnitOfWork(
            repoContext,
            { flush: undefined },
            async () => {
              await repoContext.definitionRepo.save(type, definition);
              await repoContext.workflowRepo.save(Workflow.create({
                name: "stopped",
                jobs: [Job.create({
                  name: "main",
                  steps: [Step.create({
                    name: "only",
                    task: StepTask.modelMethod("stopped", "touch"),
                  })],
                })],
              }));
            },
          );
          const heldAtAttempt: boolean[] = [];
          fault.refuses = (commit) => {
            if (!savesData(commit)) return false;
            heldAtAttempt.push(lockHeld());
            return !lands || heldAtAttempt.length === 1;
          };
          let outcome: string | undefined;
          const running = executeWorkflowWithLocks(
            repoA,
            repoContext,
            datastoreConfig,
            { workflowIdOrName: "stopped", inputs: {} },
            run.signal,
            (event) => {
              if (event.kind === "cancelled") outcome = event.run.status;
            },
            a.syncService,
            undefined,
            { syncGate: undefined },
          );
          if (lands) {
            await running;
            assertEquals(outcome, "cancelled");
          } else {
            await assertRejects(() => running, Error, "the disk is full");
          }
          assert(heldAtAttempt.length > 1, "the run tried the commit again");
          assertEquals(heldAtAttempt.every((held) => held), true);
          assertEquals(lockHeld(), false);
          fault.refuses = () => false;
          resetCommandStopForTesting();
          const next = await createModelLock(
            datastoreConfig,
            type.normalized,
            definition.id,
          ) as FileLock;
          assertEquals(await next.tryAcquire(), true);
          await next.release();
          const store = SqliteCommitStore.open(
            join(datastorePath, "commits.db"),
          );
          try {
            assertEquals(
              (await store.changesSince(0, 1_000)).some(({ commit }) =>
                savesData(commit) &&
                commit.partition.toString().includes(definition.id)
              ),
              lands,
            );
          } finally {
            await store.close();
          }
        }).finally(() => {
          resetCommandStopForTesting();
          modelRegistry.invalidateType(type);
        });
      },
    });
  }
}

/** the step after an ended process, then every checkout, build on what landed */
async function assertTakenOver(
  repos: RowRepos,
  datastorePath: string,
  modelId: string,
  where: "the same checkout" | "another checkout",
): Promise<void> {
  const type = repos.modelType.normalized;
  using c = new Process("c");
  await c.open(where === "the same checkout" ? repos.repoA : repos.repoB, type);
  c.send({
    kind: "steps",
    id: "c",
    model: "m",
    modelId,
    data: "d",
    actions: ["save", "save"],
  });
  assertEquals(await c.ended("c"), undefined);
  using after = new Process("after");
  await after.open(repos.repoA, type);
  after.send({
    kind: "steps",
    id: "after",
    model: "m",
    modelId,
    data: "d",
    actions: ["save"],
  });
  assertEquals(await after.ended("after"), undefined);
  const latest = await assertSavesInOrder(datastorePath);
  assert(latest !== null);
  assertEquals(after.counts("after"), [latest]);
  assertEquals(c.counts("c"), [latest - 2, latest - 1]);
  assertEquals(await latestCount(c, modelId, "end"), latest);
  await c.close();
  await after.close();
  await assertCheckoutsAgree(repos, datastorePath, where);
}

for (const where of ["the same checkout", "another checkout"] as const) {
  test(
    `a process forced to exit frees its kept lock, and the next writer of ${where} builds on what committed`,
    async (repos, datastorePath, fault) => {
      using a = new Process("a");
      await a.open(repos.repoA, repos.modelType.normalized);
      const modelId = await seeded(a);
      fault.refuses = savesData;
      a.send({
        kind: "steps",
        id: "a",
        model: "m",
        data: "d",
        actions: ["save"],
        pause: true,
      });
      await a.paused("a");
      assert(fault.failed > 0, "the step's commit was refused");
      a.send({ kind: "forceExit" });
      await a.seen((m) => "exited" in m, "exited");
      fault.refuses = () => false;
      await assertTakenOver(repos, datastorePath, modelId, where);
    },
  );
}

/** a process of its own, since a kill cannot be delivered in-process */
async function killWithKeptLock(
  repoDir: string,
  type: string,
  modelId: string,
): Promise<void> {
  const from = (path: string) =>
    JSON.stringify(new URL(path, import.meta.url).href);
  const program = `
import { startProcessHost } from ${from("./process_host.ts")};
import { localWriterHost } from ${from("./v3_local_writer_host.ts")};
import { SqliteCommitStore } from ${
    from("../src/infrastructure/datastore_v3/sqlite_commit_store.ts")
  };
setInterval(() => {}, 1000);
const append = SqliteCommitStore.prototype.append;
let refused = 0;
SqliteCommitStore.prototype.append = function (commit) {
  if (!commit.ops.some((op) => "key" in op && op.key.toString().startsWith("data/"))) {
    return append.call(this, commit);
  }
  refused++;
  return Promise.reject(new Error("the disk is full"));
};
const host = startProcessHost("killed", localWriterHost, (message) => {
  if ("opened" in message) {
    host.postMessage({
      kind: "steps",
      id: "killed",
      model: "m",
      modelId: ${JSON.stringify(modelId)},
      data: "d",
      actions: ["save"],
      pause: true,
    });
  } else if ("paused" in message && refused > 0) console.log("READY");
  else if (!("stepped" in message)) {
    console.log("FAILED " + JSON.stringify(message));
    Deno.exit(1);
  }
});
host.postMessage({
  kind: "open",
  repoDir: ${JSON.stringify(repoDir)},
  type: ${JSON.stringify(type)},
});
`;
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "-"],
    cwd: fromFileUrl(new URL("..", import.meta.url)),
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(120_000),
  }).spawn();
  const stderr = new Response(child.stderr).text();
  const stdin = child.stdin.getWriter();
  await stdin.write(new TextEncoder().encode(program));
  await stdin.close();
  const stdout = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (!text.includes("READY\n")) {
    const { value, done } = await stdout.read();
    if (done) break;
    text += value;
  }
  const ready = text.includes("READY\n");
  if (ready) child.kill("SIGKILL");
  await stdout.cancel();
  const { signal } = await child.status;
  const errors = await stderr;
  assert(ready, `the child never kept its lock:\n${text}\n${errors}`);
  assertEquals(signal, "SIGKILL");
}

if (Deno.build.os !== "windows") {
  for (const where of ["the same checkout", "another checkout"] as const) {
    test(
      `a process killed while it keeps a lock blocks nobody, and the next writer of ${where} builds on what committed`,
      async (repos, datastorePath) => {
        const type = repos.modelType.normalized;
        using a = new Process("a");
        await a.open(repos.repoA, type);
        const modelId = await seeded(a);
        await a.close();
        await killWithKeptLock(repos.repoA, type, modelId);
        await assertTakenOver(repos, datastorePath, modelId, where);
      },
    );
  }
}

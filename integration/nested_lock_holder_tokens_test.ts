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

// two runs in one process hold per-model locks at once; a nested swamp started
// by run A must skip A's lock and still wait on B's

import { assertEquals, assertRejects } from "@std/assert";
import { waitFor } from "@swamp-club/swamp-testing";
import { walk } from "@std/fs";
import { join } from "@std/path";
import {
  acquireModelLocks,
  type ModelLockResult,
  resolveDatastoreForRepo,
  runUnderModelLocks,
} from "../src/cli/repo_context.ts";
import { isCustomDatastoreConfig } from "../src/domain/datastore/datastore_config.ts";
import {
  type LockHolderEnvStore,
  LockHolderMarker,
  type LockOwner,
  type LockRelation,
  processLockHolderMarker,
  runAdoptingForwardedLocks,
  SWAMP_LOCK_ANCESTOR_PIDS,
  SWAMP_LOCK_HOLDER_TOKENS,
} from "../src/domain/datastore/lock_holder_marker.ts";
import {
  DispatchParamsSchema,
  REMOTE_PROTOCOL_VERSION,
} from "../src/domain/remote/protocol.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { buildRunnerEnvironment } from "../src/worker/dispatch_handler.ts";
import { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import {
  fsLockQueueOps,
  lockQueueDir,
} from "../src/infrastructure/persistence/lock_queue.ts";
import { modelLockKey } from "../src/libswamp/datastores/lock.ts";

await initializeLogging({});

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-nested-lock-tokens-" });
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

async function initRepo(repoDir: string): Promise<void> {
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
}

async function lockFilesByModel(
  datastorePath: string,
  modelIds: readonly string[],
): Promise<Map<string, { path: string; owner: LockOwner }>> {
  const locks = new Map<string, { path: string; owner: LockOwner }>();
  for await (
    const entry of walk(datastorePath, {
      includeDirs: false,
      match: [/\.lock$/],
    })
  ) {
    const modelId = modelIds.find((id) => entry.path.includes(id));
    if (modelId === undefined) continue;
    const owner = JSON.parse(await Deno.readTextFile(entry.path)) as LockOwner;
    locks.set(modelId, { path: entry.path, owner });
  }
  return locks;
}

function childRelations(
  childEnv: Record<string, string>,
  locks: Map<string, { owner: LockOwner }>,
  childHost?: string,
): Record<string, LockRelation> {
  const values = new Map(Object.entries(childEnv));
  const store: LockHolderEnvStore = {
    get: (key) => values.get(key),
    set: (key, value) => {
      values.set(key, value);
    },
    delete: (key) => {
      values.delete(key);
    },
  };
  const child = childHost === undefined
    ? new LockHolderMarker(store, 1)
    : new LockHolderMarker(store, 1, () => childHost);
  child.publish();
  const relation = child.lockRelation();
  return Object.fromEntries(
    [...locks].map(([modelId, lock]) => [modelId, relation(lock.owner)]),
  );
}

Deno.test("nested lock holder tokens: a child of run A skips A's lock and waits on run B's", async () => {
  await withTempDir(async (repoDir) => {
    await initRepo(repoDir);
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    if (isCustomDatastoreConfig(datastoreConfig)) {
      throw new Error("expected a filesystem datastore");
    }
    const modelA = crypto.randomUUID();
    const modelB = crypto.randomUUID();

    await withMockedEnv({ [SWAMP_LOCK_HOLDER_TOKENS]: undefined }, async () => {
      const lockA = await acquireModelLocks(datastoreConfig, [
        { modelType: "test/nested-lock", modelId: modelA },
      ], repoDir);
      const lockB = await acquireModelLocks(datastoreConfig, [
        { modelType: "test/nested-lock", modelId: modelB },
      ], repoDir);
      try {
        const spawnFrom = (lock: ModelLockResult) =>
          runUnderModelLocks(lock, () =>
            Promise.resolve({
              [SWAMP_LOCK_ANCESTOR_PIDS]: String(Deno.pid),
              ...processLockHolderMarker.childLockEnv(),
            }));
        const [envA, envB] = await Promise.all([
          spawnFrom(lockA),
          spawnFrom(lockB),
        ]);
        const locks = await lockFilesByModel(datastoreConfig.path, [
          modelA,
          modelB,
        ]);

        assertEquals(childRelations(envA, locks), {
          [modelA]: "ancestor",
          [modelB]: "ancestor-other-run",
        });
        assertEquals(childRelations(envB, locks), {
          [modelA]: "ancestor-other-run",
          [modelB]: "ancestor",
        });

        // A child started outside any scope (an extension's own
        // Deno.Command) gets no list and skips both, as before.
        assertEquals(
          childRelations(
            { [SWAMP_LOCK_ANCESTOR_PIDS]: String(Deno.pid) },
            locks,
          ),
          { [modelA]: "ancestor", [modelB]: "ancestor" },
        );

        // A lock file without a nonce (an older swamp's) matches on the pid.
        const { path, owner } = locks.get(modelB)!;
        const { nonce: _nonce, ...withoutNonce } = owner;
        await Deno.writeTextFile(path, JSON.stringify(withoutNonce));
        const relaxed = await lockFilesByModel(datastoreConfig.path, [modelB]);
        await Deno.writeTextFile(path, JSON.stringify(owner));
        assertEquals(childRelations(envA, relaxed), { [modelB]: "ancestor" });
      } finally {
        await lockB.flush();
        await lockA.flush();
      }
    });
  });
});

function nestedEnvOnWorker(
  lockHolder: unknown,
  workerPid: number,
  workerHost?: string,
): Record<string, string> {
  const dispatch = DispatchParamsSchema.parse(JSON.parse(JSON.stringify({
    dispatchId: "d-1",
    leaseId: "l-1",
    execution: {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      modelType: "test/nested-lock",
      modelId: "m-1",
      methodName: "execute",
      globalArgs: {},
      methodArgs: {},
      definitionMeta: { id: "m-1", name: "nested", version: 1, tags: {} },
    },
    bundleFingerprint: "builtin:test",
    // An orchestrator's own lock variables never reach the runner this way.
    environmentSnapshot: { [SWAMP_LOCK_ANCESTOR_PIDS]: String(Deno.pid) },
    lockHolder,
  })));
  const runnerEnv = new Map(Object.entries(buildRunnerEnvironment(
    { [SWAMP_LOCK_ANCESTOR_PIDS]: String(workerPid) },
    dispatch.environmentSnapshot,
    undefined,
    dispatch.lockHolder,
    workerHost,
  )));
  const runner = new LockHolderMarker({
    get: (key) => runnerEnv.get(key),
    set: (key, value) => {
      runnerEnv.set(key, value);
    },
    delete: (key) => {
      runnerEnv.delete(key);
    },
  }, workerPid + 1);
  runner.publish();
  return {
    [SWAMP_LOCK_ANCESTOR_PIDS]: runnerEnv.get(SWAMP_LOCK_ANCESTOR_PIDS)!,
    ...runner.childLockEnv(),
  };
}

Deno.test("nested lock holder tokens: a swamp under a same-host worker skips its dispatched step's lock only (swamp-club#2983)", async () => {
  await withTempDir(async (repoDir) => {
    await initRepo(repoDir);
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    if (isCustomDatastoreConfig(datastoreConfig)) {
      throw new Error("expected a filesystem datastore");
    }
    const modelA = crypto.randomUUID();
    const modelB = crypto.randomUUID();
    const models = [modelA, modelB];
    // A worker started on its own: this process is not above it.
    const workerPid = Deno.pid + 1;
    const lockFor = (modelId: string) =>
      acquireModelLocks(datastoreConfig, [
        { modelType: "test/nested-lock", modelId },
      ], repoDir);

    await withMockedEnv({ [SWAMP_LOCK_HOLDER_TOKENS]: undefined }, async () => {
      let lockA = await lockFor(modelA);
      const lockB = await lockFor(modelB);
      try {
        const lockHolder = await runUnderModelLocks(
          lockA,
          () => Promise.resolve(processLockHolderMarker.remoteLockHolder()),
        );
        const locks = await lockFilesByModel(datastoreConfig.path, models);

        assertEquals(
          childRelations(nestedEnvOnWorker(lockHolder, workerPid), locks),
          { [modelA]: "ancestor", [modelB]: "ancestor-other-run" },
        );

        assertEquals(
          childRelations(nestedEnvOnWorker(undefined, workerPid), locks),
          { [modelA]: "other", [modelB]: "other" },
        );

        // a worker on another host sharing the datastore skips the step's lock
        // on its nonce alone; the orchestrator is no ancestor there, so its
        // other lock is any other process's
        const onAnotherHost = nestedEnvOnWorker(
          lockHolder,
          workerPid,
          "another-host",
        );
        assertEquals(
          childRelations(onAnotherHost, locks, "another-host"),
          { [modelA]: "ancestor", [modelB]: "other" },
        );

        // The step's lock is released and the model locked again while the
        // nested swamp still runs: the new lock is not the one it may skip.
        await lockA.flush();
        lockA = await lockFor(modelA);
        const relocked = await lockFilesByModel(datastoreConfig.path, [modelA]);
        assertEquals(
          childRelations(nestedEnvOnWorker(lockHolder, workerPid), relocked),
          { [modelA]: "ancestor-other-run" },
        );
        assertEquals(
          childRelations(onAnotherHost, relocked, "another-host"),
          { [modelA]: "other" },
        );
      } finally {
        await lockB.flush();
        await lockA.flush();
      }
    });
  });
});

// locks handed down to a swamp travel with its dispatch, so a nested swamp on
// the worker skips those as well
Deno.test("nested lock holder tokens: a dispatch hands on the locks handed down to the orchestrator", async () => {
  await withTempDir(async (repoDir) => {
    await initRepo(repoDir);
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    if (isCustomDatastoreConfig(datastoreConfig)) {
      throw new Error("expected a filesystem datastore");
    }
    const upstreamModel = crypto.randomUUID();
    const stepModel = crypto.randomUUID();
    const otherModel = crypto.randomUUID();
    const models = [upstreamModel, stepModel, otherModel];
    const workerPid = Deno.pid + 1;
    const lockFor = (modelId: string) =>
      acquireModelLocks(datastoreConfig, [
        { modelType: "test/nested-lock", modelId },
      ], repoDir);

    const upstreamLock = await lockFor(upstreamModel);
    const stepLock = await lockFor(stepModel);
    const otherLock = await lockFor(otherModel);
    try {
      const locks = await lockFilesByModel(datastoreConfig.path, models);
      const inherited = `${Deno.pid + 2}:${
        locks.get(upstreamModel)!.owner.nonce
      }`;
      await withMockedEnv(
        { [SWAMP_LOCK_HOLDER_TOKENS]: inherited },
        async () => {
          const expected = {
            [upstreamModel]: "ancestor",
            [stepModel]: "ancestor",
            [otherModel]: "other",
          };
          const lockHolder = await runUnderModelLocks(
            stepLock,
            () => Promise.resolve(processLockHolderMarker.remoteLockHolder()),
          );
          assertEquals(
            childRelations(
              nestedEnvOnWorker(lockHolder, workerPid, "another-host"),
              locks,
              "another-host",
            ),
            expected,
          );
          assertEquals(
            childRelations(
              nestedEnvOnWorker(
                processLockHolderMarker.remoteLockHolder(),
                workerPid,
                "another-host",
              ),
              locks,
              "another-host",
            ),
            { ...expected, [stepModel]: "other" },
          );
        },
      );
    } finally {
      await Promise.all([
        upstreamLock.flush(),
        stepLock.flush(),
        otherLock.flush(),
      ]);
    }
  });
});

// a step run by serve runs model method run --server back into serve; the
// request handler is outside the step's scope, so the client forwards its
// inherited lock list and serve adopts it
Deno.test("nested lock holder tokens: a child of a run requested through --server skips the calling step's lock", async () => {
  await withTempDir(async (repoDir) => {
    await initRepo(repoDir);
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    if (isCustomDatastoreConfig(datastoreConfig)) {
      throw new Error("expected a filesystem datastore");
    }
    const stepModel = crypto.randomUUID();
    const requestedModel = crypto.randomUUID();
    const otherModel = crypto.randomUUID();
    const models = [stepModel, requestedModel, otherModel];

    await withMockedEnv({ [SWAMP_LOCK_HOLDER_TOKENS]: undefined }, async () => {
      const lockFor = (modelId: string) =>
        acquireModelLocks(datastoreConfig, [
          { modelType: "test/nested-lock", modelId },
        ], repoDir);
      let stepLock = await lockFor(stepModel);
      const [requestedLock, otherLock] = await Promise.all(
        [requestedModel, otherModel].map(lockFor),
      );
      const childEnv = () => ({
        [SWAMP_LOCK_ANCESTOR_PIDS]: String(Deno.pid),
        ...processLockHolderMarker.childLockEnv(),
      });
      let finish = () => {};
      const waiting = new Promise<void>((resolve) => finish = resolve);
      let clientEnv: Record<string, string> = {};
      const step = runUnderModelLocks(stepLock, () => {
        clientEnv = childEnv();
        return waiting;
      });
      const otherRun = runUnderModelLocks(otherLock, () => waiting);
      const requestedRunChild = async (forwarded: string | undefined) =>
        childRelations(
          await runAdoptingForwardedLocks(
            forwarded,
            () =>
              runUnderModelLocks(
                requestedLock,
                () => Promise.resolve(childEnv()),
              ),
          ),
          locks,
        );
      const waitsOnStep = {
        [stepModel]: "ancestor-other-run",
        [requestedModel]: "ancestor",
        [otherModel]: "ancestor-other-run",
      };
      let locks = new Map<string, { path: string; owner: LockOwner }>();
      try {
        locks = await lockFilesByModel(datastoreConfig.path, models);
        const clientValues = new Map(Object.entries(clientEnv));
        const client = new LockHolderMarker({
          get: (key) => clientValues.get(key),
          set: (key, value) => {
            clientValues.set(key, value);
          },
          delete: (key) => {
            clientValues.delete(key);
          },
        }, 1);
        client.publish();
        const forwarded = client.forwardedLockTokens();
        const stepNonce = locks.get(stepModel)!.owner.nonce!;
        const otherNonce = locks.get(otherModel)!.owner.nonce!;
        assertEquals(forwarded, `${Deno.pid}:${stepNonce}`);

        assertEquals(await requestedRunChild(undefined), waitsOnStep);

        assertEquals(await requestedRunChild(forwarded), {
          [stepModel]: "ancestor",
          [requestedModel]: "ancestor",
          [otherModel]: "ancestor-other-run",
        });

        // A nonce no lock file carries changes nothing; the step's nonce is
        // adopted whatever its pid; a lock serve holds for another run needs
        // naming.
        assertEquals(
          await requestedRunChild(`${Deno.pid}:${crypto.randomUUID()}`),
          waitsOnStep,
        );
        assertEquals(
          await requestedRunChild(`${Deno.pid + 1}:${stepNonce}`),
          {
            [stepModel]: "ancestor",
            [requestedModel]: "ancestor",
            [otherModel]: "ancestor-other-run",
          },
        );
        assertEquals(
          await requestedRunChild(`${Deno.pid}:${otherNonce}`),
          {
            [stepModel]: "ancestor-other-run",
            [requestedModel]: "ancestor",
            [otherModel]: "ancestor",
          },
        );

        finish();
        await Promise.all([step, otherRun]);
        // The step has ended and released its lock. A run that outlives the
        // request still carries the old nonce, which the model's next lock
        // does not match.
        await stepLock.flush();
        stepLock = await lockFor(stepModel);
        locks = await lockFilesByModel(datastoreConfig.path, models);
        assertEquals(await requestedRunChild(forwarded), waitsOnStep);
      } finally {
        finish();
        await Promise.all([step, otherRun]);
        await Promise.all([
          stepLock.flush(),
          requestedLock.flush(),
          otherLock.flush(),
        ]);
      }
    });
  });
});

// a run waiting in a behavior's queue leaves a ticket beside the lock; the
// nested run's view of which lock files exist and whose they are is unchanged
Deno.test("nested lock holder tokens: a run queued for a held lock changes no lock file a child reads", async () => {
  await withTempDir(async (repoDir) => {
    await initRepo(repoDir);
    const { datastoreConfig } = await resolveDatastoreForRepo(repoDir);
    if (isCustomDatastoreConfig(datastoreConfig)) {
      throw new Error("expected a filesystem datastore");
    }
    const modelA = crypto.randomUUID();
    const modelB = crypto.randomUUID();
    const models = [modelA, modelB];
    const lockKeyB = modelLockKey(
      datastoreConfig.namespace,
      "test/nested-lock",
      modelB,
    );
    const queueDir = await lockQueueDir(
      datastoreConfig.path,
      undefined,
      lockKeyB,
    );

    await withMockedEnv({ [SWAMP_LOCK_HOLDER_TOKENS]: undefined }, async () => {
      const lockFor = (modelId: string) =>
        acquireModelLocks(datastoreConfig, [
          { modelType: "test/nested-lock", modelId },
        ], repoDir);
      const lockA = await lockFor(modelA);
      const lockB = await lockFor(modelB);
      const queued = new FileLock(datastoreConfig.path, {
        lockKey: lockKeyB,
        fairQueue: true,
        retryIntervalMs: 10,
        maxWaitMs: 120_000,
      });
      const abort = new AbortController();
      let waiting: Promise<void> | undefined;
      try {
        const env = await runUnderModelLocks(lockA, () =>
          Promise.resolve({
            [SWAMP_LOCK_ANCESTOR_PIDS]: String(Deno.pid),
            ...processLockHolderMarker.childLockEnv(),
          }));
        const before = await lockFilesByModel(datastoreConfig.path, models);
        const lockFilesBefore = await allLockFiles(datastoreConfig.path);
        waiting = queued.acquire(abort.signal);
        await waitFor(
          async () => ((await fsLockQueueOps.list(queueDir)) ?? []).length > 0,
          "the waiter queued",
        );

        assertEquals(
          await allLockFiles(datastoreConfig.path),
          lockFilesBefore,
        );
        const during = await lockFilesByModel(datastoreConfig.path, models);
        assertEquals(during, before);
        assertEquals(childRelations(env, during), {
          [modelA]: "ancestor",
          [modelB]: "ancestor-other-run",
        });
      } finally {
        abort.abort(new Error("done"));
        if (waiting !== undefined) await assertRejects(() => waiting!);
        await lockB.flush();
        await lockA.flush();
      }
    });
  });
});

async function allLockFiles(root: string): Promise<string[]> {
  const paths: string[] = [];
  for await (
    const entry of walk(root, { includeDirs: false, match: [/\.lock$/] })
  ) {
    paths.push(entry.path);
  }
  return paths.sort();
}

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

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { hostname } from "node:os";
import { dirname, join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  acquireModelLocks,
  acquirePublishLocksOrDefer,
  createModelLock,
  datastoreGlobalLockOptions,
  explainLockTimeout,
  type LockProgressWriter,
  type ModelLockResult,
  refuseLocksOfStartingRun,
  resolveDatastoreForRepo,
  runUnderModelLocks,
} from "../src/cli/repo_context.ts";
import {
  type CustomDatastoreConfig,
  type FilesystemDatastoreConfig,
  isCustomDatastoreConfig,
  LOCK_TIMEOUT_ENV_VAR,
} from "../src/domain/datastore/datastore_config.ts";
import { datastoreTypeRegistry } from "../src/domain/datastore/datastore_type_registry.ts";
import {
  type DistributedLock,
  LockHeldByParentRunError,
  type LockInfo,
  LockTimeoutError,
} from "../src/domain/datastore/distributed_lock.ts";
import {
  LockHolderMarker,
  processLockHolderMarker,
  SWAMP_LOCK_ANCESTOR_PIDS,
  SWAMP_LOCK_AWAITED_NONCES,
  SWAMP_LOCK_HOLDER_PID,
  SWAMP_LOCK_HOLDER_TOKENS,
} from "../src/domain/datastore/lock_holder_marker.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { FileLock } from "../src/infrastructure/persistence/file_lock.ts";
import { setV3BucketLockRoot } from "../src/infrastructure/persistence/datastore_lock_target.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { createRepositoryContext } from "../src/infrastructure/persistence/repository_factory.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import { thisKernelIdentity } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import { createStepLockHook } from "../src/serve/deps.ts";

await initializeLogging({});

const TYPE = "test/nested-refusal";
const quiet: LockProgressWriter = () => {};

interface Fixture {
  dir: string;
  config: FilesystemDatastoreConfig;
}

async function withFixture(
  fn: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-nested-refusal-" });
  try {
    const homeDir = join(dir, "test-home");
    await new RepoService(VERSION, {
      homeDir,
      configDir: join(homeDir, ".config", "swamp"),
    }).init(RepoPath.create(dir), { tools: [] });
    await withMockedEnv({
      [SWAMP_LOCK_ANCESTOR_PIDS]: undefined,
      [SWAMP_LOCK_HOLDER_PID]: undefined,
      [SWAMP_LOCK_HOLDER_TOKENS]: undefined,
      [SWAMP_LOCK_AWAITED_NONCES]: undefined,
      [LOCK_TIMEOUT_ENV_VAR]: undefined,
    }, async () => {
      const { datastoreConfig } = await resolveDatastoreForRepo(dir);
      if (isCustomDatastoreConfig(datastoreConfig)) {
        throw new Error("expected a filesystem datastore");
      }
      await fn({ dir, config: datastoreConfig });
    });
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const CHILD_PID = 1;

function childMarker(env: Record<string, string>): LockHolderMarker {
  const values = new Map(Object.entries(env));
  const marker = new LockHolderMarker({
    get: (key) => values.get(key),
    set: (key, value) => {
      values.set(key, value);
    },
    delete: (key) => {
      values.delete(key);
    },
  }, CHILD_PID);
  marker.publish();
  return marker;
}

const rawChildEnv = { [SWAMP_LOCK_ANCESTOR_PIDS]: String(Deno.pid) };

async function awaitedEnv(held: ModelLockResult) {
  const awaited = await runUnderModelLocks(
    held,
    () => Promise.resolve(processLockHolderMarker.awaitedChildEnv()),
  );
  return { ...rawChildEnv, ...awaited };
}

function acquireAsChild(
  fx: Fixture,
  models: Array<{ modelType: string; modelId: string; name?: string }>,
  lockHolderMarker: Pick<LockHolderMarker, "awaitedLockIds" | "lockRelation">,
) {
  return acquireModelLocks(
    fx.config,
    models,
    fx.dir,
    undefined,
    undefined,
    quiet,
    { lockHolderMarker },
  );
}

function hold(fx: Fixture, modelId: string) {
  return acquireModelLocks(
    fx.config,
    [{ modelType: TYPE, modelId }],
    fx.dir,
    undefined,
    undefined,
    quiet,
  );
}

/** only around the wait under test: setup takes locks that must not time out */
function withShortWait<T>(fn: () => Promise<T>): Promise<T> {
  return withMockedEnv({ [LOCK_TIMEOUT_ENV_VAR]: "50" }, fn);
}

function assertWaits(
  fx: Fixture,
  modelId: string,
  marker: LockHolderMarker,
): Promise<LockTimeoutError> {
  return assertRejects(
    () =>
      withShortWait(() =>
        acquireAsChild(fx, [{ modelType: TYPE, modelId }], marker)
      ),
    LockTimeoutError,
  );
}

async function inspect(
  fx: Fixture,
  modelId: string,
): Promise<LockInfo | null> {
  return await (await createModelLock(fx.config, TYPE, modelId)).inspect();
}

Deno.test("nested model lock refusal: a shell step's child is refused on the lock its run lends it", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    const held = await hold(fx, modelId);
    try {
      const lent = await runUnderModelLocks(
        held,
        async () => (await processLockHolderMarker.beginChildHandOff()).lent,
      );
      const error = await assertRejects(
        () =>
          acquireAsChild(
            fx,
            [{ modelType: TYPE, modelId, name: "my-thing" }],
            childMarker({ ...rawChildEnv, ...lent }),
          ),
        LockHeldByParentRunError,
      );
      assertStringIncludes(error.message, '"my-thing"');
      assertEquals(error.holderPid, Deno.pid);
    } finally {
      await held.release();
    }
  });
});

Deno.test("nested model lock refusal: a child the method waits for is refused on its run's lock", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    const held = await hold(fx, modelId);
    const marker = childMarker(await awaitedEnv(held));
    try {
      await assertRejects(
        () => acquireAsChild(fx, [{ modelType: TYPE, modelId }], marker),
        LockHeldByParentRunError,
      );
    } finally {
      await held.release();
    }
  });
});

Deno.test("nested model lock refusal: one refused behavior leaves none of the others locked", async () => {
  await withFixture(async (fx) => {
    const free = `a-${crypto.randomUUID()}`;
    const taken = `b-${crypto.randomUUID()}`;
    const held = await hold(fx, taken);
    const marker = childMarker(await awaitedEnv(held));
    try {
      await assertRejects(
        () =>
          acquireAsChild(fx, [
            { modelType: TYPE, modelId: free },
            { modelType: TYPE, modelId: taken },
          ], marker),
        LockHeldByParentRunError,
      );
      assertEquals(await inspect(fx, free), null);
    } finally {
      await held.release();
    }
  });
});

Deno.test("nested model lock refusal: refuses before waiting on a structural command that waits on the parent", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    const held = await hold(fx, modelId);
    const marker = childMarker(await awaitedEnv(held));
    const structural = new FileLock(fx.config.path, {
      ...datastoreGlobalLockOptions(fx.config),
      ttlMs: 60_000,
    });
    await structural.acquire();
    const lines: string[] = [];
    try {
      await assertRejects(
        () =>
          acquireModelLocks(
            fx.config,
            [{ modelType: TYPE, modelId }],
            fx.dir,
            undefined,
            undefined,
            (line) => lines.push(line),
            { lockHolderMarker: marker },
          ),
        LockHeldByParentRunError,
      );
      assertEquals(lines, []);
    } finally {
      await structural.release();
      await held.release();
    }
  });
});

Deno.test("nested model lock refusal: a child waits for a sibling run's lock and takes it", async () => {
  await withFixture(async (fx) => {
    const siblingId = crypto.randomUUID();
    const own = await hold(fx, crypto.randomUUID());
    const sibling = await hold(fx, siblingId);
    const marker = childMarker(await awaitedEnv(own));
    assert(
      marker.lockRelation()((await inspect(fx, siblingId))!) === "ancestor",
    );

    let judged = 0;
    const child = acquireAsChild(
      fx,
      [{ modelType: TYPE, modelId: siblingId }],
      {
        lockRelation: () => marker.lockRelation(),
        awaitedLockIds: () => {
          const ids = new Set(marker.awaitedLockIds());
          const has = ids.has.bind(ids);
          ids.has = (id) => {
            judged++;
            return has(id);
          };
          return ids;
        },
      },
    );
    try {
      await Promise.race([
        waitFor(() => judged > 0, "the child to judge the sibling's lock"),
        child,
      ]);
    } finally {
      await sibling.release();
      await (await child).release();
      await own.release();
    }
  });
});

Deno.test("nested model lock refusal: a child nobody waits for is not refused its run's lock, and takes it when the run ends", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    const held = await hold(fx, modelId);
    let waiting = false;
    const child = acquireModelLocks(
      fx.config,
      [{ modelType: TYPE, modelId }],
      fx.dir,
      undefined,
      undefined,
      quiet,
      {
        lockHolderMarker: {
          lockRelation: () => childMarker(rawChildEnv).lockRelation(),
          awaitedLockIds: () => {
            waiting = true;
            return childMarker(rawChildEnv).awaitedLockIds();
          },
        },
      },
    );
    try {
      await Promise.race([
        waitFor(() => waiting, "the child to ask for the lock"),
        child,
      ]);
    } finally {
      await held.release();
      await (await child).release();
    }
  });
});

Deno.test("nested model lock refusal: a child left over from an ended hop waits on the re-keyed lock", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    const held = await hold(fx, modelId);
    try {
      const lent = await runUnderModelLocks(held, async () => {
        const handOff = await processLockHolderMarker.beginChildHandOff();
        await handOff.end();
        return handOff.lent;
      });
      await assertWaits(fx, modelId, childMarker({ ...rawChildEnv, ...lent }));
    } finally {
      await held.release();
    }
  });
});

Deno.test("nested model lock refusal: the process's own lock never refuses it", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    const held = await hold(fx, modelId);
    try {
      const own = new LockHolderMarker({
        get: (key) =>
          key === SWAMP_LOCK_ANCESTOR_PIDS ? `1,${Deno.pid}` : undefined,
        set: () => {},
        delete: () => {},
      });
      await assertWaits(fx, modelId, own);
    } finally {
      await held.release();
    }
  });
});

async function writeLock(
  fx: Fixture,
  modelId: string,
  info: Partial<LockInfo>,
): Promise<void> {
  const dir = join(fx.config.path, "data", TYPE, modelId);
  await Deno.mkdir(dir, { recursive: true });
  const record = {
    holder: "someone@somewhere",
    hostname: hostname(),
    pid: Deno.pid,
    acquiredAt: new Date().toISOString(),
    ttlMs: 60_000,
    nonce: crypto.randomUUID(),
    ...info,
  };
  const path = join(dir, ".lock");
  await Deno.writeTextFile(path, JSON.stringify(record));
  const writtenAt = new Date(record.acquiredAt);
  await Deno.utime(path, writtenAt, writtenAt);
}

Deno.test("nested model lock refusal: an ancestor's lock whose nonce nobody awaits is waited on, whatever the tokens say", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    await writeLock(fx, modelId, { nonce: "theirs" });
    await assertWaits(
      fx,
      modelId,
      childMarker({
        ...rawChildEnv,
        [SWAMP_LOCK_HOLDER_TOKENS]: `${Deno.pid}:theirs`,
        [SWAMP_LOCK_AWAITED_NONCES]: "mine",
      }),
    );
  });
});

Deno.test("nested model lock refusal: an expired parent lock is reclaimed, not refused", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    await writeLock(fx, modelId, {
      nonce: "n",
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
    });
    const taken = await acquireAsChild(
      fx,
      [{ modelType: TYPE, modelId }],
      childMarker({ ...rawChildEnv, [SWAMP_LOCK_AWAITED_NONCES]: "n" }),
    );
    await taken.release();
  });
});

Deno.test("nested model lock refusal: a dead parent's lock is reclaimed, not refused", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    // above every platform's pid limit, so no process can have it
    const gone = 2 ** 31 - 2;
    await writeLock(fx, modelId, {
      pid: gone,
      nonce: "n",
      process: await thisKernelIdentity(),
    });
    const taken = await acquireAsChild(
      fx,
      [{ modelType: TYPE, modelId }],
      childMarker({
        [SWAMP_LOCK_ANCESTOR_PIDS]: String(gone),
        [SWAMP_LOCK_AWAITED_NONCES]: "n",
      }),
    );
    await taken.release();
  });
});

Deno.test("nested model lock refusal: a timeout on a lock matched on the pid alone says the holder is above the child", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    const held = await hold(fx, modelId);
    try {
      const error = await assertWaits(fx, modelId, childMarker(rawChildEnv));
      assertEquals(error.code, "lock_timeout");
      assertStringIncludes(error.message, `swamp pid ${Deno.pid}, is above`);
      assertStringIncludes(error.message, "context.runModel");

      for (
        const env of [
          { [SWAMP_LOCK_ANCESTOR_PIDS]: "2" },
          {
            ...rawChildEnv,
            [SWAMP_LOCK_HOLDER_TOKENS]: `${Deno.pid}:another-lock`,
          },
        ]
      ) {
        const plain = await assertWaits(fx, modelId, childMarker(env));
        assert(!plain.message.includes("is above"), plain.message);
      }
    } finally {
      await held.release();
    }
  });
});

Deno.test("nested model lock refusal: a custom datastore's timeout names an ancestor holder that handed down no nonce", async () => {
  const type = `test-refusal-${crypto.randomUUID()}`;
  const holder: LockInfo = {
    holder: "parent@here",
    hostname: hostname(),
    pid: Deno.pid,
    acquiredAt: new Date().toISOString(),
    ttlMs: 60_000,
    nonce: crypto.randomUUID(),
  };
  const lockFor = (lockKey: string): DistributedLock => ({
    acquire: () => Promise.reject(new LockTimeoutError(lockKey, holder, 10)),
    release: () => Promise.resolve(),
    withLock: (fn) => fn(),
    inspect: () => Promise.resolve(null),
    forceRelease: () => Promise.resolve(false),
  });
  datastoreTypeRegistry.register({
    type,
    name: type,
    description: "lock refusal fixture",
    isBuiltIn: false,
    createProvider: () => ({
      createLock: (_path, options) => lockFor(options?.lockKey ?? "global"),
      createVerifier: () => ({
        verify: () =>
          Promise.resolve({
            healthy: true,
            message: "ok",
            latencyMs: 1,
            datastoreType: type,
          }),
      }),
      resolveDatastorePath: (repoDir) => join(repoDir, ".store"),
    }),
  });
  try {
    await withFixture(async (fx) => {
      const config: CustomDatastoreConfig = {
        type,
        config: {},
        datastorePath: join(fx.dir, ".store"),
      };
      const error = await assertRejects(
        () =>
          acquireModelLocks(
            config,
            [{ modelType: TYPE, modelId: crypto.randomUUID() }],
            fx.dir,
            undefined,
            undefined,
            quiet,
            {
              lockHolderMarker: childMarker({
                ...rawChildEnv,
                [SWAMP_LOCK_HOLDER_TOKENS]: `${Deno.pid}:`,
              }),
            },
          ),
        LockTimeoutError,
      );
      assertStringIncludes(error.message, `swamp pid ${Deno.pid}, is above`);
    });
  } finally {
    datastoreTypeRegistry.invalidateType(type);
  }
});

Deno.test("nested model lock refusal: a v3 bucket datastore locks locally, so it refuses and its sibling timeout is not explained away", async () => {
  await withFixture(async (fx) => {
    const bucket: CustomDatastoreConfig = {
      type: `test-bucket-${crypto.randomUUID()}`,
      config: {},
      datastorePath: join(fx.dir, ".bucket"),
      format: 3,
    };
    const localRoot = join(fx.dir, ".bucket-local");
    setV3BucketLockRoot(bucket, localRoot);
    const modelId = crypto.randomUUID();
    const lockPath = join(localRoot, "data", TYPE, modelId, ".lock");
    await Deno.mkdir(dirname(lockPath), { recursive: true });
    const write = (info: Partial<LockInfo>) =>
      Deno.writeTextFile(
        lockPath,
        JSON.stringify({
          holder: "parent@here",
          hostname: hostname(),
          pid: Deno.pid,
          acquiredAt: new Date().toISOString(),
          ttlMs: 60_000,
          ...info,
        }),
      );
    const run = (env: Record<string, string>) =>
      refuseLocksOfStartingRun(
        bucket,
        [{ modelType: TYPE, modelId }],
        childMarker(env),
      );

    const env = {
      ...rawChildEnv,
      [SWAMP_LOCK_HOLDER_TOKENS]: `${Deno.pid}:own`,
      [SWAMP_LOCK_AWAITED_NONCES]: "own",
    };
    await write({ nonce: "own" });
    await assertRejects(() => run(env), LockHeldByParentRunError);

    await write({ nonce: "sibling" });
    await run(env);
    const timeout = new LockTimeoutError(lockPath, {
      holder: "parent@here",
      hostname: hostname(),
      pid: Deno.pid,
      acquiredAt: new Date().toISOString(),
      ttlMs: 60_000,
      nonce: "sibling",
    }, 10);
    assertEquals(
      explainLockTimeout(timeout, bucket, childMarker(env)),
      timeout,
    );
  });
});

Deno.test("explainLockTimeout: a holder that names no host is not taken for an ancestor", () => {
  const { hostname: _hostname, ...holder } = {
    holder: "someone",
    hostname: "x",
    pid: Deno.pid,
    acquiredAt: new Date().toISOString(),
    ttlMs: 60_000,
  };
  const timeout = new LockTimeoutError("key", holder as LockInfo, 10);
  assertEquals(
    explainLockTimeout(
      timeout,
      { type: "filesystem", path: "/nowhere" },
      childMarker(rawChildEnv),
    ),
    timeout,
  );
});

Deno.test("nested model lock refusal: a step lock hook names the step's behavior", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    const parent = Deno.ppid;
    await writeLock(fx, modelId, { pid: parent, nonce: "n" });
    await withMockedEnv(
      {
        [SWAMP_LOCK_ANCESTOR_PIDS]: String(parent),
        [SWAMP_LOCK_AWAITED_NONCES]: "n",
      },
      async () => {
        const repo = createRepositoryContext({
          repoDir: fx.dir,
        });
        const hook = createStepLockHook(
          fx.dir,
          repo,
          fx.config,
          undefined,
          undefined,
        );
        try {
          const error = await assertRejects(
            async () => {
              await hook(TYPE, modelId, {
                methodName: "go",
                behaviorName: "stepped",
              });
            },
            LockHeldByParentRunError,
          );
          assertStringIncludes(error.message, '"stepped"');
        } finally {
          repo.catalogStore.close();
        }
      },
    );
  });
});

Deno.test("nested model lock refusal: a read run's publish still defers on the parent's lock", async () => {
  await withFixture(async (fx) => {
    const modelId = crypto.randomUUID();
    await writeLock(fx, modelId, { pid: Deno.ppid, nonce: "n" });
    await withMockedEnv(
      {
        [SWAMP_LOCK_ANCESTOR_PIDS]: String(Deno.ppid),
        [SWAMP_LOCK_AWAITED_NONCES]: "n",
      },
      async () => {
        await assertRejects(
          () => hold(fx, modelId),
          LockHeldByParentRunError,
        );
        const error = await assertRejects(
          () =>
            withShortWait(() =>
              acquirePublishLocksOrDefer(
                fx.config,
                { modelType: TYPE, modelId },
                [],
                fx.dir,
                undefined,
                undefined,
                {},
              )
            ),
          Error,
        );
        assertEquals(error.name, "ModelLocksBusyError");
      },
    );
  });
});

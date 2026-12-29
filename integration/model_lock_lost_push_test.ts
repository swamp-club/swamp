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

// each clone allocates the next data version from its own cache and the model
// lock keeps two clones from allocating the same one; a holder whose lock was
// force-released must refuse its push and fail

import "../src/domain/models/models.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { configure, type LogRecord } from "@logtape/logtape";
import { basename, dirname, join, relative, SEPARATOR } from "@std/path";
import {
  createInMemoryRemote,
  type InMemoryRemote,
  type InMemorySyncService,
} from "@swamp-club/swamp-testing";
import { Data } from "../src/domain/data/data.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { RepoPath } from "../src/domain/repo/repo_path.ts";
import { RepoService } from "../src/domain/repo/repo_service.ts";
import type {
  DistributedLock,
  LockInfo,
  LockOptions,
} from "../src/domain/datastore/distributed_lock.ts";
import {
  ModelLockLostError,
  SyncTimeoutError,
  type WrittenVersion,
} from "../src/domain/datastore/datastore_sync_service.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import { flushDatastoreSync } from "../src/infrastructure/persistence/datastore_sync_coordinator.ts";
import {
  readPendingPublishes,
  recordPendingPublish,
} from "../src/infrastructure/persistence/pending_publish_store.ts";
import {
  readRunMarkers,
  writeRunMarker,
} from "../src/infrastructure/persistence/run_marker_store.ts";
import {
  configureTestDatastore,
  registerTestDatastoreType,
} from "../src/infrastructure/testing/test_datastore_type.ts";
import {
  acquireModelLocks,
  acquirePublishLocksOrDefer,
  publishRecordedVersions,
  publishRecordedVersionsBeforeSync,
  requireInitializedRepoUnlocked,
  type SyncCallWrapper,
  unpublishedOnCheckout,
} from "../src/cli/repo_context.ts";
import { VERSION } from "../src/infrastructure/runtime/build_info.ts";
import type { AtomicWriteSync } from "../src/infrastructure/persistence/atomic_write.ts";

await initializeLogging({});

const modelType = ModelType.create("test/model-lock-lost");

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-model-lock-lost-" });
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

const PROCESS_A = { holder: "sam@host", hostname: "host", pid: 4100 };

/**
 * one bucket's lock objects shared by every clone, as S3Lock and GcsLock share
 * the bucket; blind locks read nothing, like a backend that cannot report its
 * holder
 */
class LockTable {
  readonly entries = new Map<string, LockInfo>();
  /** replaces inspect() of every lock whose key it is given */
  inspectFault: ((key: string) => Promise<LockInfo | null>) | undefined;

  lockFor(pid: number, blind = false) {
    return (options?: LockOptions): DistributedLock => {
      const key = `${options?.namespace ?? ""}/${
        options?.lockKey ?? ".datastore.lock"
      }`;
      let nonce: string | undefined;
      const release = () => {
        if (
          nonce !== undefined && this.entries.get(key)?.nonce === nonce
        ) {
          this.entries.delete(key);
        }
        nonce = undefined;
        return Promise.resolve();
      };
      const acquire = () => {
        const current = this.entries.get(key);
        if (current) {
          return Promise.reject(
            new Error(`${key} is held by pid ${current.pid}`),
          );
        }
        nonce = crypto.randomUUID();
        this.entries.set(key, {
          ...PROCESS_A,
          pid,
          acquiredAt: new Date().toISOString(),
          ttlMs: 30_000,
          nonce,
        });
        return Promise.resolve();
      };
      return {
        acquire,
        release,
        withLock: async <T>(fn: () => Promise<T>) => {
          await acquire();
          try {
            return await fn();
          } finally {
            await release();
          }
        },
        inspect: () =>
          this.inspectFault?.(key) ??
            Promise.resolve(blind ? null : this.entries.get(key) ?? null),
        forceRelease: (expected: string) => {
          if (this.entries.get(key)?.nonce !== expected) {
            return Promise.resolve(false);
          }
          this.entries.delete(key);
          return Promise.resolve(true);
        },
      };
    };
  }

  breakglass(modelId: string): void {
    const keys = [...this.entries.keys()].filter((k) => k.includes(modelId));
    assertEquals(keys.length, 1, "the model lock should be held");
    this.entries.delete(keys[0]);
  }
}

async function initRepo(
  repoDir: string,
  typeName: string,
  durable = false,
): Promise<void> {
  await Deno.mkdir(repoDir, { recursive: true });
  const homeDir = join(repoDir, "test-home");
  await new RepoService(VERSION, {
    homeDir,
    configDir: join(homeDir, ".config", "swamp"),
  }).init(RepoPath.create(repoDir), { tools: [] });
  await configureTestDatastore(repoDir, typeName);
  if (durable) {
    const markerPath = join(repoDir, ".swamp.yaml");
    const marker = await Deno.readTextFile(markerPath);
    await Deno.writeTextFile(markerPath, marker + "  durable: true\n");
  }
}

type Unlocked = Awaited<ReturnType<typeof requireInitializedRepoUnlocked>>;

async function lockAndSave(
  repoDir: string,
  modelId: string,
  body: string,
  options: {
    more?: string[];
    restoreWriteHooks?: AtomicWriteSync;
    /** lock as a read or list run's publish does */
    publish?: boolean;
    wrapSync?: SyncCallWrapper;
    /** name each version's data id, as a method run does */
    dataIds?: boolean;
  } = {},
) {
  const ctx: Unlocked = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  const model = { modelType: modelType.normalized, modelId };
  const lock = options.publish
    ? await acquirePublishLocksOrDefer(
      ctx.datastoreConfig,
      model,
      [],
      repoDir,
      ctx.syncService,
      ctx.repoContext.catalogStore,
      { repoContext: ctx.repoContext },
    )
    : await acquireModelLocks(
      ctx.datastoreConfig,
      [model],
      repoDir,
      ctx.syncService,
      ctx.repoContext.catalogStore,
      undefined,
      {
        repoContext: ctx.repoContext,
        restoreWriteHooks: options.restoreWriteHooks,
        wrapSync: options.wrapSync,
      },
    );
  assert(lock !== undefined, "the publish lock should be free");
  if (lock.synced) ctx.repoContext.catalogStore.invalidate();
  const written: WrittenVersion[] = [];
  for (const b of [body, ...options.more ?? []]) {
    const data = item();
    const saved = await ctx.repoContext.unifiedDataRepo.save(
      modelType,
      modelId,
      data,
      new TextEncoder().encode(b),
    );
    written.push({
      modelType: modelType.normalized,
      modelId,
      dataName: "x",
      version: saved.version,
      ...(options.dataIds ? { dataId: data.id } : {}),
    });
  }
  return {
    version: written[0].version,
    flush: () =>
      options.publish ? lock.pushWritten(written) : lock.flush(written),
    flushNothing: () => lock.flush(),
    /** ends the run without pushing: locks released, marker removed */
    abandon: () => lock.release(),
    written,
    cachePath: join(repoDir, ".test-cache"),
    publishRecorded: () =>
      publishRecordedVersions({
        repoDir,
        datastoreConfig: ctx.datastoreConfig,
        syncService: ctx.syncService,
        repoContext: ctx.repoContext,
      }),
    pushUnlocked: async () => {
      await ctx.syncService!.pushChanged();
    },
    syncUnlocked: async () => {
      await ctx.syncService!.pullChanged();
      await ctx.syncService!.pushChanged();
    },
    localVersions: () =>
      ctx.repoContext.unifiedDataRepo.listVersions(modelType, modelId, "x"),
    nameDir: () =>
      ctx.repoContext.unifiedDataRepo.getDataNameDir(modelType, modelId, "x"),
    content: async (version: number) => {
      ctx.repoContext.catalogStore.invalidate();
      const bytes = await ctx.repoContext.unifiedDataRepo.getContent(
        modelType,
        modelId,
        "x",
        version,
      );
      return bytes === null ? null : new TextDecoder().decode(bytes);
    },
    close: async () => {
      await flushDatastoreSync();
      ctx.repoContext.catalogStore.close();
    },
  };
}

async function saveAndPush(repoDir: string, modelId: string, body: string) {
  const run = await lockAndSave(repoDir, modelId, body);
  try {
    await run.flush();
  } finally {
    await run.close();
  }
  return run.version;
}

function item(): Data {
  return Data.create({
    name: "x",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 100,
    tags: { type: "resource", modelName: "m1" },
    ownerDefinition: { ownerType: "manual", ownerRef: "test-user" },
  });
}

function remoteBodies(remote: InMemoryRemote, modelId: string): string[] {
  const decoder = new TextDecoder();
  return [...remote.files()]
    .filter(([key]) => key.includes(modelId))
    .map(([, bytes]) => decoder.decode(bytes))
    .filter((body) => body.startsWith("{"));
}

interface Clones {
  remote: InMemoryRemote;
  locks: LockTable;
  repoA: string;
  repoB: string;
  modelId: string;
}

async function withClones(
  twoPhaseSync: boolean,
  fn: (clones: Clones) => Promise<void>,
  options: {
    blindA?: boolean;
    bSameProcess?: boolean;
    noFetchA?: boolean;
    noClearA?: boolean;
    durableA?: boolean;
    wrapA?: (service: InMemorySyncService) => InMemorySyncService;
  } = {},
): Promise<void> {
  const remote = createInMemoryRemote({
    capabilities: twoPhaseSync ? { twoPhaseSync: true } : {},
  });
  const locks = new LockTable();
  const wrapA = options.wrapA;
  const remoteA = wrapA
    ? {
      connect: (...args: Parameters<InMemoryRemote["connect"]>) =>
        wrapA(remote.connect(...args)),
    }
    : remote;
  const typeA = registerTestDatastoreType(remoteA, {
    createLock: locks.lockFor(PROCESS_A.pid, options.blindA),
    connect: {
      ...(options.noFetchA ? { fetchContent: false } : {}),
      ...(options.noClearA ? { clearDirty: false } : {}),
    },
  });
  const typeB = registerTestDatastoreType(remote, {
    createLock: locks.lockFor(
      options.bSameProcess ? PROCESS_A.pid : PROCESS_A.pid + 1,
    ),
  });
  try {
    await withTempDir(async (dir) => {
      const repoA = join(dir, "a");
      const repoB = join(dir, "b");
      await initRepo(repoA, typeA.typeName, options.durableA);
      await initRepo(repoB, typeB.typeName);
      await fn({
        remote,
        locks,
        repoA,
        repoB,
        modelId: crypto.randomUUID(),
      });
    });
  } finally {
    typeA.dispose();
    typeB.dispose();
  }
}

for (const twoPhaseSync of [true, false]) {
  Deno.test(`acquireModelLocks: a holder whose lock was force-released and taken refuses to push and keeps the other run's version (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        const bVersion = await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        assertEquals(bVersion, a.version, "both clones allocate one version");

        const error = await assertRejects(() => a.flush(), ModelLockLostError);
        assertEquals(error.code, "model_lock_lost");
        assertEquals(error.lost[0].heldBy, undefined);
        // The refusal pulled B's version over A's, so a later unlocked push
        // from A (a workflow's end-of-run push) does not overwrite it.
        await a.pushUnlocked();
      } finally {
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
      assertEquals(c.locks.entries.size, 0, "B's push released its lock");

      const next = await saveAndPush(c.repoA, c.modelId, '{"by":"a2"}');
      assertEquals(next, a.version + 1);
      assertEquals(
        remoteBodies(c.remote, c.modelId).sort(),
        ['{"by":"a2"}', '{"by":"b"}'],
      );
    });
  });

  Deno.test(`acquireModelLocks: a holder whose lock another process holds names it and pushes nothing (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      const b = await (async () => {
        c.locks.breakglass(c.modelId);
        return await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
      })();
      try {
        const error = await assertRejects(() => a.flush(), ModelLockLostError);
        assertEquals(error.lost[0].heldBy?.pid, PROCESS_A.pid + 1);
        assert(error.message.includes("Nothing was pushed"));
        assertEquals(remoteBodies(c.remote, c.modelId), []);
        assertEquals(c.locks.entries.size, 1, "A left B's lock in place");
        await b.flush();
      } finally {
        await a.close();
        await b.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
    });
  });

  Deno.test(`acquireModelLocks: a holder whose lock was force-released and not retaken pushes nothing (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await assertRejects(() => a.flush(), ModelLockLostError);
      } finally {
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), []);
    });
  });

  Deno.test(`acquireModelLocks: a holder whose lock is still its own pushes (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      await saveAndPush(c.repoA, c.modelId, '{"by":"a"}');
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"a"}']);
      assertEquals(c.locks.entries.size, 0);
    });
  });

  Deno.test(`acquireModelLocks: a holder whose lock another run of the same process took refuses to push (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      const b = await (async () => {
        c.locks.breakglass(c.modelId);
        return await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
      })();
      try {
        const error = await assertRejects(() => a.flush(), ModelLockLostError);
        assertEquals(error.lost[0].heldBy?.pid, PROCESS_A.pid);
        assertEquals(remoteBodies(c.remote, c.modelId), []);
        await b.flush();
      } finally {
        await a.close();
        await b.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
    }, { bSameProcess: true });
  });

  Deno.test(`acquireModelLocks: a lock that cannot report its holder is not checked, as before (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await a.flush();
      } finally {
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"a"}']);
    }, { blindA: true });
  });
}

function remoteLatest(remote: InMemoryRemote, modelId: string): string[] {
  const decoder = new TextDecoder();
  return [...remote.files()]
    .filter(([key]) => key.includes(modelId) && key.endsWith("/x/latest"))
    .map(([, bytes]) => decoder.decode(bytes).trim());
}

// a refusal discards the refused versions and puts back the datastore's copy of
// each file, so a later push neither uploads the refused write nor deletes
// another holder's same version
for (const twoPhaseSync of [true, false]) {
  for (const later of ["push", "pull then push"] as const) {
    const sync = (
      a: { pushUnlocked(): Promise<void>; syncUnlocked(): Promise<void> },
    ) => later === "push" ? a.pushUnlocked() : a.syncUnlocked();

    Deno.test(`acquireModelLocks: a refusal while the datastore is unreachable discards the run's version, and a later ${later} sends none of it (twoPhaseSync=${twoPhaseSync})`, async () => {
      await withClones(twoPhaseSync, async (c) => {
        const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
        try {
          // An unreachable bucket that GcsLock.inspect() reads as no lock.
          c.locks.breakglass(c.modelId);
          c.remote.offline(true);
          const error = await assertRejects(
            () => a.flush(),
            ModelLockLostError,
          );
          assertEquals(error.code, "model_lock_lost");
          assertEquals(await a.localVersions(), []);
          c.remote.offline(false);
          await sync(a);
        } finally {
          await a.close();
        }
        assertEquals(remoteBodies(c.remote, c.modelId), []);
        const bVersion = await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        assertEquals(bVersion, 1);
        assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
      });
    });

    Deno.test(`acquireModelLocks: a refusal after a breakglass whose refresh pull fails keeps the other run's version through a later ${later} (twoPhaseSync=${twoPhaseSync})`, async () => {
      await withClones(twoPhaseSync, async (c) => {
        const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
        try {
          c.locks.breakglass(c.modelId);
          const bVersion = await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
          assertEquals(bVersion, a.version, "both clones allocate one version");
          c.remote.failNext("pull");
          await assertRejects(() => a.flush(), ModelLockLostError);
          await sync(a);
        } finally {
          await a.close();
        }
        assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
        assertEquals(remoteLatest(c.remote, c.modelId), [String(a.version)]);

        const next = await saveAndPush(c.repoA, c.modelId, '{"by":"a2"}');
        assertEquals(next, a.version + 1);
        assertEquals(
          remoteBodies(c.remote, c.modelId).sort(),
          ['{"by":"a2"}', '{"by":"b"}'],
        );
      });
    });
  }

  Deno.test(`acquireModelLocks: without fetchContent, a refusal after a breakglass whose refresh pull fails still keeps the other run's version through a later pull then push (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        c.remote.failNext("pull");
        await assertRejects(() => a.flush(), ModelLockLostError);
        assertEquals(await a.localVersions(), []);
        await a.syncUnlocked();
      } finally {
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
      assertEquals(remoteLatest(c.remote, c.modelId), ["1"]);
    }, { noFetchA: true });
  });
}

async function localLatest(nameDir: string): Promise<string | undefined> {
  try {
    return (await Deno.readTextFile(join(nameDir, "latest"))).trim();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

function restoreSyncLog(
  options: {
    failFile?: (target: string) => boolean;
    failDir?: boolean;
  } = {},
) {
  const log: string[] = [];
  const hooks: AtomicWriteSync = {
    syncFile: (file, paths) => {
      log.push(`file:${paths.target}`);
      if (options.failFile?.(paths.target)) {
        return Promise.reject(new Error(`sync of ${paths.target} failed`));
      }
      return file.sync();
    },
    syncDirectory: (dir) => {
      log.push(`dir:${dir}`);
      return options.failDir
        ? Promise.reject(new Error(`sync of ${dir} failed`))
        : Promise.resolve();
    },
  };
  return { log, hooks };
}

function dirsUpToDataRoot(dir: string): string[] {
  const dirs = [dir];
  while (basename(dir) !== "data" && dirname(dir) !== dir) {
    dir = dirname(dir);
    dirs.push(dir);
  }
  return dirs;
}

// a refusal's restore writes content first, then syncs its directories, then
// the latest markers, so a marker never reaches disk before the content it
// names
for (const twoPhaseSync of [true, false]) {
  Deno.test(`acquireModelLocks: a durable refusal restores content, then syncs each directory once, then the latest marker (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const sync = restoreSyncLog();
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a1"}', {
        more: ['{"by":"a2"}'],
        restoreWriteHooks: sync.hooks,
      });
      let nameDir: string;
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b1"}');
        await saveAndPush(c.repoB, c.modelId, '{"by":"b2"}');
        c.remote.failNext("pull");
        await assertRejects(() => a.flush(), ModelLockLostError);
        nameDir = a.nameDir();
        assertEquals(await localLatest(nameDir), "2");
        assertEquals(await a.content(2), '{"by":"b2"}');
      } finally {
        await a.close();
      }
      const latest = `file:${join(nameDir, "latest")}`;
      const markerAt = sync.log.indexOf(latest);
      assertEquals(sync.log.lastIndexOf(latest), markerAt);
      const content = sync.log.slice(0, markerAt).filter((e) =>
        e.startsWith("file:")
      );
      assertEquals(
        content.sort(),
        ["1/metadata.yaml", "1/raw", "2/metadata.yaml", "2/raw"]
          .map((f) => `file:${join(nameDir, ...f.split("/"))}`),
      );
      const firstDir = sync.log.findIndex((e) => e.startsWith("dir:"));
      assert(
        sync.log.slice(firstDir, markerAt).every((e) => e.startsWith("dir:")),
        `content synced after a directory: ${sync.log.join(", ")}`,
      );
      const dirs = sync.log.slice(firstDir, markerAt);
      assertEquals(
        [...dirs].sort(),
        [
          join(nameDir, "1"),
          join(nameDir, "2"),
          ...dirsUpToDataRoot(nameDir),
        ].map((d) => `dir:${d}`).sort(),
        "each directory up to the data root is synced once",
      );
      // The marker's own write syncs its directory.
      assertEquals(sync.log.slice(markerAt + 1), [`dir:${nameDir}`]);
    }, { durableA: true });
  });

  for (const durable of [true, false]) {
    for (const later of ["push", "pull then push"] as const) {
      Deno.test(`acquireModelLocks: a refusal restores the version the datastore's latest marker names before the marker, and a later ${later} keeps it (durable=${durable}, twoPhaseSync=${twoPhaseSync})`, async () => {
        await withClones(twoPhaseSync, async (c) => {
          const sync = restoreSyncLog();
          const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a1"}', {
            restoreWriteHooks: sync.hooks,
          });
          try {
            c.locks.breakglass(c.modelId);
            await saveAndPush(c.repoB, c.modelId, '{"by":"b1"}');
            await saveAndPush(c.repoB, c.modelId, '{"by":"b2"}');
            c.remote.failNext("pull");
            await assertRejects(() => a.flush(), ModelLockLostError);
            const nameDir = a.nameDir();
            assertEquals(await localLatest(nameDir), "2");
            assertEquals(await a.content(2), '{"by":"b2"}');
            if (durable) {
              const markerAt = sync.log.indexOf(
                `file:${join(nameDir, "latest")}`,
              );
              for (const f of ["metadata.yaml", "raw"]) {
                const at = sync.log.indexOf(`file:${join(nameDir, "2", f)}`);
                assert(at >= 0 && at < markerAt, `2/${f} before the marker`);
              }
            } else {
              assertEquals(sync.log, [], "durable off syncs nothing");
            }
            await (later === "push" ? a.pushUnlocked() : a.syncUnlocked());
          } finally {
            await a.close();
          }
          assertEquals(remoteLatest(c.remote, c.modelId), ["2"]);
          assertEquals(
            remoteBodies(c.remote, c.modelId).sort(),
            ['{"by":"b1"}', '{"by":"b2"}'],
          );
        }, { durableA: durable });
      });
    }
  }

  Deno.test(`acquireModelLocks: a refusal restores a latest marker naming a version the datastore lacks, so a later push keeps the datastore's marker (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a1"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b1"}');
        const b: Unlocked = await requireInitializedRepoUnlocked({
          repoDir: c.repoB,
          outputMode: "json",
        });
        try {
          await Deno.writeTextFile(
            join(
              b.repoContext.unifiedDataRepo.getDataNameDir(
                modelType,
                c.modelId,
                "x",
              ),
              "latest",
            ),
            "3",
          );
          await b.syncService!.markDirty();
          await b.syncService!.pushChanged();
        } finally {
          b.repoContext.catalogStore.close();
        }
        assertEquals(remoteLatest(c.remote, c.modelId), ["3"]);
        c.remote.failNext("pull");
        await assertRejects(() => a.flush(), ModelLockLostError);
        assertEquals(await localLatest(a.nameDir()), "3");
        assertEquals(await a.content(1), '{"by":"b1"}');
        await a.pushUnlocked();
      } finally {
        await a.close();
      }
      assertEquals(remoteLatest(c.remote, c.modelId), ["3"]);
    }, { durableA: true });
  });

  Deno.test(`acquireModelLocks: a refusal whose directory sync fails still restores the latest marker (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const sync = restoreSyncLog({ failDir: true });
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a1"}', {
        more: ['{"by":"a2"}'],
        restoreWriteHooks: sync.hooks,
      });
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b1"}');
        await saveAndPush(c.repoB, c.modelId, '{"by":"b2"}');
        c.remote.failNext("pull");
        await assertRejects(() => a.flush(), ModelLockLostError);
        assertEquals(await localLatest(a.nameDir()), "2");
        await a.pushUnlocked();
      } finally {
        await a.close();
      }
      assertEquals(remoteLatest(c.remote, c.modelId), ["2"]);
    }, { durableA: true });
  });

  Deno.test(`acquireModelLocks: a refusal whose content restore fails fetches nothing more and still restores the latest marker (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      let nameDir = "";
      const sync = restoreSyncLog({
        failFile: (target) => dirname(target) === join(nameDir, "2"),
      });
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a1"}', {
        more: ['{"by":"a2"}'],
        restoreWriteHooks: sync.hooks,
      });
      nameDir = a.nameDir();
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b1"}');
        await saveAndPush(c.repoB, c.modelId, '{"by":"b2"}');
        const before = c.remote.ops().length;
        c.remote.failNext("pull");
        await assertRejects(() => a.flush(), ModelLockLostError);
        const fetched = c.remote.ops().slice(before)
          .filter((op) => op.op === "fetch")
          .flatMap((op) => op.paths)
          .filter((path) => path.includes(c.modelId));
        assert(
          fetched.at(-1)?.includes("/x/2/"),
          `the failed x/2 file is the last fetched: ${fetched.join(", ")}`,
        );
        assertEquals(
          sync.log.filter((e) => e.startsWith(`file:${join(nameDir, "2")}`))
            .length,
          1,
          "only one x/2 file was written",
        );
        assertEquals(await localLatest(nameDir), "2");
        await a.pushUnlocked();
      } finally {
        await a.close();
      }
      assertEquals(remoteLatest(c.remote, c.modelId), ["2"]);
    }, { durableA: true });
  });

  Deno.test(`acquireModelLocks: a refusal whose latest marker cannot be read still restores the refused version's content (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a1"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b1"}');
        await saveAndPush(c.repoB, c.modelId, '{"by":"b2"}');
        const before = c.remote.ops().length;
        c.remote.failNext("pull");
        // The restore reads the markers first: this fails the read of x/latest.
        c.remote.failNext("fetch");
        await assertRejects(() => a.flush(), ModelLockLostError);
        const fetched = c.remote.ops().slice(before)
          .filter((op) => op.op === "fetch")
          .flatMap((op) => op.paths)
          .filter((path) => path.includes(c.modelId));
        assert(
          fetched.some((path) => path.endsWith("/x/1/raw")),
          `the content restore ran: ${fetched.join(", ")}`,
        );
        assertEquals(await a.content(1), '{"by":"b1"}');
        await a.pushUnlocked();
      } finally {
        await a.close();
      }
      assert(
        remoteBodies(c.remote, c.modelId).includes('{"by":"b1"}'),
        "the datastore keeps the new holder's version 1",
      );
    }, { durableA: true });
  });
}

function remoteVersions(remote: InMemoryRemote, modelId: string): number[] {
  return [...remote.files().keys()]
    .filter((key) =>
      key.includes(modelId) && /\/x\/\d+\/metadata\.yaml$/.test(key)
    )
    .map((key) => Number(key.split("/").at(-2)))
    .sort((p, q) => p - q);
}

/**
 * LogTape's configuration is process-global, so the normal setup is restored
 * afterwards
 */
async function warningsDuring(fn: () => Promise<void>): Promise<string[]> {
  const captured: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      { category: [], lowestLevel: "warning", sinks: ["capture"] },
      { category: ["logtape", "meta"], lowestLevel: "fatal", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await initializeLogging({ _reset: true });
  }
  return captured.map((record) =>
    record.message.map((part) => typeof part === "string" ? part : String(part))
      .join("")
  );
}

async function marksUnderName(
  remote: InMemoryRemote,
  repoDir: string,
  nameDir: string,
): Promise<string[]> {
  const cache = join(repoDir, ".test-cache");
  const nameRel = relative(cache, nameDir).split(SEPARATOR).join("/");
  const { marked } = await remote.pendingPush(cache);
  return marked.filter((rel) =>
    rel === nameRel || rel.startsWith(`${nameRel}/`)
  );
}

// a refused push leaves its paths marked, the data-name directory included; a
// later push would delete the new holder's versions the cache lacks, so the
// discard clears those marks once the restore matches
for (const twoPhaseSync of [true, false]) {
  for (const later of ["push", "pull then push"] as const) {
    const sync = (
      a: { pushUnlocked(): Promise<void>; syncUnlocked(): Promise<void> },
    ) => later === "push" ? a.pushUnlocked() : a.syncUnlocked();

    Deno.test(`acquireModelLocks: a refusal whose refresh pull fails keeps every version the other run wrote, and its latest marker, through a later ${later} (swamp-club#4091, twoPhaseSync=${twoPhaseSync})`, async () => {
      await withClones(twoPhaseSync, async (c) => {
        const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
        try {
          c.locks.breakglass(c.modelId);
          const b = await lockAndSave(c.repoB, c.modelId, '{"by":"b1"}', {
            more: ['{"by":"b2"}', '{"by":"b3"}'],
          });
          try {
            await b.flush();
          } finally {
            await b.close();
          }
          c.remote.failNext("pull");
          await assertRejects(() => a.flush(), ModelLockLostError);
          assertEquals(
            await marksUnderName(c.remote, c.repoA, await a.nameDir()),
            [],
          );
          await sync(a);
        } finally {
          await a.close();
        }
        assertEquals(remoteVersions(c.remote, c.modelId), [1, 2, 3]);
        assertEquals(remoteLatest(c.remote, c.modelId), ["3"]);
      });
    });

    Deno.test(`acquireModelLocks: a version the other run pushes after the refusal survives a later ${later}, and the refused clone's next write is still pushed (swamp-club#4091, twoPhaseSync=${twoPhaseSync})`, async () => {
      await withClones(twoPhaseSync, async (c) => {
        const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
        try {
          c.locks.breakglass(c.modelId);
          await saveAndPush(c.repoB, c.modelId, '{"by":"b1"}');
          await assertRejects(() => a.flush(), ModelLockLostError);
          assertEquals(await saveAndPush(c.repoB, c.modelId, '{"by":"b2"}'), 2);
          await sync(a);
        } finally {
          await a.close();
        }
        assertEquals(remoteVersions(c.remote, c.modelId), [1, 2]);
        assertEquals(remoteLatest(c.remote, c.modelId), ["2"]);

        assertEquals(await saveAndPush(c.repoA, c.modelId, '{"by":"a2"}'), 3);
        assertEquals(remoteVersions(c.remote, c.modelId), [1, 2, 3]);
        assertEquals(remoteLatest(c.remote, c.modelId), ["3"]);
        assertEquals(
          remoteBodies(c.remote, c.modelId).sort(),
          ['{"by":"a2"}', '{"by":"b1"}', '{"by":"b2"}'],
        );
      });
    });
  }

  Deno.test(`acquireModelLocks: with clearDirty, a refusal gives no warning about marks it could not clear (swamp-club#4091, twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        const warnings = await warningsDuring(async () => {
          await assertRejects(() => a.flush(), ModelLockLostError);
        });
        assertEquals(
          warnings.filter((text) => text.includes("clear the dirty marks")),
          [],
        );
      } finally {
        await a.close();
      }
    });
  });

  Deno.test(`acquireModelLocks: a refusal whose restore cannot read the datastore keeps the marks its writes left (swamp-club#4091, twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        c.remote.failNext("fetch");
        await assertRejects(() => a.flush(), ModelLockLostError);
        const nameDir = await a.nameDir();
        assert(
          (await marksUnderName(c.remote, c.repoA, nameDir)).length > 0,
          "the marks stay when the restore did not match the datastore",
        );
        assertEquals(
          c.remote.ops().filter((op) => op.op === "clearDirty"),
          [],
        );
      } finally {
        await a.close();
      }
    });
  });

  Deno.test(`acquireModelLocks: without clearDirty, a refusal leaves its marks as before and warns once, naming the data name, that a later push can delete the other run's versions (swamp-club#4091, twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        const warnings = (await warningsDuring(async () => {
          await assertRejects(() => a.flush(), ModelLockLostError);
        })).filter((text) => text.includes("clear the dirty marks"));
        assertEquals(warnings.length, 1, warnings.join("\n"));
        assertStringIncludes(warnings[0], `${c.modelId}/x`);
        assertStringIncludes(
          warnings[0],
          "a later push from this checkout can delete or overwrite the versions the other run wrote there",
        );
        assertStringIncludes(warnings[0], "Updating the datastore extension");
        assertEquals(await a.localVersions(), [1]);
        assert(
          (await marksUnderName(c.remote, c.repoA, await a.nameDir())).length >
            0,
        );
      } finally {
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
    }, { noClearA: true });
  });
}

// without fetchContent nothing is restored, yet the marks the refused writes
// left still go, so a later push cannot delete the other run's copy
for (const twoPhaseSync of [true, false]) {
  for (const later of ["push", "pull then push"] as const) {
    const sync = (
      a: { pushUnlocked(): Promise<void>; syncUnlocked(): Promise<void> },
    ) => later === "push" ? a.pushUnlocked() : a.syncUnlocked();

    Deno.test(`acquireModelLocks: without fetchContent, a refusal whose refresh pull fails clears its marks with no warning, and the other run's version and latest marker survive a later ${later} (twoPhaseSync=${twoPhaseSync})`, async () => {
      await withClones(twoPhaseSync, async (c) => {
        const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
        try {
          c.locks.breakglass(c.modelId);
          await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
          c.remote.failNext("pull");
          const warnings = await warningsDuring(async () => {
            await assertRejects(() => a.flush(), ModelLockLostError);
          });
          assertEquals(
            warnings.filter((text) => text.includes("dirty marks")),
            [],
          );
          assertEquals(
            await marksUnderName(c.remote, c.repoA, await a.nameDir()),
            [],
          );
          assertEquals(
            c.remote.ops().filter((op) => op.op === "clearDirty").length,
            1,
          );
          await sync(a);
        } finally {
          await a.close();
        }
        assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
        assertEquals(remoteLatest(c.remote, c.modelId), ["1"]);

        assertEquals(await saveAndPush(c.repoA, c.modelId, '{"by":"a2"}'), 2);
        assertEquals(
          remoteBodies(c.remote, c.modelId).sort(),
          ['{"by":"a2"}', '{"by":"b"}'],
        );
        assertEquals(remoteLatest(c.remote, c.modelId), ["2"]);
      }, { noFetchA: true });
    });
  }

  Deno.test(`acquireModelLocks: without fetchContent, a refusal that rewrites the local latest marker to an earlier version leaves the other run's latest on the datastore, and a pull brings it back (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      assertEquals(await saveAndPush(c.repoA, c.modelId, '{"by":"a0"}'), 1);
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        assertEquals(a.version, 2);
        c.locks.breakglass(c.modelId);
        assertEquals(await saveAndPush(c.repoB, c.modelId, '{"by":"b"}'), 2);
        c.remote.failNext("pull");
        await assertRejects(() => a.flush(), ModelLockLostError);
        assertEquals(await localLatest(await a.nameDir()), "1");
        await a.pushUnlocked();
        assertEquals(
          remoteBodies(c.remote, c.modelId).sort(),
          ['{"by":"a0"}', '{"by":"b"}'],
        );
        assertEquals(remoteLatest(c.remote, c.modelId), ["2"]);
        await a.syncUnlocked();
        assertEquals(await a.localVersions(), [1, 2]);
        assertEquals(await a.content(2), '{"by":"b"}');
      } finally {
        await a.close();
      }
      assertEquals(remoteLatest(c.remote, c.modelId), ["2"]);
    }, { noFetchA: true });
  });

  Deno.test(`acquireModelLocks: without fetchContent, a refusal whose refresh pull succeeds clears its marks, keeps the other run's version in the cache, and a later push leaves the datastore as that run wrote it (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        await assertRejects(() => a.flush(), ModelLockLostError);
        assertEquals(
          await marksUnderName(c.remote, c.repoA, await a.nameDir()),
          [],
        );
        assertEquals(await a.localVersions(), [1]);
        assertEquals(await a.content(1), '{"by":"b"}');
        await a.pushUnlocked();
      } finally {
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
      assertEquals(remoteLatest(c.remote, c.modelId), ["1"]);
    }, { noFetchA: true });
  });

  Deno.test(`acquireModelLocks: without fetchContent, a lock that cannot be read discards the run's version and clears its marks, so a later push keeps the version another run pushed (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        c.locks.inspectFault = () =>
          Promise.reject(new Error("getObject timed out after 30000ms"));
        const error = await assertRejects(
          () => a.flush(),
          ModelLockLostError,
        );
        assertEquals(error.unconfirmed, true);
        c.locks.inspectFault = undefined;
        assertEquals(await a.localVersions(), []);
        assertEquals(
          await marksUnderName(c.remote, c.repoA, await a.nameDir()),
          [],
        );
        await a.pushUnlocked();
      } finally {
        c.locks.inspectFault = undefined;
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"b"}']);
      assertEquals(remoteLatest(c.remote, c.modelId), ["1"]);
    }, { noFetchA: true });
  });

  Deno.test(`acquireModelLocks: with neither fetchContent nor clearDirty, a refusal keeps its marks and warns once (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.breakglass(c.modelId);
        await saveAndPush(c.repoB, c.modelId, '{"by":"b"}');
        c.remote.failNext("pull");
        const warnings = (await warningsDuring(async () => {
          await assertRejects(() => a.flush(), ModelLockLostError);
        })).filter((text) => text.includes("clear the dirty marks"));
        assertEquals(warnings.length, 1, warnings.join("\n"));
        assertStringIncludes(warnings[0], `${c.modelId}/x`);
        assert(
          (await marksUnderName(c.remote, c.repoA, await a.nameDir())).length >
            0,
        );
      } finally {
        await a.close();
      }
    }, { noFetchA: true, noClearA: true });
  });
}

const SHORT_SYNC_TIMEOUT = { SWAMP_DATASTORE_SYNC_TIMEOUT_MS: "300" };

// a lock that cannot be read at push may have been taken over, so the run's
// versions are discarded as for a lost lock: a failed run leaves no data
for (const twoPhaseSync of [true, false]) {
  Deno.test(`acquireModelLocks: a lock that cannot be read at push discards the run's version, and a later sync sends none of it (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.remote.offline(true);
        c.locks.inspectFault = () =>
          Promise.reject(new Error("getObject timed out after 30000ms"));
        const error = await assertRejects(
          () => a.flush(),
          ModelLockLostError,
        );
        assertEquals(error.code, "model_lock_lost");
        assertEquals(error.unconfirmed, true);
        assertEquals(error.lost.map((l) => l.modelId), [c.modelId]);
        assertStringIncludes(error.message, "getObject timed out");
        assertEquals(await a.localVersions(), []);
        c.locks.inspectFault = undefined;
        c.remote.offline(false);
        await a.syncUnlocked();
      } finally {
        c.locks.inspectFault = undefined;
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), []);
    });
  });

  Deno.test(`acquireModelLocks: a lock read that outlives the sync deadline discards the run's version, and the abandoned check stops when the read returns (twoPhaseSync=${twoPhaseSync})`, async () => {
    // the deadline is read when the locks are taken
    await withMockedEnv(
      SHORT_SYNC_TIMEOUT,
      () =>
        withClones(twoPhaseSync, async (c) => {
          const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
          const read = Promise.withResolvers<LockInfo | null>();
          let lockReadAfterDeadline = false;
          try {
            const held = [...c.locks.entries.values()][0];
            c.locks.inspectFault = () => read.promise;
            const error = await assertRejects(
              () => a.flush(),
              ModelLockLostError,
            );
            assertEquals(error.unconfirmed, true);
            assertStringIncludes(
              error.message,
              "the push timed out after 300ms",
            );
            assertEquals(error.message.includes("lock release --force"), false);
            assertEquals(await a.localVersions(), []);

            // the abandoned attempt must not go on to compare, stage or upload
            read.resolve(
              new Proxy(held, {
                get(target, prop, receiver) {
                  // resolving a promise with an object reads its then
                  if (prop !== "then") lockReadAfterDeadline = true;
                  return Reflect.get(target, prop, receiver);
                },
              }),
            );
            await read.promise;
            // one task turn runs every microtask the resumed check queues
            await new Promise((resolve) => setTimeout(resolve, 0));
            assertEquals(lockReadAfterDeadline, false);
            c.locks.inspectFault = undefined;
            await a.syncUnlocked();
          } finally {
            c.locks.inspectFault = undefined;
            read.resolve(null);
            await a.close();
          }
          assertEquals(remoteBodies(c.remote, c.modelId), []);
        }),
    );
  });

  Deno.test(`acquireModelLocks: a lock that cannot be read discards the run's version under the sync gate, as a lost lock's discard is (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const gated: Array<{ kind: string; before: number[]; after: number[] }> =
        [];
      let localVersions: () => Promise<number[]> = () => Promise.resolve([]);
      const wrapSync: SyncCallWrapper = async (fn, kind) => {
        const entry: (typeof gated)[number] = {
          kind,
          before: await localVersions(),
          after: [],
        };
        gated.push(entry);
        try {
          return await fn();
        } finally {
          entry.after = await localVersions();
        }
      };
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
        wrapSync,
      });
      localVersions = a.localVersions;
      try {
        c.locks.inspectFault = () =>
          Promise.reject(new Error("getObject timed out after 30000ms"));
        await assertRejects(() => a.flush(), ModelLockLostError);
        const pushes = gated.filter((g) => g.kind !== "pull");
        const last = pushes[pushes.length - 1];
        assert(pushes.length >= 2, "the discard takes the gate again");
        assertEquals(last.before, [a.version], "the version was still here");
        assertEquals(last.after, [], "the gated call discarded it");
      } finally {
        c.locks.inspectFault = undefined;
        await a.close();
      }
    });
  });

  Deno.test(`acquireModelLocks: a push with no versions whose lock cannot be read fails with the read's error and claims no discard (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        c.locks.inspectFault = () =>
          Promise.reject(new Error("getObject timed out after 30000ms"));
        const error = await assertRejects(() => a.flushNothing());
        assert(
          !(error instanceof ModelLockLostError),
          `nothing was discarded, so the read's error stands: ${error}`,
        );
        assertStringIncludes(String(error), "getObject timed out");
        assertEquals(await a.localVersions(), [a.version]);
      } finally {
        c.locks.inspectFault = undefined;
        await a.close();
      }
    });
  });

  Deno.test(`acquireModelLocks: a push that confirmed its lock and then failed keeps the run's version for a later locked publish (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
        dataIds: true,
      });
      try {
        c.remote.failNext(twoPhaseSync ? "prepare" : "push");
        const error = await assertRejects(() => a.flush());
        assert(
          !(error instanceof ModelLockLostError),
          `a confirmed lock is not refused: ${error}`,
        );
        assertEquals(await a.localVersions(), [a.version]);
        assertEquals(await recordedVersions(a.cachePath), [a.version]);
        // the failed push also left its run's marker abandoned
        assertEquals(
          await a.publishRecorded(),
          { published: 1, dropped: 0, left: 0, runsSettled: 1, runsLeft: 0 },
        );
        assertEquals(await recordedVersions(a.cachePath), []);
      } finally {
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), ['{"by":"a"}']);
    });
  });

  Deno.test(`acquirePublishLocksOrDefer: a read run's publish whose lock cannot be read discards its version (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
        publish: true,
      });
      try {
        c.locks.inspectFault = () =>
          Promise.reject(new Error("getObject timed out after 30000ms"));
        const error = await assertRejects(
          () => a.flush(),
          ModelLockLostError,
        );
        assertEquals(error.unconfirmed, true);
        assertEquals(await a.localVersions(), []);
        c.locks.inspectFault = undefined;
        await a.syncUnlocked();
      } finally {
        c.locks.inspectFault = undefined;
        await a.close();
      }
      assertEquals(remoteBodies(c.remote, c.modelId), []);
    });
  });

  Deno.test(`acquireModelLocks: a deadline during a lost lock's discard does not discard again as an unconfirmed lock (twoPhaseSync=${twoPhaseSync})`, async () => {
    const gate = Promise.withResolvers<void>();
    let fetchesHeld = 0;
    const holdFetches = (service: InMemorySyncService) =>
      new Proxy(service, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== "fetchContent" || typeof value !== "function") {
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (...args: unknown[]) => {
            fetchesHeld++;
            await gate.promise;
            return await value.apply(target, args);
          };
        },
      });
    try {
      await withMockedEnv(
        SHORT_SYNC_TIMEOUT,
        () =>
          withClones(twoPhaseSync, async (c) => {
            const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
            try {
              c.locks.breakglass(c.modelId);
              const error = await assertRejects(() => a.flush());
              assert(
                fetchesHeld > 0,
                "the lost lock's discard should be running",
              );
              assert(
                error instanceof SyncTimeoutError,
                `the deadline is reported as such: ${error}`,
              );
            } finally {
              gate.resolve();
              await a.close();
            }
          }, { wrapA: holdFetches }),
      );
    } finally {
      gate.resolve();
    }
  });
}

/** a checkout opened without a model lock or a pull, as datastore sync opens it */
async function openUnlocked(repoDir: string) {
  const ctx: Unlocked = await requireInitializedRepoUnlocked({
    repoDir,
    outputMode: "json",
  });
  return {
    pushUnlocked: async () => {
      await ctx.syncService!.pushChanged();
    },
    publishRecorded: () =>
      publishRecordedVersions({
        repoDir,
        datastoreConfig: ctx.datastoreConfig,
        syncService: ctx.syncService,
        repoContext: ctx.repoContext,
      }),
    // the coordinator is process-wide here, so flushing it would release the
    // other clone's locks too
    close: () => {
      ctx.repoContext.catalogStore.close();
      return Promise.resolve();
    },
  };
}

async function recordedVersions(cachePath: string): Promise<number[]> {
  return (await readPendingPublishes(cachePath))
    .flatMap((r) => r.versions.map((v) => v.version))
    .sort((p, q) => p - q);
}

function remoteBody(
  remote: InMemoryRemote,
  modelId: string,
  version: number,
): string | undefined {
  for (const [key, bytes] of remote.files()) {
    if (key.includes(modelId) && key.endsWith(`/x/${version}/raw`)) {
      return new TextDecoder().decode(bytes);
    }
  }
  return undefined;
}

/**
 * holds clone A's uploads until released; the held call ignores the abort
 * signal, as an extension that does not honour it would
 */
function holdUploads(options: { landFirst?: boolean } = {}) {
  const gate = Promise.withResolvers<void>();
  const state = { armed: false, fail: false, inflight: [] as Promise<void>[] };
  const wrap = (service: InMemorySyncService) =>
    new Proxy(service, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop !== "pushChanged" && prop !== "preparePush") {
          return value.bind(target);
        }
        return (...args: unknown[]) => {
          if (!state.armed) return value.apply(target, args);
          // landFirst uploads now and gates only its result: no overrun race
          const landed: Promise<unknown> | undefined = options.landFirst
            ? value.apply(target, args)
            : undefined;
          landed?.catch(() => {});
          const upload = (async () => {
            await gate.promise;
            if (state.fail) throw new Error("upload failed");
            return await (landed ?? value.apply(target, args));
          })();
          state.inflight.push(upload.then(() => {}, () => {}));
          return upload;
        };
      },
    });
  return { gate, state, wrap };
}

/** onWarning sees each warning as it is logged, not after fn returns */
async function onWarnings(
  onWarning: (message: string) => void,
  fn: () => Promise<void>,
): Promise<string[]> {
  const seen: string[] = [];
  await configure({
    sinks: {
      watch: (record: LogRecord) => {
        const message = record.message
          .map((part) => typeof part === "string" ? part : String(part))
          .join("");
        seen.push(message);
        onWarning(message);
      },
    },
    loggers: [
      { category: [], lowestLevel: "warning", sinks: ["watch"] },
      { category: ["logtape", "meta"], lowestLevel: "fatal", sinks: [] },
    ],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await initializeLogging({ _reset: true });
  }
  return seen;
}

const PASSED_DEADLINE = "passed its deadline";

for (const twoPhaseSync of [true, false]) {
  Deno.test(`acquireModelLocks: a push past its deadline holds the lock until its upload lands; a whole late push counts as published and the next run reads that version (twoPhaseSync=${twoPhaseSync})`, async () => {
    const held = holdUploads({ landFirst: true });
    try {
      await withMockedEnv(
        SHORT_SYNC_TIMEOUT,
        () =>
          withClones(twoPhaseSync, async (c) => {
            await saveAndPush(c.repoA, c.modelId, '{"by":"base"}');
            held.state.armed = true;
            const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
              dataIds: true,
            });
            let lockedAtDeadline: boolean | undefined;
            try {
              const warnings = await onWarnings((message) => {
                if (!message.includes(PASSED_DEADLINE)) return;
                lockedAtDeadline = [...c.locks.entries.keys()]
                  .some((k) => k.includes(c.modelId));
                held.gate.resolve();
              }, async () => {
                if (twoPhaseSync) {
                  // the upload landed late but its commit never ran
                  await assertRejects(() => a.flush(), SyncTimeoutError);
                } else {
                  await a.flush();
                }
              });
              if (!twoPhaseSync) {
                assert(
                  warnings.some((w) =>
                    w.includes("finished after its deadline")
                  ),
                  `the late publish is reported: ${warnings}`,
                );
              }
            } finally {
              held.gate.resolve();
              await a.close();
            }
            assertEquals(lockedAtDeadline, true);
            assertEquals(
              await recordedVersions(join(c.repoA, ".test-cache")),
              twoPhaseSync ? [a.version] : [],
            );
            if (twoPhaseSync) return;
            const b = await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
            try {
              await b.flush();
            } finally {
              await b.close();
            }
            assertEquals(b.version, a.version + 1);
            assertEquals(
              remoteBody(c.remote, c.modelId, a.version),
              '{"by":"a"}',
            );
            assertEquals(
              remoteBody(c.remote, c.modelId, b.version),
              '{"by":"b"}',
            );
          }, { wrapA: held.wrap }),
      );
    } finally {
      held.gate.resolve();
      await Promise.all(held.state.inflight);
    }
  });

  Deno.test(`acquireModelLocks: a push still running a further deadline later releases the lock and says a late upload may land (twoPhaseSync=${twoPhaseSync})`, async () => {
    const held = holdUploads();
    try {
      await withMockedEnv(
        SHORT_SYNC_TIMEOUT,
        () =>
          withClones(twoPhaseSync, async (c) => {
            held.state.armed = true;
            const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
              dataIds: true,
            });
            try {
              const warnings = await onWarnings(() => {}, async () => {
                await assertRejects(() => a.flush(), SyncTimeoutError);
              });
              assert(
                warnings.some((w) => w.includes("is still running")),
                `the release is reported: ${warnings}`,
              );
            } finally {
              await a.close();
            }
            assertEquals(
              [...c.locks.entries.keys()].some((k) => k.includes(c.modelId)),
              false,
            );
            assertEquals(await recordedVersions(join(c.repoA, ".test-cache")), [
              1,
            ]);
          }, { wrapA: held.wrap }),
      );
    } finally {
      held.gate.resolve();
      await Promise.all(held.state.inflight);
    }
  });

  Deno.test(`acquireModelLocks: a push past its deadline holds its lock for half the sync timeout, not a second full timeout, then releases it (twoPhaseSync=${twoPhaseSync})`, async () => {
    const held = holdUploads();
    try {
      await withMockedEnv(
        { SWAMP_DATASTORE_SYNC_TIMEOUT_MS: "4000" },
        () =>
          withClones(twoPhaseSync, async (c) => {
            held.state.armed = true;
            const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
              dataIds: true,
            });
            try {
              const warnings = await onWarnings(() => {}, async () => {
                await assertRejects(() => a.flush(), SyncTimeoutError);
              });
              assert(
                warnings.some((w) =>
                  w.includes("passed its deadline; holding its locks up to 2s")
                ),
                `the hold is half the 4 s timeout: ${warnings}`,
              );
              assert(
                warnings.some((w) =>
                  w.includes("is still running 2s after its deadline")
                ),
                `the release follows the hold: ${warnings}`,
              );
            } finally {
              await a.close();
            }
            assertEquals(
              [...c.locks.entries.keys()].some((k) => k.includes(c.modelId)),
              false,
            );
          }, { wrapA: held.wrap }),
      );
    } finally {
      held.gate.resolve();
      await Promise.all(held.state.inflight);
    }
  });

  for (const later of ["unlocked push", "datastore sync", "locked run"]) {
    Deno.test(`acquireModelLocks: a version whose push failed past its deadline is kept, and a later ${later} from that clone leaves the version another clone wrote under its number (twoPhaseSync=${twoPhaseSync})`, async () => {
      const held = holdUploads();
      held.state.fail = true;
      try {
        await withMockedEnv(
          SHORT_SYNC_TIMEOUT,
          () =>
            withClones(twoPhaseSync, async (c) => {
              await saveAndPush(c.repoA, c.modelId, '{"by":"base"}');
              held.state.armed = true;
              const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
                dataIds: true,
              });
              try {
                await onWarnings((message) => {
                  if (message.includes(PASSED_DEADLINE)) held.gate.resolve();
                }, async () => {
                  await assertRejects(() => a.flush(), SyncTimeoutError);
                });
                assertEquals(await a.localVersions(), [1, a.version]);
                assertEquals(await recordedVersions(a.cachePath), [a.version]);
              } finally {
                await a.close();
              }
              held.state.armed = false;

              const b = await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
              try {
                await b.flush();
              } finally {
                await b.close();
              }
              assertEquals(b.version, a.version);

              if (later === "unlocked push") {
                const again = await openUnlocked(c.repoA);
                try {
                  await again.pushUnlocked();
                } finally {
                  await again.close();
                }
              } else if (later === "datastore sync") {
                const again = await openUnlocked(c.repoA);
                try {
                  await again.publishRecorded();
                  await again.pushUnlocked();
                } finally {
                  await again.close();
                }
              } else {
                const next = await lockAndSave(
                  c.repoA,
                  c.modelId,
                  '{"by":"a2"}',
                  {
                    dataIds: true,
                  },
                );
                try {
                  await next.flush().catch(() => {});
                } finally {
                  await next.close();
                }
              }
              assertEquals(
                remoteBody(c.remote, c.modelId, b.version),
                '{"by":"b"}',
              );
            }, { wrapA: held.wrap }),
        );
      } finally {
        held.gate.resolve();
        await Promise.all(held.state.inflight);
      }
    });
  }

  Deno.test(`publishRecordedVersions: a run that died mid-push leaves a record, and datastore sync publishes it under the lock without sending it over another clone's version (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      await saveAndPush(c.repoA, c.modelId, '{"by":"base"}');
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
        dataIds: true,
      });
      try {
        // what a lock push writes before its first attempt
        await recordPendingPublish(a.cachePath, a.written);
        await a.abandon();
      } finally {
        await a.close();
      }
      const b = await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
      try {
        await b.flush();
      } finally {
        await b.close();
      }
      assertEquals(b.version, a.version);

      const sync = await openUnlocked(c.repoA);
      try {
        assertEquals(await sync.publishRecorded(), {
          published: 0,
          dropped: 1,
          left: 0,
        });
        await sync.pushUnlocked();
      } finally {
        await sync.close();
      }
      assertEquals(remoteBody(c.remote, c.modelId, b.version), '{"by":"b"}');
      assertEquals(await recordedVersions(join(c.repoA, ".test-cache")), []);
    });
  });

  Deno.test(`publishRecordedVersions: a behavior another run holds keeps its record and its marks, and is reported left (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      await saveAndPush(c.repoA, c.modelId, '{"by":"base"}');
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
        dataIds: true,
      });
      try {
        await recordPendingPublish(a.cachePath, a.written);
        await a.abandon();
      } finally {
        await a.close();
      }
      const marked = await marksUnderName(c.remote, c.repoA, a.nameDir());
      const holder = await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
      try {
        const sync = await openUnlocked(c.repoA);
        try {
          assertEquals(await sync.publishRecorded(), {
            published: 0,
            dropped: 0,
            left: 1,
            leftBehaviors: [`${modelType.normalized}/${c.modelId}`],
          });
        } finally {
          await sync.close();
        }
        await holder.flush();
      } finally {
        await holder.close();
      }
      assertEquals(await recordedVersions(join(c.repoA, ".test-cache")), [
        a.version,
      ]);
      assertEquals(
        await marksUnderName(c.remote, c.repoA, a.nameDir()),
        marked,
      );
    });
  });

  Deno.test(`publishRecordedVersions: a failed run's two versions of one data name both reach the datastore (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const run = await lockAndSave(c.repoA, c.modelId, '{"by":"a1"}', {
        dataIds: true,
        more: ['{"by":"a2"}'],
      });
      try {
        c.remote.failNext(twoPhaseSync ? "prepare" : "push");
        await assertRejects(() => run.flush());
      } finally {
        await run.close();
      }
      const versions = run.written.map((w) => w.version);
      assertEquals(
        await recordedVersions(join(c.repoA, ".test-cache")),
        versions,
      );
      const sync = await openUnlocked(c.repoA);
      try {
        assertEquals(await sync.publishRecorded(), {
          published: 2,
          dropped: 0,
          left: 0,
          runsSettled: 1,
          runsLeft: 0,
        });
      } finally {
        await sync.close();
      }
      assertEquals(remoteBody(c.remote, c.modelId, versions[0]), '{"by":"a1"}');
      assertEquals(remoteBody(c.remote, c.modelId, versions[1]), '{"by":"a2"}');
    });
  });

  Deno.test(`publishRecordedVersionsBeforeSync: with no records it publishes nothing, and its timeout override bounds the publish (twoPhaseSync=${twoPhaseSync})`, async () => {
    const held = holdUploads();
    try {
      await withMockedEnv(
        { SWAMP_DATASTORE_SYNC_TIMEOUT_MS: "3600000" },
        () =>
          withClones(twoPhaseSync, async (c) => {
            assertEquals(
              await publishRecordedVersionsBeforeSync({
                repoDir: c.repoA,
                outputMode: "json",
              }),
              { published: 0, dropped: 0, left: 0 },
            );
            const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
              dataIds: true,
            });
            try {
              await recordPendingPublish(a.cachePath, a.written);
              await a.abandon();
            } finally {
              await a.close();
            }
            assertEquals(await unpublishedOnCheckout(c.repoA), {
              recordedVersions: 1,
              abandonedRuns: 0,
            });
            held.state.armed = true;
            let outcome: unknown;
            // the upload stays held past the overrun bound, so neither variant
            // races it; a late publish has its own test
            const warnings = await onWarnings(() => {}, async () => {
              outcome = await publishRecordedVersionsBeforeSync({
                repoDir: c.repoA,
                outputMode: "json",
                syncTimeoutMsOverride: 300,
              });
            });
            assert(
              warnings.some((w) => w.includes(PASSED_DEADLINE)),
              `the override, not the hour-long default, bounded the push: ${warnings}`,
            );
            assertEquals(outcome, {
              published: 0,
              dropped: 0,
              left: 1,
              leftBehaviors: [`${modelType.normalized}/${c.modelId}`],
            });
          }, { wrapA: held.wrap }),
      );
    } finally {
      held.gate.resolve();
      await Promise.all(held.state.inflight);
    }
  });
}

Deno.test("acquireModelLocks: a push that finishes after its deadline on a datastore the publish check cannot read still fails and keeps its record", async () => {
  const held = holdUploads();
  try {
    await withMockedEnv(
      SHORT_SYNC_TIMEOUT,
      () =>
        withClones(false, async (c) => {
          held.state.armed = true;
          const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
            dataIds: true,
          });
          try {
            await onWarnings((message) => {
              if (message.includes(PASSED_DEADLINE)) held.gate.resolve();
            }, async () => {
              await assertRejects(() => a.flush(), SyncTimeoutError);
            });
            assertEquals(await recordedVersions(a.cachePath), [a.version]);
          } finally {
            await a.close();
          }
        }, { wrapA: held.wrap, noFetchA: true }),
    );
  } finally {
    held.gate.resolve();
    await Promise.all(held.state.inflight);
  }
});

Deno.test("acquireModelLocks: a push with no versions that finishes after its deadline still fails, since no publish check follows it", async () => {
  const held = holdUploads();
  try {
    await withMockedEnv(
      SHORT_SYNC_TIMEOUT,
      () =>
        withClones(false, async (c) => {
          held.state.armed = true;
          const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
          try {
            await onWarnings((message) => {
              if (message.includes(PASSED_DEADLINE)) held.gate.resolve();
            }, async () => {
              await assertRejects(() => a.flushNothing(), SyncTimeoutError);
            });
          } finally {
            await a.close();
          }
        }, { wrapA: held.wrap }),
    );
  } finally {
    held.gate.resolve();
    await Promise.all(held.state.inflight);
  }
});

for (const twoPhaseSync of [true, false]) {
  Deno.test(`publishRecordedVersions: a republish that fails leaves the recorded version unmarked, so an unlocked push keeps the version another clone then writes (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      await saveAndPush(c.repoA, c.modelId, '{"by":"base"}');
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
        dataIds: true,
      });
      try {
        c.remote.failNext(twoPhaseSync ? "prepare" : "push");
        await assertRejects(() => a.flush());
      } finally {
        await a.close();
      }
      const sync = await openUnlocked(c.repoA);
      try {
        c.remote.failNext(twoPhaseSync ? "prepare" : "push");
        assertEquals((await sync.publishRecorded()).left, 1);
      } finally {
        await sync.close();
      }
      const b = await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
      try {
        await b.flush();
      } finally {
        await b.close();
      }
      assertEquals(b.version, a.version);
      const later = await openUnlocked(c.repoA);
      try {
        await later.pushUnlocked();
      } finally {
        await later.close();
      }
      assertEquals(remoteBody(c.remote, c.modelId, b.version), '{"by":"b"}');
    });
  });
}

/** what a killed run leaves: its marker names a lock nonce no lock holds */
async function leaveDeadRun(cachePath: string, modelId: string) {
  await writeRunMarker(cachePath, {
    modelType: modelType.normalized,
    modelId,
    pid: Deno.pid,
    host: "elsewhere",
    nonce: crypto.randomUUID(),
  });
}

async function markersOf(cachePath: string, modelId: string) {
  return (await readRunMarkers(cachePath)).filter((m) => m.modelId === modelId);
}

for (const twoPhaseSync of [true, false]) {
  Deno.test(`acquireModelLocks: a confirmed push removes the run's marker, a release with no push leaves none, and a failed push leaves it abandoned (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const cache = join(c.repoA, ".test-cache");
      await saveAndPush(c.repoA, c.modelId, '{"by":"a1"}');
      assertEquals(await markersOf(cache, c.modelId), []);
      const idle = await lockAndSave(c.repoA, c.modelId, '{"by":"idle"}');
      try {
        assertEquals((await markersOf(cache, c.modelId)).length, 1);
        await idle.abandon();
      } finally {
        await idle.close();
      }
      assertEquals(await markersOf(cache, c.modelId), []);
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a2"}');
      try {
        c.remote.failNext(twoPhaseSync ? "prepare" : "push");
        await assertRejects(() => a.flush());
      } finally {
        await a.close();
      }
      assertEquals(
        (await markersOf(cache, c.modelId)).map((m) => m.abandoned),
        [true],
      );
    });
  });

  Deno.test(`publishRecordedVersionsBeforeSync: a run that died during its method, before any push, is settled without sending its version over another clone's (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const cache = join(c.repoA, ".test-cache");
      await saveAndPush(c.repoA, c.modelId, '{"by":"base"}');
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        await a.abandon();
      } finally {
        await a.close();
      }
      await leaveDeadRun(cache, c.modelId);
      assertEquals(await unpublishedOnCheckout(c.repoA), {
        recordedVersions: 0,
        abandonedRuns: 1,
      });

      const b = await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
      try {
        await b.flush();
      } finally {
        await b.close();
      }
      assertEquals(b.version, a.version);

      const outcome = await publishRecordedVersionsBeforeSync({
        repoDir: c.repoA,
        outputMode: "json",
      });
      assertEquals(outcome.runsSettled, 1);
      assertEquals(outcome.runsLeft, 0);
      assertEquals(await markersOf(cache, c.modelId), []);
      const sync = await openUnlocked(c.repoA);
      try {
        await sync.pushUnlocked();
      } finally {
        await sync.close();
      }
      assertEquals(remoteBody(c.remote, c.modelId, b.version), '{"by":"b"}');
    });
  });

  Deno.test(`publishRecordedVersions: a recorded behavior and a dead run on another are settled in one lock set, so neither push sends the other's version unchecked (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const cache = join(c.repoA, ".test-cache");
      const killed = crypto.randomUUID();
      await saveAndPush(c.repoA, killed, '{"by":"base"}');
      const recorded = await lockAndSave(c.repoA, c.modelId, '{"by":"rec"}', {
        dataIds: true,
      });
      try {
        c.remote.failNext(twoPhaseSync ? "prepare" : "push");
        await assertRejects(() => recorded.flush());
      } finally {
        await recorded.close();
      }
      const dead = await lockAndSave(c.repoA, killed, '{"by":"a"}');
      try {
        await dead.abandon();
      } finally {
        await dead.close();
      }
      await leaveDeadRun(cache, killed);
      const b = await lockAndSave(c.repoB, killed, '{"by":"b"}');
      try {
        await b.flush();
      } finally {
        await b.close();
      }
      assertEquals(b.version, dead.version);

      const sync = await openUnlocked(c.repoA);
      try {
        const outcome = await sync.publishRecorded();
        assertEquals(outcome.left, 0);
        assertEquals(outcome.runsLeft, 0);
      } finally {
        await sync.close();
      }
      assertEquals(remoteBody(c.remote, killed, b.version), '{"by":"b"}');
      assertEquals(
        remoteBody(c.remote, c.modelId, recorded.version),
        '{"by":"rec"}',
      );
    });
  });

  Deno.test(`acquireModelLocks: a lock push on another behavior leaves a dead run's marker for datastore sync, and its full pull keeps the other clone's version (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const cache = join(c.repoA, ".test-cache");
      await saveAndPush(c.repoA, c.modelId, '{"by":"base"}');
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}');
      try {
        await a.abandon();
      } finally {
        await a.close();
      }
      await leaveDeadRun(cache, c.modelId);
      const b = await lockAndSave(c.repoB, c.modelId, '{"by":"b"}');
      try {
        await b.flush();
      } finally {
        await b.close();
      }
      await saveAndPush(c.repoA, crypto.randomUUID(), '{"by":"other"}');
      assertEquals((await markersOf(cache, c.modelId)).length, 1);
      assertEquals(remoteBody(c.remote, c.modelId, b.version), '{"by":"b"}');
    });
  });

  Deno.test(`unpublishedOnCheckout: a run still holding its lock is not counted, and once it is gone its record is (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const cache = join(c.repoA, ".test-cache");
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
        dataIds: true,
      });
      try {
        const [marker] = await markersOf(cache, c.modelId);
        assert(marker?.nonce !== undefined, "the marker names the lock nonce");
        await recordPendingPublish(cache, a.written, {
          pid: marker.pid,
          host: marker.host,
          nonce: marker.nonce,
        });
        assertEquals(await unpublishedOnCheckout(c.repoA), {
          recordedVersions: 0,
          abandonedRuns: 0,
        });
        await a.abandon();
      } finally {
        await a.close();
      }
      assertEquals(await unpublishedOnCheckout(c.repoA), {
        recordedVersions: 1,
        abandonedRuns: 0,
      });
    });
  });

  Deno.test(`unpublishedOnCheckout: a crashed run's lock left holding its nonce reads live only while its heartbeat would keep it inside the TTL (twoPhaseSync=${twoPhaseSync})`, async () => {
    await withClones(twoPhaseSync, async (c) => {
      const cache = join(c.repoA, ".test-cache");
      const a = await lockAndSave(c.repoA, c.modelId, '{"by":"a"}', {
        dataIds: true,
      });
      const key = [...c.locks.entries.keys()].find((k) =>
        k.includes(c.modelId)
      );
      assert(key !== undefined, "the run holds the behavior lock");
      const held = c.locks.entries.get(key)!;
      const [marker] = await markersOf(cache, c.modelId);
      await recordPendingPublish(cache, a.written, {
        pid: marker.pid,
        host: "elsewhere",
        nonce: marker.nonce,
      });
      // a crash releases nothing: the lock file stays with the run's nonce
      await a.close();
      try {
        c.locks.entries.set(key, held);
        const remote = {
          ...marker,
          host: "elsewhere",
        };
        await writeRunMarker(cache, {
          modelType: remote.modelType,
          modelId: remote.modelId,
          pid: remote.pid,
          host: remote.host,
          nonce: remote.nonce,
        });
        assertEquals(await unpublishedOnCheckout(c.repoA), {
          recordedVersions: 0,
          abandonedRuns: 0,
        });
        c.locks.entries.set(key, {
          ...held,
          acquiredAt: new Date(Date.now() - held.ttlMs - 1_000).toISOString(),
        });
        assertEquals(await unpublishedOnCheckout(c.repoA), {
          recordedVersions: 1,
          abandonedRuns: 1,
        });
      } finally {
        c.locks.entries.delete(key);
      }
    });
  });
}

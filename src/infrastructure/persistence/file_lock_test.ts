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

import { LOCK_QUEUES_DIR } from "../../domain/datastore/datastore_config.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { basename, join } from "@std/path";
import { configure, type LogRecord } from "@logtape/logtape";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  classifyLockCreateError,
  createLockFileExclusive,
  FileLock,
  fsLockFileOps,
  type LockFileOps,
  nextBackoffSleep,
  reclaimClaimName,
} from "./file_lock.ts";
import {
  formatTicketName,
  fsLockQueueOps,
  lockQueueDir,
  ownHostIdHash,
} from "./lock_queue.ts";
import type { LockInfo } from "../../domain/datastore/distributed_lock.ts";
import {
  lockSkipping,
  LockTimeoutError,
  MAX_LOCK_SKIPPING,
} from "../../domain/datastore/distributed_lock.ts";
import { localProcess } from "../datastore_v3/process_identity.ts";
import { initializeLogging } from "../logging/logger.ts";
import { withDiagnosticArea } from "../../domain/diagnostics/diagnostic_phase.ts";
import {
  diagnosticPhases,
  findSpan,
  withObservedSpans,
} from "../tracing/span_test_helpers.ts";

const capturedLogRecords: LogRecord[] = [];

await initializeLogging({});

async function withTempDir(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-lock-test-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("FileLock - acquire and release", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    await lock.acquire();

    const info = await lock.inspect();
    assertEquals(info !== null, true);
    assertEquals(info!.pid, Deno.pid);
    assertEquals(info!.ttlMs, 5000);

    await lock.release();

    const afterRelease = await lock.inspect();
    assertEquals(afterRelease, null);
  });
});

Deno.test("FileLock: with syncCreatedDirectories, creates a nested lock directory for acquire and tryAcquire", async () => {
  await withTempDir(async (dir) => {
    for (const take of ["acquire", "tryAcquire"] as const) {
      const lock = new FileLock(dir, {
        lockKey: `data/@e2e/${take}/m1/.lock`,
        ttlMs: 5000,
        syncCreatedDirectories: true,
      });
      assertEquals(lock.syncCreatedDirectories, true);
      if (take === "acquire") await lock.acquire();
      else assertEquals(await lock.tryAcquire(), true);
      assertEquals((await lock.inspect())?.pid, Deno.pid);
      await lock.release();
    }
    assertEquals(new FileLock(dir).syncCreatedDirectories, false);
  });
});

Deno.test("FileLock.heldNonce: names the lock file's nonce only while held", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    assertEquals(lock.heldNonce, undefined);

    await lock.acquire();
    const info = await lock.inspect();
    assert(info?.nonce);
    assertEquals(lock.heldNonce, info.nonce);

    await lock.release();
    assertEquals(lock.heldNonce, undefined);
  });
});

Deno.test("FileLock.heldNonce: stays the same across heartbeat rewrites", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 300 });
    await lock.acquire();
    try {
      const first = await lock.inspect();
      assert(first);
      await waitFor(
        async () => (await lock.inspect())?.acquiredAt !== first.acquiredAt,
        "heartbeat rewrites the lock file",
      );
      const rewritten = await lock.inspect();
      assertEquals(rewritten?.nonce, first.nonce);
      assertEquals(lock.heldNonce, first.nonce);
    } finally {
      await lock.release();
    }
  });
});

Deno.test("FileLock.heldNonce: clears when the heartbeat finds another holder's nonce", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 300 });
    await lock.acquire();
    try {
      const info = await lock.inspect();
      assert(info);
      await Deno.writeTextFile(
        join(dir, ".datastore.lock"),
        JSON.stringify({ ...info, nonce: crypto.randomUUID() }),
      );
      await waitFor(
        () => lock.heldNonce === undefined,
        "heartbeat self-revokes the lock",
      );
    } finally {
      await lock.release();
    }
  });
});

function lossRecorder() {
  const losses: Array<string | undefined> = [];
  return {
    losses,
    onLost: (heldBy: LockInfo | undefined) => void losses.push(heldBy?.nonce),
  };
}

for (
  const [name, takeOver, heldBy] of [
    [
      "another holder's",
      (path: string) => Deno.writeTextFile(path, '{"nonce":"theirs"}'),
      "theirs",
    ],
    ["gone", (path: string) => Deno.remove(path), undefined],
  ] as const
) {
  Deno.test(`FileLock.onLost: the heartbeat reports a lock file found ${name} once`, async () => {
    await withTempDir(async (dir) => {
      const { losses, onLost } = lossRecorder();
      const lock = new FileLock(dir, { ttlMs: 60, onLost });
      await lock.acquire();
      try {
        await takeOver(join(dir, ".datastore.lock"));
        await waitFor(() => losses.length > 0, "the loss is reported");
        assertEquals(await lock.confirmHeld(), "lost");
        assertEquals(losses, [heldBy]);
      } finally {
        await lock.release();
      }
    });
  });

  Deno.test(`FileLock.confirmHeld: finds a lock file ${name} without waiting for a heartbeat`, async () => {
    await withTempDir(async (dir) => {
      const { losses, onLost } = lossRecorder();
      const lock = new FileLock(dir, { ttlMs: 60_000, onLost });
      await lock.acquire();
      try {
        assertEquals(await lock.confirmHeld(), "held");
        await takeOver(join(dir, ".datastore.lock"));
        assertEquals(await lock.confirmHeld(), "lost");
        assertEquals(await lock.confirmHeld(), "lost");
        assertEquals(losses, [heldBy]);
      } finally {
        await lock.release();
      }
    });
  });
}

Deno.test("FileLock.confirmHeld: an unreadable lock file proves no loss, and the lock is kept once it reads again", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".datastore.lock");
    const { losses, onLost } = lossRecorder();
    const lock = new FileLock(dir, { ttlMs: 60_000, onLost });
    await lock.acquire();
    try {
      const own = await Deno.readTextFile(lockPath);
      await Deno.writeTextFile(lockPath, "");
      assertEquals(await lock.confirmHeld(), "unknown");
      await Deno.writeTextFile(lockPath, own);
      assertEquals(await lock.confirmHeld(), "held");
      assertEquals(losses, []);
    } finally {
      await lock.release();
    }
  });
});

Deno.test("FileLock.confirmHeld: a released lock is not a lost one, and a lost instance can hold again", async () => {
  await withTempDir(async (dir) => {
    const { losses, onLost } = lossRecorder();
    const lock = new FileLock(dir, { ttlMs: 60_000, onLost });
    await lock.acquire();
    await lock.release();
    assertEquals(await lock.confirmHeld(), "released");
    assertEquals(losses, []);

    await lock.acquire();
    await Deno.remove(join(dir, ".datastore.lock"));
    assertEquals(await lock.confirmHeld(), "lost");
    await lock.acquire();
    assertEquals(await lock.confirmHeld(), "held");
    await lock.release();
  });
});

Deno.test("FileLock.release: a holder overtaken since its last heartbeat leaves the new holder's lock", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".datastore.lock");
    const lock = new FileLock(dir, { ttlMs: 60_000 });
    await lock.acquire();
    const theirs = JSON.stringify({ ...await lock.inspect(), nonce: "theirs" });
    await Deno.writeTextFile(lockPath, theirs);
    await lock.release();
    assertEquals(await Deno.readTextFile(lockPath), theirs);
  });
});

Deno.test("FileLock - release is idempotent", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    await lock.acquire();
    await lock.release();
    await lock.release();
  });
});

Deno.test("FileLock - withLock executes callback and releases", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    const result = await lock.withLock(async () => {
      const info = await lock.inspect();
      assertEquals(info !== null, true);
      return 42;
    });

    assertEquals(result, 42);

    const afterRelease = await lock.inspect();
    assertEquals(afterRelease, null);
  });
});

Deno.test("FileLock - withLock releases on error", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    try {
      await lock.withLock(() => {
        return Promise.reject(new Error("test error"));
      });
    } catch {
      // Expected
    }

    const afterError = await lock.inspect();
    assertEquals(afterError, null);
  });
});

Deno.test("FileLock - second acquire blocks and times out", async () => {
  await withTempDir(async (dir) => {
    const lock1 = new FileLock(dir, {
      ttlMs: 60_000, // Long TTL so it won't be considered stale
    });
    const lock2 = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 100,
      maxWaitMs: 500,
    });

    await lock1.acquire();

    await assertRejects(
      () => lock2.acquire(),
      LockTimeoutError,
    );

    await lock1.release();
  });
});

Deno.test("FileLock - timeout names the lock file with the platform separator", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 60_000 });
    const waiter = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 20,
      maxWaitMs: 100,
    });
    await holder.acquire();
    try {
      const error = await assertRejects(
        () => waiter.acquire(),
        LockTimeoutError,
      );
      assertEquals(error.lockKey, join(dir, ".datastore.lock"));
      assertStringIncludes(error.message, join(dir, ".datastore.lock"));
    } finally {
      await holder.release();
    }
  });
});

Deno.test("FileLock - timeout names a namespaced lock file with the platform separator", async () => {
  await withTempDir(async (dir) => {
    const options = { lockKey: ".datastore.lock", namespace: "prod" };
    const holder = new FileLock(dir, { ...options, ttlMs: 60_000 });
    const waiter = new FileLock(dir, {
      ...options,
      ttlMs: 60_000,
      retryIntervalMs: 20,
      maxWaitMs: 100,
    });
    await holder.acquire();
    try {
      const error = await assertRejects(
        () => waiter.acquire(),
        LockTimeoutError,
      );
      assertEquals(error.lockKey, join(dir, "prod", ".datastore.lock"));
    } finally {
      await holder.release();
    }
  });
});

Deno.test("FileLock - stale lock is force-acquired", async () => {
  await withTempDir(async (dir) => {
    const staleLockInfo: LockInfo = {
      holder: "stale@host",
      hostname: "host",
      pid: 99999,
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      ttlMs: 5000,
    };
    await plantCrashed(join(dir, ".datastore.lock"), staleLockInfo);

    const lock = new FileLock(dir, { ttlMs: 5000 });
    await lock.acquire();

    const info = await lock.inspect();
    assertEquals(info !== null, true);
    assertEquals(info!.pid, Deno.pid);

    await lock.release();
  });
});

Deno.test("FileLock - inspect returns null when no lock exists", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    const info = await lock.inspect();
    assertEquals(info, null);
  });
});

for (
  const [label, content] of [
    ["empty", ""],
    ["partial", '{"holder":"writer@host","hos'],
    ["not a lock record", "null"],
  ]
) {
  Deno.test(`FileLock.inspect: a fresh ${label} lock file reads as held by an unknown holder`, async () => {
    // a live holder's file looks like this between create and write and during
    // each heartbeat rewrite
    await withTempDir(async (dir) => {
      const lockPath = join(dir, ".datastore.lock");
      await Deno.writeTextFile(lockPath, content);

      const info = await new FileLock(dir, { ttlMs: 60_000 }).inspect();

      assert(info !== null, "a fresh unreadable lock file must read as held");
      assertStringIncludes(info.holder, "unknown");
      assertEquals(info.ttlMs, 60_000);
      assertEquals(info.nonce, undefined);
      assertEquals(info.holderUnknown, true);
      assertEquals(
        new Date(info.acquiredAt).getTime(),
        (await Deno.stat(lockPath)).mtime?.getTime(),
      );
      assertEquals(await Deno.readTextFile(lockPath), content);
    });
  });
}

Deno.test("FileLock.inspect: an unreadable lock file untouched for a full TTL reads as no lock and is left in place", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".datastore.lock");
    await Deno.writeTextFile(lockPath, "");
    await backdate(lockPath, 10_000);

    assertEquals(await new FileLock(dir, { ttlMs: 5_000 }).inspect(), null);
    assertEquals(await Deno.readTextFile(lockPath), "");
  });
});

Deno.test("FileLock - forceRelease deletes lock when nonce matches", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    await lock.acquire();

    const info = await lock.inspect();
    assertEquals(info !== null, true);

    const released = await lock.forceRelease(info!.nonce!);
    assertEquals(released, true);

    const afterRelease = await lock.inspect();
    assertEquals(afterRelease, null);

    await lock.release();
  });
});

Deno.test("FileLock - forceRelease returns false when nonce does not match", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    await lock.acquire();

    const released = await lock.forceRelease("wrong-nonce");
    assertEquals(released, false);

    const info = await lock.inspect();
    assertEquals(info !== null, true);

    await lock.release();
  });
});

Deno.test("FileLock - forceRelease returns false when no lock exists", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });

    const released = await lock.forceRelease("some-nonce");
    assertEquals(released, false);
  });
});

// above every platform's pid limit, so no process can have it
const GONE_PID = 2147483647;

async function lastWrittenAgo(path: string, ms: number): Promise<void> {
  const at = new Date(Date.now() - ms);
  await Deno.utime(path, at, at);
}

/** the file is as old as its record, as a holder that stopped rewriting it leaves it */
async function plantCrashed(path: string, info: LockInfo): Promise<void> {
  await Deno.writeTextFile(path, JSON.stringify(info));
  await Deno.utime(path, new Date(info.acquiredAt), new Date(info.acquiredAt));
}

async function foreignIdentities(): Promise<Record<string, unknown>> {
  const { host, ...rest } = (await localProcess()).identity;
  const name = host.split("#")[0];
  return {
    "another host": { ...rest, host: `other-${host}` },
    "another pid namespace under the same host name": {
      ...rest,
      host: `${name}#pid:[1]`,
    },
    "another boot": { ...rest, host, bootId: "boot-id:another" },
    "no identity": undefined,
    "a malformed identity": { ...rest, host: 7 },
  };
}

Deno.test("FileLock: a live holder whose pid means nothing here is waited on, and reclaimed only past its TTL", async () => {
  for (const [name, process] of Object.entries(await foreignIdentities())) {
    await withTempDir(async (dir) => {
      const lockPath = join(dir, ".datastore.lock");
      const record = (ageMs: number) =>
        JSON.stringify({
          holder: "live@elsewhere",
          hostname: "elsewhere",
          pid: GONE_PID,
          acquiredAt: new Date(Date.now() - ageMs).toISOString(),
          ttlMs: 60_000,
          nonce: "foreign",
          process,
        });
      const lock = new FileLock(dir, { retryIntervalMs: 5, maxWaitMs: 40 });

      await Deno.writeTextFile(lockPath, record(0));
      const error = await assertRejects(
        () => lock.acquire(),
        LockTimeoutError,
        undefined,
        name,
      );
      assertEquals(error.holder?.nonce, "foreign", name);
      assertEquals(await lock.tryAcquire(), false, name);
      assertEquals((await lock.inspect())?.nonce, "foreign", name);

      await Deno.writeTextFile(lockPath, record(61_000));
      await lastWrittenAgo(lockPath, 61_000);
      assertEquals(await lock.tryAcquire(), true, name);
      await lock.release();
    });
  }
});

const HOUR_MS = 3_600_000;

for (
  const [clock, skewMs] of [["ahead", HOUR_MS], ["behind", -HOUR_MS]] as const
) {
  const foreignRecord = (ttlMs: number, writes = 0) =>
    JSON.stringify({
      holder: "someone@elsewhere",
      hostname: "elsewhere",
      pid: GONE_PID,
      acquiredAt: new Date(Date.now() + skewMs + writes).toISOString(),
      ttlMs,
      nonce: "foreign",
      process: { host: "elsewhere#pid:[1]", bootId: "boot-id:elsewhere" },
    });

  Deno.test(`FileLock: a foreign holder whose clock is an hour ${clock} is reclaimed by one try once its file is a TTL old`, async () => {
    await withTempDir(async (dir) => {
      const lockPath = join(dir, ".datastore.lock");
      await Deno.writeTextFile(lockPath, foreignRecord(30_000));
      const lock = new FileLock(dir);
      assertEquals(await lock.tryAcquire(), false);
      await lastWrittenAgo(lockPath, 31_000);
      // another waiter, since the first saw the file just written
      const next = new FileLock(dir);
      assertEquals(await next.tryAcquire(), true);
      await next.release();
    });
  });

  Deno.test(`FileLock: a waiter times out a crashed foreign holder whose clock is an hour ${clock} when the file's age cannot be read`, async () => {
    await withTempDir(async (dir) => {
      await Deno.writeTextFile(
        join(dir, ".datastore.lock"),
        foreignRecord(200),
      );
      const lock = new FileLock(
        dir,
        { retryIntervalMs: 10, maxBackoffMs: 20, maxWaitMs: 10_000 },
        { ...fsLockFileOps, msSinceWrite: () => Promise.resolve(undefined) },
      );
      await lock.acquire();
      assertEquals((await lock.inspect())?.pid, Deno.pid);
      await lock.release();
    });
  });

  Deno.test(`FileLock: a live foreign holder whose clock is an hour ${clock} keeps its lock while it rewrites it`, async () => {
    await withTempDir(async (dir) => {
      const lockPath = join(dir, ".datastore.lock");
      const ttlMs = 500;
      await Deno.writeTextFile(lockPath, foreignRecord(ttlMs));
      let reads = 0;
      // every read finds a newer rewrite, for a wait of four TTLs
      const lock = new FileLock(
        dir,
        { retryIntervalMs: 20, maxBackoffMs: 20, maxWaitMs: 2_000 },
        {
          ...fsLockFileOps,
          readState: async (path, ttl) => {
            if (path === lockPath) {
              await Deno.writeTextFile(lockPath, foreignRecord(ttlMs, ++reads));
            }
            return await fsLockFileOps.readState(path, ttl);
          },
        },
      );
      await assertRejects(() => lock.acquire(), LockTimeoutError);
      assert(reads > 1, `polled ${reads} times`);
      assertEquals((await lock.inspect())?.nonce, "foreign");
    });
  });
}

Deno.test("FileLock: judging a foreign holder leaves no file of its own behind", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, ".datastore.lock"),
      JSON.stringify({ ...staleRecord("foreign"), ttlMs: 60_000 }),
    );
    assertEquals(await new FileLock(dir).tryAcquire(), false);
    const names = [];
    for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    assertEquals(names, [".datastore.lock"]);
  });
});

Deno.test("FileLock: every write of a held lock names this process's identity", async () => {
  await withTempDir(async (dir) => {
    const { identity } = await localProcess();
    const lock = new FileLock(dir, { ttlMs: 300 });
    const recorded = async (): Promise<unknown> =>
      (await lock.inspect())?.process;
    await lock.acquire();
    try {
      assertEquals(await recorded(), identity, "create");
      const createdAt = (await lock.inspect())!.acquiredAt;
      await waitFor(async () => {
        const info = await lock.inspect();
        return info !== null && info.acquiredAt > createdAt;
      }, "a heartbeat rewrote the lock");
      assertEquals(await recorded(), identity, "heartbeat");
      await lock.rekey();
      assertEquals(await recorded(), identity, "rekey");
      await lock.publishSkipping(["nonce-a"]);
      assertEquals(await recorded(), identity, "publishSkipping");
      await lock.retain(60_000);
      assertEquals(await recorded(), identity, "retain");
    } finally {
      await lock.release();
    }
  });
});

Deno.test("FileLock - stale lock from dead process is immediately acquired", async () => {
  await withTempDir(async (dir) => {
    const staleLockInfo: LockInfo = {
      holder: "dead@host",
      hostname: "host",
      pid: GONE_PID,
      acquiredAt: new Date().toISOString(),
      ttlMs: 60_000,
      process: (await localProcess()).identity,
    };
    const lockPath = `${dir}/.datastore.lock`;
    await Deno.writeTextFile(
      lockPath,
      JSON.stringify(staleLockInfo, null, 2),
    );

    const lock = new FileLock(dir, { ttlMs: 5000, maxWaitMs: 2000 });
    await lock.acquire();

    const info = await lock.inspect();
    assertEquals(info !== null, true);
    assertEquals(info!.pid, Deno.pid);

    await lock.release();
  });
});

Deno.test("FileLock - lock held by live process is not stolen via PID check", async () => {
  await withTempDir(async (dir) => {
    const lockInfo: LockInfo = {
      holder: "me@host",
      hostname: "host",
      pid: Deno.pid,
      acquiredAt: new Date().toISOString(),
      ttlMs: 60_000,
      nonce: "existing-nonce",
    };
    const lockPath = `${dir}/.datastore.lock`;
    await Deno.writeTextFile(lockPath, JSON.stringify(lockInfo, null, 2));

    const lock = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 50,
      maxWaitMs: 300,
    });

    await assertRejects(
      () => lock.acquire(),
      LockTimeoutError,
    );
  });
});

Deno.test("FileLock - custom lock key", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, {
      lockKey: "custom.lock",
      ttlMs: 5000,
    });
    await lock.acquire();

    const stat = await Deno.stat(`${dir}/custom.lock`);
    assertEquals(stat.isFile, true);

    await lock.release();
  });
});

Deno.test("FileLock - namespace option scopes lock under namespace directory", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, {
      namespace: "infra",
      ttlMs: 5000,
    });

    await assertRejects(() => Deno.stat(join(dir, "infra")));

    await lock.acquire();

    const dirStat = await Deno.stat(join(dir, "infra"));
    assertEquals(dirStat.isDirectory, true);
    const fileStat = await Deno.stat(
      join(dir, "infra", ".datastore.lock"),
    );
    assertEquals(fileStat.isFile, true);

    await lock.release();
  });
});

Deno.test("FileLock - different namespaces acquire their locks concurrently", async () => {
  await withTempDir(async (dir) => {
    // Two repos sharing a datastore but in different namespaces must not
    // contend on the global lock.
    const infra = new FileLock(dir, {
      namespace: "infra",
      ttlMs: 5000,
    });
    const security = new FileLock(dir, {
      namespace: "security",
      ttlMs: 5000,
    });

    await infra.acquire();
    await security.acquire();

    assertEquals((await infra.inspect()) !== null, true);
    assertEquals((await security.inspect()) !== null, true);

    await infra.release();
    await security.release();
  });
});

Deno.test("FileLock - namespace with custom lockKey", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, {
      lockKey: ".datastore.lock",
      namespace: "prod",
      ttlMs: 5000,
    });
    await lock.acquire();

    const fileStat = await Deno.stat(
      join(dir, "prod", ".datastore.lock"),
    );
    assertEquals(fileStat.isFile, true);

    await lock.release();
  });
});

Deno.test("FileLock - backoff does not exceed maxWaitMs budget", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 60_000 });
    await holder.acquire();

    const maxWaitMs = 800;
    const waiter = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 100,
      maxWaitMs,
    });

    const start = Date.now();
    await assertRejects(() => waiter.acquire(), LockTimeoutError);
    const elapsed = Date.now() - start;

    // Should not overshoot maxWaitMs by more than one retry interval + jitter
    assert(
      elapsed < maxWaitMs + 500,
      `elapsed ${elapsed}ms should be close to maxWaitMs ${maxWaitMs}ms`,
    );

    await holder.release();
  });
});

Deno.test("FileLock - acquire succeeds after holder releases (contention path)", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 60_000 });
    await holder.acquire();

    const waiter = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 50,
      maxWaitMs: 5000,
    });

    const releaseDelay = setTimeout(async () => {
      await holder.release();
    }, 200);

    const start = Date.now();
    await waiter.acquire();
    const elapsed = Date.now() - start;

    clearTimeout(releaseDelay);
    assert(elapsed >= 100, `should have waited for release, took ${elapsed}ms`);
    assert(
      elapsed < 3000,
      `should acquire quickly after release, took ${elapsed}ms`,
    );

    const info = await waiter.inspect();
    assertEquals(info!.pid, Deno.pid);

    await waiter.release();
  });
});

Deno.test("FileLock - maxBackoffMs defaults to 8s and honours an override", () => {
  assertEquals(new FileLock("/tmp").maxBackoffMs, 8_000);
  assertEquals(new FileLock("/tmp", { maxBackoffMs: 250 }).maxBackoffMs, 250);
});

Deno.test("nextBackoffSleep: doubles from the initial interval and holds at the cap", () => {
  // jitterSample 0.5 means no jitter, so the sequence is exact.
  const sleeps: number[] = [];
  let backoff = 25;
  for (let i = 0; i < 7; i++) {
    const { sleepMs, nextBackoffMs } = nextBackoffSleep(
      backoff,
      0.5,
      60_000,
      250,
    );
    sleeps.push(sleepMs);
    backoff = nextBackoffMs;
  }
  assertEquals(sleeps, [25, 50, 100, 200, 250, 250, 250]);
});

Deno.test("nextBackoffSleep: clamps the jittered sleep to the cap and the remaining budget", () => {
  // Maximum jitter (+25%) on a backoff already at the cap stays at the cap.
  assertEquals(nextBackoffSleep(250, 0.999, 60_000, 250).sleepMs, 250);
  assertEquals(nextBackoffSleep(200, 0.5, 30, 250).sleepMs, 30);
});

Deno.test("FileLock - waiter with a small maxBackoffMs acquires after the holder releases", async () => {
  await withTempDir(async (dir) => {
    capturedLogRecords.length = 0;
    await configure({
      sinks: {
        capture: (record: LogRecord) => {
          capturedLogRecords.push(record);
        },
      },
      loggers: [
        {
          category: ["datastore", "lock"],
          lowestLevel: "info",
          sinks: ["capture"],
        },
      ],
      reset: true,
    });
    const logged = (text: string) =>
      capturedLogRecords.some((r) =>
        r.message.map((p) => String(p)).join("").includes(text)
      );

    try {
      const holder = new FileLock(dir, { ttlMs: 60_000 });
      await holder.acquire();

      const waiter = new FileLock(dir, {
        ttlMs: 60_000,
        retryIntervalMs: 10,
        maxBackoffMs: 20,
        maxWaitMs: 10_000,
      });
      const acquired = waiter.acquire();
      // Release only once the waiter is in its backoff loop, so the
      // contention path is exercised rather than a first-try create.
      await waitFor(() => logged("Waiting for lock"), "waiter to back off");
      await holder.release();
      await acquired;

      assert(logged("Acquired lock"), "waiter should report its retries");
      assertEquals((await waiter.inspect())!.pid, Deno.pid);
      await waiter.release();
    } finally {
      await initializeLogging({ _reset: true });
    }
  });
});

Deno.test("FileLock - contentionLogLevel debug reports waiting and acquiring at debug, never above", async () => {
  await withTempDir(async (dir) => {
    capturedLogRecords.length = 0;
    await configure({
      sinks: {
        capture: (record: LogRecord) => {
          capturedLogRecords.push(record);
        },
      },
      loggers: [
        {
          category: ["datastore", "lock"],
          lowestLevel: "debug",
          sinks: ["capture"],
        },
      ],
      reset: true,
    });
    const levelsOf = (text: string) =>
      capturedLogRecords.filter((r) =>
        r.message.map((p) => String(p)).join("").includes(text)
      ).map((r) => r.level);

    try {
      const holder = new FileLock(dir, { ttlMs: 60_000 });
      await holder.acquire();
      const waiter = new FileLock(dir, {
        ttlMs: 60_000,
        retryIntervalMs: 10,
        maxBackoffMs: 20,
        maxWaitMs: 10_000,
        contentionLogLevel: "debug",
      });
      const acquired = waiter.acquire();
      await waitFor(
        () => levelsOf("Waiting for lock").length > 0,
        "waiter to back off",
      );
      await holder.release();
      await acquired;
      await waiter.release();
      assertEquals(levelsOf("Waiting for lock"), ["debug"]);
      assertEquals(levelsOf("Acquired lock"), ["debug"]);
    } finally {
      await initializeLogging({ _reset: true });
    }
  });
});

Deno.test("FileLock - maxWaitMs override is respected", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 60_000 });
    await holder.acquire();

    const shortTimeout = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 50,
      maxWaitMs: 200,
    });
    const longTimeout = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 50,
      maxWaitMs: 800,
    });

    const start1 = Date.now();
    await assertRejects(() => shortTimeout.acquire(), LockTimeoutError);
    const elapsed1 = Date.now() - start1;

    const start2 = Date.now();
    await assertRejects(() => longTimeout.acquire(), LockTimeoutError);
    const elapsed2 = Date.now() - start2;

    // Assert each run against its own configured floor (with slack for timer
    // granularity) — comparing the two measured durations to each other flips
    // under parallel scheduling jitter.
    assert(
      elapsed1 >= 150,
      `short timeout gave up before its 200ms budget (${elapsed1}ms)`,
    );
    assert(
      elapsed2 >= 600,
      `long timeout gave up before its 800ms budget (${elapsed2}ms)`,
    );

    await holder.release();
  });
});

async function backdate(path: string, ageMs: number): Promise<void> {
  const past = new Date(Date.now() - ageMs);
  await Deno.utime(path, past, past);
}

Deno.test("FileLock - fresh zero-byte lock file is treated as held, not removed", async () => {
  // a live holder's file is empty between create and write; removing it would
  // let a second holder in
  await withTempDir(async (dir) => {
    const lockPath = `${dir}/.datastore.lock`;
    const file = await Deno.open(lockPath, { createNew: true, write: true });
    file.close();

    const lock = new FileLock(dir, {
      ttlMs: 60_000,
      maxWaitMs: 50,
      retryIntervalMs: 10,
    });
    await assertRejects(() => lock.acquire(), LockTimeoutError);
    assertEquals((await Deno.stat(lockPath)).size, 0);
  });
});

Deno.test("FileLock - zero-byte lock file is cleaned up and acquire succeeds", async () => {
  await withTempDir(async (dir) => {
    const lockPath = `${dir}/.datastore.lock`;
    const file = await Deno.open(lockPath, { createNew: true, write: true });
    file.close();
    const stat = await Deno.stat(lockPath);
    assertEquals(stat.size, 0);
    await backdate(lockPath, 10_000);

    const lock = new FileLock(dir, { ttlMs: 5000, maxWaitMs: 2000 });
    await lock.acquire();

    const info = await lock.inspect();
    assertEquals(info !== null, true);
    assertEquals(info!.pid, Deno.pid);

    await lock.release();
  });
});

Deno.test("FileLock - corrupt JSON lock file is cleaned up and acquire succeeds", async () => {
  await withTempDir(async (dir) => {
    const lockPath = `${dir}/.datastore.lock`;
    await Deno.writeTextFile(lockPath, '{"holder":"crash@host","hos');
    await backdate(lockPath, 10_000);

    const lock = new FileLock(dir, { ttlMs: 5000, maxWaitMs: 2000 });
    await lock.acquire();

    const info = await lock.inspect();
    assertEquals(info !== null, true);
    assertEquals(info!.pid, Deno.pid);

    await lock.release();
  });
});

Deno.test("FileLock - contention message includes lock file path", async () => {
  await withTempDir(async (dir) => {
    capturedLogRecords.length = 0;
    await configure({
      sinks: {
        capture: (record: LogRecord) => {
          capturedLogRecords.push(record);
        },
      },
      loggers: [
        {
          category: ["datastore", "lock"],
          lowestLevel: "info",
          sinks: ["capture"],
        },
      ],
      reset: true,
    });

    const holder = new FileLock(dir, { ttlMs: 60_000 });
    await holder.acquire();

    const waiter = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 50,
      maxWaitMs: 300,
    });

    await assertRejects(() => waiter.acquire(), LockTimeoutError);

    const lockPath = join(dir, ".datastore.lock");
    const messages = capturedLogRecords.map((r) =>
      r.message.map((p) => String(p)).join("")
    );
    const output = messages.join("\n");
    assertStringIncludes(output, lockPath);
    assertStringIncludes(output, "Waiting for lock");

    await holder.release();

    await initializeLogging({ _reset: true });
  });
});

Deno.test("FileLock.tryAcquire: takes a free lock and releases it", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    assertEquals(await lock.tryAcquire(), true);
    assertEquals((await lock.inspect())?.pid, Deno.pid);
    await lock.release();
    assertEquals(await lock.inspect(), null);
  });
});

Deno.test("FileLock.tryAcquire: returns false while a live holder has the lock", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 60_000 });
    await holder.acquire();
    const holderNonce = (await holder.inspect())?.nonce;

    const contender = new FileLock(dir, { ttlMs: 60_000 });
    assertEquals(await contender.tryAcquire(), false);
    assertEquals((await holder.inspect())?.nonce, holderNonce);

    await holder.release();
    assertEquals(await contender.tryAcquire(), true);
    await contender.release();
  });
});

Deno.test("FileLock.tryAcquire: clears a stale holder and takes the lock", async () => {
  await withTempDir(async (dir) => {
    const staleLockInfo: LockInfo = {
      holder: "stale@host",
      hostname: "host",
      pid: 99999,
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      ttlMs: 5000,
    };
    await plantCrashed(join(dir, ".datastore.lock"), staleLockInfo);

    const lock = new FileLock(dir, { ttlMs: 5000 });
    assertEquals(await lock.tryAcquire(), true);
    assertEquals((await lock.inspect())?.pid, Deno.pid);
    await lock.release();
  });
});

Deno.test("FileLock.tryAcquire: a fresh unreadable lock file counts as held", async () => {
  await withTempDir(async (dir) => {
    // a live holder's file is empty between create and write, so a fresh empty
    // file must not be cleared
    const lockPath = join(dir, ".datastore.lock");
    await Deno.writeTextFile(lockPath, "");

    const lock = new FileLock(dir, { ttlMs: 60_000 });
    assertEquals(await lock.tryAcquire(), false);
    assertEquals(await Deno.readTextFile(lockPath), "");
  });
});

Deno.test("FileLock.rekey: writes a fresh nonce and returns the retired one", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 60_000 });
    await lock.acquire();
    const before = lock.heldNonce;

    const retired = await lock.rekey();

    assertEquals(retired, before);
    const after = (await lock.inspect())?.nonce;
    assertNotEquals(after, before);
    assertEquals(lock.heldNonce, after);
    const names: string[] = [];
    for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    assertEquals(names, [".datastore.lock"]);
    await lock.release();
    assertEquals(await lock.inspect(), null);
  });
});

Deno.test("FileLock.rekey: does nothing when the lock is not held", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 60_000 });
    assertEquals(await lock.rekey(), undefined);
    assertEquals(await lock.inspect(), null);

    await lock.acquire();
    await lock.release();
    assertEquals(await lock.rekey(), undefined);
    assertEquals(await lock.inspect(), null);
  });
});

Deno.test("FileLock.rekey: the heartbeat keeps the new nonce and the lock stays held", async () => {
  await withTempDir(async (dir) => {
    // ttl 90ms: a heartbeat every 30ms, so several run across the re-keys.
    const lock = new FileLock(dir, { ttlMs: 90 });
    await lock.acquire();
    const first = (await lock.inspect())!;
    let nonce: string | undefined;
    for (let i = 0; i < 5; i++) {
      await lock.rekey();
      nonce = lock.heldNonce;
    }
    // A heartbeat has run since the last re-key once acquiredAt moves on.
    const rekeyedAt = (await lock.inspect())!.acquiredAt;
    await waitFor(async () => {
      const info = await lock.inspect();
      return info !== null && info.acquiredAt > rekeyedAt;
    }, "a heartbeat after the last re-key");
    assertNotEquals(nonce, first.nonce);
    assertEquals((await lock.inspect())?.nonce, nonce);
    assertEquals(lock.heldNonce, nonce);
    await lock.release();
  });
});

Deno.test("FileLock.rekey: a release during the re-key leaves no lock file", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 60_000 });
    await lock.acquire();
    const rekeying = lock.rekey();
    await lock.release();
    await rekeying;
    assertEquals(await lock.inspect(), null);
    assertEquals(lock.heldNonce, undefined);
  });
});

Deno.test("FileLock.rekey: revokes itself when another process has taken the lock", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 60_000 });
    await lock.acquire();
    const usurper = { ...(await lock.inspect())!, nonce: "someone-else" };
    await Deno.writeTextFile(
      join(dir, ".datastore.lock"),
      JSON.stringify(usurper),
    );

    assertEquals(await lock.rekey(), undefined);
    assertEquals(lock.heldNonce, undefined);
    assertEquals((await lock.inspect())?.nonce, "someone-else");
  });
});

Deno.test("FileLock.publishSkipping: records the list, and the heartbeat and a re-key keep it", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 90 });
    await lock.acquire();
    assertEquals((await lock.inspect())?.skipping, undefined);

    await lock.publishSkipping(["nonce-a", "nonce-b"]);
    const published = (await lock.inspect())!;
    assertEquals(published.skipping, ["nonce-a", "nonce-b"]);
    assertEquals(published.nonce, lock.heldNonce);

    await waitFor(async () => {
      const info = await lock.inspect();
      return info !== null && info.acquiredAt > published.acquiredAt;
    }, "a heartbeat after the list was published");
    assertEquals((await lock.inspect())?.skipping, ["nonce-a", "nonce-b"]);
    await lock.rekey();
    assertEquals((await lock.inspect())?.skipping, ["nonce-a", "nonce-b"]);

    await lock.publishSkipping([]);
    assertEquals((await lock.inspect())?.skipping, undefined);
    await lock.release();
  });
});

Deno.test("FileLock.publishSkipping: does nothing when the lock is not held", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 60_000 });
    await lock.publishSkipping(["nonce-a"]);
    assertEquals(await lock.inspect(), null);
  });
});

Deno.test("lockSkipping: reads a well-formed list and treats anything else as empty", () => {
  const info = (skipping: unknown): LockInfo =>
    ({
      holder: "u@h",
      hostname: "h",
      pid: 1,
      acquiredAt: new Date().toISOString(),
      ttlMs: 1000,
      skipping,
    }) as LockInfo;

  assertEquals([...lockSkipping(info(["a-1", "b-2"]))], ["a-1", "b-2"]);
  assertEquals(lockSkipping(null).size, 0);
  assertEquals(lockSkipping(info(undefined)).size, 0);
  assertEquals(lockSkipping(info("a-1")).size, 0);
  assertEquals(lockSkipping(info(["a-1", 7])).size, 0);
  assertEquals(lockSkipping(info(["a-1", "not a nonce"])).size, 0);
  assertEquals(
    lockSkipping(info(Array.from(
      { length: MAX_LOCK_SKIPPING + 1 },
      (_, i) => `n-${i}`,
    ))).size,
    0,
  );
});

Deno.test("FileLock: a heartbeat replaces the lock file whole and leaves no temp file", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 90 });
    await lock.acquire();
    const lockPath = join(dir, ".datastore.lock");
    const acquired = (await lock.inspect())!;
    const inode = (await Deno.stat(lockPath)).ino;

    await waitFor(async () => {
      const info = await lock.inspect();
      return info !== null && info.acquiredAt > acquired.acquiredAt;
    }, "a heartbeat");

    // A rename, not a truncate and rewrite, puts a new file at the path.
    if (inode !== null) {
      assertNotEquals((await Deno.stat(lockPath)).ino, inode);
    }
    await lock.release();
    const names: string[] = [];
    for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    assertEquals(names, []);
  });
});

Deno.test("FileLock.release: waits for a re-key under way, so it cannot land on a lock taken afterwards", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 60_000 });
    await lock.acquire();
    // The re-key is past its ownership check when the release starts.
    const rekeying = lock.rekey();
    await Promise.resolve();
    await Promise.resolve();
    await lock.release();
    assertEquals(await lock.inspect(), null);

    // Another holder takes the lock; the finished re-key leaves it alone.
    const next = new FileLock(dir, { ttlMs: 60_000 });
    assertEquals(await next.tryAcquire(), true);
    await rekeying;
    assertEquals((await next.inspect())?.nonce, next.heldNonce);
    await next.release();
  });
});

Deno.test("classifyLockCreateError: AlreadyExists is contention on every OS", async () => {
  for (const isWindows of [false, true]) {
    assertEquals(
      await classifyLockCreateError(
        new Deno.errors.AlreadyExists("exists"),
        "/no/such/lock",
        isWindows,
      ),
      "contention",
    );
  }
});

Deno.test("classifyLockCreateError: Windows Access Denied on an existing lock file is contention", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".datastore.lock");
    await Deno.writeTextFile(lockPath, "{}");
    const denied = new Deno.errors.PermissionDenied("Access is denied.");
    assertEquals(
      await classifyLockCreateError(denied, lockPath, true),
      "contention",
    );
    // Elsewhere Access Denied is a real permission error.
    assertEquals(
      await classifyLockCreateError(denied, lockPath, false),
      "error",
    );
  });
});

Deno.test("classifyLockCreateError: Windows Access Denied with no lock file left is worth one more create", async () => {
  await withTempDir(async (dir) => {
    assertEquals(
      await classifyLockCreateError(
        new Deno.errors.PermissionDenied("Access is denied."),
        join(dir, ".datastore.lock"),
        true,
      ),
      "retry",
    );
  });
});

Deno.test({
  name:
    "classifyLockCreateError: Windows Access Denied when the lock file cannot be stat'ed either is contention",
  // A directory without search permission denies the stat; Windows has no
  // mode bits to set this up, and root ignores them.
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  fn: async () => {
    await withTempDir(async (dir) => {
      const locked = join(dir, "locked");
      await Deno.mkdir(locked);
      const lockPath = join(locked, ".datastore.lock");
      await Deno.writeTextFile(lockPath, "{}");
      await Deno.chmod(locked, 0o600);
      try {
        assertEquals(
          await classifyLockCreateError(
            new Deno.errors.PermissionDenied("Access is denied."),
            lockPath,
            true,
          ),
          "contention",
        );
      } finally {
        await Deno.chmod(locked, 0o700);
      }
    });
  },
});

Deno.test("classifyLockCreateError: any other create error is an error", async () => {
  for (const isWindows of [false, true]) {
    assertEquals(
      await classifyLockCreateError(
        new Deno.errors.NotFound("no dir"),
        "/no/such/lock",
        isWindows,
      ),
      "error",
    );
  }
});

function failingOpen(errors: Error[], file: Deno.FsFile) {
  const calls: string[] = [];
  return {
    calls,
    open: (path: string): Promise<Deno.FsFile> => {
      calls.push(path);
      const error = errors.shift();
      return error ? Promise.reject(error) : Promise.resolve(file);
    },
  };
}

const FAKE_FILE = {} as Deno.FsFile;

Deno.test("createLockFileExclusive: a Windows lock file that finished deleting after the denied create is created on the retry", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".datastore.lock");
    const { calls, open } = failingOpen(
      [new Deno.errors.PermissionDenied("Access is denied.")],
      FAKE_FILE,
    );
    assertEquals(
      await createLockFileExclusive(lockPath, true, open),
      FAKE_FILE,
    );
    assertEquals(calls.length, 2);
  });
});

Deno.test("createLockFileExclusive: a genuine Windows permission error is thrown after one retry", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".datastore.lock");
    const { calls, open } = failingOpen(
      [
        new Deno.errors.PermissionDenied("Access is denied."),
        new Deno.errors.PermissionDenied("Access is denied."),
      ],
      FAKE_FILE,
    );
    await assertRejects(
      () => createLockFileExclusive(lockPath, true, open),
      Deno.errors.PermissionDenied,
    );
    assertEquals(calls.length, 2);
  });
});

Deno.test("createLockFileExclusive: Windows Access Denied on a held lock is contention without a retry", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".datastore.lock");
    await Deno.writeTextFile(lockPath, "{}");
    const { calls, open } = failingOpen(
      [new Deno.errors.PermissionDenied("Access is denied.")],
      FAKE_FILE,
    );
    assertEquals(await createLockFileExclusive(lockPath, true, open), null);
    assertEquals(calls.length, 1);
  });
});

Deno.test("createLockFileExclusive: Access Denied off Windows is thrown at once", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".datastore.lock");
    const { calls, open } = failingOpen(
      [new Deno.errors.PermissionDenied("denied")],
      FAKE_FILE,
    );
    await assertRejects(
      () => createLockFileExclusive(lockPath, false, open),
      Deno.errors.PermissionDenied,
    );
    assertEquals(calls.length, 1);
  });
});

Deno.test("FileLock.withLock: in a diagnostic area the wait and the hold are separate phases", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { diagnosticKind: "auto_definition" });
    await withObservedSpans(async (spans) => {
      await withDiagnosticArea(
        "enrollment",
        () => lock.withLock(() => Promise.resolve()),
      );
      const wait = findSpan(spans, "swamp.diagnostic.lock_wait");
      const held = findSpan(spans, "swamp.diagnostic.lock_held");
      assertEquals(wait.attributes["swamp.diagnostic.acquired"], true);
      assertEquals(wait.attributes["swamp.diagnostic.retries"], 0);
      assertEquals(wait.attributes["swamp.outcome"], "ok");
      assertEquals(
        wait.attributes["swamp.diagnostic.lock_kind"],
        "auto_definition",
      );
      assertEquals(
        held.attributes["swamp.diagnostic.lock_kind"],
        "auto_definition",
      );
      assertEquals(held.attributes["swamp.outcome"], "ok");
    });
  });
});

Deno.test("FileLock.withLock: work that fails under the lock ends lock_held with its outcome and still releases", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir);
    await withObservedSpans(async (spans) => {
      await assertRejects(() =>
        withDiagnosticArea(
          "enrollment",
          () => lock.withLock(() => Promise.reject(new Error("boom"))),
        )
      );
      const held = findSpan(spans, "swamp.diagnostic.lock_held");
      assertEquals(held.attributes["swamp.outcome"], "error");
    });
    assertEquals(lock.heldNonce, undefined);
  });
});

Deno.test("FileLock.acquire: running out of wait ends lock_wait as a timeout with its retries", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 60_000 });
    const waiter = new FileLock(dir, {
      ttlMs: 60_000,
      retryIntervalMs: 10,
      maxWaitMs: 50,
    });
    await holder.acquire();
    try {
      await withObservedSpans(async (spans) => {
        await assertRejects(
          () => withDiagnosticArea("enrollment", () => waiter.acquire()),
          LockTimeoutError,
        );
        const wait = findSpan(spans, "swamp.diagnostic.lock_wait");
        assertEquals(wait.attributes["swamp.diagnostic.acquired"], false);
        assertEquals(wait.attributes["swamp.diagnostic.lock_kind"], "file");
        assertEquals(wait.attributes["swamp.outcome"], "timeout");
        assert((wait.attributes["swamp.diagnostic.retries"] as number) >= 1);
      });
    } finally {
      await holder.release();
    }
  });
});

Deno.test("FileLock.withLock: outside a diagnostic area it exports nothing", async () => {
  await withTempDir(async (dir) => {
    await withObservedSpans(async (spans) => {
      await new FileLock(dir).withLock(() => Promise.resolve());
      assertEquals(diagnosticPhases(spans, "lock_wait").length, 0);
      assertEquals(diagnosticPhases(spans, "lock_held").length, 0);
    });
  });
});

Deno.test("FileLock.acquire: an already aborted signal rejects with its reason and takes nothing", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, { ttlMs: 5000 });
    const abort = new AbortController();
    abort.abort(new Error("run cancelled"));
    await assertRejects(
      () => lock.acquire(abort.signal),
      Error,
      "run cancelled",
    );
    assertEquals(await lock.inspect(), null);
  });
});

Deno.test("FileLock.acquire: an abort during the wait stops it and leaves the holder's lock alone", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 5000 });
    await holder.acquire();
    try {
      const waiter = new FileLock(dir, {
        ttlMs: 5000,
        retryIntervalMs: 10,
        maxWaitMs: 60_000,
      });
      const abort = new AbortController();
      const waiting = waiter.acquire(abort.signal);
      abort.abort(new Error("run cancelled"));
      await assertRejects(() => waiting, Error, "run cancelled");
      assertEquals((await holder.inspect())?.nonce, holder.heldNonce);
    } finally {
      await holder.release();
    }
  });
});

const CLAIM_NAME =
  /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

async function claimFiles(dir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (CLAIM_NAME.test(entry.name)) names.push(entry.name);
  }
  return names;
}

function staleRecord(nonce: string): LockInfo {
  return {
    holder: "crashed@host",
    hostname: "host",
    pid: 999_999,
    acquiredAt: new Date(Date.now() - 600_000).toISOString(),
    ttlMs: 30_000,
    nonce,
  };
}

/** ops whose first read of path waits until the test lets it go on */
function pausedAfterFirstRead(path: string) {
  let reach!: () => void;
  let resume!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const resumed = new Promise<void>((resolve) => (resume = resolve));
  let paused = false;
  const ops: LockFileOps = {
    ...fsLockFileOps,
    readState: async (target, ttlMs) => {
      const state = await fsLockFileOps.readState(target, ttlMs);
      if (!paused && target === path) {
        paused = true;
        reach();
        await resumed;
      }
      return state;
    },
  };
  return { ops, reached, resume };
}

const STALE_LOCK_OPTIONS = { ttlMs: 30_000, lockKey: ".lock" };

Deno.test("FileLock.tryAcquire: a waiter that judged a crashed holder stale cannot remove the lock another waiter reclaimed since", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".lock");
    await plantCrashed(lockPath, staleRecord("stale"));
    const late = pausedAfterFirstRead(lockPath);
    const first = new FileLock(dir, STALE_LOCK_OPTIONS);
    const second = new FileLock(dir, STALE_LOCK_OPTIONS, late.ops);
    try {
      const secondResult = second.tryAcquire();
      await late.reached;
      assertEquals(await first.tryAcquire(), true);
      late.resume();

      assertEquals(await secondResult, false);
      assertEquals((await first.inspect())?.nonce, first.heldNonce);
      assertEquals(await claimFiles(dir), []);
    } finally {
      await first.release();
      await second.release();
    }
  });
});

Deno.test("FileLock.tryAcquire: a live claim on a stale lock makes another waiter back off without touching it", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".lock");
    const crashed = staleRecord("stale");
    const stale = JSON.stringify(crashed);
    await plantCrashed(lockPath, crashed);
    const claimPath = join(
      dir,
      await reclaimClaimName(".lock", "nonce:stale"),
    );
    await Deno.writeTextFile(
      claimPath,
      JSON.stringify({
        ...staleRecord("live-claim"),
        hostname: "here",
        pid: Deno.pid,
        acquiredAt: new Date().toISOString(),
      }),
    );
    const waiter = new FileLock(dir, STALE_LOCK_OPTIONS);
    try {
      assertEquals(await waiter.tryAcquire(), false);
      assertEquals(await Deno.readTextFile(lockPath), stale);
      assertEquals(await claimFiles(dir), [basename(claimPath)]);

      await Deno.remove(claimPath);
      assertEquals(await waiter.tryAcquire(), true);
    } finally {
      await waiter.release();
    }
  });
});

Deno.test("FileLock.tryAcquire: a claim left by a crashed claimant is recovered through a claim on the claim", async () => {
  await withTempDir(async (dir) => {
    await plantCrashed(join(dir, ".lock"), staleRecord("stale"));
    const claimPath = join(
      dir,
      await reclaimClaimName(".lock", "nonce:stale"),
    );
    await plantCrashed(claimPath, staleRecord("crashed-claim"));
    const claimOfClaim = await reclaimClaimName(
      basename(claimPath),
      "nonce:crashed-claim",
    );
    const created: string[] = [];
    const ops: LockFileOps = {
      ...fsLockFileOps,
      createExclusive: (path) => {
        created.push(basename(path));
        return fsLockFileOps.createExclusive(path);
      },
    };
    const waiter = new FileLock(dir, STALE_LOCK_OPTIONS, ops);
    try {
      assertEquals(await waiter.tryAcquire(), true);
      assert(created.includes(claimOfClaim));
      assertEquals(await claimFiles(dir), []);
    } finally {
      await waiter.release();
    }
  });
});

Deno.test("FileLock.tryAcquire: a holder that refreshed its lock after a waiter judged it stale keeps it", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".lock");
    await plantCrashed(lockPath, staleRecord("paused"));
    const waiting = pausedAfterFirstRead(lockPath);
    const waiter = new FileLock(dir, STALE_LOCK_OPTIONS, waiting.ops);
    try {
      const result = waiter.tryAcquire();
      await waiting.reached;
      const refreshed = JSON.stringify({
        ...staleRecord("paused"),
        pid: Deno.pid,
        acquiredAt: new Date().toISOString(),
      });
      await Deno.writeTextFile(lockPath, refreshed);
      waiting.resume();

      assertEquals(await result, false);
      assertEquals(await Deno.readTextFile(lockPath), refreshed);
      assertEquals(await claimFiles(dir), []);
    } finally {
      await waiter.release();
    }
  });
});

Deno.test("FileLock.tryAcquire: of two waiters on a stale unreadable lock file only one removes it", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".lock");
    await Deno.writeTextFile(lockPath, "");
    const old = new Date(Date.now() - 600_000);
    await Deno.utime(lockPath, old, old);
    const late = pausedAfterFirstRead(lockPath);
    const first = new FileLock(dir, STALE_LOCK_OPTIONS);
    const second = new FileLock(dir, STALE_LOCK_OPTIONS, late.ops);
    try {
      const secondResult = second.tryAcquire();
      await late.reached;
      assertEquals(await first.tryAcquire(), true);
      late.resume();

      assertEquals(await secondResult, false);
      assertEquals((await first.inspect())?.nonce, first.heldNonce);
      assertEquals(await claimFiles(dir), []);
    } finally {
      await first.release();
      await second.release();
    }
  });
});

Deno.test("FileLock.forceRelease: racing a stale reclaim of the same nonce never removes the successor's lock", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".lock");
    await plantCrashed(lockPath, staleRecord("stale"));
    const forcing = pausedAfterFirstRead(lockPath);
    const operator = new FileLock(dir, STALE_LOCK_OPTIONS, forcing.ops);
    const successor = new FileLock(dir, STALE_LOCK_OPTIONS);
    try {
      const released = operator.forceRelease("stale");
      await forcing.reached;
      assertEquals(await successor.tryAcquire(), true);
      forcing.resume();

      assertEquals(await released, false);
      assertEquals((await successor.inspect())?.nonce, successor.heldNonce);
      assertEquals(await claimFiles(dir), []);
    } finally {
      await successor.release();
    }
  });
});

Deno.test("FileLock.tryAcquire: a claim whose write fails is removed, and the stale lock is left for a later attempt", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, ".lock");
    const crashed = staleRecord("stale");
    const stale = JSON.stringify(crashed);
    await plantCrashed(lockPath, crashed);
    const ops: LockFileOps = {
      ...fsLockFileOps,
      createExclusive: async (path) => {
        const handle = await fsLockFileOps.createExclusive(path);
        if (!handle || path === lockPath) return handle;
        return {
          write: () => Promise.reject(new Error("disk full")),
          close: () => handle.close(),
        };
      },
    };
    const waiter = new FileLock(dir, STALE_LOCK_OPTIONS, ops);
    try {
      assertEquals(await waiter.tryAcquire(), false);
      assertEquals(await Deno.readTextFile(lockPath), stale);
      assertEquals(await claimFiles(dir), []);
    } finally {
      await waiter.release();
    }
  });
});

async function queuedTickets(queueDir: string): Promise<string[]> {
  return ((await fsLockQueueOps.list(queueDir)) ?? []).map((t) => t.name)
    .sort();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

const FAIR = { ttlMs: 30_000, retryIntervalMs: 10, fairQueue: true } as const;

Deno.test("FileLock fairQueue: an uncontended acquire takes the lock without a queue directory", async () => {
  await withTempDir(async (dir) => {
    const lock = new FileLock(dir, FAIR);
    await lock.acquire();
    try {
      assert(lock.heldNonce !== undefined);
      assertEquals(await pathExists(join(dir, LOCK_QUEUES_DIR)), false);
    } finally {
      await lock.release();
    }
  });
});

Deno.test("FileLock: a lock without fairQueue never creates lock-queues, even when it waits", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 30_000 });
    await holder.acquire();
    try {
      const waiter = new FileLock(dir, {
        ttlMs: 30_000,
        retryIntervalMs: 10,
        maxWaitMs: 100,
      });
      assertEquals(waiter.fairQueue, false);
      await assertRejects(() => waiter.acquire(), LockTimeoutError);
      assertEquals(await pathExists(join(dir, LOCK_QUEUES_DIR)), false);
    } finally {
      await holder.release();
    }
  });
});

Deno.test("FileLock fairQueue: a timeout removes the waiter's ticket and reports the same LockTimeoutError", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 30_000 });
    await holder.acquire();
    try {
      const waiter = new FileLock(dir, { ...FAIR, maxWaitMs: 150 });
      const error = await assertRejects(
        () => waiter.acquire(),
        LockTimeoutError,
      );
      assertEquals(error.lockKey, join(dir, ".datastore.lock"));
      assertEquals(error.holder?.nonce, holder.heldNonce);
      assertEquals(error.code, "lock_timeout");
      const queueDir = await lockQueueDir(dir, undefined, ".datastore.lock");
      assertEquals(await queuedTickets(queueDir), []);
    } finally {
      await holder.release();
    }
  });
});

Deno.test("FileLock fairQueue: an abort removes the waiter's ticket and leaves the holder's lock alone", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 30_000 });
    await holder.acquire();
    try {
      const queueDir = await lockQueueDir(dir, undefined, ".datastore.lock");
      const waiter = new FileLock(dir, { ...FAIR, maxWaitMs: 60_000 });
      const abort = new AbortController();
      const waiting = waiter.acquire(abort.signal);
      await waitFor(
        async () => (await queuedTickets(queueDir)).length === 1,
        "the waiter queued",
      );
      abort.abort(new Error("run cancelled"));
      await assertRejects(() => waiting, Error, "run cancelled");
      assertEquals(await queuedTickets(queueDir), []);
      assertEquals((await holder.inspect())?.nonce, holder.heldNonce);
    } finally {
      await holder.release();
    }
  });
});

Deno.test("FileLock fairQueue: waiters take a released lock in the order they queued", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 30_000 });
    await holder.acquire();
    const queueDir = await lockQueueDir(dir, undefined, ".datastore.lock");
    const order: number[] = [];
    const waits: Promise<void>[] = [];
    try {
      for (let i = 0; i < 4; i++) {
        const waiter = new FileLock(dir, { ...FAIR, maxWaitMs: 60_000 });
        waits.push(
          waiter.acquire().then(async () => {
            order.push(i);
            await waiter.release();
          }),
        );
        await waitFor(
          async () => (await queuedTickets(queueDir)).length === i + 1,
          `waiter ${i} queued`,
        );
      }
    } finally {
      await holder.release();
      await Promise.all(waits);
    }
    assertEquals(order, [0, 1, 2, 3]);
    assertEquals(await pathExists(queueDir), false);
  });
});

Deno.test("FileLock fairQueue: a waiter whose ticket is removed queues again and still takes the lock", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 30_000 });
    await holder.acquire();
    const queueDir = await lockQueueDir(dir, undefined, ".datastore.lock");
    const waiter = new FileLock(dir, { ...FAIR, maxWaitMs: 60_000 });
    const waiting = waiter.acquire();
    let released = false;
    try {
      await waitFor(
        async () => (await queuedTickets(queueDir)).length === 1,
        "the waiter queued",
      );
      const [first] = await queuedTickets(queueDir);
      await Deno.remove(join(queueDir, first));
      await waitFor(async () => {
        const now = await queuedTickets(queueDir);
        return now.length === 1 && now[0] !== first;
      }, "the waiter queued again");
      await holder.release();
      released = true;
      await waiting;
      assert(waiter.heldNonce !== undefined);
      await waiter.release();
    } finally {
      if (!released) await holder.release();
      await waiting.catch(() => {});
    }
  });
});

Deno.test("FileLock fairQueue: a ticket ahead whose process is gone on this host is skipped without waiting out its TTL", async () => {
  await withTempDir(async (dir) => {
    const queueDir = await lockQueueDir(dir, undefined, ".datastore.lock");
    await Deno.mkdir(queueDir, { recursive: true });
    const dead = formatTicketName({
      seq: 1,
      hostIdHash: await ownHostIdHash(),
      pid: 999_999,
      nonce: "a".repeat(32),
    });
    await Deno.writeTextFile(join(queueDir, dead), "");
    // a TTL far past the wait proves the pid alone removed the ticket
    const lock = new FileLock(
      dir,
      { ...FAIR, maxWaitMs: 30_000, ticketTtlMs: 3_600_000 },
      fsLockFileOps,
      { ...fsLockQueueOps, processGone: (pid) => pid === 999_999 },
    );
    await lock.acquire();
    try {
      assertEquals(await pathExists(join(queueDir, dead)), false);
    } finally {
      await lock.release();
    }
  });
});

Deno.test("FileLock fairQueue: a ticket ahead from another host whose heartbeat stopped is skipped after its TTL", async () => {
  await withTempDir(async (dir) => {
    const queueDir = await lockQueueDir(dir, undefined, ".datastore.lock");
    await Deno.mkdir(queueDir, { recursive: true });
    const own = await ownHostIdHash();
    const foreign = formatTicketName({
      seq: 1,
      hostIdHash: own === "ffffffff" ? "eeeeeeee" : "ffffffff",
      pid: Deno.pid,
      nonce: "a".repeat(32),
    });
    await Deno.writeTextFile(join(queueDir, foreign), "");
    const lock = new FileLock(dir, {
      ...FAIR,
      maxWaitMs: 30_000,
      ticketTtlMs: 100,
    });
    await lock.acquire();
    try {
      assertEquals(await pathExists(join(queueDir, foreign)), false);
    } finally {
      await lock.release();
    }
  });
});

Deno.test("FileLock fairQueue: the head clears a stale holder and takes the lock", async () => {
  await withTempDir(async (dir) => {
    await plantCrashed(
      join(dir, ".datastore.lock"),
      staleRecord(crypto.randomUUID()),
    );
    const lock = new FileLock(dir, { ...FAIR, maxWaitMs: 30_000 });
    await lock.acquire();
    try {
      assertEquals((await lock.inspect())?.pid, Deno.pid);
      const queueDir = await lockQueueDir(dir, undefined, ".datastore.lock");
      assertEquals(await queuedTickets(queueDir), []);
    } finally {
      await lock.release();
    }
  });
});

Deno.test("FileLock fairQueue: tryAcquire never queues", async () => {
  await withTempDir(async (dir) => {
    const holder = new FileLock(dir, { ttlMs: 30_000 });
    await holder.acquire();
    try {
      const lock = new FileLock(dir, FAIR);
      assertEquals(await lock.tryAcquire(), false);
      assertEquals(await pathExists(join(dir, LOCK_QUEUES_DIR)), false);
    } finally {
      await holder.release();
    }
  });
});

Deno.test("FileLock: headMaxBackoffMs defaults to maxBackoffMs", () => {
  assertEquals(new FileLock("/x", { maxBackoffMs: 77 }).headMaxBackoffMs, 77);
  assertEquals(
    new FileLock("/x", { maxBackoffMs: 77, headMaxBackoffMs: 5 })
      .headMaxBackoffMs,
    5,
  );
});

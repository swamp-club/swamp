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
  assertThrows,
} from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { join } from "@std/path";
import { hostname } from "node:os";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  plantedIdentity,
  plantV3WriterLease,
} from "./v3_writer_lock_test_helpers.ts";
import type { ProcessIdentity } from "../../domain/datastore_v3/process_liveness.ts";
import { DEFAULT_LOCK_TTL_MS, FileLock } from "../persistence/file_lock.ts";
import { FileSystemControlPlaneStore } from "../persistence/fs_control_plane_store.ts";
import {
  fenceKey,
  releasedKey,
  SERVE_WRITER_LEASE_TTL_MS,
  WRITER_LEASE_CLOCK_SKEW_MS,
  WriterFencedError,
} from "../../domain/datastore_v3/writer_lease.ts";
import {
  acquireV3WriterLock,
  advanceV3WriterLease,
  assertV3WriterCurrent,
  checkV3WriterLease,
  COMMIT_SECTION_LEASE_POLL,
  holdsCurrentV3WriterLease,
  holdsV3WriterLock,
  onV3HoldRetaken,
  onV3LeaseLost,
  onV3LeaseTaken,
  recordV3LeaseWaitsForTesting,
  setV3WriterBusyServeAddress,
  stopV3WriterRenewal,
  tryAcquireV3WriterLock,
  V3_LEGACY_WRITER_LOCK_KEY,
  V3_WRITER_LEASE_DIR,
  V3WriterBusyError,
  v3WriterFence,
  type V3WriterFenceStore,
  v3WriterLeaseConfirmed,
  v3WriterLeaseExpiresAt,
  v3WriterLeaseHolder,
  v3WriterLockHandle,
} from "./v3_writer_lock.ts";
import { ProcessRuntime } from "../runtime/process_runtime.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-v3-writer-lock-" });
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

function memoryFenceStore(initial?: number): V3WriterFenceStore & {
  raised: number[];
} {
  let fence = initial;
  const raised: number[] = [];
  return {
    raised,
    writerFence: () => fence,
    raiseWriterFence(next) {
      if (fence !== undefined && next < fence) {
        return Promise.reject(new WriterFencedError(next, fence));
      }
      fence = next;
      raised.push(next);
      return Promise.resolve();
    },
  };
}

async function plantFence(
  dir: string,
  fence: number,
  host: string,
  options: { acquiredAt?: Date; process?: ProcessIdentity | null } = {},
): Promise<void> {
  // By default as a process on `host` names itself; null as a swamp from
  // before identities.
  const process = options.process === undefined
    ? await plantedIdentity(host)
    : options.process;
  await new FileSystemControlPlaneStore(dir).put(
    fenceKey(fence),
    new TextEncoder().encode(JSON.stringify({
      fence,
      holder: "other",
      hostname: host,
      pid: 2147483647,
      ...(process !== null ? { process } : {}),
      nonce: crypto.randomUUID(),
      ttlMs: 60_000,
      acquiredAt: (options.acquiredAt ?? new Date()).toISOString(),
    })),
  );
}

Deno.test("acquireV3WriterLock: one hold per process, released by the last caller", async () => {
  await withTempDir(async (dir) => {
    const handle = v3WriterLockHandle(dir);
    const first = await acquireV3WriterLock(dir);
    const second = await acquireV3WriterLock(dir);
    assert(holdsV3WriterLock(dir));
    assertEquals(v3WriterFence(dir), 1);
    assertEquals((await handle.inspect())?.pid, Deno.pid);

    await first();
    assert(holdsV3WriterLock(dir), "the second caller still holds it");
    assertEquals((await handle.inspect())?.fence, 1);

    await second();
    assertEquals(holdsV3WriterLock(dir), false);
    assertEquals(v3WriterFence(dir), undefined);
    assertEquals(await handle.inspect(), null, "released");
    await second();
  });
});

Deno.test("acquireV3WriterLock: each acquisition takes the next fence, and records it in commits.db", async () => {
  await withTempDir(async (dir) => {
    const fences = memoryFenceStore();
    for (const expected of [1, 2, 3]) {
      const release = await acquireV3WriterLock(dir, { fenceStore: fences });
      assertEquals(v3WriterFence(dir), expected);
      await release();
    }
    assertEquals(fences.raised, [1, 2, 3]);
  });
});

Deno.test("acquireV3WriterLock: the next fence is above the one commits.db has seen, even when the lease's records are gone", async () => {
  await withTempDir(async (dir) => {
    const fences = memoryFenceStore(7);
    const release = await acquireV3WriterLock(dir, { fenceStore: fences });
    try {
      assertEquals(v3WriterFence(dir), 8);
    } finally {
      await release();
    }
  });
});

Deno.test("acquireV3WriterLock: a fence commits.db refuses releases the lease and leaves no hold behind", async () => {
  await withTempDir(async (dir) => {
    const failing: V3WriterFenceStore = {
      writerFence: () => undefined,
      raiseWriterFence: () => Promise.reject(new WriterFencedError(1, 9)),
    };
    await assertRejects(
      () => acquireV3WriterLock(dir, { fenceStore: failing }),
      WriterFencedError,
    );
    assertEquals(holdsV3WriterLock(dir), false);
    assertEquals(v3WriterFence(dir), undefined);
    assertEquals(await v3WriterLockHandle(dir).inspect(), null);
    const release = await acquireV3WriterLock(dir);
    try {
      assertEquals(v3WriterFence(dir), 2);
    } finally {
      await release();
    }
  });
});

Deno.test("acquireV3WriterLock: a hold in another runtime is contended for, never joined", async () => {
  await withTempDir(async (dir) => {
    const other = new ProcessRuntime(`other-${crypto.randomUUID()}`);
    const takenInOther: number[] = [];
    const stopListening = other.run(() =>
      onV3LeaseTaken((_path, fence) => {
        takenInOther.push(fence);
      })
    );
    const release = await acquireV3WriterLock(dir);
    try {
      assertEquals(takenInOther, [], "a take is told only to its own runtime");
      await other.run(async () => {
        assertEquals(holdsV3WriterLock(dir), false);
        assertEquals(v3WriterFence(dir), undefined);
        await assertRejects(
          () => acquireV3WriterLock(dir, { maxWaitMs: 100 }),
          V3WriterBusyError,
        );
        assertEquals(await tryAcquireV3WriterLock(dir), undefined);
      });
      assert(
        holdsV3WriterLock(dir),
        "the refused runtime left this hold alone",
      );
    } finally {
      await release();
    }
    const releaseOther = await other.run(() =>
      acquireV3WriterLock(dir, { maxWaitMs: 1000 })
    );
    try {
      assertEquals(other.run(() => v3WriterFence(dir)), 2);
      assertEquals(holdsV3WriterLock(dir), false);
      assertEquals(takenInOther, [2]);
    } finally {
      await releaseOther();
      stopListening();
    }
  });
});

Deno.test("acquireV3WriterLock: a queued acquire waits in line with a ticket it removes, and a zero-wait one never writes one", async () => {
  await withTempDir(async (dir) => {
    const other = new ProcessRuntime(`other-${crypto.randomUUID()}`);
    const tickets = () =>
      new FileSystemControlPlaneStore(dir).list("writer-queue/");
    const release = await acquireV3WriterLock(dir);
    try {
      await other.run(async () => {
        await assertRejects(
          () => acquireV3WriterLock(dir, { maxWaitMs: 0, queue: {} }),
          V3WriterBusyError,
        );
        assertEquals(await tickets(), []);
        const waiting = acquireV3WriterLock(dir, {
          maxWaitMs: 1_500,
          queue: {},
        });
        const refused = assertRejects(() => waiting, V3WriterBusyError);
        await waitFor(
          async () => (await tickets()).length === 1,
          "the waiter queued",
        );
        await refused;
        assertEquals(await tickets(), []);
      });
    } finally {
      await release();
    }
  });
});

Deno.test("acquireV3WriterLock: another process's hold refuses with its holder named", async () => {
  await withTempDir(async (dir) => {
    await plantFence(dir, 1, `other-host-${crypto.randomUUID()}`);
    const error = await assertRejects(
      () => acquireV3WriterLock(dir, { maxWaitMs: 100 }),
      V3WriterBusyError,
    );
    assertEquals(error.code, "datastore_v3_writer_busy");
    assert(error.message.includes("(other, pid 2147483647)"));
    assertEquals(holdsV3WriterLock(dir), false);

    await new FileSystemControlPlaneStore(dir).putIfAbsent(
      releasedKey(1),
      new TextEncoder().encode("{}"),
    );
    const release = await acquireV3WriterLock(dir, { maxWaitMs: 1000 });
    try {
      assertEquals(v3WriterFence(dir), 2);
    } finally {
      await release();
    }
  });
});

Deno.test("acquireV3WriterLock: another host's holder is alive until its lease expires, whatever its pid here", async () => {
  await withTempDir(async (dir) => {
    await plantFence(dir, 1, `other-host-${crypto.randomUUID()}`);
    await assertRejects(
      () => acquireV3WriterLock(dir, { maxWaitMs: 100 }),
      V3WriterBusyError,
    );
  });
});

Deno.test("acquireV3WriterLock: another host's holder whose lease expired is taken over", async () => {
  await withTempDir(async (dir) => {
    await plantFence(dir, 4, `other-host-${crypto.randomUUID()}`, {
      acquiredAt: new Date(Date.now() - 600_000),
    });
    const release = await acquireV3WriterLock(dir, { maxWaitMs: 100 });
    try {
      assertEquals(v3WriterFence(dir), 5);
    } finally {
      await release();
    }
  });
});

Deno.test("acquireV3WriterLock: a holder in another pid namespace with this hostname is refused, not taken over (swamp-club#3564)", async () => {
  await withTempDir(async (dir) => {
    // A container sharing this hostname: its pid means nothing here.
    const kernel = await plantedIdentity(hostname());
    await plantFence(dir, 1, hostname(), {
      process: { ...kernel, host: `${kernel.host}#pid:[4026532999]` },
    });
    await assertRejects(
      () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
      V3WriterBusyError,
    );
    assertEquals(holdsV3WriterLock(dir), false);
  });
});

Deno.test("acquireV3WriterLock: a record from a swamp before identities is judged by its TTL alone, even naming a pid gone here", async () => {
  await withTempDir(async (dir) => {
    await plantFence(dir, 1, hostname(), { process: null });
    await assertRejects(
      () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
      V3WriterBusyError,
    );
    await plantFence(dir, 2, hostname(), {
      process: null,
      acquiredAt: new Date(Date.now() - 600_000),
    });
    const release = await acquireV3WriterLock(dir, { maxWaitMs: 0 });
    try {
      assertEquals(v3WriterFence(dir), 3);
    } finally {
      await release();
    }
  });
});

Deno.test("acquireV3WriterLock: a fence record naming this process's own pid is alive, not a predecessor's", async () => {
  await withTempDir(async (dir) => {
    await plantV3WriterLease(dir, { pid: Deno.pid });
    await assertRejects(
      () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
      V3WriterBusyError,
    );
  });
});

Deno.test("acquireV3WriterLock: a holder on this host whose process is gone is taken over at once", async () => {
  await withTempDir(async (dir) => {
    await plantFence(dir, 1, hostname());
    const release = await acquireV3WriterLock(dir, { maxWaitMs: 0 });
    try {
      assertEquals(v3WriterFence(dir), 2);
    } finally {
      await release();
    }
  });
});

Deno.test("acquireV3WriterLock: a live Phase 3 writer lock refuses the lease", async () => {
  await withTempDir(async (dir) => {
    const legacy = new FileLock(dir, { lockKey: V3_LEGACY_WRITER_LOCK_KEY });
    await legacy.acquire();
    try {
      const error = await assertRejects(
        () => acquireV3WriterLock(dir, { maxWaitMs: 100 }),
        V3WriterBusyError,
      );
      assert(error.message.includes(`pid ${Deno.pid}`));
      assertEquals((await v3WriterLockHandle(dir).inspect())?.pid, Deno.pid);
    } finally {
      await legacy.release();
    }
    const release = await acquireV3WriterLock(dir, { maxWaitMs: 100 });
    await release();
  });
});

Deno.test("acquireV3WriterLock: a Phase 3 lock past its TTL does not refuse the lease, even naming a live pid here", async () => {
  await withTempDir(async (dir) => {
    // A crashed Phase 3 swamp's lock whose pid was reused by a live process.
    await Deno.mkdir(join(dir, "_control"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, V3_LEGACY_WRITER_LOCK_KEY),
      JSON.stringify({
        holder: "old",
        hostname: hostname(),
        pid: Deno.pid,
        acquiredAt: new Date(Date.now() - 600_000).toISOString(),
        ttlMs: 30_000,
        nonce: crypto.randomUUID(),
      }),
    );
    const release = await acquireV3WriterLock(dir, { maxWaitMs: 0 });
    await release();
  });
});

Deno.test("v3WriterLockHandle: force release marks the lease released, and its holder finds itself fenced", async () => {
  await withTempDir(async (dir) => {
    const release = await acquireV3WriterLock(dir);
    try {
      const handle = v3WriterLockHandle(dir);
      const info = await handle.inspect();
      assertEquals(info?.fence, 1);
      assertEquals(await handle.forceRelease("not-the-nonce"), false);
      assert(await handle.forceRelease(info!.nonce!));
      assertEquals(await handle.inspect(), null);

      const other = await tryAcquireV3WriterLockElsewhere(dir);
      assertEquals(other, 2);
      await assertRejects(() => checkV3WriterLease(dir), WriterFencedError);
      assertThrows(() => assertV3WriterCurrent(dir), WriterFencedError);
    } finally {
      await release();
    }
  });
});

async function tryAcquireV3WriterLockElsewhere(dir: string): Promise<number> {
  const store = new FileSystemControlPlaneStore(dir);
  const keys = await store.list("writer/");
  const next = keys.filter((key) => key.includes("fence-")).length + 1;
  await plantFence(dir, next, `other-host-${crypto.randomUUID()}`);
  return next;
}

Deno.test("tryAcquireV3WriterLock: takes the lease without waiting, or resolves undefined when it is held", async () => {
  await withTempDir(async (dir) => {
    const release = await tryAcquireV3WriterLock(dir);
    assert(release !== undefined);
    assertEquals(holdsV3WriterLock(dir), false, "the hold is not shared");
    assertEquals(await tryAcquireV3WriterLock(dir), undefined);
    await release();

    const held = await acquireV3WriterLock(dir);
    try {
      assertEquals(
        await tryAcquireV3WriterLock(dir),
        undefined,
        "this process already writes",
      );
    } finally {
      await held();
    }
  });
});

Deno.test("acquireV3WriterLock: once the process's hold is lost, the next acquire waits for the other writer and takes a higher fence", async () => {
  await withTempDir(async (dir) => {
    const lifetime = await acquireV3WriterLock(dir, { retakeLost: true });
    try {
      assertEquals(v3WriterFence(dir), 1);
      const other = await plantV3WriterLease(dir, { pid: Deno.pid });
      await assertRejects(() => checkV3WriterLease(dir), WriterFencedError);

      await assertRejects(
        () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
        V3WriterBusyError,
      );
      assertThrows(() => assertV3WriterCurrent(dir), WriterFencedError);

      await other.release();
      const next = await acquireV3WriterLock(dir, { maxWaitMs: 0 });
      assertEquals(v3WriterFence(dir), other.fence + 1);
      assertV3WriterCurrent(dir);
      await next();
      assert(holdsV3WriterLock(dir), "the lifetime hold still holds");
      assertEquals(v3WriterFence(dir), other.fence + 1);
    } finally {
      await lifetime();
    }
    assertEquals(await v3WriterLockHandle(dir).inspect(), null);
  });
});

Deno.test("acquireV3WriterLock: a hold taken with serve's TTL records it, and a retake after a loss keeps it", async () => {
  await withTempDir(async (dir) => {
    const lapse = SERVE_WRITER_LEASE_TTL_MS + WRITER_LEASE_CLOCK_SKEW_MS;
    const lapsesWithin = async (before: number, after: number) => {
      const expiresAt = await v3WriterLeaseExpiresAt(dir);
      assert(
        expiresAt !== undefined && expiresAt >= before + lapse &&
          expiresAt <= after + lapse,
        `${expiresAt} within [${before + lapse}, ${after + lapse}]`,
      );
    };
    let before = Date.now();
    const lifetime = await acquireV3WriterLock(dir, {
      retakeLost: true,
      ttlMs: SERVE_WRITER_LEASE_TTL_MS,
    });
    try {
      await lapsesWithin(before, Date.now());
      const other = await plantV3WriterLease(dir, { pid: Deno.pid });
      await assertRejects(() => checkV3WriterLease(dir), WriterFencedError);
      await other.release();
      // a caller asking for no TTL joins the hold and retakes it on serve's TTL
      before = Date.now();
      const joined = await acquireV3WriterLock(dir, { maxWaitMs: 0 });
      assertEquals(v3WriterFence(dir), other.fence + 1);
      await lapsesWithin(before, Date.now());
      await joined();
    } finally {
      await lifetime();
    }
  });
});

Deno.test("onV3LeaseLost: a renewal that finds the hold taken over, and cannot take it back, tells the listeners", async () => {
  await withTempDir(async (dir) => {
    const heard: string[] = [];
    const unsubscribe = onV3LeaseLost((path) => heard.push(path));
    const lifetime = await acquireV3WriterLock(dir, {
      retakeLost: true,
      ttlMs: 300,
    });
    const other = await plantV3WriterLease(dir, { pid: Deno.pid });
    try {
      await waitFor(() => heard.length > 0, "the lease-lost listener");
      assertEquals(heard.length, 1);
      assertEquals(holdsCurrentV3WriterLease(dir), false);
    } finally {
      unsubscribe();
      await other.release();
      await lifetime();
    }
  });
});

Deno.test("acquireV3WriterLock: a retake that fails after every other caller released ends the hold", async () => {
  await withTempDir(async (dir) => {
    const first = await acquireV3WriterLock(dir, { retakeLost: true });
    const other = await plantV3WriterLease(dir, { pid: Deno.pid });
    await assertRejects(() => checkV3WriterLease(dir), WriterFencedError);
    try {
      const second = acquireV3WriterLock(dir, { maxWaitMs: 200 });
      await first();
      await assertRejects(() => second, V3WriterBusyError);
      // Nothing in the process holds the datastore, so nothing renews or
      // takes the lease back.
      assertEquals(holdsV3WriterLock(dir), false);
      const probe = await tryAcquireV3WriterLock(dir);
      assertEquals(probe, undefined, "the other writer still holds it");
      await other.release();
      const taken = await tryAcquireV3WriterLock(dir);
      assert(taken !== undefined, "no stranded hold blocks the next writer");
      await taken();
    } finally {
      await other.release();
    }
  });
});

Deno.test("acquireV3WriterLock: a caller that waits is not refused by an attempt it joined that did not wait", async () => {
  await withTempDir(async (dir) => {
    const lifetime = await acquireV3WriterLock(dir, { retakeLost: true });
    const other = await plantV3WriterLease(dir, { pid: Deno.pid });
    try {
      await assertRejects(() => checkV3WriterLease(dir), WriterFencedError);
      const quick = acquireV3WriterLock(dir, { maxWaitMs: 0 });
      const patient = acquireV3WriterLock(dir, { maxWaitMs: 5_000 });
      await assertRejects(() => quick, V3WriterBusyError);
      await other.release();
      const next = await patient;
      assert(v3WriterFence(dir)! > other.fence);
      await next();
    } finally {
      await other.release();
      await lifetime();
    }
  });
});

Deno.test("acquireV3WriterLock: a one-shot command's lost hold is not taken again, so it fails as a whole", async () => {
  await withTempDir(async (dir) => {
    const command = await acquireV3WriterLock(dir);
    const other = await plantV3WriterLease(dir, { pid: Deno.pid });
    try {
      await assertRejects(() => checkV3WriterLease(dir), WriterFencedError);
      await other.release();
      // free again, yet the command does not take it back and nothing in it
      // joins the lost hold: every later commit and join is refused, as its
      // error says
      await assertRejects(
        () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
        WriterFencedError,
      );
      assertThrows(() => assertV3WriterCurrent(dir), WriterFencedError);
      assertEquals(v3WriterFence(dir), 1);
    } finally {
      await other.release();
      await command();
    }
  });
});

Deno.test("acquireV3WriterLock: a join finds a loss its renewal has not noticed yet in the lease's records (swamp-club#3564)", async () => {
  await withTempDir(async (dir) => {
    const command = await acquireV3WriterLock(dir);
    try {
      await new FileSystemControlPlaneStore(dir).putIfAbsent(
        releasedKey(1),
        new TextEncoder().encode(JSON.stringify({ fence: 1, by: "force" })),
      );
      await plantV3WriterLease(dir, { pid: Deno.ppid });
      await assertRejects(
        () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
        WriterFencedError,
      );
    } finally {
      await command();
    }
  });
});

Deno.test({
  name:
    "acquireV3WriterLock: a join goes ahead when the lease's records cannot be read",
  // Root reads a directory whatever its mode.
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  async fn() {
    await withTempDir(async (dir) => {
      const command = await acquireV3WriterLock(dir);
      const leaseDir = join(dir, V3_WRITER_LEASE_DIR);
      await Deno.chmod(leaseDir, 0o000);
      try {
        const joined = await acquireV3WriterLock(dir, { maxWaitMs: 0 });
        await joined();
      } finally {
        await Deno.chmod(leaseDir, 0o755);
        await command();
      }
    });
  },
});

Deno.test("tryAcquireV3WriterLock: the recovery's hold is renewed until it is released", async () => {
  await withTempDir(async (dir) => {
    const release = await tryAcquireV3WriterLock(dir, { ttlMs: 30 });
    assert(release !== undefined);
    const heartbeat = join(dir, V3_WRITER_LEASE_DIR, "heartbeat-000000000001");
    try {
      const first = await Deno.readTextFile(heartbeat);
      await waitFor(
        () => Deno.readTextFile(heartbeat).then((now) => now !== first),
        "the recovery's hold renewed",
      );
    } finally {
      await release();
    }
    await assertRejects(() => Deno.stat(heartbeat), Deno.errors.NotFound);
    assertEquals(await v3WriterLockHandle(dir).inspect(), null);
  });
});

Deno.test("v3WriterLockHandle: the lease's records live under _control/writer", async () => {
  await withTempDir(async (dir) => {
    const release = await acquireV3WriterLock(dir);
    await release();
    const names: string[] = [];
    for await (const entry of Deno.readDir(join(dir, V3_WRITER_LEASE_DIR))) {
      names.push(entry.name);
    }
    assertEquals(names.sort(), [
      "fence-000000000001",
      "released-000000000001",
    ]);
  });
});

Deno.test("onV3LeaseTaken: hears every fence, the read-only recovery's included", async () => {
  await withTempDir(async (dir) => {
    const heard: number[] = [];
    const stop = onV3LeaseTaken((path, fence) => {
      if (path === dir) heard.push(fence);
    });
    try {
      const fences = memoryFenceStore();
      await (await acquireV3WriterLock(dir, { fenceStore: fences }))();
      const recovery = await tryAcquireV3WriterLock(dir, {
        fenceStore: fences,
      });
      assert(recovery !== undefined);
      await recovery();
      assertEquals(heard, [1, 2]);
    } finally {
      stop();
    }
  });
});

Deno.test("onV3LeaseTaken: a listener that throws leaves a normal hold", async () => {
  await withTempDir(async (dir) => {
    const stop = onV3LeaseTaken((path) => {
      if (path === dir) throw new Error("lineage write failed");
    });
    try {
      const release = await acquireV3WriterLock(dir, {
        fenceStore: memoryFenceStore(),
      });
      assert(holdsV3WriterLock(dir));
      assertEquals(v3WriterFence(dir), 1);
      await release();
      assertEquals(holdsV3WriterLock(dir), false);
      assertEquals(await v3WriterLockHandle(dir).inspect(), null, "released");
    } finally {
      stop();
    }
  });
});

Deno.test("advanceV3WriterLease: moves the process's hold to the next fence and tells the retake listeners (swamp-club#3935)", async () => {
  await withTempDir(async (dir) => {
    const fences = memoryFenceStore();
    const retaken: number[] = [];
    const unsubscribe = onV3HoldRetaken((_path, fence) => {
      retaken.push(fence);
    });
    const release = await acquireV3WriterLock(dir, { fenceStore: fences });
    try {
      assertEquals(await advanceV3WriterLease(dir), 2);
      assertEquals(v3WriterFence(dir), 2);
      assertEquals(fences.raised, [1, 2]);
      assertEquals(retaken, [2]);
    } finally {
      unsubscribe();
      await release();
    }
    assertEquals(await v3WriterLockHandle(dir).inspect(), null);
    assertEquals(await advanceV3WriterLease(dir), undefined);
  });
});

Deno.test("advanceV3WriterLease: a move that fails still lets the hold be released (swamp-club#3935)", async () => {
  await withTempDir(async (dir) => {
    const fences = memoryFenceStore();
    let refuse = false;
    const failing: V3WriterFenceStore = {
      writerFence: fences.writerFence,
      raiseWriterFence: (next) =>
        refuse
          ? Promise.reject(new Error("commits.db is busy"))
          : fences.raiseWriterFence(next),
    };
    const release = await acquireV3WriterLock(dir, { fenceStore: failing });
    refuse = true;
    await assertRejects(() => advanceV3WriterLease(dir), Error, "busy");
    await release();
    assertEquals(holdsV3WriterLock(dir), false);
  });
});

Deno.test("v3WriterLeaseConfirmed: a hold just taken, and kept renewed, is confirmed; none once released", async () => {
  await withTempDir(async (dir) => {
    assertEquals(v3WriterLeaseConfirmed(dir), false);
    const ttlMs = 300;
    const taken = Date.now();
    const release = await acquireV3WriterLock(dir, { ttlMs });
    try {
      assert(v3WriterLeaseConfirmed(dir));
      // read from the store, since a stale confirmation check asks for a renewal itself
      await waitFor(async () => {
        const expiresAt = await v3WriterLeaseExpiresAt(dir);
        return expiresAt !== undefined &&
          expiresAt - ttlMs - WRITER_LEASE_CLOCK_SKEW_MS > taken + 2 * ttlMs;
      }, "the background renewals to carry the lease past two TTLs");
      // a renewal slower than the TTL on a loaded host may lag the check once
      await waitFor(
        () => v3WriterLeaseConfirmed(dir),
        "the renewed lease to be confirmed",
      );
    } finally {
      await release();
    }
    assertEquals(v3WriterLeaseConfirmed(dir), false);
  });
});

Deno.test("v3WriterLeaseExpiresAt: 0 with no lease or a released one; a held lease lapses at its renewal plus its TTL and the skew allowance", async () => {
  await withTempDir(async (dir) => {
    assertEquals(await v3WriterLeaseExpiresAt(dir), 0);
    const before = Date.now();
    const release = await acquireV3WriterLock(dir);
    const after = Date.now();
    const lapse = DEFAULT_LOCK_TTL_MS + WRITER_LEASE_CLOCK_SKEW_MS;
    const expiresAt = await v3WriterLeaseExpiresAt(dir);
    assert(
      expiresAt !== undefined && expiresAt >= before + lapse &&
        expiresAt <= after + lapse,
      `${expiresAt} within [${before + lapse}, ${after + lapse}]`,
    );
    await release();
    assertEquals(await v3WriterLeaseExpiresAt(dir), 0);
  });
});

Deno.test("v3WriterLeaseExpiresAt: a lease expired by its TTL reads as its past lapse, not 0; one whose holder is gone lapses now; a released one reads 0", async () => {
  await withTempDir(async (dir) => {
    const ttlMs = 1_000;
    const acquiredAt = new Date(
      Date.now() - 60_000 - ttlMs - WRITER_LEASE_CLOCK_SKEW_MS,
    );
    const expired = await plantV3WriterLease(dir, {
      pid: Deno.pid,
      ttlMs,
      acquiredAt,
    });
    assertEquals(
      await v3WriterLeaseExpiresAt(dir),
      acquiredAt.getTime() + ttlMs + WRITER_LEASE_CLOCK_SKEW_MS,
    );
    await expired.release();
    assertEquals(await v3WriterLeaseExpiresAt(dir), 0);

    const before = Date.now();
    const gone = await plantV3WriterLease(dir, { pid: 2147483647 });
    const expiresAt = await v3WriterLeaseExpiresAt(dir);
    assert(
      expiresAt !== undefined && expiresAt >= before &&
        expiresAt <= Date.now(),
      `${expiresAt} within [${before}, now]`,
    );
    await gone.release();
    assertEquals(await v3WriterLeaseExpiresAt(dir), 0);
  });
});

Deno.test("stopV3WriterRenewal: the hold lapses unrenewed, and a release still ends it", async () => {
  await withTempDir(async (dir) => {
    const ttlMs = 300;
    const release = await acquireV3WriterLock(dir, { ttlMs });
    try {
      await stopV3WriterRenewal(dir);
      const expiresAt = await v3WriterLeaseExpiresAt(dir);
      assert(expiresAt !== undefined && expiresAt > 0);
      // a stale confirmation check would otherwise ask for a renewal
      await waitFor(
        () => !v3WriterLeaseConfirmed(dir),
        "the unrenewed lease to pass its TTL",
      );
      assertEquals(v3WriterLeaseConfirmed(dir), false);
      assertEquals(await v3WriterLeaseExpiresAt(dir), expiresAt);
      assert(holdsCurrentV3WriterLease(dir));
    } finally {
      await release();
    }
    assertEquals(await v3WriterLeaseExpiresAt(dir), 0);
  });
});

Deno.test("acquireV3WriterLock: a lease serve holds refuses with --server, naming the serve address when one is known", async () => {
  await withTempDir(async (dir) => {
    await plantV3WriterLease(dir, {
      pid: 2147483647,
      hostname: `other-host-${crypto.randomUUID()}`,
      role: "serve",
    });
    try {
      const unnamed = await assertRejects(
        () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
        V3WriterBusyError,
      );
      assertEquals(unnamed.code, "datastore_v3_writer_busy");
      assertStringIncludes(unnamed.message, "swamp serve (test@other-host-");
      assertStringIncludes(unnamed.message, "add --server <url>");
      assertStringIncludes(unnamed.message, "Nothing was changed.");

      setV3WriterBusyServeAddress("https://serve.example.com");
      const named = await assertRejects(
        () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
        V3WriterBusyError,
      );
      assertStringIncludes(
        named.message,
        "add --server https://serve.example.com",
      );
    } finally {
      setV3WriterBusyServeAddress(undefined);
    }
  });
});

Deno.test("acquireV3WriterLock: a lease another process holds refuses without --server, even with a serve address known", async () => {
  await withTempDir(async (dir) => {
    await plantV3WriterLease(dir, {
      pid: 2147483647,
      hostname: `other-host-${crypto.randomUUID()}`,
    });
    setV3WriterBusyServeAddress("https://serve.example.com");
    try {
      const error = await assertRejects(
        () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
        V3WriterBusyError,
      );
      assert(!error.message.includes("--server"), error.message);
      assertStringIncludes(
        error.message,
        "Wait for it to finish, or, if it is swamp serve, run this command through serve.",
      );
    } finally {
      setV3WriterBusyServeAddress(undefined);
    }
  });
});

Deno.test("acquireV3WriterLock: a hold taken as serve records its role, keeps it when it advances, and refuses another runtime with --server", async () => {
  await withTempDir(async (dir) => {
    const release = await acquireV3WriterLock(dir, {
      retakeLost: true,
      role: "serve",
    });
    try {
      assertEquals((await v3WriterLeaseHolder(dir))?.record?.role, "serve");
      const advanced = await advanceV3WriterLease(dir);
      assert(advanced !== undefined);
      const holder = await v3WriterLeaseHolder(dir);
      assertEquals(holder?.fence, advanced);
      assertEquals(holder?.record?.role, "serve");

      const other = new ProcessRuntime(`other-${crypto.randomUUID()}`);
      const error = await other.run(() =>
        assertRejects(
          () => acquireV3WriterLock(dir, { maxWaitMs: 0 }),
          V3WriterBusyError,
        )
      );
      assertStringIncludes(error.message, "add --server <url>");
    } finally {
      await release();
    }
    const plain = await acquireV3WriterLock(dir);
    try {
      assertEquals((await v3WriterLeaseHolder(dir))?.record?.role, undefined);
    } finally {
      await plain();
    }
  });
});

Deno.test("acquireV3WriterLock: a commit section waiting on another holder polls in short steps, a whole-command take on the long backoff", async () => {
  for (const poll of [COMMIT_SECTION_LEASE_POLL, undefined]) {
    await withTempDir(async (dir) => {
      const other = new ProcessRuntime(`other-${crypto.randomUUID()}`);
      const release = await acquireV3WriterLock(dir);
      try {
        await other.run(async () => {
          using recorded = recordV3LeaseWaitsForTesting();
          await assertRejects(
            () =>
              acquireV3WriterLock(dir, {
                maxWaitMs: 400,
                ...(poll !== undefined ? { poll } : {}),
              }),
            V3WriterBusyError,
          );
          if (poll !== undefined) {
            assertEquals(recorded.waits[0], poll.retryMs);
            assert(
              recorded.waits.every((ms) => ms <= poll.maxRetryMs),
              `waits ${recorded.waits}`,
            );
          } else {
            assertEquals(recorded.waits[0], 250);
          }
        });
      } finally {
        await release();
      }
    });
  }
});

Deno.test("acquireV3WriterLock: a wait for serve warns that it waits for swamp serve, then refuses with --server once serve renews past the grace", async () => {
  const captured: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [
      {
        category: ["datastore", "v3"],
        lowestLevel: "warning",
        sinks: ["capture"],
      },
      { category: ["logtape", "meta"], lowestLevel: "error", sinks: [] },
    ],
    reset: true,
  });
  try {
    await withTempDir(async (dir) => {
      const release = await acquireV3WriterLock(dir, {
        role: "serve",
        ttlMs: 900,
      });
      try {
        const other = new ProcessRuntime(`other-${crypto.randomUUID()}`);
        const error = await other.run(() =>
          assertRejects(
            () =>
              acquireV3WriterLock(dir, {
                maxWaitMs: 60_000,
                poll: COMMIT_SECTION_LEASE_POLL,
                serveGraceMs: 4_000,
              }),
            V3WriterBusyError,
          )
        );
        assertEquals(error.code, "datastore_v3_writer_busy");
        assertStringIncludes(error.message, "add --server <url>");
      } finally {
        await release();
      }
    });
  } finally {
    await reset();
  }
  const waiting = captured.map((record) => record.message.join(""))
    .filter((message) => message.startsWith("Waiting for"));
  assertEquals(waiting.length, 1);
  assertStringIncludes(waiting[0], "Waiting for swamp serve (");
});

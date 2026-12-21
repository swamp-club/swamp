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
import { dirname, join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  V3ReplicationError,
  V3ReplicationUnavailableError,
} from "../../../domain/datastore_v3/litestream_replication.ts";
import {
  WRITER_FENCED_CODE,
  WriterFencedError,
} from "../../../domain/datastore_v3/writer_lease.ts";
import {
  type LitestreamControl,
  LitestreamControlError,
} from "./litestream_control_client.ts";
import {
  type LitestreamProcesses,
  SUPERVISOR_MARKER,
  type SupervisorLaunch,
} from "./litestream_processes.ts";
import {
  DEFAULT_REPLICATOR_TIMINGS,
  hostSupervisorCommand,
  LitestreamReplicator,
  type ReplicaReader,
  type ReplicatorDeps,
  resetForeignLitestreamState,
} from "./litestream_replicator.ts";
import {
  bridgeVerificationPath,
  ensureSharedDir,
  isMarkedForReplacement,
  readLitestreamStateOwner,
  readPresence,
  type ReplicationPaths,
  replicationPathsFor,
  writeCopyState,
  writeLineage,
  writePresence,
} from "./replication_files.ts";
import { parseSupervisorArgs } from "./replication_supervisor.ts";
import { withMockedEnv } from "../../persistence/path_test_helpers.ts";
import { helperTempDir } from "../../runtime/helper_process_env.ts";
import { ReplicaBridgeError } from "./replica_bridge.ts";
import {
  localProcess,
  setLocalProcessForTesting,
} from "../process_identity.ts";

const UNIX = Deno.build.os !== "windows";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  // Under /tmp: macOS TMPDIR is too long for a socket path.
  const dir = await Deno.makeTempDir({ dir: "/tmp", prefix: "swamp-ls-rep-" });
  try {
    await fn(await Deno.realPath(dir));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

interface FakeSidecar {
  readonly supervisorPid: number;
  readonly litestreamPid: number;
  readonly lineageFence: number;
  readonly lock: Deno.FsFile;
  alive: boolean;
  frozen: boolean;
}

class FakeWorld {
  time = Date.now();
  nextPid = 50_000;
  readonly sidecars: FakeSidecar[] = [];
  readonly killed: number[] = [];
  readonly groupSignals: [number, Deno.Signal][] = [];
  readonly commandLines = new Map<number, string>();
  readonly starting: Promise<void>[] = [];
  /** set, a launched supervisor takes its lock but records itself only once this resolves */
  presenceGate: Promise<void> | undefined;
  readonly gatedRecords: Promise<void>[] = [];
  syncAnswer: () => Promise<Record<string, unknown>> = () =>
    Promise.resolve({ status: "synced", txid: 2, replicated_txid: 2 });
  leaseCurrent = true;
  leaseCheckError: Error | undefined;
  leaseChecks = 0;

  constructor(readonly paths: ReplicationPaths) {}

  get live(): FakeSidecar[] {
    return this.sidecars.filter((s) => s.alive);
  }

  readonly processes: LitestreamProcesses = {
    launch: (launch: SupervisorLaunch) => {
      const options = parseSupervisorArgs(launch.args)!;
      const supervisorPid = this.nextPid++;
      const litestreamPid = this.nextPid++;
      this.commandLines.set(supervisorPid, `swamp ${launch.args.join(" ")}`);
      this.commandLines.set(
        litestreamPid,
        `litestream replicate -config ${this.paths.config} -no-expand-env`,
      );
      const lock = Deno.openSync(this.paths.supervisorLock, {
        read: true,
        write: true,
      });
      const sidecar: FakeSidecar = {
        supervisorPid,
        litestreamPid,
        lineageFence: options.lineageFence,
        lock,
        alive: true,
        frozen: false,
      };
      this.sidecars.push(sidecar);
      // Like a real supervisor: retry the lock the command's probe may still
      // hold, then record itself.
      const record = () =>
        Deno.writeTextFile(
          this.paths.presence,
          JSON.stringify({
            supervisorPid,
            litestreamPid,
            uid: Deno.uid(),
            hostname: Deno.hostname(),
            lineageFence: options.lineageFence,
            replicaPath: options.replicaPath,
            ...(options.owner !== undefined ? { owner: options.owner } : {}),
          }),
        );
      const gate = this.presenceGate;
      this.starting.push((async () => {
        while (!await lock.tryLock(true)) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        // kept out of starting, which the fake sleep awaits before the gate opens
        if (gate === undefined) await record();
        else this.gatedRecords.push(gate.then(record));
      })());
      return supervisorPid;
    },
    commandLine: (pid) => Promise.resolve(this.commandLines.get(pid)),
    isAlive: (pid) =>
      this.commandLines.has(pid) &&
      !this.sidecars.some((s) =>
        !s.alive && (s.supervisorPid === pid || s.litestreamPid === pid)
      ),
    signal: (pid) => {
      this.killed.push(pid);
    },
    signalGroup: (pgid, signal) => {
      this.killed.push(-pgid);
      this.groupSignals.push([pgid, signal]);
      for (const sidecar of this.sidecars) {
        if (sidecar.supervisorPid === pgid && sidecar.alive) {
          sidecar.alive = false;
          sidecar.lock.close();
          this.commandLines.delete(sidecar.supervisorPid);
          this.commandLines.delete(sidecar.litestreamPid);
        }
      }
    },
  };

  readonly control: LitestreamControl = {
    info: () => {
      const sidecar = this.live.at(-1);
      if (sidecar === undefined) {
        return Promise.reject(new LitestreamControlError("no socket", false));
      }
      if (sidecar.frozen) {
        return Promise.reject(new LitestreamControlError("no answer", true));
      }
      return Promise.resolve({ pid: sidecar.litestreamPid });
    },
    sync: () => this.syncAnswer() as never,
  };

  deps(over: Partial<ReplicatorDeps> = {}): ReplicatorDeps {
    return {
      processes: this.processes,
      control: this.control,
      resolveBinary: () => Promise.resolve("/bin/litestream"),
      supervisor: { command: "swamp", prefixArgs: [] },
      timings: {
        ...DEFAULT_REPLICATOR_TIMINGS,
        lockWaitMs: 300,
        startWaitMs: 300,
      },
      now: () => this.time,
      sleep: async (ms) => {
        // a launched fake supervisor records itself before the clock moves:
        // under load its real lock and write could outlast the fake start wait
        await Promise.allSettled(this.starting);
        this.time += ms;
        await new Promise((resolve) => setTimeout(resolve, 2));
      },
      privateRoot: dirname(this.paths.privateDir),
      ...over,
    };
  }

  request(db: string, fence: number) {
    return {
      commitsDb: db,
      replica: FILE,
      fence,
      assertLeaseCurrent: () => {
        this.leaseChecks++;
        if (this.leaseCheckError !== undefined) {
          return Promise.reject(this.leaseCheckError);
        }
        return this.leaseCurrent
          ? Promise.resolve()
          : Promise.reject(new WriterFencedError(fence, fence + 1));
      },
    };
  }

  close(): void {
    for (const sidecar of this.live) sidecar.lock.close();
  }
}

async function withWorld(
  fn: (world: FakeWorld, db: string) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    await Deno.mkdir(join(dir, "ds"));
    const db = join(dir, "ds", "commits.db");
    await Deno.writeTextFile(db, "");
    const paths = await replicationPathsFor(db, join(dir, "priv"));
    await ensureSharedDir(paths);
    const world = new FakeWorld(paths);
    try {
      await fn(world, db);
    } finally {
      world.close();
    }
  });
}

const FILE = { type: "file", path: "/replica" } as const;

Deno.test({
  name:
    "LitestreamReplicator.acquire: starts a sidecar when none runs, then reuses it",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const first = await replicator.acquire(world.request(db, 1));
      await first.sync(5_000);
      await first.release();
      const second = await replicator.acquire(world.request(db, 2));
      await second.release();
      assertEquals(world.sidecars.length, 1);
      assertEquals(world.killed, []);
      assertEquals(
        second.lineageFence,
        1,
        "the next fence continues the lineage",
      );
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.acquire: the sidecar it starts snapshots at the request's interval, hourly when unset",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const unset = await replicator.acquire(world.request(db, 1));
      assertStringIncludes(
        await Deno.readTextFile(world.paths.config),
        "\nsnapshot:\n  interval: 60m\n",
      );
      await unset.release();
    });
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const set = await replicator.acquire({
        ...world.request(db, 1),
        snapshotIntervalMs: 15 * 60_000,
      });
      assertStringIncludes(
        await Deno.readTextFile(world.paths.config),
        "\nsnapshot:\n  interval: 15m\n",
      );
      await set.release();
    });
  },
});

Deno.test({
  name: "LitestreamReplicator.acquire: holds in one process share one sidecar",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const a = await replicator.acquire(world.request(db, 1));
      const b = await replicator.acquire(world.request(db, 1));
      assertEquals(world.sidecars.length, 1);
      await a.release();
      await a.release();
      const probe = await Deno.open(world.paths.useLock, {
        read: true,
        write: true,
      });
      try {
        assertEquals(await probe.tryLock(true), false);
      } finally {
        probe.close();
      }
      await b.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.acquire: replaces a frozen sidecar after the wait, leaving one",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      await (await replicator.acquire(world.request(db, 1))).release();
      world.sidecars[0].frozen = true;
      const handle = await replicator.acquire(world.request(db, 2));
      await handle.release();
      assertEquals(world.sidecars.length, 2);
      assertEquals(world.live.length, 1);
      assertEquals(
        world.killed.includes(-world.sidecars[0].supervisorPid),
        true,
      );
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.acquire: another writer's fence in between replaces the sidecar's lineage",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      await (await replicator.acquire(world.request(db, 1))).release();
      const handle = await replicator.acquire(world.request(db, 5));
      await handle.release();
      assertEquals(handle.lineageFence, 5);
      assertEquals(world.live.map((s) => s.lineageFence), [5]);
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a definite sync failure condemns the sidecar, a timeout does not",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      world.syncAnswer = () =>
        Promise.reject(new LitestreamControlError("slow", true));
      let handle = await replicator.acquire(world.request(db, 1));
      await assertRejects(
        () => handle.sync(5_000),
        V3ReplicationError,
        "did not finish",
      );
      await handle.release();
      assertEquals(
        await isMarkedForReplacement(
          world.paths,
          world.sidecars[0].supervisorPid,
        ),
        false,
      );
      handle = await replicator.acquire(world.request(db, 2));
      assertEquals(world.sidecars.length, 1, "a timed-out sidecar is reused");

      world.syncAnswer = () =>
        Promise.reject(
          new LitestreamControlError("POST /sync answered 500", false),
        );
      await assertRejects(
        () => handle.sync(5_000),
        V3ReplicationError,
        "answered 500",
      );
      await handle.release();
      assert(
        await isMarkedForReplacement(
          world.paths,
          world.sidecars[0].supervisorPid,
        ),
      );
      world.syncAnswer = () =>
        Promise.resolve({ status: "synced", txid: 3, replicated_txid: 3 });
      await (await replicator.acquire(world.request(db, 3))).release();
      assertEquals(world.live.length, 1);
      assertEquals(world.sidecars.length, 2, "a condemned sidecar is replaced");
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a sync that does not reach the local txid confirms nothing",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      let syncs = 0;
      world.syncAnswer = () => {
        syncs++;
        return Promise.resolve({
          status: "synced",
          txid: 3 + syncs,
          replicated_txid: 3,
        });
      };
      const handle = await replicator.acquire(world.request(db, 1));
      await assertRejects(
        () => handle.sync(5_000),
        V3ReplicationError,
        '"replicated_txid":3',
      );
      assert(syncs > 1, "a short answer is synced again before failing");
      assertEquals(world.leaseChecks, 0);
      await handle.release();
      assert(
        await isMarkedForReplacement(
          world.paths,
          world.sidecars[0].supervisorPid,
        ),
        "a sync that never confirms condemns the sidecar",
      );
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a sync one txid short is confirmed once a later sync reaches its txid",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const answers = [
        { status: "synced", txid: 7, replicated_txid: 6 },
        { status: "synced", txid: 8, replicated_txid: 7 },
      ];
      world.syncAnswer = () => Promise.resolve(answers.shift()!);
      const handle = await replicator.acquire(world.request(db, 1));
      const published: string[] = [];
      const txid = await handle.sync(5_000, {
        beforeLeaseCheck: (at) => {
          published.push(at);
          return Promise.resolve();
        },
      });
      assertEquals(answers.length, 0);
      assertEquals(txid, "0000000000000007");
      assertEquals(published, ["0000000000000007"]);
      assertEquals(world.leaseChecks, 1);
      await handle.release();
      assertEquals(
        await isMarkedForReplacement(
          world.paths,
          world.sidecars[0].supervisorPid,
        ),
        false,
      );
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a later answer below the first txid does not confirm a short sync",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const answers = [
        { status: "synced", txid: 7, replicated_txid: 6 },
        { status: "synced", txid: 9, replicated_txid: 6 },
        { status: "no_change", txid: 9, replicated_txid: 7 },
      ];
      world.syncAnswer = () => Promise.resolve(answers.shift()!);
      const handle = await replicator.acquire(world.request(db, 1));
      const txid = await handle.sync(5_000);
      assertEquals(answers.length, 0);
      assertEquals(txid, "0000000000000007");
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a confirmed sync still fails when the lease was taken over",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire(world.request(db, 1));
      world.leaseCurrent = false;
      await assertRejects(
        () => handle.sync(5_000),
        V3ReplicationError,
        "lost its writer lease",
      );
      assertEquals(world.leaseChecks, 1);
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a stale record naming an unrelated live pid is never killed",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      world.commandLines.set(777, "vim notes.txt");
      world.commandLines.set(778, "bash");
      await writePresence(world.paths, {
        supervisorPid: 777,
        litestreamPid: 778,
        uid: Deno.uid(),
        hostname: Deno.hostname(),
        lineageFence: 1,
        replicaPath: "/replica/_litestream/000000000001",
      });
      const replicator = new LitestreamReplicator(world.deps());
      await (await replicator.acquire(world.request(db, 1))).release();
      assertEquals(world.killed, []);
      assertEquals(world.live.length, 1);
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a lock held by a process it cannot verify is waited for, then refused",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      world.commandLines.set(777, "vim notes.txt");
      await writePresence(world.paths, {
        supervisorPid: 777,
        uid: Deno.uid(),
        hostname: Deno.hostname(),
        lineageFence: 1,
        replicaPath: "/replica/_litestream/000000000001",
      });
      const holder = await Deno.open(world.paths.supervisorLock, {
        read: true,
        write: true,
        create: true,
      });
      try {
        await holder.lock(true);
        const replicator = new LitestreamReplicator(world.deps());
        await assertRejects(
          () => replicator.acquire(world.request(db, 1)),
          V3ReplicationUnavailableError,
          "cannot verify",
        );
        assertEquals(world.killed, []);
        assertEquals(world.sidecars.length, 0);
      } finally {
        holder.close();
      }
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: another host's sidecar is refused, never touched",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      world.commandLines.set(
        777,
        `swamp ${SUPERVISOR_MARKER} --db ${world.paths.commitsDb}`,
      );
      await writePresence(world.paths, {
        supervisorPid: 777,
        uid: Deno.uid(),
        hostname: "another-host",
        lineageFence: 1,
        replicaPath: "/replica/_litestream/000000000001",
      });
      const holder = await Deno.open(world.paths.supervisorLock, {
        read: true,
        write: true,
        create: true,
      });
      try {
        await holder.lock(true);
        const replicator = new LitestreamReplicator(world.deps());
        await assertRejects(
          () => replicator.acquire(world.request(db, 1)),
          V3ReplicationUnavailableError,
          "another user or host",
        );
        assertEquals(world.killed, []);
      } finally {
        holder.close();
      }
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a supervisor that died leaves its Litestream to be killed before a start",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      await (await replicator.acquire(world.request(db, 1))).release();
      const old = world.sidecars[0];
      old.alive = false;
      old.lock.close();
      world.commandLines.delete(old.supervisorPid);
      old.alive = false;
      const isAlive = world.processes.isAlive;
      world.processes.isAlive = (pid) =>
        pid === old.litestreamPid || isAlive(pid);
      await (await replicator.acquire(world.request(db, 2))).release();
      assert(world.killed.includes(old.litestreamPid));
      assertEquals(world.live.length, 1);
    });
  },
});

Deno.test({
  name: "LitestreamReplicator: a failed acquire records no use of the sidecar",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      await (await replicator.acquire(world.request(db, 1))).release();
      const before = (await Deno.stat(world.paths.useLock)).mtime?.getTime();
      world.sidecars[0].frozen = true;
      const other = await Deno.open(world.paths.useLock, {
        read: true,
        write: true,
      });
      try {
        await other.lock(false);
        world.time += 60_000;
        await assertRejects(
          () => replicator.acquire(world.request(db, 2)),
          V3ReplicationUnavailableError,
        );
      } finally {
        other.close();
      }
      assertEquals(
        (await Deno.stat(world.paths.useLock)).mtime?.getTime(),
        before,
      );
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.acquire: concurrent acquires in one process share one sidecar and one hold",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const [a, b] = await Promise.all([
        replicator.acquire(world.request(db, 1)),
        replicator.acquire(world.request(db, 1)),
      ]);
      assertEquals(world.sidecars.length, 1);
      await a.release();
      const probe = await Deno.open(world.paths.useLock, {
        read: true,
        write: true,
      });
      try {
        assertEquals(await probe.tryLock(true), false, "b still holds it");
      } finally {
        probe.close();
      }
      await b.release();
      // polled, not checked once: under load a released hold can still be seen
      // right after release; a hold never dropped still fails when the wait
      // runs out
      await waitFor(async () => {
        const after = await Deno.open(world.paths.useLock, {
          read: true,
          write: true,
        });
        try {
          return await after.tryLock(true);
        } finally {
          after.close();
        }
      }, "no hold leaked");
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a replacement kills nothing when the record changed while it waited",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const setupReplicator = new LitestreamReplicator(world.deps());
      await (await setupReplicator.acquire(world.request(db, 1))).release();
      const first = world.sidecars[0];
      first.frozen = true;
      const other = await Deno.open(world.paths.useLock, {
        read: true,
        write: true,
      });
      await other.lock(false);
      const started = world.time;
      let swapped = false;
      const base = world.deps();
      const replicator = new LitestreamReplicator({
        ...base,
        async sleep(ms) {
          await base.sleep(ms);
          if (!swapped && world.time - started > 350) {
            swapped = true;
            world.processes.signalGroup(first.supervisorPid, "SIGKILL");
            world.processes.launch({
              command: "swamp",
              args: [
                "__swamp_v3_replication_supervisor",
                "--db",
                world.paths.commitsDb,
                "--private-root",
                "/p",
                "--lineage",
                "1",
                "--replica-path",
                "/replica/_litestream/000000000001",
                "--idle-ms",
                "1",
                "--stop-wait-ms",
                "1",
                "--tick-ms",
                "1",
              ],
              cwd: "/",
            });
            await Promise.all(world.starting);
            world.killed.length = 0;
            other.close();
          }
        },
      });
      try {
        await (await replicator.acquire(world.request(db, 2))).release();
      } finally {
        if (!swapped) other.close();
      }
      assert(swapped);
      assertEquals(
        world.killed.filter((pid) => pid < 0),
        [],
        "the newer supervisor was not killed",
      );
      assertEquals(world.live.length, 1);
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a failed launch releases its lock probe, so the next acquire starts a sidecar",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      let failures = 1;
      const replicator = new LitestreamReplicator({
        ...world.deps(),
        resolveBinary: () =>
          failures-- > 0
            ? Promise.reject(new Error("download failed"))
            : Promise.resolve("/bin/litestream"),
      });
      await assertRejects(
        () => replicator.acquire(world.request(db, 1)),
        Error,
        "download failed",
      );
      // polled, not checked once: under load a released probe can still be seen
      // after the failed launch; a probe left held still fails when the wait
      // runs out
      await waitFor(async () => {
        const probe = await Deno.open(world.paths.supervisorLock, {
          read: true,
          write: true,
        });
        try {
          return await probe.tryLock(true);
        } finally {
          probe.close();
        }
      }, "no lock left held");
      await (await replicator.acquire(world.request(db, 1))).release();
      assertEquals(world.live.length, 1);
    });
  },
});

function neverLockingLaunch(
  world: FakeWorld,
  alive: boolean,
  options: {
    supervisor?: ReplicatorDeps["supervisor"];
    onLaunch?: (launch: SupervisorLaunch) => void;
  } = {},
) {
  const launched: number[] = [];
  const deps = world.deps(
    options.supervisor !== undefined ? { supervisor: options.supervisor } : {},
  );
  const replicator = new LitestreamReplicator({
    ...deps,
    processes: {
      ...world.processes,
      launch: (launch) => {
        options.onLaunch?.(launch);
        const pid = world.nextPid++;
        launched.push(pid);
        return pid;
      },
      isAlive: (pid) =>
        launched.includes(pid) ? alive : world.processes.isAlive(pid),
    },
  });
  return { replicator, launched, startWaitMs: deps.timings.startWaitMs };
}

Deno.test({
  name:
    "LitestreamReplicator: the supervisor env is built at each launch, not once",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      let built = 0;
      const envs: (Record<string, string> | undefined)[] = [];
      const { replicator, launched } = neverLockingLaunch(world, false, {
        supervisor: {
          command: "swamp",
          prefixArgs: [],
          env: () => ({ SWAMP_BUILD: String(++built) }),
        },
        onLaunch: (launch) => envs.push(launch.env),
      });
      for (let i = 0; i < 2; i++) {
        await assertRejects(
          () => replicator.acquire(world.request(db, 1)),
          V3ReplicationUnavailableError,
        );
      }
      assertEquals(launched.length, 2);
      assertEquals(envs, [{ SWAMP_BUILD: "1" }, { SWAMP_BUILD: "2" }]);
    });
  },
});

Deno.test("hostSupervisorCommand: the env keeps the parent's and points the temp dir at the helper dir", async () => {
  await withTempDir((dir) => {
    const parent = {
      TMPDIR: dir,
      TMP: dir,
      TEMP: dir,
      SWAMP_SUPERVISOR_SENTINEL: "kept",
    };
    const env = withMockedEnv(parent, () => hostSupervisorCommand().env!());
    const helperDir = helperTempDir(parent, Deno.build.os, Deno.uid());
    assertEquals(env.SWAMP_SUPERVISOR_SENTINEL, "kept");
    assertEquals(env.TMPDIR, helperDir);
    assertEquals(env.TMP, helperDir);
    assertEquals(env.TEMP, helperDir);
    assert(env.PATH !== undefined, "the inherited env survives clearEnv");
    return Promise.resolve();
  });
});

Deno.test({
  name:
    "LitestreamReplicator.acquire: a launched supervisor that exits before it starts fails at once, not at the start deadline",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const { replicator, launched, startWaitMs } = neverLockingLaunch(
        world,
        false,
      );
      const started = world.time;
      await assertRejects(
        () => replicator.acquire(world.request(db, 1)),
        V3ReplicationUnavailableError,
        "the Litestream sidecar exited before it started",
      );
      assertEquals(launched.length, 1);
      assert(world.time - started < startWaitMs, "it did not wait out");
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.acquire: a launched supervisor that lives but never starts fails at the start deadline",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const { replicator, launched, startWaitMs } = neverLockingLaunch(
        world,
        true,
      );
      const started = world.time;
      await assertRejects(
        () => replicator.acquire(world.request(db, 1)),
        V3ReplicationUnavailableError,
        "the Litestream sidecar did not start in time",
      );
      assertEquals(launched.length, 1);
      assert(world.time - started >= startWaitMs, "it waited out");
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a fence that went back to a used lineage path is refused, with what to do",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      await writeLineage(world.paths, {
        replicaRoot: "file:/replica",
        lineageFence: 4,
        lastFence: 6,
        previousLineages: [{ replicaRoot: "file:/replica", fence: 1 }],
      });
      const replicator = new LitestreamReplicator(world.deps());
      const error = await assertRejects(
        () => replicator.acquire(world.request(db, 1)),
        V3ReplicationUnavailableError,
        "used before",
      );
      assertStringIncludes(error.message, world.paths.lineage);
      assertEquals(world.sidecars.length, 0);
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.acquire: a held sidecar that died is not handed out again",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const first = await replicator.acquire(world.request(db, 1));
      const dead = world.sidecars[0];
      world.processes.signalGroup(dead.supervisorPid, "SIGKILL");
      const second = await replicator.acquire(world.request(db, 1));
      assertEquals(world.live.length, 1);
      assertEquals(world.sidecars.length, 2, "a new sidecar, not the dead one");
      await first.release();
      await second.release();
      // Like the shared-handle case above, wait for the released file holds
      // to disappear under parallel load; a leaked hold still times out.
      await waitFor(async () => {
        const probe = await Deno.open(world.paths.useLock, {
          read: true,
          write: true,
        });
        try {
          return await probe.tryLock(true);
        } finally {
          probe.close();
        }
      }, "no retired or replacement sidecar hold leaked");
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator sync: publishes between the confirmed sync and the lease check, and returns the TXID",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire(world.request(db, 1));
      const seen: { txid: string; leaseChecks: number }[] = [];
      const txid = await handle.sync(5_000, {
        beforeLeaseCheck: (published) => {
          seen.push({ txid: published, leaseChecks: world.leaseChecks });
          return Promise.resolve();
        },
      });
      assertEquals(txid, "0000000000000002");
      assertEquals(seen, [{ txid: "0000000000000002", leaseChecks: 0 }]);
      assertEquals(world.leaseChecks, 1);
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator sync: a failed publish fails the sync before the lease check",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire(world.request(db, 1));
      const error = await assertRejects(
        () =>
          handle.sync(5_000, {
            beforeLeaseCheck: () => Promise.reject(new Error("store down")),
          }),
        V3ReplicationError,
      );
      assertStringIncludes(error.message, "store down");
      assertEquals(world.leaseChecks, 0);
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator sync: an answer without a readable replicated TXID condemns the sidecar",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire(world.request(db, 1));
      world.syncAnswer = () =>
        Promise.resolve({ status: "synced", txid: 2, replicated_txid: "zz" });
      let published = false;
      await assertRejects(
        () =>
          handle.sync(5_000, {
            beforeLeaseCheck: () => {
              published = true;
              return Promise.resolve();
            },
          }),
        V3ReplicationError,
      );
      assertEquals(published, false);
      assert(
        await isMarkedForReplacement(
          world.paths,
          world.live[0].supervisorPid,
        ),
      );
      await handle.release();
    });
  },
});

// a brief hold of use.lock under suite load must not read as another command
const QUIESCE_LOCK_WAIT: Partial<ReplicatorDeps> = {
  timings: {
    ...DEFAULT_REPLICATOR_TIMINGS,
    lockWaitMs: 60_000,
    startWaitMs: 300,
  },
};

Deno.test({
  name:
    "LitestreamReplicator.quiesce: stops the copy's sidecar and keeps another from starting until released",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(
        world.deps(QUIESCE_LOCK_WAIT),
      );
      const handle = await replicator.acquire(world.request(db, 1));
      await handle.release();
      const supervisor = world.live[0].supervisorPid;
      const release = await replicator.quiesce(db);
      assertEquals(world.live.length, 0);
      assert(world.killed.includes(-supervisor), "its group was killed");
      // the refused start waits the short budget, not quiesce's
      const other = new LitestreamReplicator(world.deps());
      await assertRejects(
        () => other.acquire(world.request(db, 2)),
        V3ReplicationUnavailableError,
      );
      release();
      const next = await other.acquire(world.request(db, 2));
      assertEquals(world.live.length, 1);
      await next.release();
    });
  },
});

Deno.test({
  name: "LitestreamReplicator.quiesce: with no sidecar, kills nothing",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(
        world.deps(QUIESCE_LOCK_WAIT),
      );
      const release = await replicator.quiesce(db);
      release();
      assertEquals(world.killed, []);
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.quiesce: refuses while this process holds the sidecar",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire(world.request(db, 1));
      await assertRejects(
        () => replicator.quiesce(db),
        V3ReplicationUnavailableError,
        "still holds",
      );
      assertEquals(world.killed, []);
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.quiesce: refuses a sidecar it cannot verify, never killing it",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(
        world.deps(QUIESCE_LOCK_WAIT),
      );
      const handle = await replicator.acquire(world.request(db, 1));
      await handle.release();
      const supervisor = world.live[0].supervisorPid;
      const litestream = world.live[0].litestreamPid;
      const real = world.commandLines.get(supervisor)!;
      world.commandLines.set(supervisor, "vim notes.txt");
      await assertRejects(
        () => replicator.quiesce(db),
        V3ReplicationUnavailableError,
        "cannot verify",
      );
      assertEquals(world.killed, []);
      world.commandLines.set(supervisor, real);
      (await replicator.quiesce(db))();
      assertEquals(world.killed, [-supervisor, litestream]);
    });
  },
});

Deno.test({
  name: "LitestreamReplicator.quiesce: gives up when the sidecar does not stop",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps({
        ...QUIESCE_LOCK_WAIT,
        processes: {
          ...world.processes,
          signalGroup: (pgid) => {
            world.killed.push(-pgid);
          },
        },
      }));
      const handle = await replicator.acquire(world.request(db, 1));
      await handle.release();
      await assertRejects(
        () => replicator.quiesce(db),
        V3ReplicationUnavailableError,
        "did not stop",
      );
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.quiesce: kills a Litestream a dead supervisor left, once verified",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const orphan = 61_000;
      world.commandLines.set(
        orphan,
        `litestream replicate -config ${world.paths.config} -no-expand-env`,
      );
      await writePresence(world.paths, {
        supervisorPid: 60_999,
        litestreamPid: orphan,
        uid: Deno.uid(),
        hostname: Deno.hostname(),
        lineageFence: 1,
        replicaPath: "/replica/_litestream/000000000001",
      });
      const replicator = new LitestreamReplicator(
        world.deps(QUIESCE_LOCK_WAIT),
      );
      const release = await replicator.quiesce(db);
      release();
      assertEquals(world.killed, [orphan]);
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator sync: a lease lost after publishing is fenced, saying the changes may still appear",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire(world.request(db, 1));
      world.leaseCurrent = false;
      const published = await assertRejects(
        () => handle.sync(5_000, { beforeLeaseCheck: () => Promise.resolve() }),
        WriterFencedError,
      );
      assertEquals(published.code, WRITER_FENCED_CODE);
      assertStringIncludes(published.message, "They appear only if");
      const unpublished = await assertRejects(
        () => handle.sync(5_000),
        V3ReplicationError,
      );
      assertStringIncludes(unpublished.message, "lost its writer lease");
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator sync: a lease check that fails without a takeover is not reported as fenced (swamp-club#3491)",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire(world.request(db, 1));
      world.leaseCheckError = new Error("control plane unreadable");
      const published = await assertRejects(
        () => handle.sync(5_000, { beforeLeaseCheck: () => Promise.resolve() }),
        V3ReplicationError,
      );
      assertStringIncludes(published.message, "published to the replica");
      assertStringIncludes(published.message, "could not be checked");
      assertStringIncludes(published.message, "control plane unreadable");
      const unpublished = await assertRejects(
        () => handle.sync(5_000),
        V3ReplicationError,
      );
      assertStringIncludes(unpublished.message, "could not be checked");
      assertEquals(unpublished.message.includes("lost its"), false);
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.acquire: an acquire that overlaps the last release still holds the sidecar (swamp-club#3565)",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      let gate: Promise<void> | undefined;
      let probing = false;
      const replicator = new LitestreamReplicator(world.deps({
        control: {
          ...world.control,
          info: async (socket, timeoutMs) => {
            if (gate !== undefined) {
              probing = true;
              await gate;
            }
            return await world.control.info(socket, timeoutMs);
          },
        },
      }));
      const first = await replicator.acquire(world.request(db, 1));
      let open!: () => void;
      gate = new Promise((done) => open = done);
      const second = replicator.acquire(world.request(db, 1));
      await waitFor(() => probing, "the second acquire to probe");
      await first.release();
      gate = undefined;
      open();
      const held = await second;
      try {
        const probe = await Deno.open(world.paths.useLock, {
          read: true,
          write: true,
        });
        try {
          assertEquals(
            await probe.tryLock(true),
            false,
            "the view still holds use.lock shared",
          );
        } finally {
          probe.close();
        }
      } finally {
        await held.release();
      }
    });
  },
});

async function renamedIdentity(hostname: string) {
  const identity = (await localProcess()).identity;
  const at = identity.host.indexOf("#");
  return {
    ...identity,
    host: hostname + (at === -1 ? "" : identity.host.slice(at)),
  };
}

Deno.test({
  name:
    "LitestreamReplicator: this machine's own live sidecar is reused after the hostname changed (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      await (await replicator.acquire(world.request(db, 1))).release();
      const sidecar = world.live[0];
      await writePresence(world.paths, {
        supervisorPid: sidecar.supervisorPid,
        litestreamPid: sidecar.litestreamPid,
        uid: Deno.uid(),
        hostname: "Previous-Name.local",
        process: await renamedIdentity("Previous-Name.local"),
        lineageFence: 1,
        replicaPath: "/replica/_litestream/000000000001",
      });
      await (await replicator.acquire(world.request(db, 1))).release();
      const local = await localProcess();
      setLocalProcessForTesting({ ...local, hostname: () => "Renamed.local" });
      try {
        await (await replicator.acquire(world.request(db, 1))).release();
      } finally {
        setLocalProcessForTesting(undefined);
      }
      assertEquals(world.sidecars.length, 1, "the sidecar was reused");
      assertEquals(world.killed, []);
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a sidecar recorded on another boot or pid namespace is refused, whatever its hostname (swamp-club#3801)",
  ignore: !UNIX,
  async fn() {
    const here = await localProcess();
    for (
      const process of [
        { ...here.identity, bootId: "another-boot" },
        {
          ...here.identity,
          host: `${here.identity.host.split("#")[0]}#pid:[4026532999]`,
        },
      ]
    ) {
      await withWorld(async (world, db) => {
        world.commandLines.set(
          777,
          `swamp ${SUPERVISOR_MARKER} --db ${world.paths.commitsDb}`,
        );
        await writePresence(world.paths, {
          supervisorPid: 777,
          uid: Deno.uid(),
          hostname: Deno.hostname(),
          process,
          lineageFence: 1,
          replicaPath: "/replica/_litestream/000000000001",
        });
        const holder = await Deno.open(world.paths.supervisorLock, {
          read: true,
          write: true,
          create: true,
        });
        try {
          await holder.lock(true);
          const replicator = new LitestreamReplicator(world.deps());
          await assertRejects(
            () => replicator.acquire(world.request(db, 1)),
            V3ReplicationUnavailableError,
            "another user or host",
          );
          assertEquals(world.killed, []);
        } finally {
          holder.close();
        }
      });
    }
  },
});

async function foreignIdentities() {
  const here = await localProcess();
  return [
    { ...here.identity, bootId: "another-boot" },
    {
      ...here.identity,
      host: `${here.identity.host.split("#")[0]}#pid:[4026532999]`,
    },
  ];
}

async function plantDeadForeignRecord(
  world: FakeWorld,
  process: Awaited<ReturnType<typeof foreignIdentities>>[number],
): Promise<void> {
  // pid 777 has no command line in the fake world: its supervisor is dead
  await writePresence(world.paths, {
    supervisorPid: 777,
    uid: Deno.uid(),
    hostname: Deno.hostname(),
    process,
    lineageFence: 1,
    replicaPath: "/replica/_litestream/000000000001",
  });
}

function gatePresence(world: FakeWorld): () => void {
  let open = () => {};
  world.presenceGate = new Promise((resolve) => {
    open = resolve;
  });
  return open;
}

Deno.test({
  name:
    "LitestreamReplicator: the supervisor it launched is waited for while a dead sidecar's record from another boot or pid namespace is still in place (swamp-club#4929)",
  ignore: !UNIX,
  async fn() {
    for (const process of await foreignIdentities()) {
      await withWorld(async (world, db) => {
        await plantDeadForeignRecord(world, process);
        const open = gatePresence(world);
        let window: "before" | "seen" | "open" = "before";
        const base = world.deps();
        const replicator = new LitestreamReplicator({
          ...base,
          async sleep(ms) {
            await Promise.allSettled(world.starting);
            if (window === "seen") {
              window = "open";
              open();
              await Promise.all(world.gatedRecords);
            } else if (window === "before" && world.sidecars.length > 0) {
              const read = await readPresence(world.paths);
              if (read.kind === "found" && read.record.supervisorPid === 777) {
                window = "seen";
              }
            }
            await base.sleep(ms);
          },
        });
        try {
          await (await replicator.acquire(world.request(db, 1))).release();
        } finally {
          open();
          await Promise.allSettled(world.gatedRecords);
        }
        assertEquals(
          window,
          "open",
          "a poll saw the launched supervisor's lock beside the stale record",
        );
        assertEquals(world.killed, []);
        assertEquals(world.sidecars.length, 1);
      });
    }
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a command that did not launch the supervisor waits out the same gap and reuses it (swamp-club#4929)",
  ignore: !UNIX,
  async fn() {
    for (const process of await foreignIdentities()) {
      await withWorld(async (world, db) => {
        await plantDeadForeignRecord(world, process);
        const open = gatePresence(world);
        // the launching command's probe creates the lock file
        await Deno.writeTextFile(world.paths.supervisorLock, "");
        world.processes.launch({
          command: "swamp",
          args: [
            SUPERVISOR_MARKER,
            "--db",
            world.paths.commitsDb,
            "--private-root",
            "/p",
            "--lineage",
            "1",
            "--replica-path",
            "/replica/_litestream/000000000001",
            "--idle-ms",
            "1",
            "--stop-wait-ms",
            "1",
            "--tick-ms",
            "1",
          ],
          cwd: "/",
        });
        await Promise.all(world.starting);
        let waitedInGap = false;
        const base = world.deps();
        const replicator = new LitestreamReplicator({
          ...base,
          async sleep(ms) {
            if (!waitedInGap) {
              waitedInGap = true;
              open();
              await Promise.all(world.gatedRecords);
            }
            await base.sleep(ms);
          },
        });
        try {
          await (await replicator.acquire(world.request(db, 1))).release();
        } finally {
          open();
          await Promise.allSettled(world.gatedRecords);
        }
        assert(waitedInGap, "the command polled while the gap was open");
        assertEquals(world.killed, []);
        assertEquals(world.sidecars.length, 1);
      });
    }
  },
});

Deno.test({
  name:
    "LitestreamReplicator: a sync given up because the storage is unreachable fails with the reason and keeps the sidecar (swamp-club#3802)",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const replicator = new LitestreamReplicator(world.deps());
      const controller = new AbortController();
      world.syncAnswer = () => {
        controller.abort(
          new Error("the datastore's storage could not be reached: refused"),
        );
        return Promise.reject(
          new LitestreamControlError("POST /sync was given up", false),
        );
      };
      const handle = await replicator.acquire(world.request(db, 1));
      await assertRejects(
        () => handle.sync(5_000, { signal: controller.signal }),
        V3ReplicationError,
        "storage could not be reached",
      );
      await handle.release();
      assertEquals(
        await isMarkedForReplacement(
          world.paths,
          world.sidecars[0].supervisorPid,
        ),
        false,
      );
    });
  },
});

Deno.test({
  name:
    "resetForeignLitestreamState: a sidecar starts Litestream afresh only on another lineage than its local state's (swamp-club#3935)",
  ignore: Deno.build.os === "windows",
  async fn() {
    const dir = await Deno.realPath(
      await Deno.makeTempDir({ dir: "/tmp", prefix: "swamp-ls-reset-" }),
    );
    try {
      const commitsDb = join(dir, "commits.db");
      const paths = await replicationPathsFor(commitsDb, join(dir, "priv"));
      await ensureSharedDir(paths);
      const state = join(dir, ".commits.db-litestream");
      const plant = async () => {
        await Deno.mkdir(join(state, "ltx", "0"), { recursive: true });
        await Deno.writeTextFile(join(state, "ltx", "0", "a.ltx"), "x");
      };
      const present = async () =>
        await Deno.stat(state).then(() => true, () => false);
      await plant();
      await writeCopyState(paths, {
        replicaRoot: "file:/r",
        lineageFence: 6,
        txid: "0000000000000072",
      });
      await resetForeignLitestreamState(paths, 7);
      assertEquals(await present(), false);
      assertEquals(await readLitestreamStateOwner(paths), 7);
      await plant();
      await resetForeignLitestreamState(paths, 7);
      assertEquals(await present(), true);
      await resetForeignLitestreamState(paths, 8);
      assertEquals(await present(), false);
      assertEquals(await readLitestreamStateOwner(paths), 8);
      await resetForeignLitestreamState(paths, 9);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

function fakeReplicaReader(maxTxid: string | undefined) {
  const temps: string[] = [];
  const reader: ReplicaReader = {
    maxTxid: () => Promise.resolve(maxTxid),
    restore: async (request) => {
      temps.push(request.temp);
      await Deno.writeTextFile(request.temp, "restored");
    },
  };
  return { reader, temps };
}

Deno.test({
  name:
    "LitestreamReplicator.confirmFromReplica: a restored replica at the local cursor confirms and publishes its txid",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const { reader, temps } = fakeReplicaReader("0000000000000009");
      const replicator = new LitestreamReplicator(
        world.deps({ replicaReader: reader }),
      );
      const handle = await replicator.acquire(world.request(db, 1));
      const published: string[] = [];
      const txid = await handle.confirmFromReplica(
        () => 12,
        12,
        5_000,
        {
          beforeLeaseCheck: (at) => {
            published.push(at);
            return Promise.resolve();
          },
        },
      );
      assertEquals(txid, "0000000000000009");
      assertEquals(published, ["0000000000000009"]);
      assertEquals(world.leaseChecks, 1);
      assertEquals(temps.length, 1);
      await assertRejects(() => Deno.stat(temps[0]), Deno.errors.NotFound);
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.confirmFromReplica: a replica behind the local cursor confirms nothing and leaves no temp file",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const { reader, temps } = fakeReplicaReader("0000000000000009");
      const replicator = new LitestreamReplicator(
        world.deps({ replicaReader: reader }),
      );
      const handle = await replicator.acquire(world.request(db, 1));
      await assertRejects(
        () => handle.confirmFromReplica(() => 11, 12, 5_000),
        V3ReplicationError,
        "up to cursor 11 of this copy's 12",
      );
      await assertRejects(
        () => handle.confirmFromReplica(() => undefined, 12, 5_000),
        V3ReplicationError,
        "up to cursor unknown",
      );
      assertEquals(world.leaseChecks, 0);
      for (const temp of temps) {
        await assertRejects(() => Deno.stat(temp), Deno.errors.NotFound);
      }
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.confirmFromReplica: an unreadable replica position confirms nothing",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const { reader, temps } = fakeReplicaReader(undefined);
      const replicator = new LitestreamReplicator(
        world.deps({ replicaReader: reader }),
      );
      const handle = await replicator.acquire(world.request(db, 1));
      await assertRejects(
        () => handle.confirmFromReplica(() => 12, 12, 5_000),
        V3ReplicationError,
        "position could not be read",
      );
      assertEquals(temps.length, 0);
      await handle.release();
    });
  },
});

Deno.test({
  name:
    "LitestreamReplicator.confirmFromReplica: a lease taken over meanwhile is refused as sync refuses it",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const { reader } = fakeReplicaReader("0000000000000009");
      const replicator = new LitestreamReplicator(
        world.deps({ replicaReader: reader }),
      );
      const handle = await replicator.acquire(world.request(db, 1));
      world.leaseCurrent = false;
      await assertRejects(
        () => handle.confirmFromReplica(() => 12, 12, 5_000),
        V3ReplicationError,
        "lost its writer lease",
      );
      assertEquals(world.leaseChecks, 1);
      await handle.release();
    });
  },
});

const SERVE_OWNER = {
  pid: 7_000,
  process: { host: "h", bootId: "b", startTime: "1" },
};

Deno.test({
  name:
    "LitestreamReplicator.acquire: an owned request stops an unowned sidecar gracefully and starts its own, which a request with no owner then reuses",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const cli = new LitestreamReplicator(world.deps());
      await (await cli.acquire(world.request(db, 1))).release();
      const unowned = world.sidecars[0];

      const serve = new LitestreamReplicator(world.deps());
      const owned = await serve.acquire({
        ...world.request(db, 1),
        owner: SERVE_OWNER,
      });
      assertEquals(world.groupSignals, [[unowned.supervisorPid, "SIGTERM"]]);
      assertEquals(world.live.length, 1);
      assertEquals(world.sidecars.length, 2);
      const presence = await readPresence(world.paths);
      assertEquals(
        presence.kind === "found" ? presence.record.owner : undefined,
        SERVE_OWNER,
      );
      assertEquals(owned.lineageFence, 1, "the lineage continues");
      await owned.release();

      await (await new LitestreamReplicator(world.deps()).acquire(
        world.request(db, 1),
      )).release();
      await (await new LitestreamReplicator(world.deps()).acquire({
        ...world.request(db, 1),
        owner: SERVE_OWNER,
      })).release();
      assertEquals(world.sidecars.length, 2, "both reuse the owned sidecar");
    });
  },
});

Deno.test({
  name:
    "SharedHandle.release: stops a bridged replica's check in flight at once; it records nothing and stays due",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      let begun!: () => void;
      const fullVerifyStarted = new Promise<void>((r) => begun = r);
      let aborted = false;
      const bridge = {
        ship: () => Promise.resolve(),
        missingChunks: () => Promise.resolve(undefined),
        hydrateInto: (_fence: number, _root: string, signal: AbortSignal) => {
          begun();
          return new Promise<void>((_, reject) =>
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason);
            })
          );
        },
      };
      world.syncAnswer = () =>
        Promise.resolve({ status: "synced", txid: 7, replicated_txid: 7 });
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire({
        ...world.request(db, 1),
        bridge,
      });
      const paths = await replicationPathsFor(db, world.deps().privateRoot!);
      await writeCopyState(paths, {
        replicaRoot: "file:/replica",
        lineageFence: handle.lineageFence,
        txid: "0000000000000007",
      });
      await handle.sync(5_000);
      await fullVerifyStarted;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const released = await Promise.race([
        handle.release().then(() => true),
        new Promise<boolean>((r) => timer = setTimeout(() => r(false), 5_000)),
      ]);
      clearTimeout(timer);
      assert(released, "release returns while a full verify is in flight");
      assert(aborted, "the full verify was stopped");
      const state = JSON.parse(
        await Deno.readTextFile(join(paths.privateDir, "bridge-checks.json")),
      ) as { complete?: number; full?: number };
      assert(state.complete !== undefined, "the finished check is recorded");
      assertEquals(state.full, undefined, "the stopped check stays due");
      assertEquals(
        await Deno.stat(bridgeVerificationPath(paths)).then(
          () => true,
          () => false,
        ),
        false,
        "a stopped check writes no verdict",
      );
    });
  },
});

Deno.test({
  name:
    "SharedHandle: a full verify of a bridged replica breaks the lineage only for missing or damaged bytes, never for an error it may get past",
  ignore: !UNIX,
  async fn() {
    for (
      const [error, broken] of [
        [new Error("storage answered 503 after its retries"), false],
        [
          new ReplicaBridgeError(
            "the replica file x is missing or damaged in storage",
          ),
          true,
        ],
      ] as const
    ) {
      await withWorld(async (world, db) => {
        let fullVerifies = 0;
        const bridge = {
          ship: () => Promise.resolve(),
          missingChunks: () => Promise.resolve(undefined),
          hydrateInto: () => {
            fullVerifies++;
            return Promise.reject(error);
          },
        };
        world.syncAnswer = () =>
          Promise.resolve({ status: "synced", txid: 7, replicated_txid: 7 });
        const replicator = new LitestreamReplicator(world.deps());
        const handle = await replicator.acquire({
          ...world.request(db, 1),
          bridge,
        });
        const paths = await replicationPathsFor(db, world.deps().privateRoot!);
        await writeCopyState(paths, {
          replicaRoot: "file:/replica",
          lineageFence: handle.lineageFence,
          txid: "0000000000000007",
        });
        await handle.sync(5_000);
        const verdictWritten = () =>
          Deno.stat(bridgeVerificationPath(paths)).then(
            () => true,
            () => false,
          );
        if (broken) {
          await waitFor(verdictWritten, "the verdict to be written", {
            timeoutMs: 5_000,
          });
        } else {
          // a check that only failed to run records nothing, so it is due
          // again and the next sync starts it once more
          await waitFor(
            async () => {
              await handle.sync(5_000);
              return fullVerifies >= 2;
            },
            "the full verify to run again",
            { timeoutMs: 5_000 },
          );
        }
        await handle.release();
        assertEquals(await verdictWritten(), broken, error.message);
      });
    }
  },
});

Deno.test({
  name:
    "SharedHandle: a bridged replica whose record cannot be read is a broken lineage, not a check that failed to run",
  ignore: !UNIX,
  async fn() {
    await withWorld(async (world, db) => {
      const bridge = {
        ship: () => Promise.resolve(),
        missingChunks: () =>
          Promise.reject(
            new ReplicaBridgeError("The replica record x is not readable"),
          ),
        hydrateInto: () => Promise.resolve(),
      };
      world.syncAnswer = () =>
        Promise.resolve({ status: "synced", txid: 7, replicated_txid: 7 });
      const replicator = new LitestreamReplicator(world.deps());
      const handle = await replicator.acquire({
        ...world.request(db, 1),
        bridge,
      });
      const paths = await replicationPathsFor(db, world.deps().privateRoot!);
      await writeCopyState(paths, {
        replicaRoot: "file:/replica",
        lineageFence: handle.lineageFence,
        txid: "0000000000000007",
      });
      await handle.sync(5_000);
      await waitFor(
        () =>
          Deno.stat(bridgeVerificationPath(paths)).then(
            () => true,
            () => false,
          ),
        "the broken-lineage verdict to be written",
        { timeoutMs: 5_000 },
      );
      await handle.release();
    });
  },
});

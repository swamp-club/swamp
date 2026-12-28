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

/**
 * these tests spawn the real supervisor (never the swamp CLI) and Litestream
 * because idle exits, frozen and orphaned sidecars and process groups exist
 * only between real processes; all are killed afterwards
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import {
  V3ChunkCollectionDeferredError,
  V3ReplicationError,
  V3ReplicationUnavailableError,
} from "../src/domain/datastore_v3/litestream_replication.ts";
import { basename, dirname, join, relative } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import {
  bytesUnder,
  commitCount,
  commitIn,
  logicalBytes,
  LONG_IDLE,
  presenceOf,
  restoredCommitCount,
  runThenTearDown,
  SIDECAR_TESTS_IGNORED,
  stopSidecarsAtTeardown,
  TEST_TIMINGS,
  withReplicationEnv,
  withStandInOwner,
  writeCommand,
} from "./datastore_v3_litestream_helpers.ts";
import { replicaPathFor } from "../src/domain/datastore_v3/replication_lineage.ts";
import { hostLitestreamProcesses } from "../src/infrastructure/datastore_v3/litestream/litestream_processes.ts";
import {
  closeV3Datastores,
  confirmV3CommandReplicated,
  ensureV3CopyCurrent,
  holdV3Writer,
  reportedV3Failure,
  setV3TeardownTimingForTesting,
  startV3ReplicationUpkeep,
  STORAGE_PROBE_GRACE_MS,
  UNREACHABLE_RELEASE_BOUND_MS,
  v3CommandCommits,
  v3DatastoreFor,
} from "../src/infrastructure/datastore_v3/v3_repo_context.ts";
import {
  hostSupervisorCommand,
  LitestreamReplicator,
} from "../src/infrastructure/datastore_v3/litestream/litestream_replicator.ts";
import { unixLitestreamControl } from "../src/infrastructure/datastore_v3/litestream/litestream_control_client.ts";
import {
  acquireV3WriterLock,
  tryAcquireV3WriterLock,
  v3WriterFence,
} from "../src/infrastructure/datastore_v3/v3_writer_lock.ts";
import { initializeV3Datastore } from "../src/infrastructure/datastore_v3/v3_datastore.ts";
import {
  setV3ReplicationForTesting,
  setV3SidecarOwner,
} from "../src/infrastructure/datastore_v3/litestream/v3_replication.ts";
import {
  localProcess,
  probeProcess,
} from "../src/infrastructure/datastore_v3/process_identity.ts";
import { plantV3WriterLease } from "../src/infrastructure/datastore_v3/v3_writer_lock_test_helpers.ts";
import { withMockedEnv } from "../src/infrastructure/persistence/path_test_helpers.ts";
import { V3_REPLICA_ENV } from "../src/infrastructure/datastore_v3/litestream/replica_setting.ts";

const ignore = SIDECAR_TESTS_IGNORED;

Deno.test({
  name:
    "v3 replication: a write command's commits are in the replica when its teardown returns",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await writeCommand(env, 3);
      const presence = await presenceOf(env);
      assert(
        presence !== undefined,
        "the sidecar stays up for the next command",
      );
      const local = commitCount((await env.paths()).commitsDb);
      assertEquals(local, 3);
      assertEquals(
        await restoredCommitCount(
          env,
          replicaPathFor(env.replicaRoot, presence.lineageFence),
        ),
        local,
      );
    }, { timings: LONG_IDLE });
  },
});

Deno.test({
  name: "v3 replication: one sync covers a burst of commits",
  ignore,
  async fn() {
    let syncs = 0;
    await withReplicationEnv(async (env) => {
      await writeCommand(env, 8);
      assertEquals(syncs, 1);
    }, {
      deps: {
        control: {
          info: unixLitestreamControl.info,
          sync: (socket, db, deadline) => {
            syncs++;
            return unixLitestreamControl.sync(socket, db, deadline);
          },
        },
      },
    });
  },
});

Deno.test({
  name:
    "v3 replication: commands reuse one sidecar, and several holds in a command share it",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await writeCommand(env, 1, { holds: 3 });
      const first = await presenceOf(env);
      await writeCommand(env, 1);
      await writeCommand(env, 1);
      const later = await presenceOf(env);
      assert(first !== undefined && later !== undefined);
      assertEquals(later.supervisorPid, first.supervisorPid);
      assertEquals(
        later.lineageFence,
        first.lineageFence,
        "consecutive fences continue the lineage",
      );
      assertEquals(
        await restoredCommitCount(
          env,
          replicaPathFor(env.replicaRoot, later.lineageFence),
        ),
        3,
      );
    }, { timings: LONG_IDLE });
  },
});

Deno.test({
  name:
    "v3 replication: another writer's fence restarts the lineage on a new path",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await writeCommand(env, 1);
      const first = (await presenceOf(env))!;
      await withMockedEnv({ [V3_REPLICA_ENV]: undefined }, async () => {
        await (await acquireV3WriterLock(env.datastorePath))();
      });
      await writeCommand(env, 1);
      const second = (await presenceOf(env))!;
      assertNotEquals(second.lineageFence, first.lineageFence);
      assertNotEquals(
        second.supervisorPid,
        first.supervisorPid,
        "the sidecar was replaced",
      );
      assertEquals(hostLitestreamProcesses.isAlive(first.supervisorPid), false);
      assertEquals(
        await restoredCommitCount(
          env,
          replicaPathFor(env.replicaRoot, second.lineageFence),
        ),
        2,
      );
    }, { timings: LONG_IDLE });
  },
});

Deno.test({
  name:
    "v3 replication: the idle sidecar never exits while a command uses it, and exits after",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir);
      const presence = (await presenceOf(env))!;
      const heldSince = Date.now();
      // Well past the idle timeout and many supervisor ticks. A wall-clock
      // wait on purpose: the idle timeout is real time in another process,
      // with no event to wait on.
      await waitFor(
        () => Date.now() - heldSince > 6_000,
        "the idle timeout to pass",
        {
          timeoutMs: 10_000,
        },
      );
      assert(
        hostLitestreamProcesses.isAlive(presence.supervisorPid),
        "it stays while held",
      );
      await commitIn(env, 1);
      await closeV3Datastores();
      await waitFor(
        () => !hostLitestreamProcesses.isAlive(presence.supervisorPid),
        "the sidecar to idle out once released",
        { timeoutMs: 15_000 },
      );
      assertEquals(await presenceOf(env), undefined);
    });
  },
});

Deno.test({
  name:
    "v3 replication: a frozen sidecar is replaced after the deadline, leaving one",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await writeCommand(env, 1);
      const frozen = (await presenceOf(env))!;
      hostLitestreamProcesses.signal(frozen.litestreamPid!, "SIGSTOP");
      hostLitestreamProcesses.signal(frozen.supervisorPid, "SIGSTOP");
      await writeCommand(env, 1);
      const fresh = (await presenceOf(env))!;
      assertNotEquals(fresh.supervisorPid, frozen.supervisorPid);
      await waitFor(
        () =>
          !hostLitestreamProcesses.isAlive(frozen.supervisorPid) &&
          !hostLitestreamProcesses.isAlive(frozen.litestreamPid!),
        "the frozen sidecar to be gone",
      );
      assertEquals(
        await restoredCommitCount(
          env,
          replicaPathFor(env.replicaRoot, fresh.lineageFence),
        ),
        2,
      );
    }, { timings: { ...LONG_IDLE, startWaitMs: 3_000 } });
  },
});

Deno.test({
  name:
    "v3 replication: a Litestream its supervisor left behind is killed before a new start",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await writeCommand(env, 1);
      const old = (await presenceOf(env))!;
      hostLitestreamProcesses.signal(old.supervisorPid, "SIGKILL");
      await waitFor(
        () => !hostLitestreamProcesses.isAlive(old.supervisorPid),
        "the supervisor to die",
      );
      assert(hostLitestreamProcesses.isAlive(old.litestreamPid!));
      await writeCommand(env, 1);
      await waitFor(
        () => !hostLitestreamProcesses.isAlive(old.litestreamPid!),
        "the orphaned Litestream to be killed",
      );
      const fresh = (await presenceOf(env))!;
      assertNotEquals(fresh.supervisorPid, old.supervisorPid);
    }, { timings: LONG_IDLE });
  },
});

Deno.test({
  name:
    "v3 replication: a stale record naming an unrelated live pid is left alone",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      const paths = await env.paths();
      await Deno.mkdir(paths.sharedDir, { recursive: true, mode: 0o700 });
      await Deno.writeTextFile(
        paths.presence,
        JSON.stringify({
          supervisorPid: Deno.ppid,
          litestreamPid: Deno.ppid,
          uid: Deno.uid(),
          hostname: Deno.hostname(),
          lineageFence: 1,
          replicaPath: "/nowhere",
        }),
      );
      await writeCommand(env, 1);
      assert(hostLitestreamProcesses.isAlive(Deno.ppid));
      assertNotEquals((await presenceOf(env))!.supervisorPid, Deno.ppid);
    }, { timings: LONG_IDLE });
  },
});

Deno.test({
  name: "v3 replication: a symlinked datastore path finds the same sidecar",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await runThenTearDown(async () => {
        await writeCommand(env, 1);
        const first = (await presenceOf(env))!;
        const link = join(env.root, "ds-link");
        await Deno.symlink(env.datastorePath, link, { type: "dir" });
        await holdV3Writer({ type: "filesystem", path: link }, env.repoDir);
        await closeV3Datastores();
        assertEquals(env.launchedSupervisors(), [first.supervisorPid]);
        const copy = dirname((await env.paths()).commitsDb);
        assertEquals(
          (await Array.fromAsync(Deno.readDir(dirname(copy)))).map((e) =>
            e.name
          ),
          [basename(copy)],
        );
      }, () => stopSidecarsAtTeardown(env.launchedSupervisors()));
    }, { timings: LONG_IDLE });
  },
});

Deno.test({
  name:
    "v3 replication: within a lineage, the next start uploads no full snapshot",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await writeCommand(env, 40);
      const first = (await presenceOf(env))!;
      const path = replicaPathFor(env.replicaRoot, first.lineageFence);
      // The database's logical size: the copy's main file may not be
      // checkpointed yet.
      const dbBytes = logicalBytes((await env.paths()).commitsDb);
      hostLitestreamProcesses.signalGroup(first.supervisorPid, "SIGKILL");
      await waitFor(
        () => !hostLitestreamProcesses.isAlive(first.supervisorPid),
        "the kill",
      );
      const before = await bytesUnder(path);
      await writeCommand(env, 1);
      const after = await bytesUnder(path);
      assertEquals((await presenceOf(env))!.lineageFence, first.lineageFence);
      assert(
        after - before < dbBytes / 2,
        `the restart uploaded ${
          after - before
        } bytes of a ${dbBytes}-byte database`,
      );
      assertEquals(await restoredCommitCount(env, path), 41);
    }, { timings: LONG_IDLE });
  },
});

Deno.test({
  name: "v3 replication: two writers starting a sidecar at once leave one",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      const paths = await env.paths();
      const make = () =>
        new LitestreamReplicator({
          processes: {
            ...hostLitestreamProcesses,
            launch: (launch) => {
              const pid = hostLitestreamProcesses.launch(launch);
              launched.push(pid);
              return pid;
            },
          },
          control: unixLitestreamControl,
          resolveBinary: () =>
            Promise.resolve(Deno.env.get("SWAMP_LITESTREAM_PATH")!),
          supervisor: hostSupervisorCommand(),
          timings: TEST_TIMINGS,
          now: () => Date.now(),
          sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
          privateRoot: env.privateRoot,
        });
      const launched: number[] = [];
      const request = {
        commitsDb: paths.commitsDb,
        replica: { type: "file" as const, path: env.replicaRoot },
        fence: 1,
        assertLeaseCurrent: () => Promise.resolve(),
      };
      const [a, b] = await Promise.all([
        make().acquire(request),
        make().acquire(request),
      ]);
      const presence = (await presenceOf(env))!;
      for (const pid of launched) {
        if (pid !== presence.supervisorPid) {
          await waitFor(
            () => !hostLitestreamProcesses.isAlive(pid),
            "the losing supervisor to exit",
          );
        }
      }
      await a.release();
      await b.release();
    });
  },
});

Deno.test({
  name:
    "v3 replication: a crashed command and a recovering read keep the lineage",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await writeCommand(env, 1);
      const first = (await presenceOf(env))!;
      await (await acquireV3WriterLock(env.datastorePath))();
      const recovery = await tryAcquireV3WriterLock(env.datastorePath);
      assert(recovery !== undefined);
      await recovery();
      await writeCommand(env, 1);
      const later = (await presenceOf(env))!;
      assertEquals(later.lineageFence, first.lineageFence);
      assertEquals(later.supervisorPid, first.supervisorPid);
    }, { timings: LONG_IDLE });
  },
});

Deno.test({
  name:
    "v3 replication: the first start after an idle exit restores every commit (and what it uploads is measured)",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir);
      await commitIn(env, 4, 256 * 1024);
      // read while held: released, the sidecar may idle out before the read
      const first = (await presenceOf(env))!;
      await closeV3Datastores();
      const path = replicaPathFor(env.replicaRoot, first.lineageFence);
      await waitFor(
        () => !hostLitestreamProcesses.isAlive(first.supervisorPid),
        "the idle exit",
        { timeoutMs: 15_000 },
      );
      const dbBytes = logicalBytes((await env.paths()).commitsDb);
      const before = await bytesUnder(path);
      await writeCommand(env, 1);
      const uploaded = await bytesUnder(path) - before;
      // the stopping Litestream may hold the last connection, so SQLite can
      // checkpoint the WAL and the next start can upload a snapshot; every
      // commit must restore either way
      console.error(
        `idle restart uploaded ${uploaded} bytes of a ${dbBytes}-byte database`,
      );
      assertEquals(await restoredCommitCount(env, path), 5);
    });
  },
});

Deno.test({
  name:
    "v3 replication: serve's probe restarts a Litestream that died, and stop waits and starts nothing more",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir, { retakeLost: true });
      const first = (await presenceOf(env))!;
      const upkeep = startV3ReplicationUpkeep(env.repoDir, env.config, {
        probeIntervalMs: 200,
      });
      try {
        hostLitestreamProcesses.signalGroup(first.supervisorPid, "SIGKILL");
        await waitFor(async () => {
          const now = await presenceOf(env);
          return now !== undefined && now.supervisorPid !== first.supervisorPid;
        }, "the probe to start a new sidecar");
      } finally {
        await upkeep.stop();
      }
      const kept = (await presenceOf(env))!;
      await commitIn(env, 1);
      await closeV3Datastores();
      assertEquals(
        (await presenceOf(env))?.supervisorPid ?? kept.supervisorPid,
        kept.supervisorPid,
      );
      assertEquals(
        await restoredCommitCount(
          env,
          replicaPathFor(env.replicaRoot, kept.lineageFence),
        ),
        1,
      );
    });
  },
});

Deno.test({
  name:
    "v3 replication: serve's lease retake replaces its sidecar on the new lineage while renewal goes on",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      // The process's first acquire decides the hold: a short TTL, retaken
      // once lost, as serve's is.
      await ensureV3CopyCurrent(env.repoDir, env.config, "write");
      const fences = v3DatastoreFor(env.repoDir, env.config).commitStore;
      const own = await acquireV3WriterLock(env.datastorePath, {
        ttlMs: 900,
        retakeLost: true,
        fenceStore: fences,
      });
      await holdV3Writer(env.config, env.repoDir, { retakeLost: true });
      const first = (await presenceOf(env))!;
      const upkeep = startV3ReplicationUpkeep(env.repoDir, env.config, {
        probeIntervalMs: 60_000,
      });
      try {
        // Another process takes the lease over at the next fence, so serve's
        // hold is lost; once it lets go, serve's renewal takes a fresh lease
        // above it: a gap in this copy's fences, so a new lineage.
        const other = await plantV3WriterLease(env.datastorePath, {
          pid: Deno.ppid,
        });
        await waitFor(
          () =>
            v3WriterFence(env.datastorePath) === undefined ||
            v3WriterFence(env.datastorePath)! < other.fence,
          "serve to notice it lost the lease",
        );
        await other.release();
        await waitFor(
          async () => {
            const now = await presenceOf(env);
            return now !== undefined &&
              now.supervisorPid !== first.supervisorPid;
          },
          "the sidecar to be replaced after the retake",
          { timeoutMs: 15_000 },
        );
        assert(v3WriterFence(env.datastorePath)! > first.lineageFence);
      } finally {
        await upkeep.stop();
        await own();
      }
    });
  },
});

Deno.test({
  name:
    "v3 replication: serve's close fails when its sidecar could not be replaced",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir, { retakeLost: true });
      const first = (await presenceOf(env))!;
      const upkeep = startV3ReplicationUpkeep(env.repoDir, env.config, {
        probeIntervalMs: 200,
      });
      // From now on no sidecar can be started: the binary cannot be had.
      let attempts = 0;
      setV3ReplicationForTesting({
        privateRoot: env.privateRoot,
        timings: TEST_TIMINGS,
        resolveBinary: () => {
          attempts++;
          return Promise.reject(new Error("offline"));
        },
      });
      try {
        await commitIn(env, 1);
        hostLitestreamProcesses.signalGroup(first.supervisorPid, "SIGKILL");
        await waitFor(
          () => attempts > 0,
          "the probe's replacement to try a start",
        );
      } finally {
        await upkeep.stop();
      }
      await assertRejects(
        () => closeV3Datastores(),
        V3ReplicationError,
        "could not be replaced",
      );
    });
  },
});

for (const committed of [true, false]) {
  Deno.test({
    name: committed
      ? "v3 replication: serve's commits a lost sidecar left unconfirmed are reported unconfirmed when its close fails, never as nothing changed (swamp-club#4277)"
      : "v3 replication: serve that committed nothing before its sidecar was lost owes no commit, and its failed close says nothing changed (swamp-club#4277)",
    ignore,
    async fn() {
      await withReplicationEnv(async (env) => {
        await holdV3Writer(env.config, env.repoDir, { retakeLost: true });
        const first = (await presenceOf(env))!;
        const upkeep = startV3ReplicationUpkeep(env.repoDir, env.config, {
          probeIntervalMs: 200,
        });
        let attempts = 0;
        setV3ReplicationForTesting({
          privateRoot: env.privateRoot,
          timings: TEST_TIMINGS,
          resolveBinary: () => {
            attempts++;
            return Promise.reject(new Error("offline"));
          },
        });
        try {
          hostLitestreamProcesses.signalGroup(first.supervisorPid, "SIGKILL");
          await waitFor(
            () => attempts > 0,
            "the probe's replacement to try a start",
          );
          // owed from here: only commits made now can be unconfirmed
          if (committed) await commitIn(env, 1);
        } finally {
          await upkeep.stop();
        }
        // read before the close, as the CLI teardown does
        const commits = v3CommandCommits();
        const error = await assertRejects(
          () => closeV3Datastores(),
          V3ReplicationError,
        );
        const reported = reportedV3Failure(error, commits, { closing: true });
        if (committed) {
          assertEquals(reported, error, "saved locally, not replicated");
        } else {
          assertEquals(commits.committed, false);
          assert(reported instanceof V3ReplicationUnavailableError);
        }
      });
    },
  });
}

const S3_ENDPOINT = Deno.env.get("SWAMP_TEST_LITESTREAM_S3_ENDPOINT");

Deno.test({
  name:
    "v3 replication: an S3 replica confirms a command's commits and keeps one sidecar (opt-in)",
  ignore: ignore || S3_ENDPOINT === undefined,
  async fn() {
    await withReplicationEnv(async (env) => {
      await withMockedEnv({
        [V3_REPLICA_ENV]: JSON.stringify({
          type: "s3",
          bucket: Deno.env.get("SWAMP_TEST_LITESTREAM_S3_BUCKET") ??
            "swamp-test",
          path: `ls-${crypto.randomUUID()}`,
          endpoint: S3_ENDPOINT,
          region: "us-east-1",
        }),
      }, async () => {
        await writeCommand(env, 2);
        const first = (await presenceOf(env))!;
        await writeCommand(env, 1);
        assertEquals(
          (await presenceOf(env))!.supervisorPid,
          first.supervisorPid,
        );
      });
    }, { timings: LONG_IDLE });
  },
});

Deno.test("v3 replication: with the setting unset a write command starts nothing and leaves no replication state", async () => {
  const root = await Deno.makeTempDir({ prefix: "swamp-ls-off-" });
  try {
    await withMockedEnv({ [V3_REPLICA_ENV]: undefined }, async () => {
      const datastorePath = join(root, "ds");
      await initializeV3Datastore(datastorePath, "test");
      const config = { type: "filesystem" as const, path: datastorePath };
      const repoDir = join(root, "repo");
      let launches = 0;
      setV3ReplicationForTesting({
        processes: {
          ...hostLitestreamProcesses,
          launch: () => {
            launches++;
            throw new Error("nothing may start");
          },
        },
      });
      try {
        await holdV3Writer(config, repoDir);
        await closeV3Datastores();
      } finally {
        setV3ReplicationForTesting(undefined);
      }
      assertEquals(launches, 0);
      assertEquals(
        [...Deno.readDirSync(datastorePath)].some((e) =>
          e.name.includes("replication")
        ),
        false,
      );
      assertEquals(
        [...Deno.readDirSync(datastorePath)].some((e) =>
          e.name === "commits.db"
        ),
        true,
      );
      assertEquals(
        [...Deno.readDirSync(join(datastorePath, "_control"))].some((e) =>
          e.name === "lineage"
        ),
        false,
      );
      assertEquals(
        [...Deno.readDirSync(join(repoDir, ".swamp"))].some((e) =>
          e.name === "_datastore_v3_copies"
        ),
        false,
      );
    });
  } finally {
    await closeV3Datastores().catch(() => {});
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

function freeze(presence: { supervisorPid: number; litestreamPid?: number }) {
  hostLitestreamProcesses.signal(presence.litestreamPid!, "SIGSTOP");
  hostLitestreamProcesses.signal(presence.supervisorPid, "SIGSTOP");
}

Deno.test({
  name:
    "v3 replication: once a command's own commits are confirmed, a closing sync that fails for later commits does not fail it (swamp-club#3534)",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir);
      await commitIn(env, 1);
      await confirmV3CommandReplicated();
      freeze((await presenceOf(env))!);
      await commitIn(env, 1);
      await closeV3Datastores();
    }, { syncDeadlineMs: 1_000 });
  },
});

Deno.test({
  name:
    "v3 replication: without that confirmation, the command's own unconfirmed commits still fail it (swamp-club#3534)",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir);
      await commitIn(env, 1);
      freeze((await presenceOf(env))!);
      await commitIn(env, 1);
      await assertRejects(() => closeV3Datastores(), V3ReplicationError);
    }, { syncDeadlineMs: 1_000 });
  },
});

Deno.test({
  name:
    "v3 replication: a chunk sweep waits while the copy's commits cannot be confirmed, and runs once they are (swamp-club#3534)",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await holdV3Writer(env.config, env.repoDir);
      await commitIn(env, 1);
      await confirmV3CommandReplicated();
      const handle = v3DatastoreFor(env.repoDir, env.config);
      const report = await handle.collectChunks(AbortSignal.timeout(30_000));
      assertEquals(report.deleted, 0);
      freeze((await presenceOf(env))!);
      await commitIn(env, 1);
      await assertRejects(
        () => handle.collectChunks(AbortSignal.timeout(30_000)),
        V3ChunkCollectionDeferredError,
        "not confirmed replicated",
      );
      await closeV3Datastores().catch(() => {});
    }, { syncDeadlineMs: 1_000 });
  },
});

async function replicaFiles(dir: string): Promise<Set<string>> {
  const names = new Set<string>();
  const walk = async (at: string): Promise<void> => {
    for await (const entry of Deno.readDir(at)) {
      const path = join(at, entry.name);
      if (entry.isDirectory) await walk(path);
      else names.add(path);
    }
  };
  await walk(dir);
  return names;
}

// .tmp: an upload a SIGKILL cut short
const LTX_NAME = /^([0-9a-f]{16})-([0-9a-f]{16})\.ltx(\.tmp)?$/;

function maxTxidOf(path: string): bigint | undefined {
  const match = LTX_NAME.exec(basename(path));
  return match === null ? undefined : BigInt(`0x${match[2]}`);
}

/**
 * the files written after `before` that are not a rewrite of what the lineage
 * already held: TXIDs order only within one lineage, so any new file outside
 * it counts
 */
function newDataSince(
  before: Set<string>,
  after: Set<string>,
  lineage: string,
): string[] {
  let held: bigint | undefined;
  for (const path of before) {
    if (relative(lineage, path).startsWith("..")) continue;
    const txid = maxTxidOf(path);
    if (txid !== undefined && (held === undefined || txid > held)) held = txid;
  }
  assert(held !== undefined, "the lineage held replicated commits");
  return [...after].filter((path) => {
    if (before.has(path)) return false;
    if (relative(lineage, path).startsWith("..")) return true;
    const txid = maxTxidOf(path);
    return txid === undefined || txid > held;
  });
}

function sidecarGone(presence: {
  supervisorPid: number;
  litestreamPid?: number;
}): boolean {
  return !hostLitestreamProcesses.isAlive(presence.supervisorPid) &&
    !hostLitestreamProcesses.isAlive(presence.litestreamPid!);
}

const OWNED_TIMINGS = { idleMs: 120_000 };

Deno.test({
  name:
    "v3 replication: an owned sidecar outlives a frozen owner, and is gone with no further upload within a tick of the owner's SIGKILL",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await withStandInOwner(async (owner) => {
        const here = (await localProcess()).identity;
        const startTime = probeProcess(owner.pid).startTime;
        setV3SidecarOwner({
          pid: owner.pid,
          process: {
            ...here,
            ...(startTime !== undefined ? { startTime } : {}),
          },
        });
        await writeCommand(env, 1);
        const presence = (await presenceOf(env))!;
        assert(presence.litestreamPid !== undefined);

        owner.kill("SIGSTOP");
        // several supervisor ticks, each a command the same sidecar serves
        const frozenSince = Date.now();
        while (Date.now() - frozenSince < 4 * TEST_TIMINGS.tickMs) {
          await writeCommand(env, 1);
          assertEquals(
            (await presenceOf(env))?.supervisorPid,
            presence.supervisorPid,
          );
        }
        assert(!sidecarGone(presence), "a frozen owner is not dead");
        owner.kill("SIGCONT");

        owner.kill("SIGKILL");
        await owner.status;
        const atDeath = await replicaFiles(env.replicaRoot);
        await waitFor(
          () => sidecarGone(presence),
          "the owned sidecar to stop once its owner is gone",
          { timeoutMs: 5_000 },
        );
        // a compaction may land in the tick before the owner is judged gone;
        // it rewrites only commits the lineage held
        assertEquals(
          newDataSince(
            atDeath,
            await replicaFiles(env.replicaRoot),
            replicaPathFor(env.replicaRoot, presence.lineageFence),
          ),
          [],
          "nothing newer than the lineage held is uploaded after the owner died",
        );
        assertEquals(await presenceOf(env), undefined);
      });
    }, { timings: OWNED_TIMINGS });
  },
});

Deno.test({
  name:
    "v3 replication: an owned sidecar whose owner's pid names another process stops",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await withStandInOwner(async (other) => {
        const here = (await localProcess()).identity;
        assert(
          probeProcess(other.pid).startTime !== undefined,
          "this platform reads start times",
        );
        // the recorded owner's pid, now held by an unrelated process
        setV3SidecarOwner({
          pid: other.pid,
          process: { ...here, startTime: "not-its-start-time" },
        });
        // the command holds the sidecar, so its closing sync is never cut off
        await writeCommand(env, 1);
        // the sidecar may already have judged its owner gone and removed this
        const litestreamPid = (await presenceOf(env))?.litestreamPid;
        const supervisors = env.launchedSupervisors();
        assert(supervisors.length > 0, "a sidecar was started");
        await waitFor(
          () =>
            supervisors.every((pid) => !hostLitestreamProcesses.isAlive(pid)) &&
            (litestreamPid === undefined ||
              !hostLitestreamProcesses.isAlive(litestreamPid)),
          "the sidecar to judge its owner gone",
          { timeoutMs: 5_000 },
        );
        assert(hostLitestreamProcesses.isAlive(other.pid));
      });
    }, { timings: OWNED_TIMINGS });
  },
});

async function ownerOf(process: Deno.ChildProcess) {
  const startTime = probeProcess(process.pid).startTime;
  return {
    pid: process.pid,
    process: {
      ...(await localProcess()).identity,
      ...(startTime !== undefined ? { startTime } : {}),
    },
  };
}

Deno.test({
  name:
    "v3 replication: owner gone after a graceful stop kills litestream after the closing sync",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await withStandInOwner(async (owner) => {
        setV3SidecarOwner(await ownerOf(owner));
        // its teardown is the closing sync, and fails unless confirmed
        await writeCommand(env, 3);
        const presence = (await presenceOf(env))!;
        owner.kill("SIGKILL");
        await owner.status;
        await waitFor(
          () => sidecarGone(presence),
          "the owned sidecar to stop once its owner is gone",
          { timeoutMs: 5_000 },
        );
        const local = commitCount((await env.paths()).commitsDb);
        assertEquals(local, 3);
        assertEquals(
          await restoredCommitCount(
            env,
            replicaPathFor(env.replicaRoot, presence.lineageFence),
          ),
          local,
        );
      });
    }, { timings: OWNED_TIMINGS });
  },
});

Deno.test({
  name:
    "v3 replication: a command sharing an owned sidecar still confirms its commits when the owner dies under it, and the sidecar goes once it is released (swamp-club#6495)",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await withStandInOwner(async (owner) => {
        setV3SidecarOwner(await ownerOf(owner));
        await writeCommand(env, 1);
        const owned = (await presenceOf(env))!;
        // from here on this process is a CLI command, which owns no sidecar
        setV3SidecarOwner(undefined);
        await holdV3Writer(env.config, env.repoDir);
        assertEquals(
          (await presenceOf(env))?.supervisorPid,
          owned.supervisorPid,
        );
        owner.kill("SIGKILL");
        await owner.status;
        // the ticks an unused sidecar would stop in, the command still writing
        const goneSince = Date.now();
        let commits = 1;
        while (Date.now() - goneSince < 6 * TEST_TIMINGS.tickMs) {
          await commitIn(env, 1);
          commits++;
          await new Promise((done) => setTimeout(done, 50));
        }
        assert(!sidecarGone(owned), "the command still uses the sidecar");
        // fails unless the closing sync confirms every commit
        await closeV3Datastores();
        await waitFor(
          () => sidecarGone(owned),
          "the owned sidecar to stop once no command uses it",
          { timeoutMs: 5_000 },
        );
        assertEquals(await presenceOf(env), undefined);
        assertEquals(
          await restoredCommitCount(
            env,
            replicaPathFor(env.replicaRoot, owned.lineageFence),
          ),
          commits,
        );
      });
    }, { timings: OWNED_TIMINGS });
  },
});

Deno.test({
  name:
    "v3 replication: an owned acquire stops a running unowned sidecar gracefully and starts its own",
  ignore,
  async fn() {
    await withReplicationEnv(async (env) => {
      await withStandInOwner(async (owner) => {
        await writeCommand(env, 1);
        const unowned = (await presenceOf(env))!;
        assertEquals(unowned.owner, undefined);
        const serve = await ownerOf(owner);
        setV3SidecarOwner(serve);
        await writeCommand(env, 1);
        const owned = (await presenceOf(env))!;
        assertNotEquals(owned.supervisorPid, unowned.supervisorPid);
        assertEquals(owned.owner, serve);
        assert(sidecarGone(unowned));
        assertEquals(
          await restoredCommitCount(
            env,
            replicaPathFor(env.replicaRoot, owned.lineageFence),
          ),
          2,
        );
      });
    }, { timings: OWNED_TIMINGS });
  },
});

Deno.test({
  name:
    "v3 replication: a command's closing compaction confirms the replica it has not yet published to, then folds what is due (swamp-club#5375)",
  ignore,
  async fn() {
    // the confirm's sync and the fold share the closing budget, which a
    // loaded host can spend on the sync alone
    setV3TeardownTimingForTesting({
      probeGraceMs: STORAGE_PROBE_GRACE_MS,
      releaseBoundMs: UNREACHABLE_RELEASE_BOUND_MS,
      closingCompactionBudgetMs: 60_000,
    });
    try {
      await withReplicationEnv(async (env) => {
        // the default policy keeps the newest 2,500 and folds at least 500
        await writeCommand(env, 3_001);
        const local = commitCount((await env.paths()).commitsDb);
        assert(local < 3_001, `nothing was compacted: ${local} commits stored`);
      }, { timings: LONG_IDLE });
    } finally {
      setV3TeardownTimingForTesting(undefined);
    }
  },
});

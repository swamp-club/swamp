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

import { PendingWrites } from "../../domain/datastore_v3/pending_writes.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import type {
  LocalProcess,
  ProcessIdentity,
} from "../../domain/datastore_v3/process_liveness.ts";
import { localProcess, setLocalProcessForTesting } from "./process_identity.ts";
import {
  listWriterMarkerFiles,
  readWriterMarker,
  readWriterMarkerFile,
  recoverInterruptedWriter,
  recoverOwnPredecessor,
  recoverySince,
  removeOwnWriterMarker,
  setV3RecoveryProgress,
  WRITER_JOURNAL_VERSION,
  writerMarkerPath,
  writerMarkerState,
  writeWriterMarker,
} from "./interrupted_writer_recovery.ts";
import type { V3Datastore } from "./v3_datastore.ts";
import { Commit } from "../../domain/datastore_v3/commit.ts";
import { createIntent } from "../../domain/datastore_v3/intent.ts";
import { putOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { swampPath } from "../persistence/paths.ts";
import { withCapturedSpans } from "../tracing/span_test_helpers.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-writer-marker-" });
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

async function writeRaw(repoDir: string, text: string): Promise<void> {
  const path = writerMarkerPath(repoDir);
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, text);
}

Deno.test("writeWriterMarker: records this process, dated before it started writing", async () => {
  await withTempDir(async (dir) => {
    const before = Date.now();
    await writeWriterMarker(dir);
    const marker = await readWriterMarker(dir);
    assertEquals(marker?.pid, Deno.pid);
    assertEquals(marker?.hostname, Deno.hostname());
    assert(marker !== undefined && marker.since <= before - 1_000);
    assertEquals(marker.since % 1000, 0, "floored to the second");
  });
});

Deno.test("removeOwnWriterMarker: removes this process's marker and leaves another's", async () => {
  await withTempDir(async (dir) => {
    await writeWriterMarker(dir);
    await removeOwnWriterMarker(dir);
    assertEquals(await readWriterMarker(dir), undefined);

    const predecessor = {
      hostname: Deno.hostname(),
      pid: Deno.pid,
      instance: crypto.randomUUID(),
      since: 0,
    };
    await writeRaw(dir, JSON.stringify(predecessor));
    await removeOwnWriterMarker(dir);
    assertEquals(await readWriterMarker(dir), predecessor);

    const other = { hostname: Deno.hostname(), pid: Deno.ppid, since: 0 };
    await writeRaw(dir, JSON.stringify(other));
    await removeOwnWriterMarker(dir);
    assertEquals(await readWriterMarker(dir), other);

    await Deno.remove(writerMarkerPath(dir));
    await removeOwnWriterMarker(dir);
  });
});

Deno.test("readWriterMarker: a marker that names no process reads as none", async () => {
  await withTempDir(async (dir) => {
    for (
      const text of [
        "not json",
        "null",
        JSON.stringify({ hostname: "h", pid: "1", since: 0 }),
        JSON.stringify({ hostname: "h", pid: 0, since: 0 }),
        JSON.stringify({ hostname: "h", pid: 1.5, since: 0 }),
        JSON.stringify({ pid: 1, since: 0 }),
        JSON.stringify({ hostname: "h", pid: 1 }),
        JSON.stringify({ hostname: "h", pid: 1, since: 0, instance: 7 }),
      ]
    ) {
      await writeRaw(dir, text);
      assertEquals(await readWriterMarker(dir), undefined, text);
    }
  });
});

Deno.test("writerMarkerState: knows this process by its token, judges a process on this kernel by its identity, and leaves the rest to the lease", async () => {
  const kernel = { host: "host#pid:[1]", bootId: "boot-id:a" };
  const local = (present: boolean, startTime?: string): LocalProcess => ({
    pid: Deno.pid,
    identity: { ...kernel, startTime: "t-self" },
    probe: () => ({
      present,
      zombie: false,
      ...(startTime !== undefined ? { startTime } : {}),
    }),
    bootIdRequired: true,
  });
  const alive = local(true, "t1");
  const gone = local(false);
  await withTempDir(async (dir) => {
    await writeWriterMarker(dir);
    const own = await readWriterMarker(dir);
    assert(own !== undefined && own.instance !== undefined);
    assertEquals(own.process, (await localProcess()).identity);
    assertEquals(writerMarkerState(own, alive), "own");
    assertEquals(
      writerMarkerState(
        { ...own, instance: crypto.randomUUID(), process: kernel },
        alive,
      ),
      "interrupted",
    );
  });
  const marker = (process?: ProcessIdentity) => ({
    hostname: "host",
    pid: 4242,
    since: 0,
    ...(process !== undefined ? { process } : {}),
  });
  assertEquals(
    writerMarkerState(
      { hostname: "host", pid: Deno.pid, since: 0, process: kernel },
      alive,
    ),
    "interrupted",
    "a marker without this process's token is never this process's",
  );
  assertEquals(writerMarkerState(marker(kernel), gone), "interrupted");
  assertEquals(writerMarkerState(marker(kernel), alive), "live");
  assertEquals(
    writerMarkerState(marker({ ...kernel, startTime: "t0" }), alive),
    "interrupted",
  );
  // another pid namespace with the same hostname, or a marker from before
  // identities: the lease decides, whatever the pid here
  assertEquals(
    writerMarkerState(marker({ ...kernel, host: "host#pid:[2]" }), gone),
    "unknown",
  );
  assertEquals(writerMarkerState(marker(), gone), "unknown");
});

const UNREADABLE_MARKERS = [
  "",
  "\0".repeat(80),
  '{"hostname":"h","pid":4',
  "not json",
  "null",
  JSON.stringify({ hostname: "h", pid: "1", since: 0 }),
  JSON.stringify({ hostname: "h", pid: 0, since: 0 }),
  JSON.stringify({ hostname: "h", pid: 1.5, since: 0 }),
  JSON.stringify({ pid: 1, since: 0 }),
  JSON.stringify({ hostname: "h", pid: 1 }),
  JSON.stringify({ hostname: "h", pid: 1, since: 0, instance: 7 }),
];

Deno.test("readWriterMarkerFile: absent, a marker, or unreadable dated by its file's modification time (swamp-club#3617)", async () => {
  await withTempDir(async (dir) => {
    assertEquals(await readWriterMarkerFile(dir), { kind: "absent" });
    const marker = { hostname: "h", pid: 4242, since: 1_000 };
    await writeRaw(dir, JSON.stringify(marker));
    assertEquals(await readWriterMarkerFile(dir), { kind: "marker", marker });
    const mtime = new Date("2026-10-19T10:00:05.700Z");
    for (const text of UNREADABLE_MARKERS) {
      await writeRaw(dir, text);
      await Deno.utime(writerMarkerPath(dir), mtime, mtime);
      assertEquals(
        await readWriterMarkerFile(dir),
        { kind: "unreadable", since: recoverySince(mtime.getTime()) },
        JSON.stringify(text),
      );
      assertEquals(await readWriterMarker(dir), undefined, text);
    }
  });
});

Deno.test("readWriterMarkerFile: a read error other than a missing file is thrown (swamp-club#3617)", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(writerMarkerPath(dir), { recursive: true });
    await assertRejects(() => readWriterMarkerFile(dir));
  });
});

Deno.test("writeWriterMarker: syncs the marker, its directory and the directories it created (swamp-club#3617)", async () => {
  await withTempDir(async (dir) => {
    const files: string[] = [];
    const dirs: string[] = [];
    await writeWriterMarker(dir, {
      syncFile: () => {
        files.push("synced");
        return Promise.resolve();
      },
      syncDirectory: (synced) => {
        dirs.push(synced);
        return Promise.resolve();
      },
    });
    assertEquals(files, ["synced"]);
    const stateDir = dirname(writerMarkerPath(dir));
    assert(dirs.includes(stateDir), dirs.join(", "));
    assert(dirs.includes(dir), dirs.join(", "));
    assertEquals((await readWriterMarker(dir))?.pid, Deno.pid);
  });
});

function recordingHandle(dir: string, calls: number[]): V3Datastore {
  return {
    datastorePath: dir,
    recoverInterruptedWriter: (since: number) => {
      calls.push(since);
      return Promise.resolve([]);
    },
  } as unknown as V3Datastore;
}

Deno.test("recoverInterruptedWriter: only a marker this swamp wrote says its writer recorded where it wrote; an older one's, or an unreadable one, does not (swamp-club#4677)", async () => {
  await withTempDir(async (dir) => {
    const journaled: unknown[] = [];
    const handle = {
      datastorePath: dir,
      recoverInterruptedWriter: (
        _since: number,
        _signal: unknown,
        options?: { readonly journaled?: boolean },
      ) => {
        journaled.push(options?.journaled);
        return Promise.resolve([]);
      },
    } as unknown as V3Datastore;
    const older = {
      hostname: Deno.hostname(),
      pid: 4242,
      instance: crypto.randomUUID(),
      since: 0,
    };
    for (
      const text of [
        JSON.stringify({ ...older, journal: WRITER_JOURNAL_VERSION }),
        JSON.stringify(older),
        "",
      ]
    ) {
      await writeRaw(dir, text);
      await recoverInterruptedWriter(handle, dir, { holdsWriterLock: true });
    }
    assertEquals(journaled, [true, false, false]);
    await writeWriterMarker(dir);
    assertEquals(
      (await readWriterMarker(dir))?.journal,
      WRITER_JOURNAL_VERSION,
    );
  });
});

Deno.test("recoverInterruptedWriter: a writer recovers an unreadable marker from its modification time, then removes it (swamp-club#3617)", async () => {
  await withTempDir(async (dir) => {
    for (const text of ["", "\0".repeat(80), "null"]) {
      await writeRaw(dir, text);
      const mtime = new Date("2026-10-19T10:00:05.700Z");
      await Deno.utime(writerMarkerPath(dir), mtime, mtime);
      const calls: number[] = [];
      assertEquals(
        await recoverInterruptedWriter(recordingHandle(dir, calls), dir, {
          holdsWriterLock: true,
        }),
        [],
      );
      assertEquals(calls, [recoverySince(mtime.getTime())], text);
      assertEquals(await readWriterMarkerFile(dir), { kind: "absent" });
    }
  });
});

Deno.test("recoverInterruptedWriter: a marker file that changed by the time the lease is taken is left to its new writer (swamp-club#3617)", async () => {
  const since = recoverySince(Date.parse("2026-10-19T10:00:00Z"));
  const marker = (fields: Record<string, unknown>) =>
    JSON.stringify({ hostname: "other-host", pid: 4242, since, ...fields });
  const cases: {
    name: string;
    before: string;
    after: string;
    touch?: boolean;
  }[] = [
    {
      name: "another pid, same since",
      before: marker({ instance: "a" }),
      after: marker({ instance: "a", pid: 4343 }),
    },
    {
      name: "same pid and since, a new instance",
      before: marker({ instance: "a" }),
      after: marker({ instance: "b" }),
    },
    {
      name: "same pid, since and instance, another host",
      before: marker({ instance: "a" }),
      after: marker({ instance: "a", hostname: "third-host" }),
    },
    { name: "unreadable, then a marker", before: "", after: marker({}) },
    { name: "a marker, then unreadable", before: marker({}), after: "{" },
    {
      name: "unreadable, then unreadable with a new mtime",
      before: "",
      after: "",
      touch: true,
    },
  ];
  for (const { name, before, after, touch } of cases) {
    await withTempDir(async (dir) => {
      const path = writerMarkerPath(dir);
      await writeRaw(dir, before);
      const old = new Date("2026-10-19T10:00:05.700Z");
      await Deno.utime(path, old, old);
      const calls: number[] = [];
      let raised = 0;
      const handle = {
        datastorePath: join(dir, "datastore"),
        writerFence: () => undefined,
        raiseWriterFence: async () => {
          raised++;
          await Deno.writeTextFile(path, after);
          const now = touch ? new Date("2026-10-19T10:00:15.700Z") : old;
          await Deno.utime(path, now, now);
        },
        recoverInterruptedWriter: (from: number) => {
          calls.push(from);
          return Promise.resolve([]);
        },
      } as unknown as V3Datastore;
      await Deno.mkdir(handle.datastorePath, { recursive: true });
      assertEquals(
        await recoverInterruptedWriter(handle, dir, { holdsWriterLock: false }),
        undefined,
        name,
      );
      assertEquals(raised, 1, name);
      assertEquals(calls, [], name);
      assertEquals(await Deno.readTextFile(path), after, name);
    });
  }
});

Deno.test("recoverInterruptedWriter: says it is recovering before the replay starts, and says nothing when there is nothing to recover (swamp-club#3893)", async () => {
  await withTempDir(async (dir) => {
    const events: string[] = [];
    setV3RecoveryProgress((message) => events.push(`progress: ${message}`));
    try {
      const handle = {
        datastorePath: dir,
        recoverInterruptedWriter: () => {
          events.push("replay");
          return Promise.resolve([]);
        },
      } as unknown as V3Datastore;
      await recoverInterruptedWriter(handle, dir, { holdsWriterLock: true });
      assertEquals(events, [], "no marker, no recovery, no line");
      await writeRaw(dir, "");
      await recoverInterruptedWriter(handle, dir, { holdsWriterLock: true });
      assertEquals(events, [
        "progress: Recovering work an interrupted command left in this checkout…",
        "replay",
      ]);
    } finally {
      setV3RecoveryProgress(undefined);
    }
  });
});

async function queuedStart(
  workflowId: string,
  runId: string,
  fileName: string,
  extra: { abandonedAt?: number; state?: "offline" | "rejected" } = {},
) {
  const intent = createIntent({
    kind: "run-start.save",
    run: { workflowId, runId },
  });
  const op = await putOp({
    intent,
    key: RecordKey.create(
      `workflow-runs/${workflowId}/starts/${runId}/${fileName}`,
    ),
    inline: btoa(`runId: ${runId}\n`),
  });
  return {
    commit: Commit.create({
      seq: 1,
      partition: partitionOf({ kind: "run", workflowId, runId }),
      namespace: "",
      txnId: crypto.randomUUID(),
      writer: { host: "h", pid: 1, instance: "i" },
      at: "2026-11-02T00:00:00.000Z",
      ops: [op],
    }),
    state: extra.state ?? "offline",
    ...(extra.abandonedAt === undefined
      ? {}
      : { abandonedAt: extra.abandonedAt }),
  };
}

Deno.test("recoverInterruptedWriter: puts back the step starts a dead writer queued offline, never one it gave up or one not queued offline (swamp-club#4319)", async () => {
  await withTempDir(async (dir) => {
    const workflowId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const queued = `${"a".repeat(64)}.yaml`;
    const abandoned = `${"b".repeat(64)}.yaml`;
    const rejected = `${"c".repeat(64)}.yaml`;
    const entries = [
      await queuedStart(workflowId, runId, queued),
      await queuedStart(workflowId, runId, abandoned, { abandonedAt: 1 }),
      await queuedStart(workflowId, runId, rejected, { state: "rejected" }),
    ];
    const handle = {
      datastorePath: dir,
      recoverInterruptedWriter: () => Promise.resolve([]),
      outbox: { entries: () => Promise.resolve({ entries, unreadable: [] }) },
    } as unknown as V3Datastore;
    await writeRaw(dir, "");
    await recoverInterruptedWriter(handle, dir, { holdsWriterLock: true });
    const startsDir = join(
      swampPath(dir),
      "workflow-runs",
      workflowId,
      "starts",
      runId,
    );
    assertEquals(
      await Deno.readTextFile(join(startsDir, queued)),
      `runId: ${runId}\n`,
    );
    for (const name of [abandoned, rejected]) {
      await assertRejects(
        () => Deno.stat(join(startsDir, name)),
        Deno.errors.NotFound,
      );
    }
  });
});

Deno.test("recoverInterruptedWriter: hands the recovery what the outbox has yet to land and every marked writer, or neither when an entry cannot be read (swamp-club#5316)", async () => {
  for (const unreadable of [[], ["entry-9"], "throws"] as const) {
    await withTempDir(async (dir) => {
      const workflowId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const entries = [
        await queuedStart(workflowId, runId, `${"d".repeat(64)}.yaml`),
      ];
      const seen: Record<string, unknown>[] = [];
      let reads = 0;
      const handle = {
        datastorePath: dir,
        recoverInterruptedWriter: (
          _since: number,
          _signal: AbortSignal | undefined,
          options: Record<string, unknown>,
        ) => {
          seen.push(options);
          return Promise.resolve([]);
        },
        outbox: {
          // the first read fails, as a busy database does, the step starts'
          // read after the recovery does not
          entries: () =>
            unreadable === "throws" && reads++ === 0
              ? Promise.reject(new Error("database is locked"))
              : Promise.resolve({
                entries,
                unreadable: unreadable === "throws" ? [] : unreadable,
              }),
        },
      } as unknown as V3Datastore;
      await writeRaw(dir, "");
      await recoverInterruptedWriter(handle, dir, { holdsWriterLock: true });
      assertEquals(seen.length, 1);
      if (unreadable !== "throws" && unreadable.length === 0) {
        assert(seen[0].pending instanceof PendingWrites);
        assert(Array.isArray(seen[0].markedInstances));
      } else {
        // an entry it cannot read may hold anything: every writer not judged
        // gone is waited on
        assertEquals(seen[0].pending, undefined);
        assertEquals(seen[0].markedInstances, undefined);
      }
    });
  }
});

Deno.test("recoverOwnPredecessor: a follower recovers a predecessor this host judges gone, and leaves a live, unjudgeable or unreadable one to the lease", async () => {
  const kernel = { host: "host#pid:[1]", bootId: "boot-id:a" };
  const local = (present: boolean): LocalProcess => ({
    pid: Deno.pid,
    identity: { ...kernel, startTime: "t-self" },
    probe: () => ({ present, zombie: false, startTime: "t1" }),
    bootIdRequired: true,
  });
  const marker = (process?: ProcessIdentity) =>
    JSON.stringify({
      hostname: "host",
      pid: 4242,
      since: 5_000,
      ...(process !== undefined ? { process } : {}),
    });
  await withTempDir(async (dir) => {
    const calls: number[] = [];
    await writeRaw(dir, marker({ ...kernel, startTime: "t1" }));
    assertEquals(
      await recoverOwnPredecessor(recordingHandle(dir, calls), dir, {
        local: local(false),
      }),
      [],
    );
    assertEquals(calls, [5_000]);
    assertEquals(await readWriterMarkerFile(dir), { kind: "absent" });

    for (
      const [text, judge] of [
        [marker({ ...kernel, startTime: "t1" }), local(true)],
        [marker({ ...kernel, host: "host#pid:[2]" }), local(false)],
        [marker(), local(false)],
        ["not json", local(false)],
      ] as const
    ) {
      await writeRaw(dir, text);
      const left: number[] = [];
      assertEquals(
        await recoverOwnPredecessor(recordingHandle(dir, left), dir, {
          local: judge,
        }),
        undefined,
        text,
      );
      assertEquals(left, [], text);
      assert((await readWriterMarkerFile(dir)).kind !== "absent", text);
    }
  });
});

Deno.test("recoverOwnPredecessor: recoveries of one checkout run one at a time, and the second finds nothing left to recover", async () => {
  const kernel = { host: "host#pid:[1]", bootId: "boot-id:a" };
  const gone: LocalProcess = {
    pid: Deno.pid,
    identity: { ...kernel, startTime: "t-self" },
    probe: () => ({ present: false, zombie: false }),
    bootIdRequired: true,
  };
  await withTempDir(async (dir) => {
    await writeRaw(
      dir,
      JSON.stringify({
        hostname: "host",
        pid: 4242,
        since: 5_000,
        process: { ...kernel, startTime: "t1" },
      }),
    );
    let running = 0;
    let overlapped = false;
    const calls: number[] = [];
    const slow = {
      datastorePath: dir,
      recoverInterruptedWriter: async (since: number) => {
        running++;
        if (running > 1) overlapped = true;
        calls.push(since);
        await new Promise((done) => setTimeout(done, 50));
        running--;
        return [];
      },
    } as unknown as V3Datastore;
    const results = await Promise.all([
      recoverOwnPredecessor(slow, dir, { local: gone }),
      recoverOwnPredecessor(slow, dir, { local: gone }),
    ]);
    assertEquals(overlapped, false);
    assertEquals(calls, [5_000]);
    assertEquals(results.filter((r) => r !== undefined).length, 1);
  });
});

const PREWARM_SPAN = "swamp.datastore.v3.recover.prewarm";

/** a handle that notes whether the prewarm had finished when recovery began */
function prewarmWatchingHandle(
  dir: string,
  spans: readonly { name: string }[],
  seen: boolean[],
): V3Datastore {
  return {
    datastorePath: dir,
    commitsDbPath: join(dir, "commits.db"),
    recoverInterruptedWriter: () => {
      seen.push(spans.some((span) => span.name === PREWARM_SPAN));
      return Promise.resolve([]);
    },
  } as unknown as V3Datastore;
}

Deno.test("recoverInterruptedWriter: prewarms the recovery's files before a recovery runs, and never when it returns early", async () => {
  await withTempDir(async (dir) => {
    await withCapturedSpans(async (spans) => {
      const prewarms = () =>
        spans.filter((span) => span.name === PREWARM_SPAN).length;
      const seen: boolean[] = [];
      const handle = prewarmWatchingHandle(dir, spans, seen);

      assertEquals(
        await recoverInterruptedWriter(handle, dir, { holdsWriterLock: true }),
        undefined,
      );
      assertEquals(prewarms(), 0, "no marker");

      await writeWriterMarker(dir);
      assertEquals(
        await recoverInterruptedWriter(handle, dir, { holdsWriterLock: true }),
        undefined,
      );
      assertEquals(prewarms(), 0, "this process's own marker");

      await writeRaw(
        dir,
        JSON.stringify({ hostname: "elsewhere", pid: 4242, since: 0 }),
      );
      await recoverInterruptedWriter(handle, dir, { holdsWriterLock: true });
      assertEquals(prewarms(), 1, "a marker it recovers");
      assertEquals(seen, [true]);
    });
  });
});

Deno.test("recoverOwnPredecessor: prewarms before recovering a gone predecessor, and never for one it leaves to the lease", async () => {
  const kernel = { host: "host#pid:[1]", bootId: "boot-id:a" };
  const local = (present: boolean): LocalProcess => ({
    pid: Deno.pid,
    identity: { ...kernel, startTime: "t-self" },
    probe: () => ({ present, zombie: false, startTime: "t1" }),
    bootIdRequired: true,
  });
  const marker = JSON.stringify({
    hostname: "host",
    pid: 4242,
    since: 5_000,
    process: { ...kernel, startTime: "t1" },
  });
  await withTempDir(async (dir) => {
    await withCapturedSpans(async (spans) => {
      const prewarms = () =>
        spans.filter((span) => span.name === PREWARM_SPAN).length;
      const seen: boolean[] = [];
      const handle = prewarmWatchingHandle(dir, spans, seen);
      for (const text of [marker, "not json"]) {
        await writeRaw(dir, text);
        await recoverOwnPredecessor(handle, dir, { local: local(true) });
      }
      assertEquals(prewarms(), 0, "live or unreadable");
      await writeRaw(dir, marker);
      await recoverOwnPredecessor(handle, dir, { local: local(false) });
      assertEquals(prewarms(), 1, "gone");
      assertEquals(seen, [true]);
    });
  });
});

Deno.test("recoverInterruptedWriter: a dead writer's marker waits while an older swamp still writes the checkout", async () => {
  const kernel = { host: "host#pid:[1]", bootId: "boot-id:a" };
  const LEGACY_PID = 4242;
  for (const legacyAlive of [true, false]) {
    await withTempDir(async (dir) => {
      const legacy = writerMarkerPath(dir);
      await Deno.mkdir(dirname(legacy), { recursive: true });
      await Deno.writeTextFile(
        legacy,
        JSON.stringify({
          hostname: "host",
          pid: LEGACY_PID,
          since: 0,
          process: kernel,
        }),
      );
      const instance = crypto.randomUUID();
      const dead = join(dirname(legacy), "writers", `${instance}.json`);
      await Deno.mkdir(dirname(dead), { recursive: true });
      await Deno.writeTextFile(
        dead,
        JSON.stringify({
          hostname: "host",
          pid: 5151,
          instance,
          since: 0,
          process: kernel,
          journal: 1,
        }),
      );
      setLocalProcessForTesting({
        pid: Deno.pid,
        identity: { ...kernel, startTime: "t-self" },
        probe: (pid) => ({
          present: legacyAlive && pid === LEGACY_PID,
          zombie: false,
          startTime: "t1",
        }),
        bootIdRequired: true,
      });
      try {
        const calls: number[] = [];
        await recoverInterruptedWriter(recordingHandle(dir, calls), dir, {
          holdsWriterLock: true,
        });
        assertEquals(
          calls.length,
          legacyAlive ? 0 : 2,
          legacyAlive
            ? "nothing is recovered beside a live older writer"
            : "both gone writers are recovered",
        );
        assertEquals(
          (await listWriterMarkerFiles(dir)).length,
          legacyAlive ? 2 : 0,
        );
      } finally {
        setLocalProcessForTesting(undefined);
      }
    });
  }
});

Deno.test("recoverInterruptedWriter: a writer this host cannot judge is recovered on the lease only when it held the lease for its whole command", async () => {
  for (const sections of [true, false]) {
    await withTempDir(async (dir) => {
      const instance = crypto.randomUUID();
      const path = join(
        dirname(writerMarkerPath(dir)),
        "writers",
        `${instance}.json`,
      );
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(
        path,
        JSON.stringify({
          hostname: "renamed-or-elsewhere",
          pid: 5151,
          instance,
          // another host, or this one under a hostname it had at start
          process: { host: "other-host#pid:[9]", bootId: "boot-id:z" },
          since: 0,
          journal: 1,
          ...(sections ? { sections: true } : {}),
        }),
      );
      const calls: number[] = [];
      await recoverInterruptedWriter(recordingHandle(dir, calls), dir, {
        holdsWriterLock: true,
      });
      assertEquals(
        calls.length,
        sections ? 0 : 1,
        sections
          ? "a sectioned writer frees the lease between commits, so a free lease says nothing"
          : "a whole-command holder no longer holding the lease has ended",
      );
      assertEquals(
        (await listWriterMarkerFiles(dir)).length,
        sections ? 1 : 0,
      );
    });
  }
});

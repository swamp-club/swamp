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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import fc from "fast-check";
import {
  dataVersionOp,
  type Op,
  putOp,
  tombstoneOp,
} from "../src/domain/datastore_v3/op.ts";
import { createIntent, modelRef } from "../src/domain/datastore_v3/intent.ts";
import { CommitRejectedError } from "../src/domain/datastore_v3/partition.ts";
import {
  type PartitionKey,
  partitionOf,
} from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  metadata,
  MODEL_TYPE,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import {
  CATALOG_V3_FILE,
  type DroppedCommitsRepair,
  type DroppedTail,
  SqliteReadModel,
} from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { droppedTailOf } from "../src/infrastructure/datastore_v3/litestream/v3_copy.ts";
import { readModelStateDir } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import {
  findSpan,
  withCapturedSpans,
} from "../src/infrastructure/tracing/span_test_helpers.ts";
import {
  base64Of,
  commitOf,
  readCatalog,
  readStateTables,
  readTree,
  type V3Env,
  withV3Env,
} from "./datastore_v3_read_model_helpers.ts";

const IDS = [
  "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
  "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
  "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f",
] as const;
const NAMES = ["a", "b", "c"] as const;

const signal = () => AbortSignal.timeout(60_000);

function partitionOfModel(id: string): PartitionKey {
  return partitionOf({ kind: "model", type: MODEL_TYPE, id });
}

function keyOf(id: string, name: string, version: number, file = "raw") {
  return RecordKey.create(
    `data/${MODEL_TYPE.normalized}/${id}/${name}/${version}/${file}`,
  );
}

function latestKeyOf(id: string, name: string): RecordKey {
  return RecordKey.create(`data/${MODEL_TYPE.normalized}/${id}/${name}/latest`);
}

function intentOf(id: string, kind: string, name: string, version: number) {
  return createIntent({ kind, name, version, model: modelRef(MODEL_TYPE, id) });
}

function putOf(
  id: string,
  name: string,
  version: number,
  text: string,
  key = keyOf(id, name, version),
): Promise<Op> {
  return putOp({
    intent: intentOf(id, "data.save", name, version),
    key,
    inline: base64Of(new TextEncoder().encode(text)),
  });
}

interface Action {
  readonly p: number;
  /** steal: a put of the next partition's key, so its file changes owner */
  readonly kind: "save" | "delete" | "rewrite" | "steal";
  readonly name: number;
  readonly pick: number;
  readonly text: string;
}

const arbAction: fc.Arbitrary<Action> = fc.record({
  p: fc.nat(3),
  kind: fc.constantFrom("save", "save", "delete", "rewrite", "steal"),
  name: fc.nat(NAMES.length - 1),
  pick: fc.nat(9),
  text: fc.constantFrom("x", "y", "z"),
});

async function opsOf(
  store: SqliteCommitStore,
  ids: readonly string[],
  action: Action,
): Promise<{ id: string; ops: Op[] } | undefined> {
  const id = ids[action.p % ids.length];
  const name = NAMES[action.name];
  const names = (await store.partitionState("", partitionOfModel(id)))
    .snapshot().names;
  const held = names.find((entry) => entry.name === name);
  if (action.kind === "steal") {
    const other = ids[(action.p + 1) % ids.length];
    if (other === id) return undefined;
    const version = 1 + (action.pick % 2);
    return {
      id,
      ops: [
        await putOf(
          id,
          name,
          version,
          `${other}'s ${action.text}`,
          keyOf(other, name, version),
        ),
      ],
    };
  }
  if (action.kind === "save") {
    const version = (held?.highWater ?? 0) + 1;
    return {
      id,
      ops: [
        await putOf(id, name, version, `${name}@${version} ${action.text}`),
        dataVersionOp({
          key: keyOf(id, name, version, "metadata.yaml"),
          metadata: metadata(name, version),
        }),
        await putOf(id, name, version, String(version), latestKeyOf(id, name)),
      ],
    };
  }
  const live = held?.live ?? [];
  if (live.length === 0) return undefined;
  const version = live[action.pick % live.length];
  if (action.kind === "delete") {
    const remaining = live.filter((kept) => kept !== version);
    return {
      id,
      ops: [
        tombstoneOp({
          intent: intentOf(id, "data.delete", name, version),
          key: keyOf(id, name, version),
        }),
        remaining.length === 0
          ? tombstoneOp({
            intent: intentOf(id, "data.delete", name, version),
            key: latestKeyOf(id, name),
          })
          : await putOf(
            id,
            name,
            Math.max(...remaining),
            String(Math.max(...remaining)),
            latestKeyOf(id, name),
          ),
      ],
    };
  }
  return {
    id,
    ops: [await putOf(id, name, version, `${name}@${version} ${action.text}`)],
  };
}

async function landAction(
  store: SqliteCommitStore,
  ids: readonly string[],
  action: Action,
): Promise<void> {
  const planned = await opsOf(store, ids, action);
  if (planned === undefined) return;
  const partition = partitionOfModel(planned.id);
  const seq = (await store.head("", partition)).seq + 1;
  try {
    await store.append(
      commitOf({ seq, partition, namespace: "", ops: planned.ops }),
    );
  } catch (error) {
    if (!(error instanceof CommitRejectedError)) throw error;
  }
}

const save = (p: number, name: number, text = "x"): Action => ({
  p,
  kind: "save",
  name,
  pick: 0,
  text,
});

/**
 * the replica a takeover restores: every commit the store holds now, at the
 * same positions, in a file of its own
 */
async function restoredCopyOf(
  store: SqliteCommitStore,
  path: string,
  compactThrough?: number,
): Promise<number> {
  const changes = await store.changesSince(0, 100_000);
  const restored = SqliteCommitStore.open(path);
  try {
    for (const change of changes) await restored.append(change.commit);
    if (compactThrough !== undefined && compactThrough > 0) {
      await restored.compactHistory(compactThrough);
    }
    return restored.highWaterMark().cursor;
  } finally {
    await restored.close();
  }
}

function commitsDbOf(env: V3Env): string {
  return join(env.dir, "commits.db");
}

async function repairDropped(
  readModel: SqliteReadModel,
  repair: DroppedCommitsRepair,
): Promise<{ path: unknown; fallback: unknown }> {
  let found: { path: unknown; fallback: unknown } = {
    path: undefined,
    fallback: undefined,
  };
  await withCapturedSpans(async (spans) => {
    const returned = await readModel.repairDroppedCommits("", repair, {
      since: 0,
      admits: () => true,
      signal: signal(),
    });
    const span = findSpan(spans, "swamp.datastore.v3.readmodel.repair_dropped");
    const path = span.attributes[
      "swamp.datastore.v3.readmodel.repair_dropped.path"
    ];
    assertEquals(path, returned);
    found = {
      path,
      fallback: span.attributes[
        "swamp.datastore.v3.readmodel.repair_dropped.fallback"
      ],
    };
  });
  return found;
}

function appliedRepair(tail: DroppedTail): DroppedCommitsRepair {
  return {
    partitions: tail.partitions,
    applied: { restoredMax: tail.restoredMax, copyMax: tail.copyMax },
  };
}

function comparable(
  tables: Record<string, Record<string, unknown>[]>,
): Record<string, Record<string, unknown>[]> {
  return {
    ...tables,
    live_records: tables.live_records.map((row) => ({
      ...row,
      writer: row.writer ?? "",
    })),
  };
}

async function snapshotOf(env: V3Env): Promise<unknown> {
  return {
    tables: comparable(readStateTables(env.stateDir)),
    catalog: readCatalog(join(env.stateDir, CATALOG_V3_FILE)),
    tree: await readTree(env.cacheRoot("")),
  };
}

/** a read model built from nothing over the same store is what a rebuild gives */
async function assertMatchesFresh(env: V3Env): Promise<void> {
  const freshRepo = join(env.dir, `fresh-${crypto.randomUUID()}`);
  const fresh = SqliteReadModel.open({
    commitStore: env.store,
    chunkStore: env.chunkStore,
    cacheRoot: (ns) =>
      ns === "" ? swampPath(freshRepo) : swampPath(freshRepo, ns),
    stateDir: readModelStateDir(freshRepo),
    follower: true,
  });
  try {
    await fresh.catchUp(signal());
    assertEquals(
      comparable(readStateTables(env.stateDir)),
      comparable(readStateTables(readModelStateDir(freshRepo))),
    );
    assertEquals(
      readCatalog(join(env.stateDir, CATALOG_V3_FILE)),
      readCatalog(join(readModelStateDir(freshRepo), CATALOG_V3_FILE)),
    );
    assertEquals(
      await readTree(env.cacheRoot("")),
      await readTree(swampPath(freshRepo)),
    );
  } finally {
    await fresh.close();
  }
}

interface Case {
  readonly partitions: number;
  readonly kept: readonly Action[];
  /** dropped commits the read model applied before the takeover */
  readonly applied: readonly Action[];
  /** dropped commits that reached the copy after the read model's catch-up */
  readonly unapplied: readonly Action[];
  readonly after: readonly Action[];
  readonly compact: "none" | "copy" | "restored";
  readonly compactPick: number;
  /**
   * a reader without the lease replays first, removing what the read model
   * showed for the dropped commits, and a later write repairs what it owes
   */
  readonly reader?: boolean;
}

/** what replayEveryCommit does to a reader's read model after a restore */
async function replayAsReader(readModel: SqliteReadModel): Promise<void> {
  const shown = readModel.shownOutputs();
  readModel.markReplayPending();
  await readModel.catchUp(signal());
  await readModel.removeNoLongerShown(shown, signal());
}

function owedRepair(tail: DroppedTail): DroppedCommitsRepair {
  return {
    partitions: tail.partitions.map(({ minCursor: _, ...rest }) => rest),
  };
}

async function runCase(c: Case, paths: unknown[]): Promise<void> {
  await withV3Env(async (env) => {
    const ids = IDS.slice(0, c.partitions);
    for (const action of c.kept) await landAction(env.store, ids, action);
    const kept = await env.store.changesSince(0, 100_000);
    const pick = kept.length === 0
      ? 0
      : kept[c.compactPick % kept.length].cursor;
    const restoredPath = join(env.dir, "restored.db");
    const restoredMax = await restoredCopyOf(
      env.store,
      restoredPath,
      c.compact === "restored" ? pick : undefined,
    );
    for (const action of c.applied) await landAction(env.store, ids, action);
    const readModel = env.openReadModel({ follower: true });
    try {
      await readModel.catchUp(signal());
      for (const action of c.unapplied) {
        await landAction(env.store, ids, action);
      }
      if (c.compact === "copy" && pick > 0) {
        await env.store.compactHistory(pick);
      }
      const tail = droppedTailOf(commitsDbOf(env), restoredPath);
      // a restored copy compacted whole holds no commit to compare with
      if (c.compact === "restored" && pick > 0 && pick === restoredMax) {
        assertEquals(tail, undefined);
        return;
      }
      // a copy compacted to where the restore ends may hold no commit there to
      // anchor the tail: no repair is offered, and the take rebuilds whole
      if (
        tail === undefined && c.compact === "copy" && pick > 0 &&
        pick >= restoredMax
      ) return;
      assert(tail !== undefined, "a dropped tail is read before the install");
      assertEquals(tail.restoredMax, restoredMax);
      await env.store.installFileFrom(restoredPath);
      if (c.reader === true) {
        await replayAsReader(readModel);
        // the new leader's commits reuse the dropped positions before the write
        for (const action of c.after) await landAction(env.store, ids, action);
        const repaired = await repairDropped(readModel, owedRepair(tail));
        paths.push(repaired.path);
      } else {
        const repaired = await repairDropped(readModel, appliedRepair(tail));
        paths.push(repaired.path);
        // the takeover's own commits reuse the dropped positions
        for (const action of c.after) await landAction(env.store, ids, action);
      }
      await readModel.catchUp(signal());
      await assertMatchesFresh(env);
      const before = await snapshotOf(env);
      await readModel.recover("", {
        since: 0,
        admits: () => true,
        signal: signal(),
        entry: "rebuilt",
      });
      assertEquals(await snapshotOf(env), before);
    } finally {
      await readModel.close();
    }
  });
}

Deno.test("SqliteReadModel.repairDroppedCommits: repairing the partitions a restore's dropped tail wrote equals a full rebuild, across ownership moves, deletes, compaction and a reader's replay first (swamp-club#5196)", async () => {
  const paths: unknown[] = [];
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        partitions: fc.integer({ min: 2, max: 4 }),
        kept: fc.array(arbAction, { minLength: 1, maxLength: 14 }),
        applied: fc.array(arbAction, { minLength: 1, maxLength: 5 }),
        unapplied: fc.array(arbAction, { maxLength: 3 }),
        after: fc.array(arbAction, { maxLength: 4 }),
        compact: fc.constantFrom(
          "none" as const,
          "copy" as const,
          "restored" as const,
        ),
        compactPick: fc.nat(30),
        reader: fc.boolean(),
      }),
      (c) => runCase(c, paths),
    ),
    { numRuns: 60 },
  );
  assert(
    paths.includes("partitions"),
    `some cases repair only partitions: ${paths.join(", ")}`,
  );
});

Deno.test("SqliteReadModel.repairDroppedCommits: seeded cases equal a full rebuild: a dropped delete, a dropped version bump, a dropped save of another partition's key, and a dropped tail over a compacted copy (swamp-club#5196)", async () => {
  const paths: unknown[] = [];
  const cases: Case[] = [
    {
      partitions: 2,
      kept: [save(0, 0), save(0, 1), save(1, 0)],
      applied: [{ ...save(0, 0), kind: "delete" }],
      unapplied: [],
      after: [save(1, 1)],
      compact: "none",
      compactPick: 0,
    },
    {
      partitions: 3,
      kept: [save(0, 0), save(1, 0)],
      applied: [save(0, 0, "y"), save(2, 2)],
      unapplied: [save(1, 1)],
      after: [save(0, 0, "z"), save(2, 2)],
      compact: "none",
      compactPick: 0,
    },
    {
      partitions: 2,
      kept: [save(0, 0), save(1, 0)],
      applied: [{ ...save(0, 0), kind: "steal" }],
      unapplied: [],
      after: [],
      compact: "none",
      compactPick: 0,
    },
    {
      partitions: 2,
      kept: [save(0, 0), save(1, 0), save(0, 1)],
      applied: [save(1, 2)],
      unapplied: [],
      after: [save(1, 2, "y")],
      compact: "copy",
      compactPick: 1,
    },
  ];
  for (const c of cases) await runCase(c, paths);
  assertEquals(paths, ["partitions", "partitions", "full", "partitions"]);
});

Deno.test("SqliteReadModel.repairDroppedCommits: the cursor moves back to the restored copy's last position, so a commit that reuses a dropped one's position is applied (swamp-club#5196)", async () => {
  await withV3Env(async (env) => {
    const ids = IDS.slice(0, 2);
    await landAction(env.store, ids, save(0, 0));
    await landAction(env.store, ids, save(1, 0));
    const restoredPath = join(env.dir, "restored.db");
    assertEquals(await restoredCopyOf(env.store, restoredPath), 2);
    await landAction(env.store, ids, save(0, 1, "dropped"));
    const readModel = env.openReadModel({ follower: true });
    try {
      await readModel.catchUp(signal());
      assertEquals(readModel.cursor(), 3);
      const tail = droppedTailOf(commitsDbOf(env), restoredPath);
      assert(tail !== undefined);
      assertEquals(tail.partitions.map((dropped) => dropped.partition), [
        partitionOfModel(IDS[0]).toString(),
      ]);
      await env.store.installFileFrom(restoredPath);
      assertEquals(await repairDropped(readModel, appliedRepair(tail)), {
        path: "partitions",
        fallback: undefined,
      });
      assertEquals(readModel.cursor(), 2);
      await landAction(env.store, ids, save(1, 2, "after"));
      assertEquals(env.store.highWaterMark().cursor, 3);
      await readModel.catchUp(signal());
      assertEquals(readModel.cursor(), 3);
      const tree = await readTree(env.cacheRoot(""));
      assert(
        [...tree.keys()].some((path) => path.includes(`${IDS[1]}/c/1/raw`)),
        "the commit at the dropped position is applied",
      );
      assertEquals(
        [...tree.keys()].some((path) => path.includes(`${IDS[0]}/b/`)),
        false,
        "the dropped commit's files are gone",
      );
      await assertMatchesFresh(env);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("SqliteReadModel.repairDroppedCommits: a read model past the positions read, or a copy that took commits since the install, is rebuilt whole and still equals a fresh one (swamp-club#5196)", async () => {
  for (const variant of ["past_read", "landed_since"] as const) {
    await withV3Env(async (env) => {
      const ids = IDS.slice(0, 2);
      await landAction(env.store, ids, save(0, 0));
      const restoredPath = join(env.dir, "restored.db");
      await restoredCopyOf(env.store, restoredPath);
      await landAction(env.store, ids, save(0, 1));
      await landAction(env.store, ids, save(1, 1));
      const readModel = env.openReadModel({ follower: true });
      try {
        await readModel.catchUp(signal());
        const tail = droppedTailOf(commitsDbOf(env), restoredPath);
        assert(tail !== undefined);
        await env.store.installFileFrom(restoredPath);
        const repair = appliedRepair(
          variant === "past_read"
            ? { ...tail, copyMax: tail.restoredMax }
            : tail,
        );
        if (variant === "landed_since") {
          await landAction(env.store, ids, save(1, 2));
        }
        assertEquals(await repairDropped(readModel, repair), {
          path: "full",
          fallback: variant === "past_read" ? "scope_incomplete" : "head_moved",
        });
        await readModel.catchUp(signal());
        await assertMatchesFresh(env);
      } finally {
        await readModel.close();
      }
    });
  }
});

Deno.test("SqliteReadModel.repairDroppedCommits: a read model whose replay since the restore removed what it showed for the dropped commits repairs the owed partitions after catching up (swamp-club#5196)", async () => {
  await withV3Env(async (env) => {
    const ids = IDS.slice(0, 2);
    await landAction(env.store, ids, save(0, 0));
    const restoredPath = join(env.dir, "restored.db");
    await restoredCopyOf(env.store, restoredPath);
    await landAction(env.store, ids, save(0, 1, "dropped"));
    const readModel = env.openReadModel({ follower: true });
    try {
      await readModel.catchUp(signal());
      const tail = droppedTailOf(commitsDbOf(env), restoredPath);
      assert(tail !== undefined);
      await env.store.installFileFrom(restoredPath);
      // a reader without the lease replays every commit and owes the rest
      await replayAsReader(readModel);
      assertEquals(
        [...(await readTree(env.cacheRoot(""))).keys()].some((path) =>
          path.includes(`${IDS[0]}/b/`)
        ),
        false,
        "the replay removed the file the read model showed for the dropped commit",
      );
      await landAction(env.store, ids, save(1, 2));
      assertEquals(
        await repairDropped(readModel, owedRepair(tail)),
        { path: "partitions", fallback: undefined },
      );
      await assertMatchesFresh(env);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("droppedTailOf: undefined when the copy compacted past the restored copy's last position, or holds another commit at or below it (swamp-club#5196)", async () => {
  await withV3Env(async (env) => {
    const ids = IDS.slice(0, 2);
    await landAction(env.store, ids, save(0, 0));
    const restoredPath = join(env.dir, "restored.db");
    await restoredCopyOf(env.store, restoredPath);
    await landAction(env.store, ids, save(0, 1));
    await landAction(env.store, ids, save(1, 0));
    assert(droppedTailOf(commitsDbOf(env), restoredPath) !== undefined);
    await env.store.compactHistory(2);
    assertEquals(droppedTailOf(commitsDbOf(env), restoredPath), undefined);
  });
  await withV3Env(async (env) => {
    const ids = IDS.slice(0, 2);
    await landAction(env.store, ids, save(0, 0));
    await landAction(env.store, ids, save(1, 0, "copy's own"));
    await landAction(env.store, ids, save(0, 1));
    const restoredPath = join(env.dir, "restored.db");
    const restored = SqliteCommitStore.open(restoredPath);
    try {
      await restored.append((await env.store.changesSince(0, 1))[0].commit);
      // the new leader's commit at the position of the copy's own
      await landAction(restored, ids, save(1, 0, "leader's"));
    } finally {
      await restored.close();
    }
    assertEquals(droppedTailOf(commitsDbOf(env), restoredPath), undefined);
  });
});

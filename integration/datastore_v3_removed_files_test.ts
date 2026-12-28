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

import { assertEquals, assertGreater } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import type { Commit } from "../src/domain/datastore_v3/commit.ts";
import { CommitRejectedError } from "../src/domain/datastore_v3/partition.ts";
import type { ObservedBaseEntry } from "../src/domain/datastore_v3/observed_base.ts";
import { type Op, putOp, tombstoneOp } from "../src/domain/datastore_v3/op.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  base64,
  dataKey,
  deleteVersion,
  modelPartition,
  savePut,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import {
  findSpan,
  withCapturedSpans,
} from "../src/infrastructure/tracing/span_test_helpers.ts";
import { readModelStateDir } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import {
  commitOf,
  readTree,
  sha256Hex,
  type V3Env,
  withV3Env,
} from "./datastore_v3_read_model_helpers.ts";

const NAMES = ["old", "new", "other"] as const;
type Name = typeof NAMES[number];

const KEYS = [
  "config/models/aws/3f0e7d1c-2b4a-4c6d-8e9f-0a1b2c3d4e5f.yaml",
  "config/models/aws/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.yaml",
  "config/models/aws/5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e.yaml",
] as const;

const ABSENT_KEY =
  "config/models/aws/1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f.yaml";

const EVERY_REMOVAL = new Date(8_000_000_000_000);

const partitionFor = (name: Name) =>
  partitionOf({ kind: "config", definitionKind: "model", name });

/** serve's store beside a member's copy of it, each commit going to both */
class Pair {
  readonly #seqs = new Map<Name, number>();

  private constructor(
    readonly env: V3Env,
    readonly serve: SqliteCommitStore,
  ) {}

  /** without `forgets` the index is missing, so deleted files' rows all stay */
  static async with(
    fn: (pair: Pair) => Promise<void>,
    forgets = true,
  ): Promise<void> {
    await withV3Env(async (env) => {
      const serve = SqliteCommitStore.open(join(env.dir, "serve.db"));
      try {
        if (forgets) {
          await serve.ensureBaseFilesRemovedIndex();
          await env.store.ensureBaseFilesRemovedIndex();
        }
        await fn(new Pair(env, serve));
      } finally {
        await serve.close();
      }
    }, { follower: true });
  }

  /** false when the partition refuses it, as a removal of nothing */
  async edit(name: Name, key: number, text?: string): Promise<boolean> {
    const definition = { kind: "model" as const, name };
    const op: Op = text === undefined
      ? tombstoneOp({
        intent: { kind: "definition.delete", definition },
        key: RecordKey.create(KEYS[key]),
      })
      : await putOp({
        intent: { kind: "definition.edit", definition },
        key: RecordKey.create(KEYS[key]),
        inline: base64(`${name}:${text}`),
      });
    const seq = (this.#seqs.get(name) ?? 0) + 1;
    const commit: Commit = commitOf({
      seq,
      partition: partitionFor(name),
      namespace: "",
      ops: [op],
    });
    try {
      await this.serve.append(commit);
    } catch (error) {
      if (!(error instanceof CommitRejectedError)) throw error;
      return false;
    }
    await this.env.store.append(commit);
    this.#seqs.set(name, seq);
    return true;
  }

  /** a commit serve lets this member read nothing of: its copy never holds it */
  async hide(name: Name): Promise<void> {
    await this.serve.append(this.#idle(name));
  }

  /** a commit that changes no file */
  async touch(name: Name): Promise<void> {
    const commit = this.#idle(name);
    await this.serve.append(commit);
    await this.env.store.append(commit);
  }

  #idle(name: Name): Commit {
    const definition = { kind: "model" as const, name };
    const seq = (this.#seqs.get(name) ?? 0) + 1;
    this.#seqs.set(name, seq);
    return commitOf({
      seq,
      partition: partitionFor(name),
      namespace: "",
      ops: [tombstoneOp({
        intent: { kind: "definition.delete", definition },
        key: RecordKey.create(ABSENT_KEY),
      })],
    });
  }

  compact(): Promise<unknown> {
    return this.serve.compactHistory(this.serve.lastCursor(), {
      pruneRemovedBefore: EVERY_REMOVAL,
    });
  }

  /** as a follow does: never a partition whose key another partition owns */
  install(name: Name, staged = false): Promise<void> {
    return this.installPartition(partitionFor(name).toString(), staged);
  }

  async installPartition(partition: string, staged = false): Promise<void> {
    const entry = (await this.serve.readBaseIndex("")).find((found) =>
      found.partition === partition
    );
    if (entry === undefined || entry.contested) return;
    if (staged) return await this.#installStaged(partition);
    const local = (await this.env.store.basePositions("")).get(partition);
    const since = local?.source !== undefined &&
        local.source === local.compacted && local.source >= entry.horizon
      ? local.source
      : undefined;
    const read = await this.serve.readBaseOfPartition(
      "",
      partition,
      since,
      1_000,
    );
    if (typeof read === "string") throw new Error(`base read ${read}`);
    await this.env.store.installPartitionBase({
      namespace: "",
      partition,
      seq: read.seq,
      entries: read.entries as ObservedBaseEntry[],
      removed: read.removed,
      mode: since === undefined ? "whole" : "difference",
      horizon: read.horizon,
      readModelCursor: Number.MAX_SAFE_INTEGER,
    });
  }

  async #installStaged(partition: string): Promise<void> {
    let after: string | undefined;
    do {
      const page = await this.serve.readBaseOfPartitionPage(
        "",
        partition,
        after,
        2,
      );
      await this.env.store.stagePartitionPage({
        namespace: "",
        partition,
        seq: page.seq,
        entries: page.entries as ObservedBaseEntry[],
        next: page.next,
      });
      after = page.next;
    } while (after !== undefined);
    await this.env.store.installStagedPartition(Number.MAX_SAFE_INTEGER);
  }

  async freshFiles(
    name: string,
    first?: Name,
  ): Promise<Record<string, string>> {
    const repoDir = join(this.env.dir, name);
    const readModel = this.env.openReadModel({
      follower: true,
      cacheRoot: () => swampPath(repoDir),
      stateDir: readModelStateDir(repoDir),
    });
    try {
      const signal = AbortSignal.timeout(30_000);
      if (first !== undefined) {
        await readModel.catchUpPartition("", partitionFor(first), signal);
      }
      await readModel.catchUp(signal);
    } finally {
      await readModel.close();
    }
    return Object.fromEntries(await readTree(swampPath(repoDir)));
  }

  removedFiles(): string[] {
    const db = new DatabaseSync(join(this.env.dir, "serve.db"), {
      readOnly: true,
    });
    try {
      return (db.prepare("SELECT record_key FROM base_files WHERE present = 0")
        .all() as { record_key: string }[]).map((row) => row.record_key);
    } finally {
      db.close();
    }
  }
}

Deno.test("compaction: a definition deleted under its new name does not come back on a copy still holding the old name's put (swamp-club#6427)", async () => {
  await Pair.with(async (pair) => {
    await pair.edit("old", 0, "a");
    await pair.edit("new", 0, "a");
    await pair.edit("new", 0);
    await pair.compact();
    assertEquals(pair.removedFiles(), [KEYS[0]]);
    await pair.install("new");
    await pair.install("old");
    assertEquals(await pair.freshFiles("fresh"), {});
  });
});

Deno.test("compaction: a copy that follows by difference keeps a deleted definition's row while the old name's put waits in a commit (swamp-club#6427)", async () => {
  await Pair.with(async (pair) => {
    await pair.edit("old", 0, "a");
    await pair.edit("new", 0, "a");
    await pair.edit("new", 0);
    await pair.compact();
    await pair.install("new");
    await pair.edit("new", 1, "b");
    await pair.compact();
    // serve's horizon has reached what the copy installed, so this is a difference
    await pair.install("new");
    assertEquals(
      Object.keys(await pair.freshFiles("fresh")),
      [KEYS[1]],
    );
  });
});

const shaOf = (text: string) => sha256Hex(new TextEncoder().encode(text));

for (const staged of [false, true]) {
  Deno.test(`compaction: a definition's newer put under another name survives ${staged ? "a staged" : "an"} install of the old name's partition (swamp-club#6482)`, async () => {
    await Pair.with(async (pair) => {
      await pair.edit("old", 0, "a");
      await pair.compact();
      await pair.edit("new", 0, "b");
      // the old name's next commit is past the new name's put
      await pair.edit("old", 1, "c");
      await pair.install("old", staged);
      assertEquals(await pair.freshFiles("fresh"), {
        [KEYS[0]]: await shaOf("new:b"),
        [KEYS[1]]: await shaOf("old:c"),
      });
    });
  });
}

for (const staged of [false, true]) {
  Deno.test(
    `compaction: ${
      staged ? "a staged" : "an"
    } install whose last folded commit the member may not read lands, and keeps the newer put under another name (swamp-club#6482)`,
    async () => {
      await Pair.with(async (pair) => {
        await pair.edit("old", 0, "a");
        await pair.hide("old");
        await pair.compact();
        await pair.edit("new", 0, "b");
        await pair.edit("old", 1, "c");
        await pair.install("old", staged);
        const old = partitionFor("old").toString();
        const positions = await pair.env.store.basePositions("");
        assertEquals(positions.get(old)?.compacted, 2);
        assertEquals(await pair.freshFiles("fresh"), {
          [KEYS[0]]: await shaOf("new:b"),
          [KEYS[1]]: await shaOf("old:c"),
        });
      });
    },
  );
}

Deno.test("compaction: an older put waiting in a commit stays hidden when the last commit that replaced it is one the member may not read (swamp-club#6482)", async () => {
  await Pair.with(async (pair) => {
    await pair.edit("old", 0, "a");
    await pair.edit("new", 0, "b");
    await pair.hide("new");
    await pair.compact();
    await pair.edit("new", 1, "c");
    await pair.install("new");
    const positions = await pair.env.store.basePositions("");
    assertEquals(
      positions.get(partitionFor("new").toString())?.compacted,
      2,
    );
    assertEquals(await pair.freshFiles("fresh"), {
      [KEYS[0]]: await shaOf("new:b"),
      [KEYS[1]]: await shaOf("new:c"),
    });
  });
});

for (const staged of [false, true]) {
  Deno.test(
    `compaction: ${
      staged ? "a staged" : "an"
    } install that folds only commits the member may not read never lets an older put back (swamp-club#6482)`,
    async () => {
      await Pair.with(async (pair) => {
        await pair.edit("new", 0, "a");
        await pair.edit("old", 0, "b");
        await pair.compact();
        await pair.install("old");
        await pair.hide("old");
        await pair.compact();
        await pair.edit("old", 1, "c");
        await pair.install("old", staged);
        const old = partitionFor("old").toString();
        const positions = await pair.env.store.basePositions("");
        assertEquals(positions.get(old)?.compacted, 2);
        assertEquals(await pair.freshFiles("fresh"), {
          [KEYS[0]]: await shaOf("old:b"),
          [KEYS[1]]: await shaOf("old:c"),
        });
      });
    },
  );
}

Deno.test("compaction: an install that folds only commits the member may not read lands (swamp-club#6482)", async () => {
  await Pair.with(async (pair) => {
    await pair.hide("old");
    await pair.compact();
    await pair.edit("old", 0, "a");
    await pair.install("old");
    const old = partitionFor("old").toString();
    const positions = await pair.env.store.basePositions("");
    assertEquals(positions.get(old)?.compacted, 1);
    assertEquals(await pair.freshFiles("fresh"), {
      [KEYS[0]]: await shaOf("old:a"),
    });
  });
});

for (const first of [undefined, "old", "other"] as const) {
  Deno.test(`compaction: a fresh checkout that reads ${first ?? "the feed"} first loads a partition folded while the point is 0 (swamp-club#6483)`, async () => {
    await Pair.with(async (pair) => {
      await pair.edit("other", 1, "a");
      await pair.edit("old", 0, "a");
      await pair.compact();
      await pair.edit("old", 2, "b");
      await pair.install("old");
      assertEquals(await pair.env.store.compactionPoint(), 0);
      assertEquals(await pair.freshFiles("fresh", first), {
        [KEYS[0]]: await shaOf("old:a"),
        [KEYS[1]]: await shaOf("other:a"),
        [KEYS[2]]: await shaOf("old:b"),
      });
    });
  });
}

Deno.test("compaction: an install folds nothing a read model has yet to read, so a base load that resumes at point 0 finds the base it left (swamp-club#6483)", async () => {
  await Pair.with(async (pair) => {
    await pair.edit("other", 1, "a");
    await pair.edit("old", 0, "a");
    await pair.compact();
    const partition = partitionFor("old").toString();
    const read = await pair.serve.readBaseOfPartition(
      "",
      partition,
      undefined,
      1_000,
    );
    if (typeof read === "string") throw new Error(`base read ${read}`);
    assertEquals(
      await pair.env.store.installPartitionBase({
        namespace: "",
        partition,
        seq: read.seq,
        entries: read.entries as ObservedBaseEntry[],
        removed: read.removed,
        mode: "whole",
        readModelCursor: 0,
      }),
      { kind: "skipped", reason: "read-model-behind" },
    );
  });
});

Deno.test("compaction: an older put waiting in a commit stays hidden when the partition that replaced it is installed again (swamp-club#6482)", async () => {
  await Pair.with(async (pair) => {
    await pair.edit("old", 0, "a");
    await pair.edit("new", 0, "b");
    await pair.compact();
    await pair.install("new");
    await pair.edit("new", 1, "c");
    await pair.compact();
    await pair.install("new", true);
    assertEquals(await pair.freshFiles("fresh"), {
      [KEYS[0]]: await shaOf("new:b"),
      [KEYS[1]]: await shaOf("new:c"),
    });
  });
});

Deno.test("compaction: repairing a partition folded while the point is 0 puts back what its base holds (swamp-club#6483)", async () => {
  await Pair.with(async (pair) => {
    const partition = modelPartition();
    const append = async (seq: number, op: Op) => {
      const commit = commitOf({ seq, partition, namespace: "", ops: [op] });
      await pair.serve.append(commit);
      await pair.env.store.append(commit);
    };
    await pair.edit("other", 1, "a");
    await append(1, await savePut("a", 1));
    await pair.compact();
    await append(2, deleteVersion("a", 1));
    const readModel = pair.env.openReadModel({ follower: true });
    try {
      const signal = AbortSignal.timeout(30_000);
      await readModel.catchUp(signal);
      await pair.installPartition(partition.toString());
      assertEquals(await pair.env.store.compactionPoint(), 0);
      const dropped = (await pair.env.store.changesSince(0, 10)).at(-1);
      await pair.env.store.dropObservedFrom("", partition, 2);
      await withCapturedSpans(async (spans) => {
        await readModel.repairPartition("", partition, 1, {
          keys: [dataKey("a", 1).toString()],
          names: [],
          minCursor: dropped?.cursor ?? 0,
        }, { since: 0, admits: () => true, signal });
        assertEquals(
          findSpan(spans, "swamp.datastore.v3.readmodel.repair_partition")
            .attributes[
              "swamp.datastore.v3.readmodel.repair_partition.fallback"
            ],
          "base_held",
        );
      });
      assertEquals(
        [...(await readTree(pair.env.cacheRoot(""))).keys()].sort(),
        [KEYS[1], dataKey("a", 1).toString()].sort(),
      );
    } finally {
      await readModel.close();
    }
  });
});

// most steps meet on one key and two names, where one name's put hides another's
const arbName = fc.oneof(
  { weight: 5, arbitrary: fc.constantFrom("old" as const, "new" as const) },
  { weight: 1, arbitrary: fc.constant("other" as const) },
);

const arbStep = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("edit" as const),
      name: arbName,
      key: fc.oneof(
        { weight: 3, arbitrary: fc.constant(0) },
        { weight: 1, arbitrary: fc.constant(1) },
      ),
      text: fc.oneof(
        { weight: 3, arbitrary: fc.constantFrom("a", "b") },
        { weight: 1, arbitrary: fc.constant(undefined) },
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("hide" as const), name: arbName }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("compact" as const) }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("follow" as const),
      name: arbName,
      // after commits it may not read, only a later one brings the copy there
      touched: fc.boolean(),
      staged: fc.boolean(),
    }),
  },
);

Deno.test("compaction: whichever partitions a copy has installed, and whether or not it forgets deleted files' rows, a fresh checkout of it holds the files the feed says (swamp-club#6427, swamp-club#6482, swamp-club#6483)", async () => {
  let forgotten = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbStep, { minLength: 4, maxLength: 14 }),
      fc.constantFrom(undefined, ...NAMES),
      async (steps, first) => {
        const removed: number[] = [];
        for (const forgets of [false, true]) {
          // the newest put of a key wins, unless its own partition removed it since
          const shown = new Map<string, { name: Name; text: string }>();
          await Pair.with(async (pair) => {
            for (const step of steps) {
              if (step.kind === "compact") await pair.compact();
              else if (step.kind === "hide") await pair.hide(step.name);
              else if (step.kind === "follow") {
                await pair.compact();
                if (step.touched) await pair.touch(step.name);
                await pair.install(step.name, step.staged);
              } else if (await pair.edit(step.name, step.key, step.text)) {
                const key = KEYS[step.key];
                if (step.text !== undefined) {
                  shown.set(key, { name: step.name, text: step.text });
                } else if (shown.get(key)?.name === step.name) {
                  shown.delete(key);
                }
              }
            }
            removed.push(pair.removedFiles().length);
            const expected: Record<string, string> = {};
            for (const [key, { name, text }] of shown) {
              expected[key] = await shaOf(`${name}:${text}`);
            }
            assertEquals(await pair.freshFiles("fresh", first), expected);
          }, forgets);
        }
        if (removed[1] < removed[0]) forgotten++;
      },
    ),
    {
      numRuns: 100,
      // random histories seldom delete a file its own partition holds
      examples: [[[
        { kind: "edit", name: "old", key: 0, text: "a" },
        { kind: "edit", name: "old", key: 0, text: undefined },
        { kind: "compact" },
      ], undefined]],
    },
  );
  assertGreater(forgotten, 0);
});

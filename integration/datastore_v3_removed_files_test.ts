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
import { base64 } from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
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
type Name = typeof NAMES[number] | "first";

const KEYS = [
  "config/models/aws/3f0e7d1c-2b4a-4c6d-8e9f-0a1b2c3d4e5f.yaml",
  "config/models/aws/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.yaml",
  "config/models/aws/1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f.yaml",
] as const;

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
        const pair = new Pair(env, serve);
        // folded first, so the copy's point is past 0 and a fresh checkout loads its base
        await pair.edit("first", 2, "kept");
        await pair.compact();
        await pair.install("first");
        await fn(pair);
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

  compact(): Promise<unknown> {
    return this.serve.compactHistory(this.serve.lastCursor(), {
      pruneRemovedBefore: EVERY_REMOVAL,
    });
  }

  /** as a follow does: never a partition whose key another partition owns */
  async install(name: Name): Promise<void> {
    const partition = partitionFor(name).toString();
    const entry = (await this.serve.readBaseIndex("")).find((found) =>
      found.partition === partition
    );
    if (entry === undefined || entry.contested) return;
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

  async freshFiles(name: string): Promise<Record<string, string>> {
    const repoDir = join(this.env.dir, name);
    const readModel = this.env.openReadModel({
      cacheRoot: () => swampPath(repoDir),
      stateDir: readModelStateDir(repoDir),
    });
    try {
      await readModel.catchUp(AbortSignal.timeout(30_000));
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
    assertEquals(Object.keys(await pair.freshFiles("fresh")), [KEYS[2]]);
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
      Object.keys(await pair.freshFiles("fresh")).sort(),
      [KEYS[1], KEYS[2]].sort(),
    );
  });
});

const arbStep = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("edit" as const),
      name: fc.constantFrom(...NAMES),
      key: fc.integer({ min: 0, max: 1 }),
      text: fc.option(fc.constantFrom("a", "b"), { nil: undefined }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("compact" as const) }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("install" as const),
      name: fc.constantFrom(...NAMES),
    }),
  },
);

Deno.test("compaction: whichever partitions a copy has installed, forgetting deleted files' rows never makes a fresh checkout's file wrong (swamp-club#6427)", async () => {
  let forgotten = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbStep, { minLength: 6, maxLength: 24 }),
      async (steps) => {
        const run = async (forgets: boolean) => {
          let files: Record<string, string> = {};
          let removed = 0;
          // the newest put of a key wins, unless its own partition removed it since
          const shown = new Map([[KEYS[2] as string, ["first", "kept"]]]);
          await Pair.with(async (pair) => {
            for (const step of steps) {
              if (step.kind === "compact") await pair.compact();
              else if (step.kind === "install") await pair.install(step.name);
              else if (await pair.edit(step.name, step.key, step.text)) {
                const key = KEYS[step.key];
                if (step.text !== undefined) {
                  shown.set(key, [step.name, step.text]);
                } else if (shown.get(key)?.[0] === step.name) shown.delete(key);
              }
            }
            removed = pair.removedFiles().length;
            files = await pair.freshFiles("fresh");
          }, forgets);
          const wrong: string[] = [];
          for (const key of KEYS) {
            const put = shown.get(key);
            const expected = put === undefined
              ? undefined
              : await sha256Hex(new TextEncoder().encode(put.join(":")));
            if (files[key] !== expected) wrong.push(key);
          }
          return { wrong, removed };
        };
        const kept = await run(false);
        const pruned = await run(true);
        // an install's raised mark can hide another partition's put
        assertEquals(
          pruned.wrong.filter((key) => !kept.wrong.includes(key)),
          [],
        );
        if (pruned.removed < kept.removed) forgotten++;
      },
    ),
    {
      numRuns: 100,
      // random histories seldom delete a file its own partition holds
      examples: [[[
        { kind: "edit", name: "old", key: 0, text: "a" },
        { kind: "edit", name: "old", key: 0, text: undefined },
        { kind: "compact" },
      ]]],
    },
  );
  assertGreater(forgotten, 0);
});

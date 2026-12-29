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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { type Op, putOp, tombstoneOp } from "../src/domain/datastore_v3/op.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import { DurableWriteBatch } from "../src/infrastructure/datastore_v3/atomic_stream_write.ts";
import type { SqliteReadModel } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import {
  base64Of,
  catalogV3Path,
  commitOf,
  type V3Env,
  withV3Env,
} from "./datastore_v3_read_model_helpers.ts";

const EDITED = "config/models/p/edited.yaml";
const REVIVED = "config/models/p/revived.yaml";
const DELETED = "config/workflows/deleted.yaml";
const KEYS = [EDITED, REVIVED, DELETED];

const PARTITION = partitionOf({
  kind: "config",
  definitionKind: "model",
  name: "p",
});
const DEFINITION = { kind: "model" as const, name: "p" };

const put = (key: string, text: string): Promise<Op> =>
  putOp({
    intent: { kind: "definition.edit", definition: DEFINITION },
    key: RecordKey.create(key),
    inline: base64Of(new TextEncoder().encode(text)),
  });

const remove = (key: string): Op =>
  tombstoneOp({
    intent: { kind: "definition.delete", definition: DEFINITION },
    key: RecordKey.create(key),
  });

const COMMITS = 8;

async function appendHistory(env: V3Env): Promise<void> {
  const commits: Op[][] = [
    [await put(EDITED, "v1"), await put(REVIVED, "v1")],
    [await put(EDITED, "v2"), await put(DELETED, "v1")],
    [await put(EDITED, "v3"), remove(REVIVED)],
    [await put(EDITED, "v4"), await put(DELETED, "v2")],
    [await put(EDITED, "v5")],
    [await put(EDITED, "v6"), remove(DELETED)],
    [await put(EDITED, "v7"), await put(REVIVED, "v2")],
    [await put(EDITED, "v8")],
  ];
  assertEquals(commits.length, COMMITS);
  for (const [i, ops] of commits.entries()) {
    await env.store.append(
      commitOf({ seq: i + 1, partition: PARTITION, namespace: "", ops }),
    );
  }
}

const LATEST = [`${EDITED}=v8`, `${REVIVED}=v2`, `${DELETED}=absent`];

async function shown(env: V3Env): Promise<string[]> {
  return await Promise.all(KEYS.map(async (key) => {
    try {
      const path = join(env.cacheRoot(""), ...key.split("/"));
      return `${key}=${await Deno.readTextFile(path)}`;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      return `${key}=absent`;
    }
  }));
}

/** reads the files at every barrier, where a page's or a load's files stand */
class WatchedBatch extends DurableWriteBatch {
  constructor(
    readonly env: V3Env,
    readonly seen: string[][],
    readonly crash: { at?: number } = {},
  ) {
    super({ sync: false });
  }
  override async barrier(): Promise<void> {
    this.seen.push(await shown(this.env));
    if (this.crash.at === this.seen.length) {
      throw new Error("injected crash before the barrier");
    }
    await super.barrier();
  }
}

const signal = () => AbortSignal.timeout(30_000);

async function watched(
  env: V3Env,
  replay: (readModel: SqliteReadModel) => Promise<unknown>,
): Promise<string[][]> {
  const seen: string[][] = [];
  const readModel = env.openReadModel({
    pageSize: 1,
    writeBatch: () => new WatchedBatch(env, seen),
  });
  try {
    await replay(readModel);
  } finally {
    await readModel.close();
  }
  return seen;
}

function invalidate(env: V3Env): void {
  const catalog = new CatalogStore(catalogV3Path(env));
  try {
    catalog.invalidate();
  } finally {
    catalog.close();
  }
}

async function withCaughtUpCheckout(
  fn: (env: V3Env) => Promise<void>,
): Promise<void> {
  await withV3Env(async (env) => {
    await appendHistory(env);
    const first = env.openReadModel();
    try {
      await first.catchUp(signal());
    } finally {
      await first.close();
    }
    assertEquals(await shown(env), LATEST);
    await fn(env);
    assertEquals(await shown(env), LATEST);
  });
}

function assertNeverMoved(seen: readonly string[][], atLeast: number): void {
  assert(seen.length >= atLeast, `only ${seen.length} barriers were watched`);
  assertEquals(seen, seen.map(() => LATEST));
}

const recover = (entry: "interrupted_writer" | "rebuilt") =>
(
  readModel: SqliteReadModel,
) =>
  readModel.recover("", {
    since: 0,
    admits: () => true,
    signal: signal(),
    entry,
  });

const catchUp = (readModel: SqliteReadModel) => readModel.catchUp(signal());

Deno.test("read model: a replay over an existing checkout keeps every config file at its latest version throughout (swamp-club#6307)", async () => {
  await withCaughtUpCheckout(async (env) => {
    invalidate(env);
    assertNeverMoved(await watched(env, catchUp), COMMITS);
  });
});

Deno.test("read model: a replay marked pending by a restore keeps every config file at its latest version throughout (swamp-club#6307)", async () => {
  await withCaughtUpCheckout(async (env) => {
    const seen = await watched(env, async (readModel) => {
      readModel.markReplayPending();
      await catchUp(readModel);
    });
    assertNeverMoved(seen, COMMITS);
  });
});

for (const entry of ["interrupted_writer", "rebuilt"] as const) {
  Deno.test(`read model: a full recovery (${entry}) keeps every config file at its latest version throughout (swamp-club#6307)`, async () => {
    await withCaughtUpCheckout(async (env) => {
      assertNeverMoved(await watched(env, recover(entry)), COMMITS);
    });
  });
}

for (const reboot of [false, true]) {
  Deno.test(
    `read model: a replay stopped part way and resumed${
      reboot ? " after a reboot" : ""
    } keeps every config file at its latest version throughout (swamp-club#6307)`,
    async () => {
      await withCaughtUpCheckout(async (env) => {
        invalidate(env);
        const before: string[][] = [];
        const stopped = env.openReadModel({
          pageSize: 1,
          bootIdentity: () => Promise.resolve("boot-id:1"),
          writeBatch: () => new WatchedBatch(env, before, { at: 3 }),
        });
        try {
          await assertRejects(
            () => catchUp(stopped),
            Error,
            "injected crash",
          );
        } finally {
          await stopped.close();
        }
        assertNeverMoved(before, 3);

        const after: string[][] = [];
        const resumed = env.openReadModel({
          pageSize: 1,
          bootIdentity: () =>
            Promise.resolve(reboot ? "boot-id:2" : "boot-id:1"),
          writeBatch: () => new WatchedBatch(env, after),
        });
        try {
          // opens a section, which runs the reboot check, and applies nothing
          await resumed.syncUnsyncedFiles();
          assertEquals(await shown(env), LATEST);
          await catchUp(resumed);
        } finally {
          await resumed.close();
        }
        assertNeverMoved(after, 4);
      });
    },
  );
}

for (const compactAt of [1, 3, 6]) {
  for (const how of ["catch-up", "recovery"] as const) {
    Deno.test(`read model: a replay (${how}) from a base compacted at ${compactAt} keeps every config file at its latest version throughout (swamp-club#6307)`, async () => {
      await withCaughtUpCheckout(async (env) => {
        await env.store.compactHistory(compactAt);
        if (how === "catch-up") invalidate(env);
        const seen = await watched(
          env,
          how === "catch-up" ? catchUp : recover("rebuilt"),
        );
        assertNeverMoved(seen, COMMITS - compactAt);
      });
    });
  }
}

for (
  const [what, history, compactAt, crashAt] of [
    ["the base lacks", ["put", "remove", "put"], 2, 2],
    ["the tail removes and writes again", ["put", "remove", "put"], 1, 3],
  ] as const
) {
  Deno.test(`read model: a config file ${what} is removed when a newer base, met part way through the replay, no longer holds it (swamp-club#6307)`, async () => {
    await withV3Env(async (env) => {
      let seq = 0;
      const append = async (step: "put" | "remove") => {
        seq++;
        await env.store.append(commitOf({
          seq,
          partition: PARTITION,
          namespace: "",
          ops: [step === "put" ? await put(EDITED, `v${seq}`) : remove(EDITED)],
        }));
      };
      for (const step of history) await append(step);
      const first = env.openReadModel();
      try {
        await catchUp(first);
      } finally {
        await first.close();
      }
      await env.store.compactHistory(compactAt);
      invalidate(env);
      const seen: string[][] = [];
      const stopped = env.openReadModel({
        pageSize: 1,
        writeBatch: () => new WatchedBatch(env, seen, { at: crashAt }),
      });
      try {
        await assertRejects(() => catchUp(stopped), Error, "injected crash");
      } finally {
        await stopped.close();
      }
      assertEquals((await shown(env))[0], `${EDITED}=v3`);

      await append("remove");
      await env.store.compactHistory(seq);
      await watched(env, catchUp);
      assertEquals((await shown(env))[0], `${EDITED}=absent`);
    });
  });
}

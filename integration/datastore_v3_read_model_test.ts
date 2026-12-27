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
  assertInstanceOf,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { waitFor } from "@swamp-club/swamp-testing";
import { type BlobPart, BlobRef } from "../src/domain/datastore_v3/blob_ref.ts";
import type { CatalogAction } from "../src/domain/datastore_v3/catalog_projection.ts";
import { ChunkStore } from "../src/domain/datastore_v3/chunk_store.ts";
import {
  leaseOp,
  type Op,
  putOp,
  tombstoneOp,
} from "../src/domain/datastore_v3/op.ts";
import { createIntent, modelRef } from "../src/domain/datastore_v3/intent.ts";
import {
  type PartitionKey,
  partitionOf,
} from "../src/domain/datastore_v3/partition_key.ts";
import {
  ReadModelApplyError,
  ReadModelIncompleteError,
} from "../src/domain/datastore_v3/read_model.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  base64,
  dataKey,
  deleteVersion,
  MODEL_ID,
  MODEL_TYPE,
  modelCommit,
  modelIntent,
  modelPartition,
  savePut,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { SOLO_NAMESPACE } from "../src/domain/data/namespace.ts";
import { PathTraversalError } from "../src/infrastructure/persistence/safe_path.ts";
import { CatalogStore } from "../src/infrastructure/persistence/catalog_store.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import {
  READ_MODEL_LOCK_FILE,
  READ_MODEL_STATE_FILE,
  type SqliteReadModel,
} from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { DurableWriteBatch } from "../src/infrastructure/datastore_v3/atomic_stream_write.ts";
import { assertV3CheckoutJoinable } from "../src/infrastructure/datastore_v3/v3_checkout_join.ts";
import { withCapturedSpans } from "../src/infrastructure/tracing/span_test_helpers.ts";
import { captureLogs } from "./remote_secrets_baseline_harness.ts";
import {
  type ReadModelCatalog,
  V3Catalog,
} from "../src/infrastructure/datastore_v3/v3_catalog.ts";
import {
  catalogV3Path,
  commitOf,
  observeReadModel,
  readCatalog,
  SmallChunkStorage,
  TEST_CHUNK_BYTES,
  type V3Env,
  withV3Env,
} from "./datastore_v3_read_model_helpers.ts";

const PARTITION = modelPartition();
const PARTITIONS = [{ namespace: "", partition: PARTITION }];
const signal = () => AbortSignal.timeout(30_000);

function latestPut(name: string, version: number) {
  return putOp({
    intent: modelIntent({ kind: "data.save", name, version }),
    key: RecordKey.create(
      `data/${MODEL_TYPE.normalized}/${MODEL_ID}/${name}/latest`,
    ),
    inline: base64(String(version)),
  });
}

const LARGE = new Uint8Array(5 * TEST_CHUNK_BYTES + 7).map((_, i) => i % 251);

async function appendScenario(env: V3Env): Promise<number> {
  const blob = await env.chunkStore.write(SOLO_NAMESPACE, LARGE, signal());
  const commits: Op[][] = [
    [await savePut("a", 1), versionOp("a", 1), await latestPut("a", 1)],
    [
      await putOp({
        intent: modelIntent({ kind: "data.save", name: "a", version: 2 }),
        key: dataKey("a", 2),
        blob,
      }),
      versionOp("a", 2),
      await latestPut("a", 2),
    ],
    [await savePut("b", 1), versionOp("b", 1), await latestPut("b", 1)],
    [deleteVersion("a", 1), await latestPut("a", 2)],
    [leaseOp({ holder: "cli", fence: 1 })],
  ];
  let seq = 0;
  for (const ops of commits) {
    await env.store.append(
      commitOf({ seq: ++seq, partition: PARTITION, namespace: "", ops }),
    );
  }
  return commits.length;
}

async function cleanResult(): Promise<unknown> {
  let result: unknown;
  await withV3Env(async (env) => {
    await appendScenario(env);
    const readModel = env.openReadModel();
    try {
      await readModel.catchUp(signal());
      result = await observeReadModel(env, readModel, PARTITIONS);
    } finally {
      await readModel.close();
    }
  });
  return result;
}

async function observe(env: V3Env): Promise<unknown> {
  const readModel = env.openReadModel();
  try {
    return await observeReadModel(env, readModel, PARTITIONS);
  } finally {
    await readModel.close();
  }
}

class FailingCatalog implements ReadModelCatalog {
  #armed = true;
  constructor(
    readonly inner: V3Catalog,
    readonly when: "before" | "after",
  ) {}
  generation(): number {
    return this.inner.generation();
  }
  isPopulated(): boolean {
    return this.inner.isPopulated();
  }
  markPopulated(generation: number): void {
    this.inner.markPopulated(generation);
  }
  clear(admits: (key: string) => boolean): number {
    return this.inner.clear(admits);
  }
  apply(
    namespace: string,
    partition: PartitionKey,
    actions: readonly CatalogAction[],
  ): void {
    if (this.#armed && this.when === "before") {
      this.#armed = false;
      throw new Error("injected crash after the files");
    }
    this.inner.apply(namespace, partition, actions);
    if (this.#armed && actions.length > 0) {
      this.#armed = false;
      throw new Error("injected crash after the catalog");
    }
  }
  beginBatch(): void {
    this.inner.beginBatch();
  }
  commitBatch(): void {
    this.inner.commitBatch();
  }
  rollbackBatch(): void {
    this.inner.rollbackBatch();
  }
  close(): void {
    this.inner.close();
  }
}

Deno.test("read model: applies a history of saves, a delete and a lease", async () => {
  await withV3Env(async (env) => {
    const total = await appendScenario(env);
    const readModel = env.openReadModel();
    try {
      const result = await readModel.catchUp(signal());
      assertEquals(result.applied, total);
      assertEquals(result.cursor, total);
      const root = swampPath(env.repoDir);
      assertEquals(
        await Deno.readFile(
          join(root, ...dataKey("a", 2).toString().split("/")),
        ),
        LARGE,
      );
      await assertRejects(
        () =>
          Deno.stat(
            join(root, "data", MODEL_TYPE.normalized, MODEL_ID, "a", "1"),
          ),
        Deno.errors.NotFound,
      );
      const { rows } = readCatalog(catalogV3Path(env));
      assertEquals(
        rows.map((r) => [r.data_name, r.version, r.is_latest]),
        [["a", 2, 1], ["b", 1, 1]],
      );
      const chunks = await readModel.chunksInUse("");
      assertEquals(chunks.size, Math.ceil(LARGE.length / TEST_CHUNK_BYTES));
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("read model: applying every commit twice gives the same result", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const first = env.openReadModel();
    await first.catchUp(signal());
    await first.close();
    // Without its state the read model starts over at cursor 0, over the
    // files and catalog it already wrote.
    await Deno.remove(join(env.stateDir, READ_MODEL_STATE_FILE));
    const again = env.openReadModel();
    try {
      assertEquals((await again.catchUp(signal())).applied, 5);
    } finally {
      await again.close();
    }
    assertEquals(await observe(env), clean);
  });
});

for (const when of ["before", "after"] as const) {
  const point = when === "before" ? "the files" : "the catalog";
  Deno.test(`read model: a crash after ${point} is repaired by catching up again`, async () => {
    const clean = await cleanResult();
    await withV3Env(async (env) => {
      await appendScenario(env);
      const crashing = env.openReadModel({
        catalog: new FailingCatalog(V3Catalog.open(catalogV3Path(env)), when),
      });
      try {
        const error = await assertRejects(
          () => crashing.catchUp(signal()),
          ReadModelApplyError,
        );
        assertEquals(error.seq, 1);
        assertEquals((await crashing.catchUp(signal())).cursor, 5);
      } finally {
        await crashing.close();
      }
      assertEquals(await observe(env), clean);
    });
  });
}

class FailAtSeqCatalog implements ReadModelCatalog {
  #applied = 0;
  constructor(readonly inner: V3Catalog, readonly seq: number) {}
  generation(): number {
    return this.inner.generation();
  }
  isPopulated(): boolean {
    return this.inner.isPopulated();
  }
  markPopulated(generation: number): void {
    this.inner.markPopulated(generation);
  }
  clear(admits: (key: string) => boolean): number {
    return this.inner.clear(admits);
  }
  apply(
    namespace: string,
    partition: PartitionKey,
    actions: readonly CatalogAction[],
  ): void {
    if (++this.#applied === this.seq) {
      throw new Error(`injected failure at commit ${this.seq}`);
    }
    this.inner.apply(namespace, partition, actions);
  }
  beginBatch(): void {
    this.inner.beginBatch();
  }
  commitBatch(): void {
    this.inner.commitBatch();
  }
  rollbackBatch(): void {
    this.inner.rollbackBatch();
  }
  close(): void {
    this.inner.close();
  }
}

function committedCursor(env: V3Env): number {
  const db = new DatabaseSync(join(env.stateDir, READ_MODEL_STATE_FILE), {
    readOnly: true,
  });
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'cursor'")
      .get() as { value: number } | undefined;
    return row?.value ?? 0;
  } finally {
    db.close();
  }
}

function countTransactions(store: CatalogStore): { begun: number } {
  const db = (store as unknown as { db: DatabaseSync }).db;
  const exec = db.exec.bind(db);
  const count = { begun: 0 };
  db.exec = (sql: string) => {
    if (/^\s*BEGIN/i.test(sql)) count.begun++;
    return exec(sql);
  };
  return count;
}

Deno.test("read model: a page's catalog actions land in one catalog transaction (swamp-club#3803)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const store = new CatalogStore(catalogV3Path(env));
    // installed once per catalog, before any page
    store.ensureDirtyTracking(0);
    store.ensureTouchedTracking(0);
    const transactions = countTransactions(store);
    const readModel = env.openReadModel({
      catalog: new V3Catalog(store),
      // one slice, so a slow host cannot split the page's catalog commit
      recoverySliceMs: 60_000,
    });
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    assertEquals(transactions.begun, 1);
    assertEquals(await observe(env), clean);
  });
});

class CrashAfterCatalogCommit implements ReadModelCatalog {
  #armed = true;
  constructor(readonly inner: V3Catalog) {}
  generation(): number {
    return this.inner.generation();
  }
  isPopulated(): boolean {
    return this.inner.isPopulated();
  }
  markPopulated(generation: number): void {
    this.inner.markPopulated(generation);
  }
  clear(admits: (key: string) => boolean): number {
    return this.inner.clear(admits);
  }
  apply(
    namespace: string,
    partition: PartitionKey,
    actions: readonly CatalogAction[],
  ): void {
    this.inner.apply(namespace, partition, actions);
  }
  beginBatch(): void {
    this.inner.beginBatch();
  }
  commitBatch(): void {
    this.inner.commitBatch();
    if (this.#armed) {
      this.#armed = false;
      throw new Error("injected crash after the page's catalog");
    }
  }
  rollbackBatch(): void {
    this.inner.rollbackBatch();
  }
  close(): void {
    this.inner.close();
  }
}

Deno.test("read model: a crash after a page's catalog commits but before its state replays the page (swamp-club#3803)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const crashing = env.openReadModel({
      catalog: new CrashAfterCatalogCommit(
        V3Catalog.open(catalogV3Path(env)),
      ),
    });
    try {
      await assertRejects(
        () => crashing.catchUp(signal()),
        Error,
        "injected crash after the page's catalog",
      );
      assertEquals(committedCursor(env), 0);
    } finally {
      await crashing.close();
    }
    const again = env.openReadModel();
    try {
      assertEquals((await again.catchUp(signal())).cursor, 5);
    } finally {
      await again.close();
    }
    assertEquals(await observe(env), clean);
  });
});

class AbortAfterSeqCatalog implements ReadModelCatalog {
  #applied = 0;
  constructor(
    readonly inner: V3Catalog,
    readonly seq: number,
    readonly controller: AbortController,
  ) {}
  generation(): number {
    return this.inner.generation();
  }
  isPopulated(): boolean {
    return this.inner.isPopulated();
  }
  markPopulated(generation: number): void {
    this.inner.markPopulated(generation);
  }
  clear(admits: (key: string) => boolean): number {
    return this.inner.clear(admits);
  }
  apply(
    namespace: string,
    partition: PartitionKey,
    actions: readonly CatalogAction[],
  ): void {
    this.inner.apply(namespace, partition, actions);
    if (++this.#applied === this.seq) this.controller.abort();
  }
  beginBatch(): void {
    this.inner.beginBatch();
  }
  commitBatch(): void {
    this.inner.commitBatch();
  }
  rollbackBatch(): void {
    this.inner.rollbackBatch();
  }
  close(): void {
    this.inner.close();
  }
}

for (const seq of [1, 2, 3, 4]) {
  Deno.test(`read model: a catch-up killed mid-page after commit ${seq} is repaired by the next one (swamp-club#3803)`, async () => {
    const clean = await cleanResult();
    await withV3Env(async (env) => {
      await appendScenario(env);
      const controller = new AbortController();
      const killed = env.openReadModel({
        catalog: new AbortAfterSeqCatalog(
          V3Catalog.open(catalogV3Path(env)),
          seq,
          controller,
        ),
      });
      try {
        await assertRejects(() => killed.catchUp(controller.signal));
        // Never past the commits the page applied, whose catalog rows
        // landed with them.
        assert(committedCursor(env) <= seq);
      } finally {
        await killed.close();
      }
      const next = env.openReadModel();
      try {
        assertEquals((await next.catchUp(signal())).cursor, 5);
      } finally {
        await next.close();
      }
      assertEquals(await observe(env), clean);
    });
  });
}

class CrashingBatch extends DurableWriteBatch {
  constructor(
    readonly control: { armed: "before" | "during" | false; written: string[] },
  ) {
    const failing = control.armed === "during";
    let thrown = false;
    super({
      syncDirectory: () => {
        if (failing && !thrown) {
          thrown = true;
          return Promise.reject(new Error("injected crash during the barrier"));
        }
        return Promise.resolve();
      },
    });
    if (failing) control.armed = false;
  }
  override async write(
    path: string,
    content: Uint8Array | ReadableStream<Uint8Array>,
    signal: AbortSignal,
    options?: { readonly absentDirectories?: readonly string[] },
  ): Promise<void> {
    await super.write(path, content, signal, options);
    this.control.written.push(path);
  }
  override async barrier(): Promise<void> {
    if (this.control.armed === "before") {
      this.control.armed = false;
      throw new Error("injected crash before the barrier");
    }
    await super.barrier();
  }
}

async function appendChurn(env: V3Env): Promise<void> {
  const commits: Op[][] = [
    [await savePut("a", 1), versionOp("a", 1)],
    [await savePut("b", 1), versionOp("b", 1)],
    [deleteVersion("a", 1)],
    [await savePut("a", 2), versionOp("a", 2)],
    [deleteVersion("b", 1)],
  ];
  let seq = 0;
  for (const ops of commits) {
    await env.store.append(
      commitOf({ seq: ++seq, partition: PARTITION, namespace: "", ops }),
    );
  }
}

async function cleanChurn(): Promise<unknown> {
  let result: unknown;
  await withV3Env(async (env) => {
    await appendChurn(env);
    const readModel = env.openReadModel({ netReplay: false });
    try {
      await readModel.catchUp(signal());
      result = await observeReadModel(env, readModel, PARTITIONS);
    } finally {
      await readModel.close();
    }
  });
  return result;
}

class CrashAtPageBatch extends DurableWriteBatch {
  constructor(readonly control: { pages: number; at: number }) {
    super();
    control.pages++;
  }
  override async barrier(): Promise<void> {
    if (this.control.pages === this.control.at) {
      throw new Error("injected crash before the barrier");
    }
    await super.barrier();
  }
}

for (const at of [2, 3, 4]) {
  Deno.test(`read model: a net catch-up cut short at page ${at} leaves a checkout that joins, and the next reader finishes it as a full replay would (swamp-club#3803)`, async () => {
    const clean = await cleanChurn();
    await withV3Env(async (env) => {
      await appendChurn(env);
      const control = { pages: 0, at };
      const cut = env.openReadModel({
        pageSize: 1,
        writeBatch: () => new CrashAtPageBatch(control),
      });
      try {
        await assertRejects(() => cut.catchUp(signal()));
      } finally {
        await cut.close();
      }
      await assertV3CheckoutJoinable(env.repoDir);
      const reader = env.openReadModel({ pageSize: 1 });
      try {
        assertEquals(await reader.catchUpUnlessComplete(signal(), 1_000), true);
      } finally {
        await reader.close();
      }
      assertEquals(await observe(env), clean);
    });
  });
}

Deno.test("read model: a recovery replays in full, never net (swamp-club#3803)", async () => {
  await withV3Env(async (env) => {
    await appendChurn(env);
    const readModel = env.openReadModel();
    try {
      await withCapturedSpans(async (spans) => {
        await readModel.recover("", {
          since: 0,
          admits: () => true,
          signal: signal(),
        });
        assertEquals(
          spans.filter((span) =>
            span.name === "swamp.datastore.v3.readmodel.net_plan"
          ).length,
          0,
        );
      });
    } finally {
      await readModel.close();
    }
    assertEquals(await observe(env), await cleanChurn());
  });
});

class GatedBatch extends DurableWriteBatch {
  constructor(
    readonly reached: () => void,
    readonly gate: Promise<void>,
  ) {
    super();
  }
  override async barrier(): Promise<void> {
    this.reached();
    await this.gate;
    await super.barrier();
  }
}

Deno.test("read model: a reader arriving during another read model's catch-up waits for it, then reads without catching up again (swamp-club#3803)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const catchingUp = env.openReadModel({
      writeBatch: () => new GatedBatch(reached.resolve, gate.promise),
    });
    const reader = env.openReadModel();
    try {
      const first = catchingUp.catchUp(signal());
      await reached.promise;
      let settled = false;
      // The reader checks its signal each time it fails to take the lock: the
      // tryLock loop of SqliteReadModel's #exclusive with a lock wait.
      const waitSignal = signal();
      let lockPolls = 0;
      const throwIfAborted = waitSignal.throwIfAborted.bind(waitSignal);
      waitSignal.throwIfAborted = () => {
        lockPolls++;
        throwIfAborted();
      };
      const waiting = reader.catchUpUnlessComplete(waitSignal, 30_000).then(
        (caughtUp) => {
          settled = true;
          return caughtUp;
        },
      );
      await waitFor(() => lockPolls >= 2, "the reader to wait on the lock");
      assertEquals(settled, false);
      gate.resolve();
      assertEquals((await first).cursor, 5);
      assertEquals(await waiting, false, "the reader did not catch up again");
    } finally {
      await catchingUp.close();
      await reader.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: an aborted reader stops waiting for another process's catch-up at once (swamp-club#3803)", async () => {
  await withV3Env(async (env) => {
    await appendScenario(env);
    await Deno.mkdir(env.stateDir, { recursive: true });
    const held = await Deno.open(join(env.stateDir, READ_MODEL_LOCK_FILE), {
      read: true,
      write: true,
      create: true,
    });
    const reader = env.openReadModel();
    try {
      await held.lock(true);
      const controller = new AbortController();
      const waiting = reader.catchUpUnlessComplete(controller.signal, 60_000);
      controller.abort(new Error("the command was cancelled"));
      await assertRejects(() => waiting, Error, "the command was cancelled");
    } finally {
      held.close();
      await reader.close();
    }
  });
});

Deno.test("read model: a complete read model answers a reader at once, even while another process holds its lock (swamp-club#3803)", async () => {
  await withV3Env(async (env) => {
    await appendScenario(env);
    const done = env.openReadModel();
    try {
      await done.catchUp(signal());
    } finally {
      await done.close();
    }
    const held = await Deno.open(join(env.stateDir, READ_MODEL_LOCK_FILE), {
      read: true,
      write: true,
    });
    const reader = env.openReadModel();
    try {
      await held.lock(true);
      assertEquals(await reader.catchUpUnlessComplete(signal(), 100), false);
    } finally {
      held.close();
      await reader.close();
    }
  });
});

for (const when of ["before", "during"] as const) {
  Deno.test(`read model: a crash ${when} a page's barrier leaves the cursor and is repaired by catching up again (swamp-club#3337)`, async () => {
    const clean = await cleanResult();
    await withV3Env(async (env) => {
      await appendScenario(env);
      const control = {
        armed: when as typeof when | false,
        written: [] as string[],
      };
      const crashing = env.openReadModel({
        writeBatch: () => new CrashingBatch(control),
      });
      try {
        await assertRejects(
          () => crashing.catchUp(signal()),
          Error,
          `injected crash ${when}`,
        );
        assertEquals(committedCursor(env), 0);
        assertEquals((await crashing.catchUp(signal())).cursor, 5);
      } finally {
        await crashing.close();
      }
      assertEquals(committedCursor(env), 5);
      assertEquals(await observe(env), clean);
    });
  });
}

Deno.test("read model: files a crashed page wrote but never synced are lost and repaired on the next open (swamp-club#3337)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const control = {
      armed: "before" as "before" | false,
      written: [] as string[],
    };
    const crashing = env.openReadModel({
      writeBatch: () => new CrashingBatch(control),
    });
    try {
      await assertRejects(() => crashing.catchUp(signal()));
    } finally {
      await crashing.close();
    }
    // A power loss drops what was never synced: one file comes back empty,
    // another not at all.
    const present = control.written.filter((path) => {
      try {
        return Deno.statSync(path).isFile;
      } catch {
        return false;
      }
    });
    assert(present.length >= 2, "the page wrote too few files");
    await Deno.truncate(present[0], 0);
    await Deno.remove(present[1]);
    const reopened = env.openReadModel();
    try {
      assertEquals((await reopened.catchUp(signal())).cursor, 5);
    } finally {
      await reopened.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a page's state commits only after its barrier (swamp-club#3337)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const atBarrier: number[] = [];
    class SpyBatch extends DurableWriteBatch {
      override async barrier(): Promise<void> {
        atBarrier.push(committedCursor(env));
        await super.barrier();
      }
    }
    const readModel = env.openReadModel({
      pageSize: 2,
      writeBatch: () => new SpyBatch(),
    });
    try {
      assertEquals((await readModel.catchUp(signal())).cursor, 5);
    } finally {
      await readModel.close();
    }
    assertEquals(atBarrier, [0, 2, 4]);
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a failed commit keeps the commits before it in its page, even when the barrier fails too (swamp-club#3337)", async () => {
  const clean = await cleanResult();
  for (const barrierFails of [false, true]) {
    await withV3Env(async (env) => {
      await appendScenario(env);
      const control = {
        armed: (barrierFails ? "before" : false) as "before" | false,
        written: [] as string[],
      };
      const failing = env.openReadModel({
        catalog: new FailAtSeqCatalog(V3Catalog.open(catalogV3Path(env)), 3),
        writeBatch: () => new CrashingBatch(control),
      });
      try {
        const error = await assertRejects(
          () => failing.catchUp(signal()),
          ReadModelApplyError,
        );
        assertEquals(error.seq, 3);
        // Without a barrier nothing of the page is durable, so none of it
        // is recorded; with one, commits 1 and 2 are.
        assertEquals(committedCursor(env), barrierFails ? 0 : 2);
        assertEquals((await failing.catchUp(signal())).cursor, 5);
      } finally {
        await failing.close();
      }
      assertEquals(await observe(env), clean);
    });
  }
});

function unsyncedCount(env: V3Env): number {
  const db = new DatabaseSync(join(env.stateDir, READ_MODEL_STATE_FILE), {
    readOnly: true,
  });
  try {
    return (db.prepare("SELECT count(*) AS n FROM unsynced_keys").get() as {
      n: number;
    }).n;
  } finally {
    db.close();
  }
}

Deno.test("read model: files a reboot lost after their page committed are repaired on the next open (swamp-club#3337)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    let boot = "boot-id:1";
    const open = () =>
      env.openReadModel({ bootIdentity: () => Promise.resolve(boot) });
    const first = open();
    try {
      assertEquals((await first.catchUp(signal())).cursor, 5);
    } finally {
      await first.close();
    }
    assert(unsyncedCount(env) > 0, "the catch-up listed no unsynced files");
    const root = swampPath(env.repoDir);
    const fileOf = (key: RecordKey) => join(root, ...key.toString().split("/"));
    await Deno.truncate(fileOf(dataKey("b", 1)), 0);
    await Deno.remove(fileOf(dataKey("a", 2)));
    await Deno.mkdir(dirname(fileOf(dataKey("a", 1))), { recursive: true });
    await Deno.writeTextFile(fileOf(dataKey("a", 1)), "a@1");
    boot = "boot-id:2";
    const reopened = open();
    try {
      // each file is rewritten or removed to match the state, without a replay
      assertEquals(await reopened.catchUp(signal()), { applied: 0, cursor: 5 });
    } finally {
      await reopened.close();
    }
    assertEquals(await observe(env), clean);
  });
});

async function cleanCompactedResult(): Promise<unknown> {
  let result: unknown;
  await withV3Env(async (env) => {
    await appendScenario(env);
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    const readModel = env.openReadModel();
    try {
      await readModel.catchUp(signal());
      result = await observeReadModel(env, readModel, PARTITIONS);
    } finally {
      await readModel.close();
    }
  });
  return result;
}

Deno.test("read model: a compacted base's files a reboot lost are repaired on the next open, as a page's are (swamp-club#3803)", async () => {
  const clean = await cleanCompactedResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    let boot = "boot-id:1";
    const open = () =>
      env.openReadModel({ bootIdentity: () => Promise.resolve(boot) });
    const first = open();
    try {
      assertEquals((await first.catchUp(signal())).cursor, 5);
    } finally {
      await first.close();
    }
    assert(unsyncedCount(env) > 0, "the base load listed no unsynced files");
    const root = swampPath(env.repoDir);
    const fileOf = (key: RecordKey) => join(root, ...key.toString().split("/"));
    await Deno.truncate(fileOf(dataKey("b", 1)), 0);
    await Deno.remove(fileOf(dataKey("a", 2)));
    boot = "boot-id:2";
    const reopened = open();
    try {
      await reopened.catchUp(signal());
    } finally {
      await reopened.close();
    }
    assertEquals(await observe(env), clean);
  });
});

class FailingWriteBatch extends DurableWriteBatch {
  constructor(
    readonly control: {
      writes: number;
      fail: number | undefined;
      paths?: string[];
    },
  ) {
    super({ sync: false });
  }
  override async write(
    path: string,
    content: Uint8Array | ReadableStream<Uint8Array>,
    signal: AbortSignal,
    options?: { readonly absentDirectories?: readonly string[] },
  ): Promise<void> {
    if (++this.control.writes === this.control.fail) {
      this.control.fail = undefined;
      throw new Error("injected crash partway through the base load");
    }
    await super.write(path, content, signal, options);
    this.control.paths?.push(path);
  }
}

for (
  const [label, retry] of [
    ["the next catch-up", "catch_up"],
    ["an interrupted-writer recovery", "recover"],
  ] as const
) {
  Deno.test(`read model: a base load cut off partway is finished by ${label} in the same boot without rewriting what it wrote (swamp-club#5083)`, async () => {
    const clean = await cleanCompactedResult();
    await withV3Env(async (env) => {
      await appendScenario(env);
      await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
      const first = {
        writes: 0,
        fail: 4 as number | undefined,
        paths: [] as string[],
      };
      const cut = env.openReadModel({
        bootIdentity: () => Promise.resolve("boot-id:1"),
        writeBatch: () => new FailingWriteBatch(first),
      });
      try {
        await assertRejects(
          () => cut.catchUp(signal()),
          Error,
          "injected crash partway through the base load",
        );
      } finally {
        await cut.close();
      }
      assertEquals(committedCursor(env), 0);
      assert(first.paths.length > 0, "the cut-off load wrote files");

      const second = {
        writes: 0,
        fail: undefined as number | undefined,
        paths: [] as string[],
      };
      const next = env.openReadModel({
        bootIdentity: () => Promise.resolve("boot-id:1"),
        writeBatch: () => new FailingWriteBatch(second),
      });
      try {
        if (retry === "recover") {
          await next.recover("", {
            since: 0,
            admits: () => true,
            signal: signal(),
            entry: "interrupted_writer",
          });
        }
        assertEquals((await next.catchUp(signal())).cursor, 5);
      } finally {
        await next.close();
      }
      assertEquals(
        second.paths.filter((path) => first.paths.includes(path)),
        [],
        "a file the cut-off load wrote is written again",
      );
      assert(second.paths.length > 0, "the retry wrote the rest");
      assertEquals(await observe(env), clean);
      assert(
        unsyncedCount(env) > 0,
        "the resumed load listed no unsynced files",
      );
    });
  });
}

Deno.test("read model: a base load cut off partway, whose written files a reboot then lost, ends as a clean load on the next open (swamp-club#3803)", async () => {
  const clean = await cleanCompactedResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    const control = { writes: 0, fail: 3 as number | undefined };
    const cut = env.openReadModel({
      bootIdentity: () => Promise.resolve("boot-id:1"),
      writeBatch: () => new FailingWriteBatch(control),
    });
    try {
      await assertRejects(
        () => cut.catchUp(signal()),
        Error,
        "injected crash partway through the base load",
      );
    } finally {
      await cut.close();
    }
    // The state did not move: a reboot then lost what the load wrote.
    assertEquals(committedCursor(env), 0);
    const root = swampPath(env.repoDir);
    const lost = join(root, ...dataKey("a", 2).toString().split("/"));
    await Deno.remove(lost).catch(() => {});
    const next = env.openReadModel({
      bootIdentity: () => Promise.resolve("boot-id:2"),
    });
    try {
      assertEquals((await next.catchUp(signal())).cursor, 5);
    } finally {
      await next.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: syncUnsyncedFiles makes the listed files durable and clears the list (swamp-club#3416)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const model = env.openReadModel({
      bootIdentity: () => Promise.resolve("boot-id:1"),
    });
    try {
      assertEquals((await model.catchUp(signal())).cursor, 5);
      const listed = unsyncedCount(env);
      assert(listed > 0, "the catch-up listed no unsynced files");
      assertEquals(await model.syncUnsyncedFiles(), listed);
      assertEquals(unsyncedCount(env), 0);
      assertEquals(await model.syncUnsyncedFiles(), 0);
    } finally {
      await model.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: syncUnsyncedFiles in small batches clears the whole list, lets a catch-up in between two of them, and keeps the rest listed when aborted (swamp-club#6449)", async () => {
  await withV3Env(async (env) => {
    const last = await appendScenario(env);
    const model = env.openReadModel({
      bootIdentity: () => Promise.resolve("boot-id:1"),
    });
    try {
      await model.catchUp(signal());
      const listed = unsyncedCount(env);
      assert(listed > 2, "too few unsynced files to batch");

      const aborted = new AbortController();
      aborted.abort();
      assertEquals(
        await model.syncUnsyncedFiles({ signal: aborted.signal, batch: 1 }),
        0,
      );
      assertEquals(unsyncedCount(env), listed);

      await env.store.append(
        commitOf({
          seq: last + 1,
          partition: PARTITION,
          namespace: "",
          ops: [await savePut("c", 1), versionOp("c", 1)],
        }),
      );
      const order: string[] = [];
      await Promise.all([
        model.syncUnsyncedFiles({ batch: 1 }).then(() => order.push("sync")),
        model.catchUp(signal()).then(() => order.push("catch-up")),
      ]);
      assertEquals(order, ["catch-up", "sync"]);
      assertEquals(unsyncedCount(env), 0);
    } finally {
      await model.close();
    }
  });
});

Deno.test({
  name:
    "read model: syncUnsyncedFiles syncs a read-only file too, so one cannot stall the list (swamp-club#3416)",
  ignore: Deno.build.os === "windows",
  async fn() {
    await withV3Env(async (env) => {
      await appendScenario(env);
      const model = env.openReadModel({
        bootIdentity: () => Promise.resolve("boot-id:1"),
      });
      try {
        await model.catchUp(signal());
        const listed = unsyncedCount(env);
        assert(listed > 0, "the catch-up listed no unsynced files");
        const file = join(
          swampPath(env.repoDir),
          ...dataKey("b", 1).toString().split("/"),
        );
        await Deno.chmod(file, 0o444);
        assertEquals(await model.syncUnsyncedFiles(), listed);
        assertEquals(unsyncedCount(env), 0);
      } finally {
        await model.close();
      }
    });
  },
});

Deno.test({
  name:
    "read model: a file syncUnsyncedFiles cannot sync stays listed for the reboot check (swamp-club#3416)",
  ignore: Deno.build.os === "windows" || Deno.uid() === 0,
  async fn() {
    await withV3Env(async (env) => {
      await appendScenario(env);
      const model = env.openReadModel({
        bootIdentity: () => Promise.resolve("boot-id:1"),
      });
      const file = join(
        swampPath(env.repoDir),
        ...dataKey("b", 1).toString().split("/"),
      );
      try {
        await model.catchUp(signal());
        const listed = unsyncedCount(env);
        await Deno.chmod(file, 0o000);
        assertEquals(await model.syncUnsyncedFiles(), listed - 1);
        assertEquals(unsyncedCount(env), 1, "the unreadable file stays listed");
      } finally {
        await Deno.chmod(file, 0o644);
        await model.close();
      }
    });
  },
});

Deno.test("read model: a commit whose unsynced keys cannot be recorded is not recorded as applied (swamp-club#3337)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    // A boot identity makes the catch-up record unsynced keys, which the
    // injected trigger refuses; without one it syncs instead.
    const readModel = env.openReadModel({
      bootIdentity: () => Promise.resolve("boot-id:1"),
    });
    const db = new DatabaseSync(join(env.stateDir, READ_MODEL_STATE_FILE));
    db.exec(
      "CREATE TRIGGER refuse_unsynced BEFORE INSERT ON unsynced_keys BEGIN SELECT RAISE(ABORT, 'injected: disk full'); END",
    );
    try {
      const error = await assertRejects(
        () => readModel.catchUp(signal()),
        ReadModelApplyError,
      );
      assertEquals(error.seq, 1);
      // Commit 1 is not applied: its keys would be missing from the
      // reboot check.
      assertEquals(committedCursor(env), 0);
      db.exec("DROP TRIGGER refuse_unsynced");
      assertEquals((await readModel.catchUp(signal())).cursor, 5);
    } finally {
      db.close();
      await readModel.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test({
  name:
    "read model: a listed file it cannot read after a reboot is rewritten, not a reason to refuse every catch-up (swamp-club#3337)",
  // Windows has no mode bits to take read access away.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const clean = await cleanResult();
    await withV3Env(async (env) => {
      await appendScenario(env);
      let boot = "boot-id:1";
      const open = () =>
        env.openReadModel({ bootIdentity: () => Promise.resolve(boot) });
      const first = open();
      try {
        await first.catchUp(signal());
      } finally {
        await first.close();
      }
      const unreadable = join(
        swampPath(env.repoDir),
        ...dataKey("b", 1).toString().split("/"),
      );
      await Deno.chmod(unreadable, 0o000);
      boot = "boot-id:2";
      const reopened = open();
      try {
        // rewritten from the state, without a replay
        assertEquals(await reopened.catchUp(signal()), {
          applied: 0,
          cursor: 5,
        });
      } finally {
        await reopened.close();
      }
      assertEquals(await observe(env), clean);
    });
  },
});

Deno.test("read model: when SQLite rolls a page back itself, the error that caused it is the one reported (swamp-club#3337)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const readModel = env.openReadModel({
      bootIdentity: () => Promise.resolve("boot-id:1"),
    });
    // RAISE(ROLLBACK) ends the whole transaction, as a full disk can, so
    // the savepoint the failing commit ran in is gone.
    const db = new DatabaseSync(join(env.stateDir, READ_MODEL_STATE_FILE));
    db.exec(
      "CREATE TRIGGER end_transaction BEFORE INSERT ON unsynced_keys BEGIN SELECT RAISE(ROLLBACK, 'injected: transaction ended'); END",
    );
    try {
      const error = await assertRejects(
        () => readModel.catchUp(signal()),
        ReadModelApplyError,
      );
      assertStringIncludes(error.message, "injected: transaction ended");
      assertEquals(committedCursor(env), 0);
      db.exec("DROP TRIGGER end_transaction");
      assertEquals((await readModel.catchUp(signal())).cursor, 5);
    } finally {
      db.close();
      await readModel.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a reboot that kept every file clears the unsynced list without applying anything again (swamp-club#3337)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    let boot = "boot-id:1";
    const open = () =>
      env.openReadModel({ bootIdentity: () => Promise.resolve(boot) });
    const first = open();
    try {
      await first.catchUp(signal());
    } finally {
      await first.close();
    }
    boot = "boot-id:2";
    const reopened = open();
    try {
      assertEquals(await reopened.catchUp(signal()), { applied: 0, cursor: 5 });
    } finally {
      await reopened.close();
    }
    assertEquals(unsyncedCount(env), 0);
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: within one boot the unsynced files are trusted and not checked (swamp-club#3337)", async () => {
  await withV3Env(async (env) => {
    await appendScenario(env);
    const open = () =>
      env.openReadModel({
        bootIdentity: () => Promise.resolve("boot-id:1"),
      });
    const first = open();
    try {
      await first.catchUp(signal());
    } finally {
      await first.close();
    }
    const listed = unsyncedCount(env);
    const reopened = open();
    try {
      assertEquals(await reopened.catchUp(signal()), { applied: 0, cursor: 5 });
    } finally {
      await reopened.close();
    }
    assertEquals(unsyncedCount(env), listed);
  });
});

Deno.test("read model: without a boot identity the catch-up syncs and lists nothing, and an earlier boot's list is checked and synced without a replay (swamp-club#3337, swamp-club#4512)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    let boot: string | undefined = "boot-id:1";
    const open = () =>
      env.openReadModel({ bootIdentity: () => Promise.resolve(boot) });
    const first = open();
    try {
      await first.catchUp(signal());
    } finally {
      await first.close();
    }
    assert(unsyncedCount(env) > 0);
    boot = undefined;
    const unnamed = open();
    try {
      assertEquals(await unnamed.catchUp(signal()), { applied: 0, cursor: 5 });
    } finally {
      await unnamed.close();
    }
    assertEquals(unsyncedCount(env), 0);
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a listed file the state shows present without a live record resets the state after a reboot (swamp-club#3337)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    let boot = "boot-id:1";
    const open = () =>
      env.openReadModel({ bootIdentity: () => Promise.resolve(boot) });
    const first = open();
    try {
      await first.catchUp(signal());
    } finally {
      await first.close();
    }
    const db = new DatabaseSync(join(env.stateDir, READ_MODEL_STATE_FILE));
    try {
      db.prepare("DELETE FROM live_records WHERE record_key = ?").run(
        dataKey("b", 1).toString(),
      );
    } finally {
      db.close();
    }
    boot = "boot-id:2";
    const reopened = open();
    try {
      assertEquals(await reopened.catchUp(signal()), { applied: 5, cursor: 5 });
    } finally {
      await reopened.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a read made during a page waits for it and never sees what the page rolls back (swamp-club#3337)", async () => {
  await withV3Env(async (env) => {
    await appendScenario(env);
    let read: Promise<ReadonlySet<string>> | undefined;
    let settledDuringPage = false;
    let failBarrier = false;
    const holder: { readModel?: SqliteReadModel } = {};
    class ReadingBatch extends DurableWriteBatch {
      override async barrier(): Promise<void> {
        if (!failBarrier) return await super.barrier();
        read = holder.readModel!.chunksInUse("");
        read.then(
          () => settledDuringPage = true,
          () => settledDuringPage = true,
        );
        await super.barrier();
        assertEquals(settledDuringPage, false);
        throw new Error("injected crash at the barrier");
      }
    }
    const readModel = env.openReadModel({
      writeBatch: () => new ReadingBatch(),
    });
    holder.readModel = readModel;
    try {
      await readModel.catchUp(signal());
      const before = await readModel.chunksInUse("");
      assertEquals(before.size, Math.ceil(LARGE.length / TEST_CHUNK_BYTES));
      await env.store.append(
        modelCommit(6, [deleteVersion("a", 2)], { fence: 1 }),
      );
      failBarrier = true;
      await assertRejects(
        () => readModel.catchUp(signal()),
        Error,
        "injected crash",
      );
      assertEquals(await read!, before);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("read model: a syncing removal syncs the deepest directory its cleanup left, not the one it removed (swamp-club#3337)", async () => {
  await withV3Env(async (env) => {
    await env.store.append(
      commitOf({
        seq: 1,
        partition: PARTITION,
        namespace: "",
        ops: [await savePut("x", 1), versionOp("x", 1)],
      }),
    );
    const syncedPerPage: string[][] = [];
    const readModel = env.openReadModel({
      pageSize: 1,
      writeBatch: () => {
        const synced: string[] = [];
        syncedPerPage.push(synced);
        return new DurableWriteBatch({
          syncDirectory: (dir) => {
            synced.push(dir);
            return Promise.resolve();
          },
        });
      },
    });
    try {
      // the put is caught up first, so the removal acts on its file: a catch-up
      // from the start of the feed would leave both off disk
      assertEquals((await readModel.catchUp(signal())).cursor, 1);
      await env.store.append(
        commitOf({
          seq: 2,
          partition: PARTITION,
          namespace: "",
          ops: [deleteVersion("x", 1)],
        }),
      );
      assertEquals((await readModel.catchUp(signal())).cursor, 2);
    } finally {
      await readModel.close();
    }
    const root = swampPath(env.repoDir);
    const removedFile = join(root, ...dataKey("x", 1).toString().split("/"));
    await assertRejects(
      () => Deno.lstat(dirname(removedFile)),
      Deno.errors.NotFound,
    );
    // The removal's page synced only directories that still exist, the
    // closest one to the file included.
    const removalPage = syncedPerPage[1];
    assert(removalPage.length > 0, "the removal synced nothing");
    for (const dir of removalPage) {
      assert(
        (await Deno.lstat(dir)).isDirectory,
        `${dir} was synced but is gone`,
      );
    }
  });
});

Deno.test("read model: a page that cannot open its state batch leaves reads working (swamp-club#3337)", async () => {
  await withV3Env(async (env) => {
    await appendScenario(env);
    const readModel = env.openReadModel({
      bootIdentity: () => Promise.resolve("boot-id:1"),
    });
    await readModel.catchUp(signal());
    await env.store.append(
      modelCommit(6, [deleteVersion("a", 2)], { fence: 1 }),
    );
    // Another connection holds the write lock, so the next page's BEGIN
    // IMMEDIATE fails once the busy timeout runs out.
    const db = new DatabaseSync(join(env.stateDir, READ_MODEL_STATE_FILE));
    db.exec("BEGIN IMMEDIATE");
    try {
      await assertRejects(() => readModel.catchUp(signal()));
      db.exec("ROLLBACK");
      const deadline = AbortSignal.timeout(10_000);
      const outcome = await Promise.race([
        readModel.chunksInUse("").then(
          () => "resolved",
          (error) =>
            error instanceof ReadModelIncompleteError
              ? "incomplete"
              : String(error),
        ),
        new Promise<string>((resolve) =>
          deadline.addEventListener("abort", () => resolve("hung"))
        ),
      ]);
      assertEquals(outcome, "resolved");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
      await readModel.close();
    }
  });
});

Deno.test("read model: a partition catch-up is not applied again by catchUp", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    const total = await appendScenario(env);
    const readModel = env.openReadModel();
    try {
      const partition = await readModel.catchUpPartition(
        "",
        PARTITION,
        signal(),
      );
      assertEquals(partition, { applied: total, cursor: 0 });
      assertEquals(await readModel.catchUp(signal()), {
        applied: 0,
        cursor: total,
      });
    } finally {
      await readModel.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: its index is not read after a reset until a catch-up drains the feed", async () => {
  await withV3Env(async (env) => {
    await appendScenario(env);
    const otherId = "7a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
    const other = partitionOf({ kind: "model", type: MODEL_TYPE, id: otherId });
    const blob = await env.chunkStore.write(
      SOLO_NAMESPACE,
      new Uint8Array(3 * TEST_CHUNK_BYTES).fill(7),
      signal(),
    );
    await env.store.append(commitOf({
      seq: 1,
      partition: other,
      namespace: "",
      ops: [
        await putOp({
          intent: createIntent({
            kind: "output.save",
            model: modelRef(MODEL_TYPE, otherId),
            outputId: "8b3c4d5e-6f7a-4b2c-9d3e-4f5a6b7c8d9e",
          }),
          key: RecordKey.create("outputs/o/1.yaml"),
          blob,
        }),
      ],
    }));

    const fresh = env.openReadModel();
    try {
      await assertRejects(
        () => fresh.chunksInUse(""),
        ReadModelIncompleteError,
      );
      await fresh.catchUp(signal());
      const all = await fresh.chunksInUse("");
      await fresh.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        await Deno.remove(`${catalogV3Path(env)}${suffix}`).catch(() => {});
      }
      const reset = env.openReadModel();
      try {
        await reset.catchUpPartition("", PARTITION, signal());
        await assertRejects(
          () => reset.chunksInUse(""),
          ReadModelIncompleteError,
        );
        await assertRejects(
          () => reset.liveRecords("", PARTITION),
          ReadModelIncompleteError,
        );
        await reset.catchUp(signal());
        assertEquals(await reset.chunksInUse(""), all);
      } finally {
        await reset.close();
      }
    } finally {
      await fresh.close();
    }
  });
});

Deno.test("read model: two read models catching up at once agree", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const a = env.openReadModel();
    const b = env.openReadModel();
    try {
      const results = await Promise.all([
        a.catchUp(signal()),
        b.catchUp(signal()),
      ]);
      assertEquals(results.map((r) => r.cursor), [5, 5]);
      assertEquals(results.map((r) => r.applied).sort(), [0, 5]);
    } finally {
      await a.close();
      await b.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: an abort during a chunk read leaves no partial file and resumes", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const controller = new AbortController();
    const storage = new SmallChunkStorage(env.storage.inner);
    const get = storage.get.bind(storage);
    storage.get = (namespace, sha256, s) => {
      controller.abort(new Error("stopped"));
      return get(namespace, sha256, s);
    };
    const aborting = env.openReadModel({ chunkStore: new ChunkStore(storage) });
    let stoppedAt = -1;
    try {
      await assertRejects(
        () => aborting.catchUp(controller.signal),
        Error,
        "stopped",
      );
      stoppedAt = aborting.cursor();
    } finally {
      await aborting.close();
    }
    // a storage without a prefetch of its own reads a page's chunks ahead, so
    // the abort can land before the page's first commit applies
    assert(stoppedAt >= 0 && stoppedAt <= 1, `stopped at ${stoppedAt}`);
    const resumed = env.openReadModel();
    try {
      assertEquals(await resumed.catchUp(signal()), {
        applied: 5 - stoppedAt,
        cursor: 5,
      });
    } finally {
      await resumed.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a rebuilt catalog makes it replay every commit", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const first = env.openReadModel();
    await first.catchUp(signal());
    await first.close();
    const catalog = new CatalogStore(catalogV3Path(env));
    catalog.invalidate();
    catalog.close();
    const second = env.openReadModel();
    try {
      assertEquals(await second.catchUp(signal()), { applied: 5, cursor: 5 });
    } finally {
      await second.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: recover replays a compacted history and removes only the unowned files written since the mark (swamp-club#3299)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    await env.store.compactHistory(3);
    const readModel = env.openReadModel();
    try {
      await readModel.catchUp(signal());
      const root = env.cacheRoot("");
      const write = async (key: string, text: string) => {
        const path = join(root, ...key.split("/"));
        await Deno.mkdir(dirname(path), { recursive: true });
        await Deno.writeTextFile(path, text);
        return path;
      };
      // Older than the mark: left alone, as a file no recovery owns.
      const older = await write("data/stray/older/1/raw", "older");
      await Deno.utime(older, new Date(0), new Date(0));
      const since = Date.now() - 1_000;
      const committed = Object.keys(
        (await observeReadModel(env, readModel, PARTITIONS) as {
          files: Record<string, Record<string, string>>;
        }).files[""],
      ).find((key) => key.startsWith("data/"))!;
      await write(committed, "overwritten");
      await write("data/stray/uncommitted/1/raw", "uncommitted");
      await write("outputs/stray/run/run.log", "log");
      await write("data/stray/.lock", "lock");
      await write("audit/commands.jsonl", "audit");
      // Pulled extension sources under managed config are never committed.
      await write("config/pulled-extensions/@x/y/mod.ts", "source");
      await write(
        "config/pulled-extensions/.swamp-staging/abc/journal.json",
        "{}",
      );

      const removed = await readModel.recover("", {
        since,
        admits: () => true,
        signal: signal(),
      });
      assertEquals(removed, ["data/stray/uncommitted/1/raw"]);
      for (
        const key of [
          "outputs/stray/run/run.log",
          "data/stray/.lock",
          "config/pulled-extensions/@x/y/mod.ts",
          "config/pulled-extensions/.swamp-staging/abc/journal.json",
        ]
      ) {
        await Deno.remove(join(root, ...key.split("/")));
      }
      await Deno.remove(join(root, "config"), { recursive: true });
      await Deno.remove(join(root, "audit"), { recursive: true });
      await Deno.remove(older);
      await Deno.remove(join(root, "data", "stray"), { recursive: true });
    } finally {
      await readModel.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: recover rebuilds the catalog rows of committed data and keeps the rows of data the datastore keeps local (swamp-club#3299)", async () => {
  await withV3Env(async (env) => {
    await appendScenario(env);
    const readModel = env.openReadModel();
    try {
      await readModel.catchUp(signal());
      const insert = (type: string, name: string) => {
        const db = new DatabaseSync(catalogV3Path(env));
        try {
          db.prepare(
            `INSERT INTO catalog (namespace, type_normalized, model_id,
               data_name, id, version, model_name, created_at)
             VALUES ('', ?, 'm', ?, ?, 1, 'm', ?)`,
          ).run(type, name, crypto.randomUUID(), new Date().toISOString());
          db.prepare(
            `INSERT INTO catalog_renames (namespace, type_normalized,
               model_id, data_name, renamed_to) VALUES ('', ?, 'm', ?, 'x')`,
          ).run(type, name);
        } finally {
          db.close();
        }
      };
      // A row an uncommitted write left, and one for data `directories`
      // or `exclude` keep local, which no commit ever carries.
      insert("residue/type", "uncommitted");
      insert("local/type", "kept");
      const before = readCatalog(catalogV3Path(env)).rows;

      await readModel.recover("", {
        since: Date.now(),
        admits: (key) => !key.startsWith("data/local/"),
        signal: signal(),
      });
      const db = new DatabaseSync(catalogV3Path(env), { readOnly: true });
      try {
        const names = (table: string) =>
          (db.prepare(`SELECT data_name FROM ${table} ORDER BY data_name`)
            .all() as { data_name: string }[]).map((r) => r.data_name);
        assertEquals(names("catalog_renames"), ["kept"]);
        const rows = names("catalog");
        assert(rows.includes("kept"), "the local data's row is kept");
        assert(!rows.includes("uncommitted"), "the residue's row is gone");
        assertEquals(rows.length, before.length - 1);
      } finally {
        db.close();
      }
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("read model: a deleted catalog is refilled by replaying every commit", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    await appendScenario(env);
    const first = env.openReadModel();
    await first.catchUp(signal());
    await first.close();
    // A fresh catalog starts at the same generation the state recorded, so
    // the generation alone cannot tell it apart from the one deleted.
    for (const suffix of ["", "-wal", "-shm"]) {
      await Deno.remove(`${catalogV3Path(env)}${suffix}`).catch(() => {});
    }
    const second = env.openReadModel();
    try {
      assertEquals(await second.catchUp(signal()), { applied: 5, cursor: 5 });
    } finally {
      await second.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: refuses keys outside the synced directories but indexes them", async () => {
  await withV3Env(async (env) => {
    const root = swampPath(env.repoDir);
    await Deno.mkdir(join(root, "data"), { recursive: true });
    await Deno.writeTextFile(join(root, "data", "_catalog.db"), "sentinel");
    const refused = [
      "data/_catalog.db",
      "data/_catalog.db-wal",
      "secrets/vault/keyfile",
      "_read_model_v3/_read_model_v3.db",
      "_read_model_v3/_catalog_v3.db",
      "_read_model_v3/read_model.lock",
    ];
    const intent = modelIntent({ kind: "data.save", name: "x", version: 1 });
    const puts: Op[] = [];
    for (const key of refused) {
      puts.push(
        await putOp({
          intent,
          key: RecordKey.create(key),
          inline: base64("evil"),
        }),
      );
    }
    const tombstones = refused.map((key) =>
      tombstoneOp({ intent, key: RecordKey.create(key) })
    );
    await env.store.append(
      commitOf({ seq: 1, partition: PARTITION, namespace: "", ops: puts }),
    );

    const readModel = env.openReadModel();
    try {
      assertEquals(await readModel.catchUp(signal()), {
        applied: 1,
        cursor: 1,
      });
      assertEquals(
        (await readModel.liveRecords("", PARTITION)).map((r) =>
          r.key.toString()
        ),
        [...refused].sort(),
      );
      assertEquals(
        await Deno.readTextFile(join(root, "data", "_catalog.db")),
        "sentinel",
      );
      await assertRejects(
        () => Deno.stat(join(root, "data", "_catalog.db-wal")),
        Deno.errors.NotFound,
      );
      await assertRejects(
        () => Deno.stat(join(root, "secrets")),
        Deno.errors.NotFound,
      );
      assertNotEquals(
        await Deno.readTextFile(join(env.stateDir, READ_MODEL_LOCK_FILE)),
        "evil",
      );

      await env.store.append(
        commitOf({
          seq: 2,
          partition: PARTITION,
          namespace: "",
          ops: tombstones,
        }),
      );
      assertEquals(await readModel.catchUp(signal()), {
        applied: 1,
        cursor: 2,
      });
      assertEquals(await readModel.liveRecords("", PARTITION), []);
      assertEquals(
        await Deno.readTextFile(join(root, "data", "_catalog.db")),
        "sentinel",
      );
      for (
        const file of [
          READ_MODEL_STATE_FILE,
          "_catalog_v3.db",
          READ_MODEL_LOCK_FILE,
        ]
      ) {
        assert(
          (await Deno.stat(join(env.stateDir, file))).isFile,
          `${file} was removed`,
        );
      }
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("read model: skips a put where a file and a directory claim one path, and goes on", async () => {
  await withV3Env(async (env) => {
    const root = swampPath(env.repoDir);
    const intent = modelIntent({ kind: "data.save", name: "x", version: 1 });
    const put = (key: string) =>
      putOp({ intent, key: RecordKey.create(key), inline: base64(key) });
    const commits: Op[][] = [
      [await put("data/x")],
      [await put("data/x/y")],
      [await put("data/d/e")],
      [await put("data/d")],
      [tombstoneOp({ intent, key: RecordKey.create("data/x/y") })],
      [await put("data/after")],
    ];
    let seq = 0;
    for (const ops of commits) {
      await env.store.append(
        commitOf({ seq: ++seq, partition: PARTITION, namespace: "", ops }),
      );
    }
    const readModel = env.openReadModel();
    try {
      assertEquals(await readModel.catchUp(signal()), {
        applied: commits.length,
        cursor: commits.length,
      });
      assertEquals(await Deno.readTextFile(join(root, "data", "x")), "data/x");
      assertEquals(
        await Deno.readTextFile(join(root, "data", "d", "e")),
        "data/d/e",
      );
      assertEquals(
        await Deno.readTextFile(join(root, "data", "after")),
        "data/after",
      );
      assertEquals(
        (await readModel.liveRecords("", PARTITION)).map((r) =>
          r.key.toString()
        ),
        ["data/after", "data/d", "data/d/e", "data/x"],
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("read model: a commit's tombstones clear the way for its puts", async () => {
  await withV3Env(async (env) => {
    const root = swampPath(env.repoDir);
    const intent = modelIntent({ kind: "data.save", name: "x", version: 1 });
    const put = (key: string) =>
      putOp({ intent, key: RecordKey.create(key), inline: base64(key) });
    const tombstone = (key: string) =>
      tombstoneOp({ intent, key: RecordKey.create(key) });
    await env.store.append(commitOf({
      seq: 1,
      partition: PARTITION,
      namespace: "",
      ops: [await put("data/x/y"), await put("data/f")],
    }));
    // The put of data/x comes first, but data/x is free only once the
    // tombstone of data/x/y has removed the directory under it; likewise
    // data/f/g needs the file data/f gone.
    await env.store.append(commitOf({
      seq: 2,
      partition: PARTITION,
      namespace: "",
      ops: [
        await put("data/x"),
        tombstone("data/x/y"),
        await put("data/f/g"),
        tombstone("data/f"),
      ],
    }));
    const readModel = env.openReadModel();
    try {
      assertEquals(await readModel.catchUp(signal()), {
        applied: 2,
        cursor: 2,
      });
      assertEquals(await Deno.readTextFile(join(root, "data", "x")), "data/x");
      assertEquals(
        await Deno.readTextFile(join(root, "data", "f", "g")),
        "data/f/g",
      );
      assertEquals(
        (await readModel.liveRecords("", PARTITION)).map((r) =>
          r.key.toString()
        ),
        ["data/f/g", "data/x"],
      );
    } finally {
      await readModel.close();
    }
  });
});

Deno.test({
  name:
    "read model: refuses a key a symlink in the cache routes into the state directory",
  // Creating a symlink needs privileges on Windows.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withV3Env(async (env) => {
      const root = swampPath(env.repoDir);
      await Deno.mkdir(join(root, "data"), { recursive: true });
      // data/up leads back to .swamp, so data/up/_read_model_v3/... lands in
      // the state directory although the key starts with a synced segment.
      await Deno.symlink(root, join(root, "data", "up"), { type: "dir" });
      const intent = modelIntent({ kind: "data.save", name: "x", version: 1 });
      await env.store.append(commitOf({
        seq: 1,
        partition: PARTITION,
        namespace: "",
        ops: [
          await putOp({
            intent,
            key: RecordKey.create(
              `data/up/_read_model_v3/${READ_MODEL_LOCK_FILE}`,
            ),
            inline: base64("evil"),
          }),
        ],
      }));
      const readModel = env.openReadModel();
      try {
        assertEquals(await readModel.catchUp(signal()), {
          applied: 1,
          cursor: 1,
        });
        assertNotEquals(
          await Deno.readTextFile(join(env.stateDir, READ_MODEL_LOCK_FILE)),
          "evil",
        );
      } finally {
        await readModel.close();
      }
    });
  },
});

for (const at of ["directory", "file"] as const) {
  Deno.test({
    name:
      `read model: a ${at} symlink leading out of the cache fails the commit, after keys in the same page resolved its parent (swamp-club#3337)`,
    // Creating a symlink needs privileges on Windows.
    ignore: Deno.build.os === "windows",
    fn: async () => {
      await withV3Env(async (env) => {
        const root = swampPath(env.repoDir);
        const outside = join(env.dir, "outside");
        await Deno.mkdir(outside);
        await Deno.writeTextFile(join(outside, "raw"), "untouched");
        const base = join(root, "data", MODEL_TYPE.normalized, MODEL_ID);
        await Deno.mkdir(join(base, "b"), { recursive: true });
        if (at === "directory") {
          await Deno.symlink(outside, join(base, "a"), { type: "dir" });
        } else {
          await Deno.symlink(join(outside, "raw"), join(base, "b", "raw"), {
            type: "file",
          });
        }
        const keyOf = (name: string) =>
          RecordKey.create(
            `data/${MODEL_TYPE.normalized}/${MODEL_ID}/${name}/raw`,
          );
        const put = (name: string) =>
          putOp({
            intent: modelIntent({ kind: "data.save", name, version: 1 }),
            key: keyOf(name),
            inline: base64("evil"),
          });
        // Two keys beside the symlink come first, so the model's directory
        // is already resolved when the symlink's key is checked.
        for (
          const [seq, names] of [[1, ["c", "d"]], [2, [
            at === "directory" ? "a" : "b",
          ]]] as const
        ) {
          await env.store.append(commitOf({
            seq,
            partition: PARTITION,
            namespace: "",
            ops: await Promise.all(names.map(put)),
          }));
        }
        const readModel = env.openReadModel();
        try {
          const error = await assertRejects(
            () => readModel.catchUp(signal()),
            ReadModelApplyError,
          );
          assertEquals(error.seq, 2);
          assertInstanceOf(error.cause, PathTraversalError);
        } finally {
          await readModel.close();
        }
        assertEquals(
          await Deno.readTextFile(join(outside, "raw")),
          "untouched",
        );
        assertEquals([...Deno.readDirSync(outside)].length, 1);
        assertEquals(await Deno.readTextFile(join(base, "c", "raw")), "evil");
      });
    },
  });
}

Deno.test("read model: a missing chunk makes its record unreadable, not the commit, until the chunk is stored (swamp-club#3617)", async () => {
  await withV3Env(async (env) => {
    const blob = await env.chunkStore.write(SOLO_NAMESPACE, LARGE, signal());
    const firstPart = blob.parts![0].sha256;
    await env.storage.delete("_default", firstPart, signal());
    await env.store.append(commitOf({
      seq: 1,
      partition: PARTITION,
      namespace: "",
      ops: [
        await putOp({
          intent: modelIntent({ kind: "data.save", name: "a", version: 1 }),
          key: dataKey("a", 1),
          blob,
        }),
      ],
    }));
    const path = join(
      swampPath(env.repoDir),
      ...dataKey("a", 1).toString().split("/"),
    );
    let now = new Date("2026-10-19T00:00:00Z");
    const readModel = env.openReadModel({ clock: () => now });
    try {
      assertEquals(await readModel.catchUp(signal()), {
        applied: 1,
        cursor: 1,
      });
      assertEquals((await readModel.chunksInUse("")).size, blob.parts!.length);
      const record = await readModel.unreadableRecord(
        "",
        dataKey("a", 1).toString(),
      );
      assertEquals(record?.chunk, firstPart);
      assertEquals(record?.reason, "missing");
      await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
      assertEquals(
        (await readModel.unreadableRecordsUnder("", "data")).map((r) =>
          r.recordKey
        ),
        [dataKey("a", 1).toString()],
      );
      assertEquals(await readModel.unreadableRecordsUnder("", "outputs"), []);

      // Once the chunk is stored, a catch-up past the retry interval (this
      // storage cannot read sizes) writes it.
      await env.chunkStore.write(SOLO_NAMESPACE, LARGE, signal());
      now = new Date(now.getTime() + 2 * 60 * 60 * 1000);
      assertEquals(await readModel.catchUp(signal()), {
        applied: 0,
        cursor: 1,
      });
      assertEquals(await Deno.readFile(path), LARGE);
      assertEquals(
        await readModel.unreadableRecord("", dataKey("a", 1).toString()),
        undefined,
      );
    } finally {
      await readModel.close();
    }
    // A closed read model lists nothing, as a command shutting down reads.
    assertEquals(await readModel.unreadableRecordsUnder("", "data"), []);
  });
});

Deno.test("read model: a chunk of the wrong bytes is recorded as the damaged chunk the read named, without reading the parts again (swamp-club#3617)", async () => {
  await withV3Env(async (env) => {
    const blob = await env.chunkStore.write(SOLO_NAMESPACE, LARGE, signal());
    const damaged = blob.parts![1].sha256;
    await Deno.writeFile(
      join(
        env.dir,
        "datastore",
        "_blobs",
        "_default",
        "sha256",
        damaged.slice(0, 2),
        damaged,
      ),
      new Uint8Array(blob.parts![1].size),
    );
    await env.store.append(commitOf({
      seq: 1,
      partition: PARTITION,
      namespace: "",
      ops: [
        await putOp({
          intent: modelIntent({ kind: "data.save", name: "a", version: 1 }),
          key: dataKey("a", 1),
          blob,
        }),
      ],
    }));
    class SpyChunkStore extends ChunkStore {
      verifies = 0;
      override verifyParts<P extends BlobPart>(
        namespace: Parameters<ChunkStore["verifyParts"]>[0],
        parts: readonly P[],
        abort: AbortSignal,
      ): Promise<P[]> {
        this.verifies++;
        return super.verifyParts(namespace, parts, abort);
      }
    }
    const chunkStore = new SpyChunkStore(env.storage);
    const readModel = env.openReadModel({ chunkStore });
    try {
      await readModel.catchUp(signal());
      const record = await readModel.unreadableRecord(
        "",
        dataKey("a", 1).toString(),
      );
      assertEquals(record?.chunk, damaged);
      assertEquals(record?.reason, "damaged");
      assertEquals(chunkStore.verifies, 0);
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("read model: refuses a blob still in a pre-v3 layout", async () => {
  await withV3Env(async (env) => {
    const ref = await env.chunkStore.write(SOLO_NAMESPACE, LARGE, signal());
    const legacy = BlobRef.create({
      sha256: ref.sha256,
      size: ref.size,
      parts: ref.parts,
      legacyKey: RecordKey.create("data/legacy/raw"),
    });
    await env.store.append(commitOf({
      seq: 1,
      partition: PARTITION,
      namespace: "",
      ops: [
        await putOp({
          intent: modelIntent({ kind: "data.save", name: "a", version: 1 }),
          key: dataKey("a", 1),
          blob: legacy,
        }),
      ],
    }));
    const readModel = env.openReadModel();
    try {
      const error = await assertRejects(
        () => readModel.catchUp(signal()),
        ReadModelApplyError,
      );
      assertStringIncludes(error.message, "pre-v3 layout");
    } finally {
      await readModel.close();
    }
  });
});

Deno.test("read model: every call after close rejects", async () => {
  await withV3Env(async (env) => {
    const readModel = env.openReadModel();
    await readModel.close();
    await readModel.close();
    await assertRejects(() => readModel.catchUp(signal()), Error, "closed");
    await assertRejects(
      () => readModel.catchUpPartition("", PARTITION, signal()),
      Error,
      "closed",
    );
    await assertRejects(
      () => readModel.liveRecords("", PARTITION),
      Error,
      "closed",
    );
    await assertRejects(() => readModel.chunksInUse(""), Error, "closed");
  });
});

Deno.test("read model: a same-boot catalog reset keeps a file tombstoned in this boot and written again uncommitted (swamp-club#3617)", async () => {
  await withV3Env(async (env) => {
    const reader = () =>
      env.openReadModel({
        bootIdentity: () => Promise.resolve("boot-id:1"),
      });
    const path = join(
      swampPath(env.repoDir),
      ...dataKey("a", 1).toString().split("/"),
    );
    await env.store.append(commitOf({
      seq: 1,
      partition: PARTITION,
      namespace: "",
      ops: [await savePut("a", 1)],
    }));
    let readModel = reader();
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    await env.store.append(commitOf({
      seq: 2,
      partition: PARTITION,
      namespace: "",
      ops: [deleteVersion("a", 1)],
    }));
    readModel = reader();
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    await env.store.compactHistory(Number.MAX_SAFE_INTEGER);
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, "uncommitted");
    const catalog = new CatalogStore(catalogV3Path(env));
    catalog.invalidate();
    catalog.close();
    readModel = reader();
    try {
      assertEquals((await readModel.catchUp(signal())).cursor, 2);
    } finally {
      await readModel.close();
    }
    // Its removal this boot stays done: only files the state showed
    // present were removal candidates.
    assertEquals(await Deno.readTextFile(path), "uncommitted");
  });
});

Deno.test("read model: the check after a reboot reads the commit at a mark once for every inline file it rewrites from it (swamp-club#3617)", async () => {
  await withV3Env(async (env) => {
    await env.store.append(commitOf({
      seq: 1,
      partition: PARTITION,
      namespace: "",
      ops: [await savePut("a", 1), await savePut("b", 1)],
    }));
    let boot = "boot-id:1";
    let markReads = 0;
    const store = new Proxy(env.store, {
      get(target, property) {
        if (property === "changesSince") {
          return (after: number, limit: number) => {
            if (limit === 1) markReads++;
            return target.changesSince(after, limit);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const reader = () =>
      env.openReadModel({
        commitStore: store,
        bootIdentity: () => Promise.resolve(boot),
      });
    let readModel = reader();
    try {
      await readModel.catchUp(signal());
    } finally {
      await readModel.close();
    }
    const paths = ["a", "b"].map((name) =>
      join(swampPath(env.repoDir), ...dataKey(name, 1).toString().split("/"))
    );
    for (const path of paths) await Deno.remove(path);
    boot = "boot-id:2";
    markReads = 0;
    readModel = reader();
    try {
      assertEquals(await readModel.catchUp(signal()), {
        applied: 0,
        cursor: 1,
      });
    } finally {
      await readModel.close();
    }
    assertEquals(await Deno.readTextFile(paths[0]), "a@1");
    assertEquals(await Deno.readTextFile(paths[1]), "b@1");
    assertEquals(markReads, 1);
  });
});

Deno.test("read model: an unreadable-record lookup made during a page waits for it and never sees what the page rolls back (swamp-club#3617)", async () => {
  await withV3Env(async (env) => {
    const blob = await env.chunkStore.write(SOLO_NAMESPACE, LARGE, signal());
    await env.storage.delete("_default", blob.parts![0].sha256, signal());
    await env.store.append(commitOf({
      seq: 1,
      partition: PARTITION,
      namespace: "",
      ops: [
        await putOp({
          intent: modelIntent({ kind: "data.save", name: "a", version: 1 }),
          key: dataKey("a", 1),
          blob,
        }),
      ],
    }));
    const key = dataKey("a", 1).toString();
    let lookup: Promise<unknown> | undefined;
    let settledDuringPage = false;
    let failBarrier = true;
    const holder: { readModel?: SqliteReadModel } = {};
    class ReadingBatch extends DurableWriteBatch {
      override async barrier(): Promise<void> {
        if (!failBarrier) return await super.barrier();
        lookup = holder.readModel!.unreadableRecord("", key);
        lookup.then(
          () => settledDuringPage = true,
          () => settledDuringPage = true,
        );
        await super.barrier();
        assertEquals(settledDuringPage, false);
        throw new Error("injected crash at the barrier");
      }
    }
    const readModel = env.openReadModel({
      writeBatch: () => new ReadingBatch(),
    });
    holder.readModel = readModel;
    try {
      await assertRejects(
        () => readModel.catchUp(signal()),
        Error,
        "injected crash",
      );
      assertEquals(await lookup!, undefined);
      failBarrier = false;
      await readModel.catchUp(signal());
      assertEquals(
        (await readModel.unreadableRecord("", key))?.chunk,
        blob.parts![0].sha256,
      );
    } finally {
      await readModel.close();
    }
  });
});

const OTHER_MODEL_ID = "7a2b3c4d-5e6f-4a70-8b8c-9d0e1f2a3b4c";
const OTHER_PARTITION = partitionOf({
  kind: "model",
  type: MODEL_TYPE,
  id: OTHER_MODEL_ID,
});
const OTHER_LATEST = `data/${MODEL_TYPE.normalized}/${OTHER_MODEL_ID}/x/latest`;

function otherLatestPut(version: number) {
  return putOp({
    intent: createIntent({
      kind: "data.save",
      name: "x",
      version,
      model: modelRef(MODEL_TYPE, OTHER_MODEL_ID),
    }),
    key: RecordKey.create(OTHER_LATEST),
    inline: base64(String(version)),
  });
}

// compacted at 2: the other model's second save lies past the point
async function appendTwoPartitions(env: V3Env): Promise<void> {
  const commits: [PartitionKey, Op[]][] = [
    [PARTITION, [await savePut("a", 1), versionOp("a", 1)]],
    [OTHER_PARTITION, [await otherLatestPut(1)]],
    [PARTITION, [await savePut("b", 1), versionOp("b", 1)]],
    [OTHER_PARTITION, [await otherLatestPut(2)]],
  ];
  const seqs = new Map<PartitionKey, number>();
  for (const [partition, ops] of commits) {
    const seq = (seqs.get(partition) ?? 0) + 1;
    seqs.set(partition, seq);
    await env.store.append(commitOf({ seq, partition, namespace: "", ops }));
  }
  await env.store.compactHistory(2);
}

Deno.test("read model: a reader never replays over a live writer that left the index incomplete with a base load of its own (swamp-club#4277)", async () => {
  await withV3Env(async (env) => {
    await appendTwoPartitions(env);
    const WRITER_PID = 1_000_001;
    const writer = env.openReadModel({ pid: WRITER_PID });
    const reader = env.openReadModel({ pid: 1_000_002 });
    try {
      await writer.catchUpPartition("", PARTITION, signal());
      // the writer's command, still running, writes past every commit
      const latest = join(swampPath(env.repoDir), ...OTHER_LATEST.split("/"));
      await Deno.writeTextFile(latest, "3");
      assertEquals(
        await reader.catchUpUnlessComplete(signal(), 1_000, WRITER_PID),
        false,
        "the reader read the files as they are",
      );
      assertEquals(await Deno.readTextFile(latest), "3");
    } finally {
      await writer.close();
      await reader.close();
    }
  });
});

Deno.test("read model: an index another process left incomplete is still caught up while a different process writes the checkout (swamp-club#4277)", async () => {
  await withV3Env(async (env) => {
    await appendTwoPartitions(env);
    const gone = env.openReadModel({ pid: 1_000_003 });
    try {
      await gone.catchUpPartition("", PARTITION, signal());
    } finally {
      await gone.close();
    }
    const latest = join(swampPath(env.repoDir), ...OTHER_LATEST.split("/"));
    const reader = env.openReadModel({ pid: 1_000_002 });
    try {
      assertEquals(
        await reader.catchUpUnlessComplete(signal(), 1_000, 1_000_001),
        true,
      );
    } finally {
      await reader.close();
    }
    assertEquals(await Deno.readTextFile(latest), "2");
  });
});

const OUTSIDE_RESET = "outside the read model";

function outsideResetWarnings(
  logs: readonly { level: string; text: string }[],
): string[] {
  return logs
    .filter((log) =>
      log.level === "warning" && log.text.includes(OUTSIDE_RESET)
    )
    .map((log) => log.text);
}

Deno.test("read model: a catalog invalidated outside it is still replayed in full, with a warning and a marked span (swamp-club#4387)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    const commits = await appendScenario(env);
    const readModel = env.openReadModel();
    try {
      assertEquals((await readModel.catchUp(signal())).applied, commits);
      const outside = new CatalogStore(catalogV3Path(env));
      outside.invalidate();
      outside.close();
      let applied = -1;
      const logs = await captureLogs(async () => {
        await withCapturedSpans(async (spans) => {
          applied = (await readModel.catchUp(signal())).applied;
          assertEquals(
            spans.filter((span) =>
              span.attributes["swamp.datastore.v3.readmodel.outside_reset"] ===
                1
            ).length,
            1,
          );
        });
      });
      assertEquals(applied, commits);
      assertEquals(outsideResetWarnings(logs).length, 1);
    } finally {
      await readModel.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a replay after an outside invalidate, stopped part way, resumes from its cursor without a second reset (swamp-club#6306)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    const commits = await appendScenario(env);
    const first = env.openReadModel();
    try {
      assertEquals((await first.catchUp(signal())).applied, commits);
    } finally {
      await first.close();
    }
    const outside = new CatalogStore(catalogV3Path(env));
    outside.invalidate();
    outside.close();

    const control = { pages: 0, at: 3 };
    const cut = env.openReadModel({
      pageSize: 1,
      writeBatch: () => new CrashAtPageBatch(control),
    });
    let stoppedAt = -1;
    try {
      const logs = await captureLogs(async () => {
        await assertRejects(
          () => cut.catchUp(signal()),
          Error,
          "injected crash",
        );
      });
      assertEquals(outsideResetWarnings(logs).length, 1);
      stoppedAt = cut.cursor();
    } finally {
      await cut.close();
    }
    assert(stoppedAt > 0 && stoppedAt < commits, `stopped at ${stoppedAt}`);

    const resumed = env.openReadModel();
    try {
      const logs = await captureLogs(async () => {
        assertEquals(await resumed.catchUp(signal()), {
          applied: commits - stoppedAt,
          cursor: commits,
        });
      });
      assertEquals(outsideResetWarnings(logs), []);
    } finally {
      await resumed.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a first open, a recovery and a pending replay reset without the outside-reset warning (swamp-club#4387)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    const commits = await appendScenario(env);
    const readModel = env.openReadModel();
    try {
      const logs = await captureLogs(async () => {
        assertEquals((await readModel.catchUp(signal())).applied, commits);
        await readModel.recover("", {
          since: 0,
          admits: () => true,
          signal: signal(),
        });
        readModel.markReplayPending();
        assertEquals((await readModel.catchUp(signal())).applied, commits);
        assertEquals((await readModel.catchUp(signal())).applied, 0);
      });
      assertEquals(outsideResetWarnings(logs), []);
    } finally {
      await readModel.close();
    }
    assertEquals(await observe(env), clean);
  });
});

Deno.test("read model: a replay marked pending survives a process that stops before its catch-up (swamp-club#4387)", async () => {
  const clean = await cleanResult();
  await withV3Env(async (env) => {
    const commits = await appendScenario(env);
    const first = env.openReadModel();
    try {
      assertEquals((await first.catchUp(signal())).applied, commits);
      first.markReplayPending();
    } finally {
      await first.close();
    }
    const next = env.openReadModel();
    try {
      const logs = await captureLogs(async () => {
        assertEquals((await next.catchUp(signal())).applied, commits);
      });
      assertEquals(outsideResetWarnings(logs), []);
    } finally {
      await next.close();
    }
    assertEquals(await observe(env), clean);
  });
});

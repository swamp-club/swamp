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

import "../src/domain/models/models.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { SqliteReadModel } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { SqliteCommitOutbox } from "../src/infrastructure/datastore_v3/sqlite_commit_outbox.ts";
import { TouchedScopeJournal } from "../src/infrastructure/datastore_v3/touched_scope_journal.ts";
import { partitionOf } from "../src/domain/datastore_v3/partition_key.ts";
import { assertCheckoutsAgree } from "./usecase_v3_fixtures.ts";
import type { LocalWriterMessage } from "./v3_local_writer_host.ts";
import {
  assertSavesInOrder,
  dataFilesOf,
  droppedWorkTest,
  latestCount,
  Process,
  refuseData,
  savesData,
  seeded,
} from "./v3_dropped_work_fixtures.ts";

const FIRST_VERSION = ["1/metadata.yaml", "1/raw", "latest"];
const TWO_VERSIONS = [
  "1/metadata.yaml",
  "1/raw",
  "2/metadata.yaml",
  "2/raw",
  "latest",
];

/** fails a restore once it has put back half of what it was given */
class RestoreFault implements Disposable {
  readonly #original = SqliteReadModel.prototype.restoreDropped;
  failed = 0;
  fails = true;

  constructor() {
    // deno-lint-ignore no-this-alias
    const fault = this;
    const original = this.#original;
    SqliteReadModel.prototype.restoreDropped = async function (
      namespace,
      partition,
      paths,
      options,
    ) {
      if (!fault.fails) {
        return await original.call(this, namespace, partition, paths, options);
      }
      fault.failed++;
      const half = paths.slice(0, Math.floor(paths.length / 2));
      await original.call(this, namespace, partition, half, options);
      throw new Error("the disk failed half way");
    };
  }

  [Symbol.dispose](): void {
    SqliteReadModel.prototype.restoreDropped = this.#original;
  }
}

for (const end of ["refused", "failed", "discarded"] as const) {
  for (const next of ["the same process", "another process"] as const) {
    droppedWorkTest(
      `a run ${end}, then a write from ${next}, builds on the last commit`,
      async (repos, datastorePath, fault) => {
        const type = repos.modelType.normalized;
        using a = new Process("a");
        using c = new Process("c");
        using b = new Process("b");
        await a.open(repos.repoA, type);
        const modelId = await seeded(a);
        await c.open(repos.repoA, type);
        if (end === "refused") refuseData(fault);
        else fault.refuses = savesData;
        const save = { model: "m", modelId, data: "d", actions: ["save"] };
        a.send({
          ...save,
          kind: "steps",
          id: "dropped",
          actions: ["save"],
          discard: end === "discarded",
        });
        assert(await a.ended("dropped") !== undefined, "the run failed");
        assert(fault.failed > 0, "a commit was refused");
        assertEquals(await dataFilesOf(repos.repoA, modelId), FIRST_VERSION);
        fault.refuses = () => false;

        const writer = next === "the same process" ? a : c;
        writer.send({ ...save, kind: "steps", id: "next", actions: ["save"] });
        assertEquals(await writer.ended("next"), undefined);
        assertEquals(writer.counts("next"), [2]);
        await b.open(repos.repoB, type);
        assertEquals(await latestCount(b, modelId, "b"), 2);
        for (const process of [a, c, b]) await process.close();
        assertEquals(await assertSavesInOrder(datastorePath), 2);
        await assertCheckoutsAgree(repos, datastorePath, end);
      },
    );
  }
}

for (const where of ["the same process", "another process"] as const) {
  droppedWorkTest(
    `putting one behavior back leaves the open write of another, in ${where}, alone`,
    async (repos, datastorePath, fault) => {
      const type = repos.modelType.normalized;
      using a = new Process("a");
      using c = new Process("c");
      using b = new Process("b");
      await a.open(repos.repoA, type);
      const modelId = await seeded(a);
      const write = {
        kind: "write",
        model: "other",
        data: "d",
        lock: true,
      } as const;
      a.send({ ...write, id: "first" });
      const other = (await a.written("first")).modelId;
      await c.open(repos.repoA, type);
      const sibling = where === "the same process" ? a : c;
      sibling.send({ ...write, id: "slow", pause: true });
      await sibling.paused("slow");
      assertEquals(await dataFilesOf(repos.repoA, other), TWO_VERSIONS);

      refuseData(fault, modelId);
      a.send({
        kind: "steps",
        id: "a",
        model: "m",
        data: "d",
        actions: ["save"],
      });
      assert(await a.ended("a") !== undefined, "the run was refused");
      fault.refuses = () => false;
      assertEquals(await dataFilesOf(repos.repoA, modelId), FIRST_VERSION);
      assertEquals(await dataFilesOf(repos.repoA, other), TWO_VERSIONS);

      sibling.send({ kind: "resume", id: "slow" });
      assertEquals((await sibling.written("slow")).count, 2);
      await b.open(repos.repoB, type);
      assertEquals(await latestCount(b, other, "b"), 2);
      for (const process of [a, c, b]) await process.close();
      await assertCheckoutsAgree(repos, datastorePath, where);
    },
  );
}

droppedWorkTest(
  "a write after a refused one in the same step is refused, and the next step builds on the last commit",
  async (repos, datastorePath, fault) => {
    const type = repos.modelType.normalized;
    using a = new Process("a");
    using c = new Process("c");
    await a.open(repos.repoA, type);
    const modelId = await seeded(a);
    refuseData(fault);
    const refuses = fault.refuses;
    // only the first: a later commit would land if it were sent
    fault.refuses = (commit) => fault.failed === 0 && refuses(commit);
    a.send({
      kind: "write",
      id: "w",
      model: "m",
      data: "d",
      lock: true,
      checkpointed: true,
    });
    const failure = await a.written("w").then(() => "", (error) => `${error}`);
    assertStringIncludes(failure, "WriteAfterRefusalError");
    assertEquals(await assertSavesInOrder(datastorePath), 1);

    await c.open(repos.repoA, type);
    c.send({ kind: "write", id: "next", model: "m", data: "d", lock: true });
    assertEquals((await c.written("next")).count, 2);
    await c.close();
    assertEquals(await assertSavesInOrder(datastorePath), 2);
    assertEquals(await latestCountOf(repos.repoB, type, modelId), 2);
  },
);

droppedWorkTest(
  "a restore that fails half way stops the next holder until one succeeds",
  async (repos, datastorePath, fault) => {
    const type = repos.modelType.normalized;
    using a = new Process("a");
    using c = new Process("c");
    await a.open(repos.repoA, type);
    const modelId = await seeded(a);
    await c.open(repos.repoA, type);
    const run = (id: string) =>
      ({
        kind: "steps",
        id,
        model: "m",
        modelId,
        data: "d",
        actions: ["save"],
      }) as const;
    refuseData(fault);
    using restore = new RestoreFault();
    a.send(run("dropped"));
    assert(await a.ended("dropped") !== undefined, "the run was refused");
    fault.refuses = () => false;
    assertEquals(restore.failed, 1);

    c.send(run("stopped"));
    assertStringIncludes(
      await c.ended("stopped") ?? "",
      "DroppedWritesNotRestoredError",
    );
    assertEquals(c.counts("stopped"), []);
    assertEquals(await assertSavesInOrder(datastorePath), 1);

    restore.fails = false;
    c.send(run("next"));
    assertEquals(await c.ended("next"), undefined);
    assertEquals(c.counts("next"), [2]);
    for (const process of [a, c]) await process.close();
    assertEquals(await assertSavesInOrder(datastorePath), 2);
    await assertCheckoutsAgree(repos, datastorePath, "after the failure");
  },
);

droppedWorkTest(
  "a drop is not put back over a write another run holds uncommitted without the lock, and the next holder waits for it",
  async (repos, datastorePath, fault) => {
    const type = repos.modelType.normalized;
    using a = new Process("a");
    using c = new Process("c");
    await a.open(repos.repoA, type);
    const modelId = await seeded(a);
    await c.open(repos.repoA, type);
    // as a read run saves its resource
    c.send({ kind: "write", id: "read", model: "m", data: "d", pause: true });
    await c.paused("read");
    const run = (id: string) =>
      ({
        kind: "steps",
        id,
        model: "m",
        modelId,
        data: "d",
        actions: ["save"],
      }) as const;
    refuseData(fault);
    a.send(run("dropped"));
    assert(await a.ended("dropped") !== undefined, "the run was refused");
    fault.refuses = () => false;
    const files = await dataFilesOf(repos.repoA, modelId);
    assert(files.includes("2/raw"), "the open write keeps its files");

    a.send(run("stopped"));
    assertStringIncludes(
      await a.ended("stopped") ?? "",
      "another run is still writing the same data",
    );
    assertEquals(a.counts("stopped"), []);

    c.send({ kind: "resume", id: "read" });
    assertEquals((await c.written("read")).count, 2);
    a.send(run("next"));
    assertEquals(await a.ended("next"), undefined);
    assertEquals(a.counts("next"), [3]);
    for (const process of [a, c]) await process.close();
    assertEquals(await assertSavesInOrder(datastorePath), 3);
    await assertCheckoutsAgree(repos, datastorePath, "after the read");
  },
);

droppedWorkTest(
  "a drop the journal could not record is still put back by the process that made it",
  async (repos, datastorePath, fault) => {
    using a = new Process("a");
    await a.open(repos.repoA, repos.modelType.normalized);
    const modelId = await seeded(a);
    refuseData(fault);
    const record = TouchedScopeJournal.prototype.recordDropped;
    TouchedScopeJournal.prototype.recordDropped = () => {
      throw new Error("the disk is full");
    };
    try {
      a.send({
        kind: "steps",
        id: "a",
        model: "m",
        data: "d",
        actions: ["save"],
      });
      assert(await a.ended("a") !== undefined, "the run was refused");
    } finally {
      TouchedScopeJournal.prototype.recordDropped = record;
    }
    fault.refuses = () => false;
    assertEquals(await dataFilesOf(repos.repoA, modelId), FIRST_VERSION);
    a.send({
      kind: "steps",
      id: "n",
      model: "m",
      data: "d",
      actions: ["save"],
    });
    assertEquals(await a.ended("n"), undefined);
    assertEquals(a.counts("n"), [2]);
    await a.close();
    assertEquals(await assertSavesInOrder(datastorePath), 2);
  },
);

for (const whose of ["another behavior", "the behavior"] as const) {
  droppedWorkTest(
    `an unreadable outbox entry of ${whose} ${
      whose === "the behavior" ? "keeps" : "does not keep"
    } a drop in the checkout`,
    async (repos, _datastorePath, fault) => {
      using a = new Process("a");
      await a.open(repos.repoA, repos.modelType.normalized);
      const modelId = await seeded(a);
      refuseData(fault);
      const entries = SqliteCommitOutbox.prototype.entries;
      SqliteCommitOutbox.prototype.entries = async function () {
        const listing = await entries.call(this);
        const id = whose === "the behavior" ? modelId : crypto.randomUUID();
        return {
          ...listing,
          unreadable: [{
            key: {
              namespace: "",
              partition: partitionOf({
                kind: "model",
                type: repos.modelType,
                id,
              }).toString(),
              txnId: crypto.randomUUID(),
            },
            detail: "torn",
          }],
        };
      };
      try {
        a.send({
          kind: "steps",
          id: "a",
          model: "m",
          data: "d",
          actions: ["save"],
        });
        assert(await a.ended("a") !== undefined, "the run was refused");
        assertEquals(
          await dataFilesOf(repos.repoA, modelId),
          whose === "the behavior" ? TWO_VERSIONS : FIRST_VERSION,
        );
      } finally {
        SqliteCommitOutbox.prototype.entries = entries;
      }
      fault.refuses = () => false;
      await a.close();
    },
  );
}

droppedWorkTest(
  "a reader in another process never finds the data missing while a drop is put back",
  async (repos, _datastorePath, fault) => {
    const type = repos.modelType.normalized;
    using a = new Process("a");
    using reader = new Process("reader");
    await a.open(repos.repoA, type);
    const modelId = await seeded(a);
    await reader.open(repos.repoA, type);
    refuseData(fault);
    for (let round = 0; round < 5; round++) {
      a.send({
        kind: "steps",
        id: `r${round}`,
        model: "m",
        data: "d",
        actions: ["save"],
      });
      let ended = false;
      const run = a.ended(`r${round}`).finally(() => ended = true);
      for (let read = 0; !ended; read++) {
        const id = `${round}-${read}`;
        reader.send({ kind: "read", id, modelId, data: "d" });
        const { content } = await reader.seen(
          (m): m is Extract<LocalWriterMessage, { read: string }> =>
            "read" in m && m.read === id,
          `read ${id}`,
        );
        assert(content !== null, `read ${id} found nothing`);
        // the dropped version may show until it goes, never part of one
        assert([1, 2].includes(JSON.parse(content).count), content);
      }
      assert(await run !== undefined, "the run was refused");
      assertEquals(await latestCount(reader, modelId, `after ${round}`), 1);
    }
    for (const process of [a, reader]) await process.close();
  },
);

async function latestCountOf(
  repoDir: string,
  type: string,
  modelId: string,
): Promise<number | null> {
  using process = new Process("reads");
  await process.open(repoDir, type);
  const count = await latestCount(process, modelId, "latest");
  await process.close();
  return count;
}

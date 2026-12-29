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

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  READ_MODEL_STATE_SCHEMA_VERSION,
  ReadModelState,
} from "./read_model_state.ts";
import type { CompactedBaseEntry } from "../../domain/datastore_v3/commit_store.ts";
import { DataMetadataSchema } from "../../domain/data/data_metadata.ts";
import {
  metadata,
  modelPartition,
} from "../../domain/datastore_v3/v3_test_helpers.ts";

async function withStatePath(
  fn: (path: string) => Promise<void> | void,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-read-model-state-" });
  try {
    await fn(join(dir, "_read_model_v3.db"));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

Deno.test("ReadModelState.configBase: keeps the first base a commit recorded across reopens and resets, until the definition is loaded or committed (swamp-club#4097)", async () => {
  const P = "config--workflow--deploy";
  const K = "config/workflows/workflow-deploy.yaml";
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    try {
      assertEquals(state.configBase("", P, K), undefined);
      state.recordConfigBase("", P, K, "a".repeat(64));
      state.recordConfigBase("", P, K, "b".repeat(64));
      assertEquals(state.configBase("", P, K), { sha256: "a".repeat(64) });
      state.reset(3, true);
    } finally {
      state.close();
    }
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.configBase("", P, K), { sha256: "a".repeat(64) });
      assertEquals(reopened.configBase("team", P, K), undefined);
      reopened.clearConfigBases("", P, K);
      assertEquals(reopened.configBase("", P, K), undefined);
      reopened.recordConfigBase("", P, K, undefined);
      assertEquals(reopened.configBase("", P, K), "absent");
      reopened.clearConfigBases("", P);
      assertEquals(reopened.configBase("", P, K), undefined);
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ReadModelState.stampFilterInputs: stamps the first inputs, keeps them against later ones, and a reset never clears them (swamp-club#3691)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    try {
      assertEquals(state.filterInputs(), undefined);
      assertEquals(state.stampFilterInputs('{"a":1}'), '{"a":1}');
      assertEquals(state.stampFilterInputs('{"a":2}'), '{"a":1}');
      state.reset(3, true);
      assertEquals(state.filterInputs(), '{"a":1}');
      assertEquals(state.catalogGeneration(), 3);
    } finally {
      state.close();
    }
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.filterInputs(), '{"a":1}');
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ReadModelState: a schema-5 state migrates to the checkout filter table, keeping its progress (swamp-club#3691)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    state.reset(7);
    state.close();
    const db = new DatabaseSync(path);
    db.exec("DROP TABLE checkout_filter; PRAGMA user_version=5");
    db.close();

    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.catalogGeneration(), 7);
      assertEquals(reopened.filterInputs(), undefined);
      assertEquals(reopened.stampFilterInputs("x"), "x");
    } finally {
      reopened.close();
    }
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      assertEquals(
        (check.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }).user_version,
        READ_MODEL_STATE_SCHEMA_VERSION,
      );
    } finally {
      check.close();
    }
    assertEquals(READ_MODEL_STATE_SCHEMA_VERSION, 13);
  });
});

Deno.test("ReadModelState.liveRecord: records who wrote each record, and a schema-7 row reads as unknown (swamp-club#3922)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    const apply = (seq: number, key: string, writer: string) =>
      state.recordApplied({
        namespace: "",
        partition: "p",
        seq,
        records: new Map([[key, { sha256: "a".repeat(64), writer }]]),
        versions: new Map(),
      });
    try {
      apply(1, "serve.yaml", "");
      apply(2, "forwarded.yaml", "user:ana");
      assertEquals(state.liveRecord("", "p", "serve.yaml")?.writer, "");
      assertEquals(
        state.liveRecord("", "p", "forwarded.yaml")?.writer,
        "user:ana",
      );
      assertEquals(state.liveRecord("", "p", "absent.yaml"), undefined);
      assertEquals(state.holdsRecordsUnder("", "p"), true);
      assertEquals(state.holdsRecordsUnder("", "q"), false);
    } finally {
      state.close();
    }
    const db = new DatabaseSync(path);
    db.exec(
      "ALTER TABLE live_records DROP COLUMN writer; PRAGMA user_version=7",
    );
    db.close();
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.liveRecord("", "p", "serve.yaml")?.writer, null);
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ReadModelState.presentKeysFoldedTo: keeps in step with applied files, and forgets what a rollback or reset undoes (swamp-club#3939)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    let seq = 0;
    const apply = (files: [string, boolean][]) =>
      state.recordApplied({
        namespace: "",
        partition: "p",
        seq: ++seq,
        records: new Map(),
        versions: new Map(),
        files: new Map(
          files.map((
            [key, present],
          ) => [key, { owner: "p", mark: seq, present }]),
        ),
      });
    const keys = () => [...state.presentKeysFoldedTo("", "data/vpc/1/raw")];
    try {
      apply([["data/vpc/1/raw", true]]);
      assertEquals(keys(), ["data/vpc/1/raw"]);
      apply([["data/VPC/1/raw", true]]);
      assertEquals(keys().toSorted(), ["data/VPC/1/raw", "data/vpc/1/raw"]);
      apply([["data/vpc/1/raw", false]]);
      assertEquals(keys(), ["data/VPC/1/raw"]);
      assertEquals(
        [...state.presentKeysFoldedTo("alpha", "data/vpc/1/raw")],
        [],
      );

      state.beginBatch();
      apply([["data/Vpc/1/raw", true]]);
      assertEquals(keys().toSorted(), ["data/VPC/1/raw", "data/Vpc/1/raw"]);
      state.rollbackBatch();
      seq--;
      assertEquals(keys(), ["data/VPC/1/raw"]);

      state.reset(1);
      assertEquals(keys(), []);
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState.incompletePid: names the process whose reset or base load cleared the complete mark, until a catch-up completes (swamp-club#4277)", async () => {
  await withStatePath((path) => {
    const writer = ReadModelState.open(path, { pid: 41 });
    try {
      assertEquals(writer.incompletePid(), undefined);
      writer.reset(1);
      assertEquals(writer.incompletePid(), 41);
      writer.markComplete();
      assertEquals(writer.incompletePid(), undefined);
      writer.finishLoad(3);
      assertEquals(writer.incompletePid(), 41);
    } finally {
      writer.close();
    }
    const reader = ReadModelState.open(path, { pid: 42 });
    try {
      assertEquals(reader.incompletePid(), 41);
      reader.reset(2);
      assertEquals(reader.incompletePid(), 42);
      reader.markComplete();
      assertEquals(reader.incompletePid(), undefined);
    } finally {
      reader.close();
    }
  });
});

function baseEntries(names: number): CompactedBaseEntry[] {
  const partition = modelPartition().toString();
  const entries: CompactedBaseEntry[] = [
    { kind: "partition", namespace: "", partition, seq: names },
  ];
  for (let i = 0; i < names; i++) {
    const name = `name-${i}`;
    const key = `data/${name}/1/raw`;
    const meta = DataMetadataSchema.parse(metadata(name, 1));
    entries.push(
      {
        kind: "record",
        namespace: "",
        partition,
        key,
        record: { sha256: "a".repeat(64), content: { inline: "eA==" } },
      },
      {
        kind: "version",
        namespace: "",
        partition,
        version: { version: 1, metadata: meta },
      },
      { kind: "catalog-row", namespace: "", partition, metadata: meta },
      { kind: "forward", namespace: "", partition, name, to: `${name}-new` },
      {
        kind: "file",
        namespace: "",
        key,
        ownership: { owner: partition, mark: 1, present: true },
      },
    );
  }
  return entries;
}

Deno.test("ReadModelState.stageBase: prepares no statement however many entries it stages", async () => {
  for (const names of [5, 100]) {
    await withStatePath((path) => {
      const state = ReadModelState.open(path);
      try {
        const prepare = DatabaseSync.prototype.prepare;
        let prepared = 0;
        DatabaseSync.prototype.prepare = function (
          this: DatabaseSync,
          ...args: Parameters<typeof prepare>
        ) {
          prepared++;
          return prepare.apply(this, args);
        };
        try {
          state.stageBase(baseEntries(names));
        } finally {
          DatabaseSync.prototype.prepare = prepare;
        }
        assertEquals(prepared, 0);
        assertEquals(state.stagedFiles().length, names);
        assertEquals(state.loadCatalogNames().length, names);
        assertEquals(
          state.loadContent("", "data/name-0/1/raw"),
          { inline: "eA==" },
        );
      } finally {
        state.close();
      }
    });
  }
});

Deno.test("ReadModelState: a base load's per-file and per-name reads and its done list prepare no statement however many they read (swamp-club#5122)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    try {
      const names = 20;
      state.stageBase(baseEntries(names));
      const partition = modelPartition().toString();
      const prepare = DatabaseSync.prototype.prepare;
      let prepared = 0;
      DatabaseSync.prototype.prepare = function (
        this: DatabaseSync,
        ...args: Parameters<typeof prepare>
      ) {
        prepared++;
        return prepare.apply(this, args);
      };
      const read: unknown[] = [];
      try {
        for (let i = 0; i < names; i++) {
          const key = `data/name-${i}/1/raw`;
          read.push(
            state.loadContent("", key),
            state.loadFile("", key),
            state.loadCatalogName({
              namespace: "",
              partition,
              name: `name-${i}`,
            }).forward,
          );
          state.markLoadDone([{ namespace: "", record_key: key }], {
            point: 1,
            boot: "b",
          });
        }
      } finally {
        DatabaseSync.prototype.prepare = prepare;
      }
      assertEquals(prepared, 0);
      assertEquals(read.slice(0, 3), [
        { inline: "eA==" },
        { owner: partition, mark: 1, present: true },
        "name-0-new",
      ]);
      assertEquals(state.loadDoneCount({ point: 1, boot: "b" }), names);
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState.presentKeyCount: counts a namespace's present keys as presentKeys lists them (swamp-club#4702)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    let seq = 0;
    const apply = (namespace: string, files: [string, boolean][]) =>
      state.recordApplied({
        namespace,
        partition: "p",
        seq: ++seq,
        records: new Map(),
        versions: new Map(),
        files: new Map(
          files.map((
            [key, present],
          ) => [key, { owner: "p", mark: seq, present }]),
        ),
      });
    try {
      assertEquals(state.presentKeyCount(""), 0);
      apply("", [["data/a/1/raw", true], ["data/b/1/raw", true]]);
      apply("team", [["data/c/1/raw", true]]);
      apply("", [["data/a/1/raw", false]]);
      for (const namespace of ["", "team", "other"]) {
        assertEquals(
          state.presentKeyCount(namespace),
          state.presentKeys(namespace).size,
        );
      }
      assertEquals(state.presentKeyCount(""), 1);
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState.loadStage: keeps how far the base at a point was staged and its catalog applied, across a reopen, until a new or finished load clears it; a reset drops only the catalog's place (swamp-club#5234)", async () => {
  await withStatePath((path) => {
    let state = ReadModelState.open(path);
    try {
      assertEquals(state.loadStage(), undefined);
      state.beginLoad();
      state.stageBase(baseEntries(2), { point: 7, next: "cursor-1" });
      assertEquals(state.loadStage(), {
        point: 7,
        next: "cursor-1",
        complete: false,
        catalogDone: 0,
        catalogLast: undefined,
      });
      state.stageBase([], { point: 7, next: undefined });
      state.markCatalogApplied(2, "last-name");
    } finally {
      state.close();
    }
    state = ReadModelState.open(path);
    try {
      assertEquals(state.loadStage(), {
        point: 7,
        next: undefined,
        complete: true,
        catalogDone: 2,
        catalogLast: "last-name",
      });
      assertEquals(state.loadCatalogNames().length, 2, "the staged rows stay");
      state.reset(1);
      assertEquals(state.loadStage()?.catalogDone, 0);
      assertEquals(state.loadStage()?.catalogLast, undefined);
      assertEquals(state.loadStage()?.complete, true);
      state.beginLoad();
      assertEquals(state.loadStage(), undefined);
      state.stageBase(baseEntries(1), { point: 8, next: undefined });
      state.finishLoad(8);
      assertEquals(state.loadStage(), undefined);
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState.shownConfigKeys: lists the config files shown present, and those a reset forgot, but no other key", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    const key = (record_key: string) => ({ namespace: "", record_key });
    try {
      state.recordApplied({
        namespace: "",
        partition: "p",
        seq: 1,
        records: new Map(),
        versions: new Map(),
        files: new Map([
          ["config/a.yaml", { owner: "p", mark: 1, present: true }],
          ["config/gone.yaml", { owner: "p", mark: 1, present: false }],
          ["configs/b.yaml", { owner: "p", mark: 1, present: true }],
          ["data/c/1/raw", { owner: "p", mark: 1, present: true }],
        ]),
      });
      assertEquals(state.shownConfigKeys(), [key("config/a.yaml")]);
      state.reset(2);
      assertEquals(state.shownConfigKeys(), [key("config/a.yaml")]);
      state.markComplete();
      assertEquals(state.shownConfigKeys(), []);
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState.finishLoad: a key left in place stays a removal candidate until the feed is applied", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    const left = { namespace: "", record_key: "config/a.yaml" };
    try {
      state.beginLoad();
      state.stageBase(baseEntries(1), { point: 3, next: undefined });
      state.finishLoad(3, [], undefined, [left]);
      state.beginLoad();
      assertEquals(
        state.loadRemovals().filter((k) => k.record_key === left.record_key),
        [left],
      );
      state.markComplete();
      assertEquals(
        state.loadRemovals().filter((k) => k.record_key === left.record_key),
        [],
      );
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState.loadRemovals: leaves out what this boot removed at this point, lists it again for another boot or point, and a finished load counts it unsynced (swamp-club#5234)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    const a = { namespace: "", record_key: "data/a/1/raw" };
    const b = { namespace: "", record_key: "data/b/1/raw" };
    const resume = { point: 3, boot: "boot-1" };
    try {
      state.recordApplied({
        namespace: "",
        partition: "p",
        seq: 1,
        records: new Map(),
        versions: new Map(),
        files: new Map([
          [a.record_key, { owner: "p", mark: 1, present: true }],
          [b.record_key, { owner: "p", mark: 1, present: true }],
        ]),
      });
      state.beginLoad();
      state.stageBase([], { point: 3, next: undefined });
      assertEquals(state.loadRemovals(resume), [a, b]);
      state.markLoadRemoved([a], resume);
      assertEquals(state.loadRemovals(resume), [b]);
      assertEquals(state.loadRemovedCount(resume), 1);
      assertEquals(state.loadRemovals({ point: 3, boot: "boot-2" }), [a, b]);
      assertEquals(state.loadRemovals({ point: 4, boot: "boot-1" }), [a, b]);
      assertEquals(state.loadRemovals(), [a, b]);
      state.finishLoad(3, [], { keys: [b], boot: "boot-1" });
      assertEquals(state.unsyncedKeys(10), [a, b]);
      assertEquals(state.loadRemovedCount(resume), 0);
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState.markRebuildStarted: keeps why the rebuild began and the sweep's place across a reopen, and clearing or starting again drops them (swamp-club#5234)", async () => {
  await withStatePath((path) => {
    let state = ReadModelState.open(path);
    try {
      state.markRebuildStarted(true, 11, {
        reason: "scope_too_large",
        detail: "120 dirty names",
      });
      state.setSweepCheckpoint(["data", "x"]);
    } finally {
      state.close();
    }
    state = ReadModelState.open(path);
    try {
      assertEquals(state.rebuildInProgress(), {
        resumable: true,
        since: 11,
        reason: { reason: "scope_too_large", detail: "120 dirty names" },
      });
      assertEquals(state.sweepCheckpoint(), ["data", "x"]);
      state.markRebuildStarted(false, 12, { reason: "entry" });
      assertEquals(state.rebuildInProgress(), {
        resumable: false,
        since: 12,
        reason: { reason: "entry" },
      });
      assertEquals(state.sweepCheckpoint(), undefined);
      state.setSweepCheckpoint(["config"]);
      state.clearRebuild();
      assertEquals(state.rebuildInProgress(), undefined);
      assertEquals(state.sweepCheckpoint(), undefined);
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState: a state from before rebuild checkpoints migrates in place, keeping a rebuild in progress and its staged base (swamp-club#5234)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    try {
      state.beginLoad();
      state.stageBase(baseEntries(2));
      state.markRebuildStarted(true, 5);
    } finally {
      state.close();
    }
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "DROP TABLE load_stage; DROP TABLE load_removed; DROP TABLE rebuild_progress;",
      );
      db.exec(`PRAGMA user_version=${READ_MODEL_STATE_SCHEMA_VERSION - 1}`);
    } finally {
      db.close();
    }
    const migrated = ReadModelState.open(path);
    try {
      assertEquals(migrated.rebuildInProgress(), {
        resumable: true,
        since: 5,
      });
      assertEquals(
        migrated.loadStage(),
        undefined,
        "no place, so staging restarts",
      );
      assertEquals(migrated.loadCatalogNames().length, 2);
      assertEquals(migrated.sweepCheckpoint(), undefined);
    } finally {
      migrated.close();
    }
    const read = new DatabaseSync(path, { readOnly: true });
    try {
      assertEquals(
        (read.prepare("PRAGMA user_version").get() as { user_version: number })
          .user_version,
        READ_MODEL_STATE_SCHEMA_VERSION,
      );
    } finally {
      read.close();
    }
  });
});

Deno.test("ReadModelState.reset: an unreadable file's done mark goes with its record, so a rebuild reads it again; other done marks stay (swamp-club#5234)", async () => {
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    const resume = { point: 1, boot: "boot-1" };
    try {
      state.beginLoad();
      state.stageBase(baseEntries(2));
      state.markLoadDone([
        { namespace: "", record_key: "data/name-0/1/raw" },
        { namespace: "", record_key: "data/name-1/1/raw" },
      ], resume);
      state.noteUnreadableAttempts([{
        namespace: "",
        recordKey: "data/name-1/1/raw",
        partition: modelPartition().toString(),
        seq: 0,
        position: 1,
        chunk: "c".repeat(64),
        reason: "missing",
        lastAttempt: new Date(0),
      }]);
      assertEquals(state.loadDoneCount(resume), 2);
      state.reset(1);
      assertEquals(state.loadDoneCount(resume), 1);
      assertEquals(state.loadWrites(resume), [
        { namespace: "", record_key: "data/name-1/1/raw" },
      ]);
    } finally {
      state.close();
    }
  });
});

Deno.test("ReadModelState.queuedLeftovers: kept per namespace across reopens and resets, each removed alone, and the swept flag per namespace with the older global one read as swept (swamp-club#5449)", async () => {
  const P = modelPartition().toString();
  await withStatePath((path) => {
    const state = ReadModelState.open(path);
    try {
      state.addQueuedLeftovers("", [
        { partition: P, name: "out", version: 3 },
        { partition: P, name: "out", version: 4 },
      ]);
      state.addQueuedLeftovers("team", [
        { partition: P, name: "out", version: 3 },
      ]);
      state.addQueuedLeftovers("", [{ partition: P, name: "out", version: 3 }]);
      state.markLeftoversSwept("team");
      state.reset(3);
    } finally {
      state.close();
    }
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.queuedLeftovers(""), [
        { partition: P, name: "out", version: 3 },
        { partition: P, name: "out", version: 4 },
      ]);
      reopened.removeQueuedLeftover("", {
        partition: P,
        name: "out",
        version: 3,
      });
      assertEquals(reopened.queuedLeftovers(""), [
        { partition: P, name: "out", version: 4 },
      ]);
      assertEquals(reopened.queuedLeftovers("team"), [
        { partition: P, name: "out", version: 3 },
      ]);
      // a reset clears the flags, so each namespace sweeps the outbox again
      assertEquals(reopened.leftoversSwept("team"), false);
      reopened.markLeftoversSwept("team");
      assertEquals(reopened.leftoversSwept("team"), true);
      assertEquals(reopened.leftoversSwept(""), false);
    } finally {
      reopened.close();
    }
    // the one flag an older swamp kept covers every namespace
    const db = new DatabaseSync(path);
    try {
      db.prepare(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('queued_leftovers_swept', 1)",
      ).run();
    } finally {
      db.close();
    }
    const legacy = ReadModelState.open(path);
    try {
      assertEquals(legacy.leftoversSwept(""), true);
      assertEquals(legacy.leftoversSwept("other"), true);
    } finally {
      legacy.close();
    }
  });
});

Deno.test("ReadModelState.open: an older swamp's state at the current schema version opens with the queued leftovers table added, its version unchanged (swamp-club#5449)", async () => {
  await withStatePath((path) => {
    ReadModelState.open(path).close();
    const db = new DatabaseSync(path);
    try {
      db.exec("DROP TABLE queued_leftovers");
    } finally {
      db.close();
    }
    const state = ReadModelState.open(path);
    try {
      assertEquals(state.queuedLeftovers(""), []);
    } finally {
      state.close();
    }
    const check = new DatabaseSync(path);
    try {
      assertEquals(
        (check.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }).user_version,
        READ_MODEL_STATE_SCHEMA_VERSION,
      );
    } finally {
      check.close();
    }
  });
});

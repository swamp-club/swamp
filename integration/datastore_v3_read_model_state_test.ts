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

import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { BlobRef } from "../src/domain/datastore_v3/blob_ref.ts";
import { versionOp } from "../src/domain/datastore_v3/v3_test_helpers.ts";
import {
  type AppliedCommit,
  READ_MODEL_STATE_SCHEMA_VERSION,
  ReadModelState,
} from "../src/infrastructure/datastore_v3/read_model_state.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);

async function withState(
  fn: (state: ReadModelState, path: string) => void | Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-read-model-state-" });
  const path = join(dir, "_read_model_v3.db");
  const state = ReadModelState.open(path);
  try {
    await fn(state, path);
  } finally {
    state.close();
    if (Deno.build.os === "windows") {
      // Best-effort: EBUSY can fire when V8 hasn't GC'd native
      // sqlite handles yet. Temp dir is ephemeral, OS reclaims.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

function applied(overrides: Partial<AppliedCommit>): AppliedCommit {
  return {
    namespace: "",
    partition: "p",
    seq: 1,
    records: new Map(),
    versions: new Map(),
    ...overrides,
  };
}

const MULTI = BlobRef.create({
  sha256: B,
  size: 3,
  parts: [{ sha256: C, size: 1 }, { sha256: D, size: 2 }],
});

Deno.test("ReadModelState: starts empty", async () => {
  await withState((state) => {
    assertEquals(state.cursor(), 0);
    assertEquals(state.catalogGeneration(), undefined);
    assertEquals(state.appliedSeq("", "p"), 0);
    assertEquals(state.liveRecords("", "p"), []);
    assertEquals(state.chunksInUse(""), new Set());
  });
});

Deno.test("ReadModelState: records a commit's index, versions, seq and cursor together", async () => {
  await withState((state) => {
    const metadata = versionOp("a", 1).metadata;
    state.recordApplied(applied({
      cursor: 7,
      records: new Map([
        ["data/a/1/raw", { sha256: A }],
        ["data/a/2/raw", { sha256: B, blob: MULTI }],
      ]),
      versions: new Map([["a", {
        put: [{ version: 1, metadata }],
        removed: [],
      }]]),
    }));
    assertEquals(state.cursor(), 7);
    assertEquals(state.appliedSeq("", "p"), 1);
    assertEquals(state.greatestLiveVersion("", "p", "a", new Set()), {
      found: { version: 1, metadata },
      rowsRead: 1,
    });
    assertEquals(
      state.liveRecords("", "p").map((
        r,
      ) => [r.key.toString(), r.sha256, r.content.kind]),
      [["data/a/1/raw", A, "inline"], ["data/a/2/raw", B, "blob"]],
    );
    assertEquals(state.chunksInUse(""), new Set([C, D]));
    assertEquals(state.chunksInUse("other"), new Set());

    state.recordApplied(applied({
      seq: 2,
      cursor: 8,
      records: new Map([["data/a/2/raw", null]]),
      versions: new Map([["a", { put: [], removed: [1] }]]),
    }));
    assertEquals(state.liveRecords("", "p").map((r) => r.key.toString()), [
      "data/a/1/raw",
    ]);
    assertEquals(state.greatestLiveVersion("", "p", "a", new Set()), {
      found: undefined,
      rowsRead: 0,
    });
    assertEquals(state.chunksInUse(""), new Set());
  });
});

Deno.test("ReadModelState.greatestLiveVersion: reads one row past each excluded version, never the whole history", async () => {
  await withState((state) => {
    const live = (version: number) => ({
      version,
      metadata: versionOp("a", version).metadata,
    });
    state.recordApplied(applied({
      versions: new Map([["a", {
        put: [1, 2, 3, 4, 5].map(live),
        removed: [],
      }]]),
    }));
    assertEquals(state.greatestLiveVersion("", "p", "a", new Set()), {
      found: live(5),
      rowsRead: 1,
    });
    assertEquals(state.greatestLiveVersion("", "p", "a", new Set([5, 4])), {
      found: live(3),
      rowsRead: 3,
    });
    // an excluded version not stored still costs at most one more row
    assertEquals(state.greatestLiveVersion("", "p", "a", new Set([9])), {
      found: live(5),
      rowsRead: 2,
    });
    assertEquals(
      state.greatestLiveVersion("", "p", "a", new Set([1, 2, 3, 4, 5])),
      { found: undefined, rowsRead: 5 },
    );
    assertEquals(state.greatestLiveVersion("", "p", "b", new Set()), {
      found: undefined,
      rowsRead: 0,
    });
  });
});

Deno.test("ReadModelState: a commit's version changes touch only their own rows; a put replaces its number's metadata", async () => {
  await withState((state) => {
    const live = (version: number, size?: number) => ({
      version,
      metadata: {
        ...versionOp("a", version).metadata,
        ...(size === undefined ? {} : { size }),
      },
    });
    state.recordApplied(applied({
      versions: new Map([["a", {
        put: [1, 2, 3].map((v) => live(v)),
        removed: [],
      }]]),
    }));
    state.recordApplied(applied({
      seq: 2,
      versions: new Map([["a", { put: [live(2, 42)], removed: [3] }]]),
    }));
    assertEquals(state.greatestLiveVersion("", "p", "a", new Set()), {
      found: live(2, 42),
      rowsRead: 1,
    });
    assertEquals(state.greatestLiveVersion("", "p", "a", new Set([2])), {
      found: live(1),
      rowsRead: 2,
    });
  });
});

Deno.test("ReadModelState: neither the cursor nor an applied seq moves back", async () => {
  await withState((state) => {
    state.recordApplied(applied({ seq: 2, cursor: 5 }));
    state.recordApplied(applied({
      seq: 1,
      cursor: 9,
      records: new Map([["data/x", { sha256: A }]]),
    }));
    assertEquals(state.appliedSeq("", "p"), 2);
    assertEquals(state.liveRecords("", "p"), []);
    assertEquals(state.cursor(), 9);
    state.recordSkipped(3);
    assertEquals(state.cursor(), 9);
    state.recordApplied(applied({ seq: 3 }));
    assertEquals([state.appliedSeq("", "p"), state.cursor()], [3, 9]);
  });
});

Deno.test("ReadModelState: reset clears everything and records the generation", async () => {
  await withState((state, path) => {
    state.recordApplied(applied({
      cursor: 4,
      records: new Map([["data/x", { sha256: A }]]),
    }));
    state.reset(3);
    assertEquals(state.cursor(), 0);
    assertEquals(state.catalogGeneration(), 3);
    assertEquals(state.appliedSeq("", "p"), 0);
    assertEquals(state.liveRecords("", "p"), []);
    state.close();
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.catalogGeneration(), 3);
    } finally {
      reopened.close();
    }
  });
});

Deno.test("ReadModelState: refuses a database from a newer schema", async () => {
  await withState((state, path) => {
    state.close();
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version=${READ_MODEL_STATE_SCHEMA_VERSION + 1}`);
    db.close();
    assertThrows(() => ReadModelState.open(path), Error, "upgrade swamp");
  });
});

Deno.test("ReadModelState: records which put each file shows with its commit, and a reset clears it", async () => {
  await withState((state) => {
    assertEquals(state.fileOwnership("", "config/models/a.yaml"), undefined);
    state.recordApplied(applied({
      files: new Map([["config/models/a.yaml", {
        owner: "p",
        mark: 7,
        present: true,
      }]]),
    }));
    assertEquals(state.fileOwnership("", "config/models/a.yaml"), {
      owner: "p",
      mark: 7,
      present: true,
    });
    assertEquals(
      state.fileOwnership("team", "config/models/a.yaml"),
      undefined,
    );
    state.recordApplied(applied({
      files: new Map([["config/models/a.yaml", {
        owner: "q",
        mark: 9,
        present: false,
      }]]),
    }));
    assertEquals(state.fileOwnership("", "config/models/a.yaml")?.owner, "p");
    state.reset(1);
    assertEquals(state.fileOwnership("", "config/models/a.yaml"), undefined);
  });
});

Deno.test("ReadModelState: a schema-1 database migrates and forgets its catalog generation, so the read model replays (swamp-club#3256)", async () => {
  await withState((state, path) => {
    state.reset(3);
    state.recordApplied(applied({ cursor: 4 }));
    state.close();
    // Roll the file back to schema 1: files applied under it have no
    // ownership rows.
    const db = new DatabaseSync(path);
    db.exec("DROP TABLE materialised_keys; PRAGMA user_version=1");
    db.close();

    const reopened = ReadModelState.open(path);
    try {
      // No catalog generation makes the read model reset and replay every
      // commit, which rebuilds the ownership of every file.
      assertEquals(reopened.catalogGeneration(), undefined);
      assertEquals(reopened.cursor(), 0);
      assertEquals(reopened.appliedSeq("", "p"), 1);
      assertEquals(
        reopened.fileOwnership("", "config/models/a.yaml"),
        undefined,
      );
    } finally {
      reopened.close();
    }
    const db2 = new DatabaseSync(path);
    try {
      assertEquals(
        (db2.prepare("PRAGMA user_version").get() as { user_version: number })
          .user_version,
        READ_MODEL_STATE_SCHEMA_VERSION,
      );
    } finally {
      db2.close();
    }
  });
});

Deno.test("ReadModelState: every call after close throws", async () => {
  await withState((state) => {
    state.close();
    state.close();
    assertThrows(() => state.cursor(), Error, "closed");
    assertThrows(() => state.recordSkipped(1), Error, "closed");
  });
});

Deno.test("ReadModelState: reads the index only while it is complete", async () => {
  await withState((state) => {
    state.recordApplied(applied({
      cursor: 1,
      records: new Map([["data/a/2/raw", { sha256: B, blob: MULTI }]]),
    }));
    assertEquals(state.liveRecordsIfComplete("", "p"), undefined);
    assertEquals(state.chunksInUseIfComplete(""), undefined);
    state.markComplete();
    assertEquals(
      state.liveRecordsIfComplete("", "p")?.map((r) => r.key.toString()),
      ["data/a/2/raw"],
    );
    assertEquals(state.chunksInUseIfComplete(""), new Set([C, D]));
    state.reset(1);
    assertEquals(state.isComplete(), false);
    assertEquals(state.chunksInUseIfComplete(""), undefined);
  });
});

Deno.test("ReadModelState: forgetUnsynced forgets only the keys given, and the boot once none are left (swamp-club#3416)", async () => {
  await withState((state) => {
    state.recordApplied(applied({
      unsynced: {
        keys: new Set(["data/a", "data/b", "data/c"]),
        boot: "boot-1",
      },
    }));
    assertEquals(state.unsyncedKeys(2).map((k) => k.record_key), [
      "data/a",
      "data/b",
    ]);
    state.forgetUnsynced(state.unsyncedKeys(2));
    assertEquals(state.unsyncedKeys(10).map((k) => k.record_key), ["data/c"]);
    assertEquals(state.unsyncedBoot(), "boot-1", "kept while files are listed");
    state.forgetUnsynced(state.unsyncedKeys(10));
    assertEquals(state.unsyncedKeys(10), []);
    assertEquals(state.unsyncedBoot(), undefined);
  });
});

function touchedKeys(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare(
      "SELECT record_key FROM load_touched_keys ORDER BY record_key",
    ).all() as { record_key: string }[]).map((row) => row.record_key);
  } finally {
    db.close();
  }
}

Deno.test("ReadModelState: a reset keeps present files as removal candidates, and the unsynced keys only when asked; markComplete forgets them (swamp-club#3617)", async () => {
  await withState((state, path) => {
    const record = () =>
      state.recordApplied(applied({
        files: new Map([
          ["data/present", { owner: "p", mark: 1, present: true }],
          ["data/removed", { owner: "p", mark: 1, present: false }],
        ]),
        unsynced: { keys: new Set(["data/listed"]), boot: "boot-1" },
      }));
    record();
    state.reset(1);
    assertEquals(touchedKeys(path), ["data/present"]);
    state.markComplete();
    assertEquals(touchedKeys(path), []);
    record();
    state.reset(1, true);
    assertEquals(touchedKeys(path), ["data/listed", "data/present"]);
    state.markComplete();
    assertEquals(touchedKeys(path), []);
  });
});

Deno.test("ReadModelState: an unreadable record is kept by a commit that leaves its key alone, forgotten by one that decides it, reported absent to the reboot check, and cleared by a reset (swamp-club#3617)", async () => {
  await withState((state) => {
    const record = {
      namespace: "",
      recordKey: "data/k",
      partition: "p",
      seq: 1,
      position: 1,
      blob: MULTI,
      chunk: C,
      reason: "missing" as const,
      lastAttempt: new Date(1_000),
      chunkSize: 1,
      chunkMtime: 5,
    };
    state.recordApplied(applied({
      records: new Map([["data/k", { sha256: B, blob: MULTI }]]),
      files: new Map([["data/k", { owner: "p", mark: 1, present: true }]]),
      unsynced: { keys: new Set(["data/k"]), boot: "boot-1" },
      decided: new Set(["data/k"]),
      unreadable: new Map([["data/k", record]]),
    }));
    assertEquals(state.unreadableRecord("", "data/k"), record);
    assertEquals(state.unsyncedFiles(), [
      { namespace: "", record_key: "data/k", expect: "absent" },
    ]);
    state.recordApplied(applied({ seq: 2, decided: new Set() }));
    assertEquals(state.unreadableDue(10).length, 1);
    state.recordApplied(applied({ seq: 3, decided: new Set(["data/k"]) }));
    assertEquals(state.unreadableRecord("", "data/k"), undefined);
    state.recordApplied(applied({
      seq: 4,
      unreadable: new Map([["data/k", record]]),
    }));
    state.reset(1);
    assertEquals(state.unreadableDue(10), []);
  });
});

Deno.test("ReadModelState: unreadableRecordsUnder lists one namespace's records under a key directory, in key order, and nothing beside it (swamp-club#3617)", async () => {
  await withState((state) => {
    const record = (namespace: string, recordKey: string) => ({
      namespace,
      recordKey,
      partition: "p",
      seq: 1,
      position: 1,
      reason: "missing" as const,
      lastAttempt: new Date(1_000),
    });
    const keys = [
      "outputs/t/m/b.yaml",
      "outputs/t/a.yaml",
      // Beside the directory: a key equal to it, sorting just before or
      // after its children, or sharing its name as a prefix.
      "outputs",
      "outputs.x/a.yaml",
      "outputs0/a.yaml",
      "outputsx/a.yaml",
    ];
    state.recordApplied(applied({
      unreadable: new Map(keys.map((key) => [key, record("", key)])),
    }));
    state.recordApplied(applied({
      namespace: "team",
      seq: 2,
      unreadable: new Map([
        ["outputs/t/c.yaml", record("team", "outputs/t/c.yaml")],
      ]),
    }));
    assertEquals(
      state.unreadableRecordsUnder("", "outputs").map((r) => r.recordKey),
      ["outputs/t/a.yaml", "outputs/t/m/b.yaml"],
    );
    assertEquals(
      state.unreadableRecordsUnder("", "outputs/t/m").map((r) => r.recordKey),
      ["outputs/t/m/b.yaml"],
    );
    assertEquals(
      state.unreadableRecordsUnder("team", "outputs").map((r) => r.recordKey),
      ["outputs/t/c.yaml"],
    );
    assertEquals(state.unreadableRecordsUnder("", "data"), []);
  });
});

Deno.test("ReadModelState: at-risk copies survive a reset and are tried least recently first (swamp-club#3617)", async () => {
  await withState((state) => {
    const copy = (sha256: string, lastAttempt: number) => ({
      namespace: "",
      sha256,
      recordKey: "data/k",
      size: 10,
      createdAt: new Date(0),
      lastAttempt: new Date(lastAttempt),
    });
    state.recordAtRiskCopy(copy(A, 50));
    state.recordAtRiskCopy(copy(B, 10));
    state.recordAtRiskCopy({ ...copy(A, 0), recordKey: "data/other" });
    state.reset(1);
    assertEquals(state.atRiskDue(10, 100).map((c) => c.sha256), [B, A]);
    assertEquals(state.atRiskDue(10, 20).map((c) => c.sha256), [B]);
    assertEquals(state.atRiskBytes(), 20);
    state.noteAtRiskAttempt("", B, 90);
    assertEquals(state.atRiskDue(10, 100).map((c) => c.sha256), [A, B]);
    state.deleteAtRiskCopy("", A);
    assertEquals(state.hasAtRiskCopy("", A), false);
    assertEquals(state.hasAtRiskCopy("", B), true);
  });
});

Deno.test("ReadModelState: a schema-4 database migrates to the unreadable-record and at-risk tables (swamp-club#3617)", async () => {
  await withState((state, path) => {
    state.close();
    const db = new DatabaseSync(path);
    db.exec(
      "DROP TABLE unreadable_records; DROP TABLE at_risk_copies; PRAGMA user_version=4",
    );
    db.close();
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.unreadableDue(10), []);
      assertEquals(reopened.atRiskBytes(), 0);
    } finally {
      reopened.close();
    }
    assertEquals(READ_MODEL_STATE_SCHEMA_VERSION, 13);
  });
});

Deno.test("ReadModelState: keeps each put's file access through applied records, the restart check, a base load and unreadable records (swamp-club#3693)", async () => {
  await withState((state) => {
    state.recordApplied(applied({
      records: new Map([
        ["data/x", { sha256: A, access: "executable" as const }],
        ["data/p", { sha256: B, blob: MULTI, access: "private" as const }],
        ["data/plain", { sha256: C }],
      ]),
      files: new Map([
        ["data/x", { owner: "p", mark: 1, present: true }],
        ["data/p", { owner: "p", mark: 1, present: true }],
        ["data/plain", { owner: "p", mark: 1, present: true }],
      ]),
      unsynced: {
        keys: new Set(["data/x", "data/p", "data/plain"]),
        boot: "boot-1",
      },
    }));
    assertEquals(state.unsyncedFiles(), [
      {
        namespace: "",
        record_key: "data/p",
        expect: "present",
        sha256: B,
        owner: "p",
        mark: 1,
        blob: MULTI,
        access: "private",
      },
      {
        namespace: "",
        record_key: "data/plain",
        expect: "present",
        sha256: C,
        owner: "p",
        mark: 1,
      },
      {
        namespace: "",
        record_key: "data/x",
        expect: "present",
        sha256: A,
        owner: "p",
        mark: 1,
        access: "executable",
      },
    ]);

    const unreadable = {
      namespace: "",
      recordKey: "data/u",
      partition: "p",
      seq: 0,
      position: 2,
      blob: MULTI,
      reason: "missing" as const,
      lastAttempt: new Date(1_000),
      access: "private-executable" as const,
    };
    state.beginLoad();
    state.stageBase([
      {
        kind: "record",
        namespace: "",
        partition: "p",
        key: "data/x",
        record: {
          sha256: A,
          content: { inline: "eA==" },
          access: "executable",
        },
      },
      {
        kind: "record",
        namespace: "",
        partition: "p",
        key: "data/u",
        record: {
          sha256: B,
          content: { blob: MULTI },
          access: "private-executable",
        },
      },
      {
        kind: "record",
        namespace: "",
        partition: "p",
        key: "data/plain",
        record: { sha256: C, content: { inline: "eQ==" } },
      },
      ...["data/x", "data/u", "data/plain"].map((key) => ({
        kind: "file" as const,
        namespace: "",
        key,
        ownership: { owner: "p", mark: 2, present: true },
      })),
    ]);
    assertEquals(state.loadContent("", "data/x"), {
      inline: "eA==",
      access: "executable",
    });
    assertEquals(state.loadContent("", "data/u"), {
      blob: MULTI,
      access: "private-executable",
    });
    assertEquals(state.loadContent("", "data/plain"), { inline: "eQ==" });
    state.finishLoad(5, [unreadable]);
    assertEquals(state.unreadableRecord("", "data/u"), unreadable);
  });
});

Deno.test("ReadModelState: a schema-6 state migrates to the access columns, its records plain, and a file rolled back holding them migrates again (swamp-club#3693)", async () => {
  await withState((state, path) => {
    state.recordApplied(applied({
      records: new Map([["data/a", { sha256: A }]]),
      files: new Map([["data/a", { owner: "p", mark: 1, present: true }]]),
      unsynced: { keys: new Set(["data/a"]), boot: "boot-1" },
    }));
    state.close();
    const db = new DatabaseSync(path);
    db.exec(
      "ALTER TABLE live_records DROP COLUMN access; " +
        "ALTER TABLE load_records DROP COLUMN access; " +
        "ALTER TABLE unreadable_records DROP COLUMN access; " +
        "PRAGMA user_version=6",
    );
    db.close();
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.unsyncedFiles(), [
        {
          namespace: "",
          record_key: "data/a",
          expect: "present",
          sha256: A,
          owner: "p",
          mark: 1,
        },
      ]);
    } finally {
      reopened.close();
    }
    // Rolled back by hand: the columns are still there.
    const rolled = new DatabaseSync(path);
    rolled.exec("PRAGMA user_version=6");
    rolled.close();
    ReadModelState.open(path).close();
    assertEquals(READ_MODEL_STATE_SCHEMA_VERSION, 13);
  });
});

Deno.test("ReadModelState: a schema-9 state migrates through the version gate (10) and the base load's done files (11), keeping its progress (swamp-club#5083)", async () => {
  await withState((state, path) => {
    state.recordApplied(applied({
      cursor: 7,
      records: new Map([["data/a", { sha256: A }]]),
      files: new Map([["data/a", { owner: "p", mark: 1, present: true }]]),
    }));
    const cursor = state.cursor();
    state.close();
    const db = new DatabaseSync(path);
    db.exec("DROP TABLE load_done; PRAGMA user_version=9");
    db.close();
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.cursor(), cursor);
      reopened.markLoadDone([{ namespace: "", record_key: "data/a" }], {
        point: 1,
        boot: "boot-1",
      });
    } finally {
      reopened.close();
    }
    const after = new DatabaseSync(path);
    try {
      assertEquals(
        (after.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }).user_version,
        READ_MODEL_STATE_SCHEMA_VERSION,
      );
      assertEquals(
        after.prepare(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'load_done'",
        )
          .get(),
        { n: 1 },
      );
    } finally {
      after.close();
    }
  });
});

Deno.test("ReadModelState: a schema-11 state migrates to the owed files (12), keeping its progress and done files (swamp-club#5108)", async () => {
  await withState((state, path) => {
    state.recordApplied(applied({
      cursor: 7,
      records: new Map([["data/a", { sha256: A }]]),
      files: new Map([["data/a", { owner: "p", mark: 1, present: true }]]),
    }));
    const cursor = state.cursor();
    state.close();
    const db = new DatabaseSync(path);
    db.exec(
      "DROP INDEX owed_files_owner; DROP TABLE owed_files; PRAGMA user_version=11",
    );
    db.close();
    const reopened = ReadModelState.open(path);
    try {
      assertEquals(reopened.cursor(), cursor);
      assertEquals(reopened.owedCount(), 0);
      reopened.oweFiles([{
        namespace: "",
        recordKey: "data/a",
        owner: "p",
        mark: 1,
        content: { inline: "YQ==" },
      }]);
      assertEquals(reopened.owedCount(), 1);
    } finally {
      reopened.close();
    }
    const after = new DatabaseSync(path);
    try {
      assertEquals(
        (after.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }).user_version,
        READ_MODEL_STATE_SCHEMA_VERSION,
      );
    } finally {
      after.close();
    }
  });
});

Deno.test("ReadModelState: owed files round-trip their content and access, page by partition, and a commit deciding a key forgets it in its own transaction (swamp-club#5108)", async () => {
  await withState((state) => {
    state.oweFiles([
      {
        namespace: "",
        recordKey: "data/a",
        owner: "p",
        mark: 1,
        content: { inline: "YQ==", access: "executable" },
      },
      {
        namespace: "",
        recordKey: "data/b",
        owner: "p",
        mark: 2,
        content: { blob: MULTI },
      },
      {
        namespace: "",
        recordKey: "data/c",
        owner: "q",
        mark: 3,
        content: { inline: "Yw==" },
      },
    ]);
    assertEquals(state.owedCount(), 3);
    assertEquals(state.owedNamespaces(), [""]);
    const a = state.owedOf("", "data/a");
    assertEquals(a?.content, { inline: "YQ==", access: "executable" });
    const b = state.owedOf("", "data/b")?.content;
    assertEquals(
      b !== undefined && "blob" in b ? b.blob.toJSON() : undefined,
      MULTI.toJSON(),
    );
    assertEquals(
      state.owedPage(10, { namespace: "", partition: "p" }).map((f) =>
        f.recordKey
      ),
      ["data/a", "data/b"],
    );
    assertEquals(state.owedPage(1).map((f) => f.recordKey), ["data/a"]);

    state.recordApplied(applied({
      seq: 1,
      records: new Map([["data/a", { sha256: A }]]),
      files: new Map([["data/a", { owner: "p", mark: 9, present: true }]]),
      decided: new Set(["data/a"]),
    }));
    state.recordApplied(applied({
      partition: "q",
      seq: 1,
      records: new Map([["data/c", null]]),
      decided: new Set(["data/c"]),
    }));
    assertEquals(state.owedOf("", "data/a"), undefined);
    assertEquals(state.owedOf("", "data/c"), undefined);
    assertEquals(state.owedCount(), 1);

    state.clearOwed([{ namespace: "", record_key: "data/b" }], {
      unsynced: {
        keys: [{ namespace: "", record_key: "data/b" }],
        boot: "boot-1",
      },
    });
    assertEquals(state.owedCount(), 0);
    assertEquals(state.unsyncedBoot(), "boot-1");
    assertEquals(state.unsyncedKeys(10), [
      { namespace: "", record_key: "data/b" },
    ]);
  });
});

Deno.test("ReadModelState: a reset keeps owed files, and a finished load keeps those it shows as owed and forgets the rest (swamp-club#5108)", async () => {
  await withState((state) => {
    const owe = (recordKey: string, mark: number) => ({
      namespace: "",
      recordKey,
      owner: "p",
      mark,
      content: { inline: "YQ==" },
    });
    state.oweFiles([owe("data/a", 1), owe("data/b", 1), owe("data/c", 1)]);
    state.reset(3);
    assertEquals(state.owedCount(), 3);
    state.beginLoad();
    state.stageBase([
      {
        kind: "file",
        namespace: "",
        key: "data/a",
        ownership: { owner: "p", mark: 1, present: true },
      },
      {
        kind: "file",
        namespace: "",
        key: "data/b",
        ownership: { owner: "p", mark: 2, present: true },
      },
    ]);
    state.finishLoad(5);
    assertEquals(state.owedPage(10).map((f) => f.recordKey), ["data/a"]);
  });
});

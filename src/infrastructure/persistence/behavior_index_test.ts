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

import { assert, assertEquals, assertFalse } from "@std/assert";
import { dirname, join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  type BehaviorQuery,
  emptyBehaviorQuery,
} from "../../domain/models/behavior_query.ts";
import { createBehaviorSummary } from "../../domain/models/behavior_summary.ts";
import {
  emptyWorkflowQuery,
  type WorkflowQuery,
} from "../../domain/workflows/workflow_query.ts";
import {
  createWorkflowSummary,
  type WorkflowReferences,
} from "../../domain/workflows/workflow_summary.ts";
import {
  BEHAVIOR_INDEX_VERSION,
  BehaviorIndex,
  type BehaviorIndexEntry,
  type BehaviorIndexOpenResult,
  behaviorIndexPath,
  type WorkflowIndexEntry,
} from "./behavior_index.ts";
import {
  fingerprintMatches,
  type RecordFingerprint,
} from "./workflow_run_index.ts";

const POSIX = Deno.build.os !== "windows";
const AS_ROOT = POSIX && Deno.uid() === 0;

function makeTempIndex(): Disposable & { dir: string; path: string } {
  const dir = Deno.makeTempDirSync({ prefix: "swamp-behavior-index-test-" });
  return {
    dir,
    path: behaviorIndexPath(dir),
    [Symbol.dispose]() {
      try {
        Deno.chmodSync(join(dir, "behavior-index"), 0o700);
      } catch {
        // never created, or Windows
      }
      try {
        Deno.removeSync(dir, { recursive: true });
      } catch (error) {
        // Windows refuses while V8 still holds the SQLite handle.
        if (Deno.build.os !== "windows") throw error;
      }
    },
  };
}

function opened(result: BehaviorIndexOpenResult): BehaviorIndex {
  if (result.status !== "open") {
    throw new Error(`expected an open index, got ${result.reason}`);
  }
  return result.index;
}

const WORKSPACE = { name: "infra", folder: "/work/infra" };
const OTHER = { name: "apps", folder: "/work/apps" };

function fingerprint(mtimeMs: number): RecordFingerprint {
  return { mtimeMs, size: 42, ctimeMs: mtimeMs, ino: 7 };
}

function entry(file: string, name: string, mtimeMs = 1): BehaviorIndexEntry {
  return {
    definitionFile: file,
    fingerprint: fingerprint(mtimeMs),
    summary: createBehaviorSummary({
      workspace: WORKSPACE,
      id: crypto.randomUUID(),
      name,
      type: "@swamp/aws/ec2",
      description: "a web server",
      tags: { env: "prod" },
      methodOverrides: ["create"],
    }),
  };
}

function modeOf(path: string): number {
  return (Deno.statSync(path).mode ?? 0) & 0o777;
}

function writeRaw(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

Deno.test("behaviorIndexPath: places the index under the data dir", () => {
  assertEquals(
    behaviorIndexPath(join("home", ".swamp")),
    join("home", ".swamp", "behavior-index", "index.db"),
  );
});

Deno.test("BehaviorIndex.open: creates a missing file and round-trips a row", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  const written = entry("models/web.yaml", "web");
  assertEquals(index.upsert(WORKSPACE.folder, [written]), { written: true });

  const rows = index.rowsFor(WORKSPACE);
  assertEquals([...rows.keys()], ["models/web.yaml"]);
  const row = rows.get("models/web.yaml")!;
  assertEquals(row.summary, written.summary);
  assert(fingerprintMatches(row.fingerprint, written.fingerprint));
});

Deno.test({
  name: "BehaviorIndex.open: the file, -wal, -shm and directory are private",
  ignore: !POSIX,
  fn: () => {
    using tmp = makeTempIndex();
    using index = opened(BehaviorIndex.open(tmp.path));
    index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);
    assertEquals(modeOf(dirname(tmp.path)), 0o700);
    for (const suffix of ["", "-wal", "-shm"]) {
      assertEquals(modeOf(tmp.path + suffix), 0o600, `index.db${suffix}`);
    }
  },
});

Deno.test({
  name: "BehaviorIndex.open: tightens an existing 0644 file to 0600",
  ignore: !POSIX,
  fn: () => {
    using tmp = makeTempIndex();
    Deno.mkdirSync(dirname(tmp.path), { recursive: true });
    Deno.writeFileSync(tmp.path, new Uint8Array(), { mode: 0o644 });
    Deno.chmodSync(tmp.path, 0o644);
    using _index = opened(BehaviorIndex.open(tmp.path));
    assertEquals(modeOf(tmp.path), 0o600);
  },
});

Deno.test("BehaviorIndex.open: a corrupt file is moved aside and rebuilt", () => {
  using tmp = makeTempIndex();
  Deno.mkdirSync(dirname(tmp.path), { recursive: true });
  const garbage = crypto.getRandomValues(new Uint8Array(8192));
  Deno.writeFileSync(tmp.path, garbage);
  Deno.writeTextFileSync(`${tmp.path}-wal`, "stale wal");

  using index = opened(BehaviorIndex.open(tmp.path));
  assertEquals(index.rowsFor(WORKSPACE).size, 0);
  assertEquals(index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]), {
    written: true,
  });
  assertEquals(Deno.readFileSync(`${tmp.path}.corrupt`), garbage);
  index.close();
  using reopened = opened(BehaviorIndex.open(tmp.path));
  assertEquals([...reopened.rowsFor(WORKSPACE).keys()], ["a.yaml"]);
});

Deno.test("BehaviorIndex.open: a later corrupt file replaces the earlier aside", () => {
  using tmp = makeTempIndex();
  Deno.mkdirSync(dirname(tmp.path), { recursive: true });
  Deno.writeTextFileSync(tmp.path, "first garbage ".repeat(400));
  opened(BehaviorIndex.open(tmp.path)).close();

  const second = crypto.getRandomValues(new Uint8Array(8192));
  Deno.writeFileSync(tmp.path, second);
  opened(BehaviorIndex.open(tmp.path)).close();

  assertEquals(Deno.readFileSync(`${tmp.path}.corrupt`), second);
  const asides = [...Deno.readDirSync(dirname(tmp.path))]
    .map((e) => e.name)
    .filter((n) => n.includes(".corrupt"));
  assertEquals(asides, ["index.db.corrupt"]);
});

Deno.test({
  name:
    "BehaviorIndex.open: an unwritable directory with no file is unavailable",
  ignore: !POSIX || AS_ROOT,
  fn: () => {
    using tmp = makeTempIndex();
    Deno.mkdirSync(dirname(tmp.path), { recursive: true });
    Deno.chmodSync(dirname(tmp.path), 0o500);
    assertEquals(BehaviorIndex.open(tmp.path), {
      status: "unavailable",
      reason: "unwritable",
    });
  },
});

Deno.test({
  name:
    "BehaviorIndex.open: an unwritable directory holding a writable file is unavailable and leaves it",
  ignore: !POSIX || AS_ROOT,
  fn: () => {
    using tmp = makeTempIndex();
    opened(BehaviorIndex.open(tmp.path)).close();
    for (const suffix of ["-wal", "-shm"]) {
      try {
        Deno.removeSync(tmp.path + suffix);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    const before = Deno.readFileSync(tmp.path);
    Deno.chmodSync(dirname(tmp.path), 0o500);

    const result = BehaviorIndex.open(tmp.path);
    assertEquals(result.status, "unavailable");
    assertEquals(Deno.readFileSync(tmp.path), before);
    assertFalse(
      [...Deno.readDirSync(dirname(tmp.path))].some((e) =>
        e.name.includes(".corrupt")
      ),
    );
  },
});

Deno.test({
  name:
    "BehaviorIndex.open: a read-only file is unavailable and stays read-only",
  ignore: !POSIX || AS_ROOT,
  fn: () => {
    using tmp = makeTempIndex();
    opened(BehaviorIndex.open(tmp.path)).close();
    Deno.chmodSync(tmp.path, 0o400);

    const result = BehaviorIndex.open(tmp.path);
    if (result.status === "open") result.index.close();
    assertEquals(result, { status: "unavailable", reason: "unwritable" });
    assertEquals(modeOf(tmp.path), 0o400);
  },
});

Deno.test("BehaviorIndex.open: an older stored-form version rebuilds", () => {
  using tmp = makeTempIndex();
  opened(BehaviorIndex.open(tmp.path)).close();
  writeRaw(
    tmp.path,
    `INSERT INTO behavior_rows (workspace_folder, definition_file, fingerprint, summary)
     VALUES ('"${WORKSPACE.folder}"', '"a.yaml"', '{}', '{}');
     PRAGMA user_version = 0;`,
  );

  using index = opened(BehaviorIndex.open(tmp.path));
  assertEquals(index.workspaceFolders(), []);
  const db = new DatabaseSync(tmp.path);
  try {
    assertEquals(
      db.prepare("PRAGMA user_version").get()?.user_version,
      BEHAVIOR_INDEX_VERSION,
    );
  } finally {
    db.close();
  }
});

Deno.test("BehaviorIndex.open: a newer stored-form version is unavailable and keeps its rows", () => {
  using tmp = makeTempIndex();
  const index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);
  index.close();
  writeRaw(tmp.path, `PRAGMA user_version = ${BEHAVIOR_INDEX_VERSION + 1};`);

  assertEquals(BehaviorIndex.open(tmp.path), {
    status: "unavailable",
    reason: "newer",
  });
  const db = new DatabaseSync(tmp.path);
  try {
    assertEquals(
      db.prepare("SELECT count(*) AS n FROM behavior_rows").get()?.n,
      1,
    );
  } finally {
    db.close();
  }
});

Deno.test("BehaviorIndex.open: a newer stored-form version is seen while another process writes", () => {
  using tmp = makeTempIndex();
  opened(BehaviorIndex.open(tmp.path)).close();
  writeRaw(tmp.path, `PRAGMA user_version = ${BEHAVIOR_INDEX_VERSION + 1};`);
  const holder = new DatabaseSync(tmp.path);
  try {
    holder.exec("BEGIN IMMEDIATE");
    assertEquals(BehaviorIndex.open(tmp.path, { busyTimeoutMs: 10 }), {
      status: "unavailable",
      reason: "newer",
    });
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
});

Deno.test("BehaviorIndex.upsert: a stored form changed under an open handle closes it and writes nothing", () => {
  using tmp = makeTempIndex();
  const index = opened(BehaviorIndex.open(tmp.path));
  try {
    index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);
    writeRaw(tmp.path, `PRAGMA user_version = ${BEHAVIOR_INDEX_VERSION + 1};`);

    assertEquals(index.upsert(WORKSPACE.folder, [entry("b.yaml", "b")]), {
      written: false,
      reason: "changed",
    });
    assertFalse(index.isOpen);
  } finally {
    index.close();
  }
  const db = new DatabaseSync(tmp.path);
  try {
    assertEquals(
      db.prepare("SELECT count(*) AS n FROM behavior_rows").get()?.n,
      1,
    );
  } finally {
    db.close();
  }
  assertEquals(BehaviorIndex.open(tmp.path), {
    status: "unavailable",
    reason: "newer",
  });
});

Deno.test("BehaviorIndex.rowsFor: a stored form changed under an open handle reads nothing and closes it", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);
  assertEquals(index.rowsFor(WORKSPACE).size, 1);
  writeRaw(tmp.path, `PRAGMA user_version = ${BEHAVIOR_INDEX_VERSION + 1};`);

  assertEquals(index.rowsFor(WORKSPACE).size, 0);
  assertFalse(index.isOpen);
  assertEquals(index.workspaceFolders(), []);
});

Deno.test("BehaviorIndex.open: a current index opens and reads while another process writes", () => {
  using tmp = makeTempIndex();
  const first = opened(BehaviorIndex.open(tmp.path));
  first.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);
  first.close();
  const holder = new DatabaseSync(tmp.path);
  try {
    holder.exec("BEGIN IMMEDIATE");
    using index = opened(BehaviorIndex.open(tmp.path, { busyTimeoutMs: 10 }));
    assertEquals([...index.rowsFor(WORKSPACE).keys()], ["a.yaml"]);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
});

Deno.test("BehaviorIndex: corruption past the header is moved aside by the operation that meets it", () => {
  using tmp = makeTempIndex();
  const first = opened(BehaviorIndex.open(tmp.path));
  first.upsert(
    WORKSPACE.folder,
    Array.from({ length: 200 }, (_, i) => entry(`m${i}.yaml`, `m${i}`)),
  );
  first.close();
  corruptTable(tmp.path);

  const damaged = opened(BehaviorIndex.open(tmp.path));
  assertEquals(damaged.rowsFor(WORKSPACE).size, 0);
  assertFalse(damaged.isOpen);
  assert(Deno.statSync(`${tmp.path}.corrupt`).isFile);

  using rebuilt = opened(BehaviorIndex.open(tmp.path));
  assertEquals(rebuilt.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]), {
    written: true,
  });
  assertEquals([...rebuilt.rowsFor(WORKSPACE).keys()], ["a.yaml"]);
});

Deno.test("BehaviorIndex.open: a current version with no table rebuilds", () => {
  using tmp = makeTempIndex();
  opened(BehaviorIndex.open(tmp.path)).close();
  writeRaw(tmp.path, "DROP TABLE behavior_rows;");

  using index = opened(BehaviorIndex.open(tmp.path));
  assertEquals(index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]), {
    written: true,
  });
});

Deno.test("BehaviorIndex.open: a non-finite busy timeout falls back to the default", () => {
  using tmp = makeTempIndex();
  for (const busyTimeoutMs of [NaN, Infinity]) {
    opened(BehaviorIndex.open(tmp.path, { busyTimeoutMs })).close();
  }
});

Deno.test({
  name: "BehaviorIndex.open: tightens an existing 0755 directory to 0700",
  ignore: !POSIX,
  fn: () => {
    using tmp = makeTempIndex();
    Deno.mkdirSync(dirname(tmp.path), { recursive: true });
    Deno.chmodSync(dirname(tmp.path), 0o755);
    using _index = opened(BehaviorIndex.open(tmp.path));
    assertEquals(modeOf(dirname(tmp.path)), 0o700);
  },
});

Deno.test("BehaviorIndex: an empty write succeeds without the write lock", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path, { busyTimeoutMs: 10 }));
  const holder = new DatabaseSync(tmp.path);
  try {
    holder.exec("BEGIN IMMEDIATE");
    assertEquals(index.upsert(WORKSPACE.folder, []), { written: true });
    assertEquals(index.deleteFiles(WORKSPACE.folder, []), { written: true });
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
});

Deno.test("BehaviorIndex.open: another process building the schema reports busy", () => {
  using tmp = makeTempIndex();
  Deno.mkdirSync(dirname(tmp.path), { recursive: true });
  writeRaw(tmp.path, "PRAGMA journal_mode=WAL; CREATE TABLE other (x);");
  const holder = new DatabaseSync(tmp.path);
  try {
    holder.exec("BEGIN IMMEDIATE");
    assertEquals(BehaviorIndex.open(tmp.path, { busyTimeoutMs: 10 }), {
      status: "unavailable",
      reason: "busy",
    });
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  using index = opened(BehaviorIndex.open(tmp.path));
  assertEquals(index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]), {
    written: true,
  });
});

Deno.test({
  name: "BehaviorIndex.open: only the index directory is made private",
  ignore: !POSIX,
  fn: () => {
    using tmp = makeTempIndex();
    const dataDir = join(tmp.dir, "fresh-home");
    const path = behaviorIndexPath(dataDir);
    using _index = opened(BehaviorIndex.open(path));
    assertEquals(modeOf(dirname(path)), 0o700);
    const reference = join(tmp.dir, "reference");
    Deno.mkdirSync(reference);
    assertEquals(modeOf(dataDir), modeOf(reference));
  },
});

Deno.test({
  name:
    "BehaviorIndex.open: a data dir reached through a symlink opens as its target",
  ignore: !POSIX,
  fn: () => {
    using tmp = makeTempIndex();
    const real = join(tmp.dir, "real-home");
    const link = join(tmp.dir, "linked-home");
    Deno.mkdirSync(real);
    Deno.symlinkSync(real, link, { type: "dir" });

    const first = opened(BehaviorIndex.open(behaviorIndexPath(link)));
    assertEquals(first.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]), {
      written: true,
    });
    first.close();
    assert(Deno.lstatSync(behaviorIndexPath(real)).isFile);

    using again = opened(BehaviorIndex.open(behaviorIndexPath(link)));
    assertEquals([...again.rowsFor(WORKSPACE).keys()], ["a.yaml"]);
  },
});

Deno.test({
  name:
    "BehaviorIndex.open: an index directory and file reached through symlinks open as their targets",
  ignore: !POSIX,
  fn: () => {
    using tmp = makeTempIndex();
    const realPath = behaviorIndexPath(join(tmp.dir, "real-home"));
    const first = opened(BehaviorIndex.open(realPath));
    first.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);
    first.close();

    const viaDir = join(tmp.dir, "dir-home");
    Deno.mkdirSync(viaDir);
    Deno.symlinkSync(dirname(realPath), join(viaDir, "behavior-index"), {
      type: "dir",
    });
    const viaFile = behaviorIndexPath(join(tmp.dir, "file-home"));
    Deno.mkdirSync(dirname(viaFile), { recursive: true });
    Deno.symlinkSync(realPath, viaFile, { type: "file" });

    for (const path of [behaviorIndexPath(viaDir), viaFile]) {
      using index = opened(BehaviorIndex.open(path));
      assertEquals([...index.rowsFor(WORKSPACE).keys()], ["a.yaml"], path);
    }
  },
});

// damages one table's root page; open reads neither the rows nor the text
function corruptTable(path: string, table = "behavior_rows"): void {
  const db = new DatabaseSync(path);
  let pageSize: number;
  let rootPage: number;
  try {
    pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    rootPage = Number(
      db.prepare(
        "SELECT rootpage FROM sqlite_master WHERE name = ?",
      ).get(table)?.rootpage,
    );
  } finally {
    db.close();
  }
  const file = Deno.openSync(path, { read: true, write: true });
  try {
    file.seekSync((rootPage - 1) * pageSize, Deno.SeekMode.Start);
    file.writeSync(new Uint8Array(pageSize).fill(0xa5));
  } finally {
    file.close();
  }
}

Deno.test({
  name:
    "BehaviorIndex: a linked index file healed by an operation is built again where the link points",
  ignore: !POSIX,
  fn: () => {
    using tmp = makeTempIndex();
    const realPath = behaviorIndexPath(join(tmp.dir, "real-home"));
    const first = opened(BehaviorIndex.open(realPath));
    first.upsert(
      WORKSPACE.folder,
      Array.from({ length: 200 }, (_, i) => entry(`m${i}.yaml`, `m${i}`)),
    );
    first.close();
    const viaFile = behaviorIndexPath(join(tmp.dir, "file-home"));
    Deno.mkdirSync(dirname(viaFile), { recursive: true });
    Deno.symlinkSync(realPath, viaFile, { type: "file" });
    corruptTable(realPath);

    const damaged = opened(BehaviorIndex.open(viaFile));
    assertEquals(damaged.rowsFor(WORKSPACE).size, 0);
    assertFalse(damaged.isOpen);

    using rebuilt = opened(BehaviorIndex.open(viaFile));
    assertEquals(rebuilt.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]), {
      written: true,
    });
    assert(Deno.lstatSync(viaFile).isSymlink);
    assert(Deno.lstatSync(realPath).isFile);
  },
});

Deno.test("BehaviorIndex.open: a newer index whose schema does not parse here is left alone", () => {
  using tmp = makeTempIndex();
  opened(BehaviorIndex.open(tmp.path)).close();
  writeRaw(tmp.path, `PRAGMA user_version = ${BEHAVIOR_INDEX_VERSION + 1};`);
  const bytes = Deno.readFileSync(tmp.path);
  const at = new TextDecoder("latin1").decode(bytes).indexOf(
    "CREATE TABLE behavior_rows",
  );
  assert(at >= 0);
  bytes.set(new TextEncoder().encode("CREATE TABLX"), at);
  Deno.writeFileSync(tmp.path, bytes);

  assertEquals(BehaviorIndex.open(tmp.path), {
    status: "unavailable",
    reason: "newer",
  });
  assertEquals(Deno.readFileSync(tmp.path), bytes);
  assertFalse(
    [...Deno.readDirSync(dirname(tmp.path))].some((e) =>
      e.name.includes(".corrupt")
    ),
  );
});

Deno.test("BehaviorIndex.upsert: replaces the row under the same key", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [entry("a.yaml", "old", 1)]);
  const newer = entry("a.yaml", "new", 2);
  index.upsert(WORKSPACE.folder, [newer]);

  const rows = index.rowsFor(WORKSPACE);
  assertEquals(rows.size, 1);
  assertEquals(rows.get("a.yaml")!.summary.name, "new");
  assert(
    fingerprintMatches(rows.get("a.yaml")!.fingerprint, newer.fingerprint),
  );
  assertFalse(
    fingerprintMatches(rows.get("a.yaml")!.fingerprint, fingerprint(1)),
  );
});

Deno.test("BehaviorIndex.deleteFiles: removes only the named files of that workspace", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [entry("a.yaml", "a"), entry("b.yaml", "b")]);
  index.upsert(OTHER.folder, [entry("a.yaml", "a")]);

  assertEquals(index.deleteFiles(WORKSPACE.folder, ["a.yaml"]), {
    written: true,
  });
  assertEquals([...index.rowsFor(WORKSPACE).keys()], ["b.yaml"]);
  assertEquals([...index.rowsFor(OTHER).keys()], ["a.yaml"]);
});

Deno.test("BehaviorIndex.deleteWorkspace: removes only that workspace's rows", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);
  index.upsert(OTHER.folder, [entry("b.yaml", "b")]);
  assertEquals(index.workspaceFolders(), [OTHER.folder, WORKSPACE.folder]);

  assertEquals(index.deleteWorkspace(WORKSPACE.folder), { written: true });
  assertEquals(index.workspaceFolders(), [OTHER.folder]);
  assertEquals(index.rowsFor(WORKSPACE).size, 0);
  assertEquals(index.rowsFor(OTHER).size, 1);
});

Deno.test("BehaviorIndex.rowsFor: leaves out a row whose summary does not parse", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [entry("good.yaml", "good")]);
  writeRaw(
    tmp.path,
    `INSERT INTO behavior_rows (workspace_folder, definition_file, fingerprint, summary) VALUES
       ('"${WORKSPACE.folder}"', '"bad.yaml"', '{}', '{"id": 1}'),
       ('"${WORKSPACE.folder}"', '"junk.yaml"', 'not json', 'not json'),
       ('"${WORKSPACE.folder}"', 'unquoted.yaml', '{}', '{}');`,
  );
  assertEquals([...index.rowsFor(WORKSPACE).keys()], ["good.yaml"]);
});

Deno.test("BehaviorIndex.rowsFor: attaches the caller's workspace, not the stored one", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);

  const renamed = { name: "infrastructure", folder: WORKSPACE.folder };
  const row = index.rowsFor(renamed).get("a.yaml")!;
  assertEquals(row.summary.workspace, renamed);
});

Deno.test("BehaviorIndex: every operation on a closed index answers a miss", () => {
  using tmp = makeTempIndex();
  const index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [entry("a.yaml", "a")]);
  index.close();

  assertFalse(index.isOpen);
  assertEquals(index.rowsFor(WORKSPACE).size, 0);
  assertEquals(index.workspaceFolders(), []);
  const closed = { written: false, reason: "closed" } as const;
  assertEquals(index.upsert(WORKSPACE.folder, [entry("b.yaml", "b")]), closed);
  assertEquals(index.deleteFiles(WORKSPACE.folder, ["a.yaml"]), closed);
  assertEquals(index.deleteWorkspace(WORKSPACE.folder), closed);
});

Deno.test("BehaviorIndex.upsert: a write blocked by another writer is dropped, then succeeds", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path, { busyTimeoutMs: 10 }));
  const holder = new DatabaseSync(tmp.path);
  try {
    holder.exec("BEGIN IMMEDIATE");
    const blocked = entry("a.yaml", "a");
    assertEquals(index.upsert(WORKSPACE.folder, [blocked]), {
      written: false,
      reason: "busy",
    });
    assertEquals(index.rowsFor(WORKSPACE).size, 0);

    holder.exec("COMMIT");
    assertEquals(index.upsert(WORKSPACE.folder, [blocked]), { written: true });
    assertEquals(index.rowsFor(WORKSPACE).size, 1);
  } finally {
    holder.close();
  }
});

function described(
  file: string,
  props: { name?: string; description?: string; tags?: Record<string, string> },
): BehaviorIndexEntry {
  return {
    definitionFile: file,
    fingerprint: fingerprint(1),
    summary: createBehaviorSummary({
      id: `id-${file}`,
      name: props.name ?? file,
      type: "@swamp/aws/ec2",
      description: props.description,
      tags: props.tags,
    }),
  };
}

function query(...terms: string[]): BehaviorQuery {
  return { ...emptyBehaviorQuery, terms };
}

function candidateFiles(
  index: BehaviorIndex,
  q: BehaviorQuery,
  workspace = WORKSPACE,
): string[] | undefined {
  const rows = index.candidatesFor([workspace], q)?.get(workspace.folder);
  return rows === undefined ? undefined : [...rows.keys()].sort();
}

function textMatchRow(path: string): unknown {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(
      "SELECT value FROM behavior_meta WHERE key = 'text_match'",
    )
      .get()?.value;
  } finally {
    db.close();
  }
}

Deno.test("BehaviorIndex.candidatesFor: narrows to rows whose free text holds every term", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  assertEquals(index.textMatch, "fts5");
  index.upsert(WORKSPACE.folder, [
    described("web.yaml", { description: "A Web Server" }),
    described("db.yaml", { description: "a database", tags: { role: "web" } }),
    described("cache.yaml", { description: "a cache" }),
  ]);

  assertEquals(candidateFiles(index, query("web")), ["db.yaml", "web.yaml"]);
  assertEquals(candidateFiles(index, query("WEB", "server")), ["web.yaml"]);
  assertEquals(candidateFiles(index, query("id-cache")), ["cache.yaml"]);
  assertEquals(candidateFiles(index, query("aws/ec2")), [
    "cache.yaml",
    "db.yaml",
    "web.yaml",
  ]);
  assertEquals(candidateFiles(index, query("nothing")), []);
});

Deno.test("BehaviorIndex.candidatesFor: a query FTS5 cannot narrow reads every row of the workspace", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [
    described("a.yaml", { description: "alpha" }),
    described("b.yaml", { description: "beta" }),
  ]);
  index.upsert(OTHER.folder, [described("c.yaml", { description: "alpha" })]);

  for (const q of [emptyBehaviorQuery, query("al"), query("ålpha")]) {
    assertEquals(candidateFiles(index, q), ["a.yaml", "b.yaml"]);
  }
  assertEquals(
    candidateFiles(index, { ...emptyBehaviorQuery, types: ["nope"] }),
    ["a.yaml", "b.yaml"],
  );
});

Deno.test("BehaviorIndex.candidatesFor: FTS5 syntax in a term matches literally and never throws", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [
    described("q.yaml", { description: 'say "hi" OR NEAR(x y) name:* ^' }),
    described("plain.yaml", { description: "hi there" }),
  ]);

  for (
    const term of ['"hi" or', "near(x y)", "name:*", "hi there", '"', "or near"]
  ) {
    const found = candidateFiles(index, query(term));
    assert(found !== undefined, term);
  }
  assertEquals(candidateFiles(index, query('"hi" or')), ["q.yaml"]);
  assertEquals(candidateFiles(index, query("name:*")), ["q.yaml"]);
  assertEquals(candidateFiles(index, query("hi there")), ["plain.yaml"]);
});

Deno.test("BehaviorIndex.candidatesFor: matches the text toLowerCase gives, not SQLite's folding", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [
    described("dotted.yaml", { name: "ZZİ" }),
    described("kelvin.yaml", { name: "\u212Aelvin" }),
  ]);

  assertEquals(candidateFiles(index, query("zzi")), ["dotted.yaml"]);
  assertEquals(candidateFiles(index, query("kelvin")), ["kelvin.yaml"]);
});

Deno.test("BehaviorIndex.candidatesFor: follows upsert, deleteFiles and deleteWorkspace", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [
    described("a.yaml", { description: "old words" }),
    described("b.yaml", { description: "shared words" }),
  ]);
  index.upsert(OTHER.folder, [described("a.yaml", { description: "old" })]);

  index.upsert(WORKSPACE.folder, [
    described("a.yaml", { description: "new words" }),
  ]);
  assertEquals(candidateFiles(index, query("old")), []);
  assertEquals(candidateFiles(index, query("new")), ["a.yaml"]);
  assertEquals(candidateFiles(index, query("old"), OTHER), ["a.yaml"]);

  index.deleteFiles(WORKSPACE.folder, ["a.yaml"]);
  assertEquals(candidateFiles(index, query("words")), ["b.yaml"]);

  index.deleteWorkspace(WORKSPACE.folder);
  assertEquals(candidateFiles(index, query("words")), []);
  assertEquals(candidateFiles(index, query("old"), OTHER), ["a.yaml"]);

  const db = new DatabaseSync(tmp.path);
  try {
    const n = (sql: string) => db.prepare(sql).get()?.n;
    assertEquals(n("SELECT count(*) AS n FROM behavior_rows"), 1);
    assertEquals(
      n("SELECT count(*) AS n FROM behavior_text WHERE behavior_text MATCH '\"words\"'"),
      0,
    );
  } finally {
    db.close();
  }
});

Deno.test("BehaviorIndex.candidatesFor: answers each chosen workspace by folder", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  const third = { name: "ops", folder: "/work/ops" };
  const empty = { name: "empty", folder: "/work/empty" };
  index.upsert(WORKSPACE.folder, [
    described("a.yaml", { description: "web" }),
    described("b.yaml", { description: "db" }),
  ]);
  index.upsert(OTHER.folder, [described("c.yaml", { description: "web" })]);
  index.upsert(third.folder, [described("d.yaml", { description: "web" })]);

  for (const q of [query("web"), emptyBehaviorQuery]) {
    const found = index.candidatesFor([WORKSPACE, OTHER, empty, OTHER], q);
    assert(found !== undefined);
    assertEquals([...found.keys()].sort(), [
      OTHER.folder,
      empty.folder,
      WORKSPACE.folder,
    ]);
    assertEquals([...found.get(OTHER.folder)!.keys()], ["c.yaml"]);
    assertEquals(
      found.get(OTHER.folder)!.get("c.yaml")!.summary.workspace,
      OTHER,
    );
    assertEquals(found.get(empty.folder)!.size, 0);
  }
  assertEquals(
    [...index.candidatesFor([WORKSPACE], query("web"))!.get(WORKSPACE.folder)!
      .keys()],
    ["a.yaml"],
  );
  assertEquals(index.candidatesFor([], query("web")), new Map());
});

Deno.test("BehaviorIndex.candidatesFor: undefined when the index cannot answer", () => {
  using tmp = makeTempIndex();
  const index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [described("a.yaml", {})]);
  writeRaw(tmp.path, `PRAGMA user_version = ${BEHAVIOR_INDEX_VERSION + 1};`);
  assertEquals(index.candidatesFor([WORKSPACE], query("a.yaml")), undefined);
  assertFalse(index.isOpen);
  assertEquals(index.candidatesFor([WORKSPACE], emptyBehaviorQuery), undefined);
});

Deno.test("BehaviorIndex.candidatesFor: a damaged text table answers undefined and is rebuilt", () => {
  using tmp = makeTempIndex();
  const first = opened(BehaviorIndex.open(tmp.path));
  first.upsert(
    WORKSPACE.folder,
    Array.from(
      { length: 200 },
      (_, i) => described(`m${i}.yaml`, { description: `words ${i}` }),
    ),
  );
  first.close();
  corruptTable(tmp.path, "behavior_text_data");

  const damaged = opened(BehaviorIndex.open(tmp.path));
  assertEquals(damaged.candidatesFor([WORKSPACE], query("words")), undefined);
  assertFalse(damaged.isOpen);
  assert(Deno.statSync(`${tmp.path}.corrupt`).isFile);

  using rebuilt = opened(BehaviorIndex.open(tmp.path));
  rebuilt.upsert(WORKSPACE.folder, [described("a.yaml", { name: "words" })]);
  assertEquals(candidateFiles(rebuilt, query("words")), ["a.yaml"]);
});

Deno.test("BehaviorIndex.upsert: a damaged text table answers corrupt and moves the file aside", () => {
  using tmp = makeTempIndex();
  const first = opened(BehaviorIndex.open(tmp.path));
  first.upsert(
    WORKSPACE.folder,
    Array.from(
      { length: 200 },
      (_, i) => described(`m${i}.yaml`, { description: `words ${i}` }),
    ),
  );
  first.close();
  corruptTable(tmp.path, "behavior_text_data");

  const damaged = opened(BehaviorIndex.open(tmp.path));
  assertEquals(
    damaged.upsert(WORKSPACE.folder, [
      described("m1.yaml", { description: "other" }),
    ]),
    { written: false, reason: "corrupt" },
  );
  assertFalse(damaged.isOpen);
  assert(Deno.statSync(`${tmp.path}.corrupt`).isFile);
});

Deno.test("BehaviorIndex.open: a version 1 file rebuilds into the current version with FTS5", () => {
  using tmp = makeTempIndex();
  Deno.mkdirSync(dirname(tmp.path), { recursive: true });
  writeRaw(
    tmp.path,
    `CREATE TABLE behavior_rows (
       workspace_folder TEXT NOT NULL,
       definition_file  TEXT NOT NULL,
       fingerprint      TEXT NOT NULL,
       summary          TEXT NOT NULL,
       PRIMARY KEY (workspace_folder, definition_file)
     );
     INSERT INTO behavior_rows VALUES ('"${WORKSPACE.folder}"', '"a.yaml"', '{}', '{}');
     PRAGMA user_version = 1;`,
  );

  using index = opened(BehaviorIndex.open(tmp.path));
  assertEquals(index.textMatch, "fts5");
  assertEquals(index.workspaceFolders(), []);
  assertEquals(textMatchRow(tmp.path), "fts5");
});

Deno.test("BehaviorIndex.open: without FTS5 the index keeps plain rows and every row is a candidate", () => {
  using tmp = makeTempIndex();
  {
    using index = opened(
      BehaviorIndex.open(tmp.path, { fullTextSearch: false }),
    );
    assertEquals(index.textMatch, "plain");
    index.upsert(WORKSPACE.folder, [
      described("a.yaml", { description: "alpha" }),
      described("b.yaml", { description: "beta" }),
    ]);
    index.upsert(OTHER.folder, [described("c.yaml", { description: "alpha" })]);
    assertEquals(candidateFiles(index, query("alpha")), ["a.yaml", "b.yaml"]);
    assertEquals(index.deleteFiles(WORKSPACE.folder, ["b.yaml"]), {
      written: true,
    });
    assertEquals(index.deleteWorkspace(OTHER.folder), { written: true });
    assertEquals(candidateFiles(index, query("alpha")), ["a.yaml"]);
  }
  assertEquals(textMatchRow(tmp.path), "plain");

  // the mode is fixed for the file's life, so a handle never sees it change
  using reopened = opened(BehaviorIndex.open(tmp.path));
  assertEquals(reopened.textMatch, "plain");
  assertEquals(candidateFiles(reopened, query("zzz")), ["a.yaml"]);
});

Deno.test("BehaviorIndex.open: a file built with FTS5 is unavailable to a process without it, and keeps its rows", () => {
  using tmp = makeTempIndex();
  {
    using index = opened(BehaviorIndex.open(tmp.path));
    index.upsert(WORKSPACE.folder, [described("a.yaml", {})]);
  }

  assertEquals(BehaviorIndex.open(tmp.path, { fullTextSearch: false }), {
    status: "unavailable",
    reason: "failed",
  });
  using again = opened(BehaviorIndex.open(tmp.path));
  assertEquals([...again.rowsFor(WORKSPACE).keys()], ["a.yaml"]);
});

Deno.test("BehaviorIndex.open: a current version whose mode and tables disagree rebuilds", () => {
  for (
    const damage of [
      "DELETE FROM behavior_meta;",
      "DROP TABLE behavior_meta;",
      "DROP TABLE behavior_text;",
      "DROP TABLE workflow_text;",
      "DROP TABLE workflow_references;",
      "DROP TABLE workflow_rows;",
      "UPDATE behavior_meta SET value = 'plain';",
    ]
  ) {
    using tmp = makeTempIndex();
    {
      using index = opened(BehaviorIndex.open(tmp.path));
      index.upsert(WORKSPACE.folder, [described("a.yaml", {})]);
    }
    writeRaw(tmp.path, damage);

    using index = opened(BehaviorIndex.open(tmp.path));
    assertEquals(index.textMatch, "fts5", damage);
    assertEquals(index.rowsFor(WORKSPACE).size, 0, damage);
    assertEquals(textMatchRow(tmp.path), "fts5", damage);
  }
});

function workflowEntry(
  file: string,
  props: {
    name?: string;
    description?: string;
    tags?: Record<string, string>;
    references?: Partial<WorkflowReferences>;
  } = {},
  mtimeMs = 1,
  requireJobs = false,
): WorkflowIndexEntry {
  return {
    workflowFile: file,
    fingerprint: fingerprint(mtimeMs),
    requireJobs,
    summary: createWorkflowSummary({
      workspace: WORKSPACE,
      id: `id-${file}`,
      name: props.name ?? file,
      description: props.description,
      tags: props.tags,
      jobCount: 1,
      stepCount: 2,
      references: props.references,
      dynamicReferences: false,
    }),
  };
}

function workflowQuery(
  terms: string[],
  uses: string[] = [],
): WorkflowQuery {
  return { ...emptyWorkflowQuery, terms, uses };
}

function workflowCandidates(
  index: BehaviorIndex,
  q: WorkflowQuery,
  workspace = WORKSPACE,
): string[] | undefined {
  const rows = index.workflowCandidatesFor([workspace], q)?.get(
    workspace.folder,
  );
  return rows === undefined ? undefined : [...rows.keys()].sort();
}

Deno.test("BehaviorIndex.upsertWorkflows: round-trips a row with the caller's workspace attached", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  const written = workflowEntry("workflows/workflow-a.yaml", {
    references: { definitions: ["db"], types: ["@swamp/aws/s3"] },
  });
  assertEquals(index.upsertWorkflows(WORKSPACE.folder, [written]), {
    written: true,
  });
  const renamed = { name: "renamed", folder: WORKSPACE.folder };
  const row = index.workflowRowsFor(renamed).get(written.workflowFile);
  assert(row !== undefined);
  assert(fingerprintMatches(row.fingerprint, written.fingerprint));
  assertEquals(row.summary, { ...written.summary, workspace: renamed });
  assertEquals(index.workflowWorkspaceFolders(), [WORKSPACE.folder]);
});

Deno.test("BehaviorIndex.upsertWorkflows: keeps which jobs rule a row's file was read under, and replaces it", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("flows/a.yaml", {}, 1, true),
    workflowEntry("workflows/workflow-b.yaml"),
  ]);
  const rows = index.workflowRowsFor(WORKSPACE);
  assertEquals(rows.get("flows/a.yaml")?.requireJobs, true);
  assertEquals(rows.get("workflows/workflow-b.yaml")?.requireJobs, false);

  index.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("flows/a.yaml", {}, 2, false),
  ]);
  assertEquals(
    index.workflowRowsFor(WORKSPACE).get("flows/a.yaml")?.requireJobs,
    false,
  );
});

Deno.test("BehaviorIndex.workflowRowsFor: leaves out a row whose summary does not parse", () => {
  using tmp = makeTempIndex();
  {
    using index = opened(BehaviorIndex.open(tmp.path));
    index.upsertWorkflows(WORKSPACE.folder, [workflowEntry("a.yaml")]);
  }
  writeRaw(tmp.path, "UPDATE workflow_rows SET summary = '{\"id\": 1}';");
  using index = opened(BehaviorIndex.open(tmp.path));
  assertEquals(index.workflowRowsFor(WORKSPACE).size, 0);
});

Deno.test("BehaviorIndex.upsertWorkflows: replacing a row replaces its text and references", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("a.yaml", {
      description: "alpha",
      references: { definitions: ["old-db"] },
    }),
  ]);
  index.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("a.yaml", {
      description: "beta",
      references: { definitions: ["new-db"] },
    }, 2),
  ]);
  assertEquals(workflowCandidates(index, workflowQuery(["alpha"])), []);
  assertEquals(workflowCandidates(index, workflowQuery(["beta"])), ["a.yaml"]);
  assertEquals(workflowCandidates(index, workflowQuery([], ["old-db"])), []);
  assertEquals(
    workflowCandidates(index, workflowQuery([], ["NEW-DB"])),
    ["a.yaml"],
  );
});

Deno.test("BehaviorIndex.workflowCandidatesFor: uses: matches a name, a type, and a type above it", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("a.yaml", { references: { definitions: ["Db"] } }),
    workflowEntry("b.yaml", { references: { types: ["@swamp/aws/s3"] } }),
    workflowEntry("c.yaml", { references: { workflows: ["child"] } }),
    workflowEntry("d.yaml", { references: { types: ["@swamp/aws-x/s3"] } }),
  ]);
  const uses = (value: string) =>
    workflowCandidates(index, workflowQuery([], [value]));
  assertEquals(uses("db"), ["a.yaml"]);
  assertEquals(uses("@swamp/aws/s3"), ["b.yaml"]);
  assertEquals(uses("@SWAMP/aws"), ["b.yaml"]);
  assertEquals(uses("@swamp::aws"), ["b.yaml"]);
  assertEquals(uses("@swamp"), ["b.yaml", "d.yaml"]);
  assertEquals(uses("@swamp/aw"), []);
  assertEquals(uses("child"), ["c.yaml"]);
  assertEquals(uses("%"), []);
  assertEquals(
    workflowCandidates(index, workflowQuery([], ["db", "child"])),
    [],
  );
});

Deno.test("BehaviorIndex.workflowCandidatesFor: narrows free text and treats FTS5 syntax as text", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("a.yaml", { description: "deploys the web tier" }),
    workflowEntry("b.yaml", { tags: { env: "Production" } }),
  ]);
  assertEquals(workflowCandidates(index, workflowQuery(["WEB"])), ["a.yaml"]);
  assertEquals(
    workflowCandidates(index, workflowQuery(["product"])),
    ["b.yaml"],
  );
  for (const term of ['"', "OR", "NEAR(a b)", "name:web", "*", "a AND"]) {
    assert(workflowCandidates(index, workflowQuery([term])) !== undefined);
  }
  // a term FTS5 cannot answer reads every row
  assertEquals(
    workflowCandidates(index, workflowQuery(["zz"])),
    ["a.yaml", "b.yaml"],
  );
});

Deno.test("BehaviorIndex.deleteWorkflowFiles and deleteWorkflowWorkspace: remove rows, text and references", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  const refs = { references: { definitions: ["db"] }, description: "alpha" };
  index.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("a.yaml", refs),
    workflowEntry("b.yaml", refs),
  ]);
  index.upsertWorkflows(OTHER.folder, [workflowEntry("a.yaml", refs)]);

  assertEquals(index.deleteWorkflowFiles(WORKSPACE.folder, ["b.yaml"]), {
    written: true,
  });
  assertEquals(
    workflowCandidates(index, workflowQuery(["alpha"], ["db"])),
    ["a.yaml"],
  );
  assertEquals(index.deleteWorkflowWorkspace(WORKSPACE.folder), {
    written: true,
  });
  assertEquals(workflowCandidates(index, workflowQuery(["alpha"])), []);
  assertEquals(
    workflowCandidates(index, workflowQuery(["alpha"], ["db"]), OTHER),
    ["a.yaml"],
  );
  assertEquals(index.workflowWorkspaceFolders(), [OTHER.folder]);

  const db = new DatabaseSync(tmp.path);
  try {
    const references = db.prepare(
      "SELECT COUNT(*) AS n FROM workflow_references",
    ).get()?.n;
    assertEquals(references, 1);
  } finally {
    db.close();
  }
});

Deno.test("BehaviorIndex: behavior and workflow operations leave each other's rows alone", () => {
  using tmp = makeTempIndex();
  using index = opened(BehaviorIndex.open(tmp.path));
  index.upsert(WORKSPACE.folder, [described("models/a.yaml", {})]);
  index.upsertWorkflows(WORKSPACE.folder, [workflowEntry("workflows/a.yaml")]);

  index.deleteWorkspace(WORKSPACE.folder);
  assertEquals(index.workflowRowsFor(WORKSPACE).size, 1);

  index.upsert(WORKSPACE.folder, [described("models/a.yaml", {})]);
  index.deleteWorkflowWorkspace(WORKSPACE.folder);
  assertEquals(index.rowsFor(WORKSPACE).size, 1);
  assertEquals(index.workspaceFolders(), [WORKSPACE.folder]);
  assertEquals(index.workflowWorkspaceFolders(), []);
});

Deno.test("BehaviorIndex.open: a version 2 file rebuilds with workflow tables", () => {
  using tmp = makeTempIndex();
  Deno.mkdirSync(dirname(tmp.path), { recursive: true });
  writeRaw(
    tmp.path,
    `CREATE TABLE behavior_rows (
       id INTEGER PRIMARY KEY, workspace_folder TEXT NOT NULL,
       definition_file TEXT NOT NULL, fingerprint TEXT NOT NULL,
       summary TEXT NOT NULL, UNIQUE (workspace_folder, definition_file)
     );
     CREATE TABLE behavior_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
     INSERT INTO behavior_meta VALUES ('text_match', 'plain');
     INSERT INTO behavior_rows (workspace_folder, definition_file, fingerprint, summary)
       VALUES ('"${WORKSPACE.folder}"', '"a.yaml"', '{}', '{}');
     PRAGMA user_version = 2;`,
  );

  using index = opened(BehaviorIndex.open(tmp.path));
  assertEquals(index.textMatch, "fts5");
  assertEquals(index.workspaceFolders(), []);
  assertEquals(
    index.upsertWorkflows(WORKSPACE.folder, [workflowEntry("a.yaml")]),
    { written: true },
  );
});

Deno.test("BehaviorIndex: without FTS5 workflow rows are kept plain and narrowed only by uses:", () => {
  using tmp = makeTempIndex();
  using index = opened(
    BehaviorIndex.open(tmp.path, { fullTextSearch: false }),
  );
  index.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("a.yaml", { references: { definitions: ["db"] } }),
    workflowEntry("b.yaml"),
  ]);
  assertEquals(
    workflowCandidates(index, workflowQuery(["zzz"])),
    ["a.yaml", "b.yaml"],
  );
  assertEquals(workflowCandidates(index, workflowQuery([], ["db"])), [
    "a.yaml",
  ]);
  assertEquals(index.deleteWorkflowFiles(WORKSPACE.folder, ["a.yaml"]), {
    written: true,
  });
  assertEquals(workflowCandidates(index, workflowQuery([])), ["b.yaml"]);
});

Deno.test("BehaviorIndex.workflowCandidatesFor: a damaged workflow text table answers undefined and is rebuilt", () => {
  using tmp = makeTempIndex();
  const first = opened(BehaviorIndex.open(tmp.path));
  first.upsertWorkflows(
    WORKSPACE.folder,
    Array.from(
      { length: 200 },
      (_, i) => workflowEntry(`w${i}.yaml`, { description: `words ${i}` }),
    ),
  );
  first.close();
  corruptTable(tmp.path, "workflow_text_data");

  const damaged = opened(BehaviorIndex.open(tmp.path));
  assertEquals(
    damaged.workflowCandidatesFor([WORKSPACE], workflowQuery(["words"])),
    undefined,
  );
  assertFalse(damaged.isOpen);
  assert(Deno.statSync(`${tmp.path}.corrupt`).isFile);

  using rebuilt = opened(BehaviorIndex.open(tmp.path));
  rebuilt.upsertWorkflows(WORKSPACE.folder, [
    workflowEntry("a.yaml", { name: "words" }),
  ]);
  assertEquals(workflowCandidates(rebuilt, workflowQuery(["words"])), [
    "a.yaml",
  ]);
});

Deno.test("BehaviorIndex: every workflow operation on a closed index answers a miss", () => {
  using tmp = makeTempIndex();
  const index = opened(BehaviorIndex.open(tmp.path));
  index.close();
  assertEquals(index.workflowRowsFor(WORKSPACE).size, 0);
  assertEquals(
    index.workflowCandidatesFor([WORKSPACE], emptyWorkflowQuery),
    undefined,
  );
  assertEquals(index.workflowWorkspaceFolders(), []);
  const closed = { written: false, reason: "closed" } as const;
  assertEquals(
    index.upsertWorkflows(WORKSPACE.folder, [workflowEntry("a.yaml")]),
    closed,
  );
  assertEquals(index.deleteWorkflowFiles(WORKSPACE.folder, ["a.yaml"]), closed);
  assertEquals(index.deleteWorkflowWorkspace(WORKSPACE.folder), closed);
});

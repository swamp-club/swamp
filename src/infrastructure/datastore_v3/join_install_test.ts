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
  assertEquals,
  assertFalse,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ChunkStore } from "../../domain/datastore_v3/chunk_store.ts";
import { MemoryStorage } from "../../domain/datastore_v3/v3_test_helpers.ts";
import { CatalogStore } from "../persistence/catalog_store.ts";
import { ReadModelState } from "./read_model_state.ts";
import { readModelStateDir } from "./record_path_guard.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";
import {
  type JoinFileEntry,
  JoinInstallRefusedError,
  SqliteReadModel,
} from "./sqlite_read_model.ts";
import { v3CacheRoot } from "./v3_datastore.ts";

interface Row {
  readonly key: string;
  readonly bytes: string;
  readonly owed?: boolean;
  /** the default namespace when absent */
  readonly namespace?: string;
}

const OWNER = "model--command~shell--web";

const sha = (text: string) =>
  createHash("sha256").update(new TextEncoder().encode(text)).digest("hex");

/** a template's read model state and catalog, holding `rows` as materialised */
function source(dir: string, rows: readonly Row[]): {
  stateDb: string;
  catalogDb: string;
  namespaces: readonly string[];
} {
  const stateDb = join(dir, "source-state.sqlite");
  ReadModelState.open(stateDb).close();
  const db = new DatabaseSync(stateDb);
  try {
    db.exec("INSERT INTO meta (key, value) VALUES ('cursor', 7)");
    for (const row of rows) {
      db.prepare(
        "INSERT INTO materialised_keys (namespace, record_key, owner, mark, present) VALUES (?, ?, ?, 1, 1)",
      ).run(row.namespace ?? "", row.key, OWNER);
      db.prepare(
        "INSERT INTO live_records (namespace, partition, record_key, sha256) VALUES (?, ?, ?, ?)",
      ).run(row.namespace ?? "", OWNER, row.key, sha(row.bytes));
      if (row.owed === true) {
        db.prepare(
          "INSERT INTO owed_files (namespace, record_key, owner, mark, content) VALUES ('', ?, ?, 1, ?)",
        ).run(row.key, OWNER, btoa(row.bytes));
      }
    }
  } finally {
    db.close();
  }
  const catalogDb = join(dir, "source-catalog.sqlite");
  new CatalogStore(catalogDb).close();
  return { stateDb, catalogDb, namespaces: [""] };
}

async function* entries(
  rows: readonly { key: string; bytes: string; namespace?: string }[],
): AsyncGenerator<JoinFileEntry> {
  for (const row of rows) {
    yield {
      namespace: row.namespace ?? "",
      key: row.key,
      bytes: new TextEncoder().encode(row.bytes),
    };
  }
}

interface Env {
  readonly dir: string;
  readonly repoDir: string;
  readonly readModel: SqliteReadModel;
}

async function withFreshReadModel(fn: (env: Env) => Promise<void>) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-join-install-" }),
  );
  const repoDir = join(dir, "repo");
  const store = SqliteCommitStore.open(join(dir, "commits.db"), {
    follower: true,
  });
  const readModel = SqliteReadModel.open({
    commitStore: store,
    chunkStore: new ChunkStore(new MemoryStorage()),
    cacheRoot: (ns) => v3CacheRoot(repoDir, ns),
    stateDir: readModelStateDir(repoDir),
    bootIdentity: () => Promise.resolve("boot-1"),
  });
  try {
    await fn({ dir, repoDir, readModel });
  } finally {
    await readModel.close();
    await store.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

const signal = () => new AbortController().signal;

const ROWS: Row[] = [
  { key: "data/command/shell/web/a/1/metadata.yaml", bytes: "a: 1\n" },
  { key: "outputs/out-1.yaml", bytes: "out: 1\n" },
];

Deno.test("SqliteReadModel.installJoin: writes the template's files as its state shows them", async () => {
  await withFreshReadModel(async ({ dir, repoDir, readModel }) => {
    const installed = await readModel.installJoin({
      ...source(dir, [...ROWS, {
        key: "data/command/shell/web/a/1/raw",
        bytes: "owed",
        owed: true,
      }]),
      files: entries(ROWS),
    }, signal());
    assertEquals(installed.files, 2);
    for (const row of ROWS) {
      assertEquals(
        await Deno.readTextFile(join(repoDir, ".swamp", row.key)),
        row.bytes,
      );
    }
    assertFalse(readModel.isFresh());
  });
});

const refusals: {
  name: string;
  rows: Row[];
  files: { key: string; bytes: string; namespace?: string }[];
  before?: (repoDir: string, dir: string) => Promise<void>;
}[] = [
  {
    name: "an entry its state does not show",
    rows: ROWS,
    files: [...ROWS, { key: "outputs/extra.yaml", bytes: "x" }],
  },
  {
    name: "an entry whose bytes are not its record's",
    rows: ROWS,
    files: [ROWS[0], { key: ROWS[1].key, bytes: "tampered" }],
  },
  {
    name: "an owed file sent as a file",
    rows: [...ROWS, { key: "outputs/owed.yaml", bytes: "o", owed: true }],
    files: [...ROWS, { key: "outputs/owed.yaml", bytes: "o" }],
  },
  {
    name: "a namespace that climbs out of the checkout",
    rows: [{ key: "outputs/x.yaml", bytes: "x", namespace: "../../escape" }],
    files: [{ key: "outputs/x.yaml", bytes: "x", namespace: "../../escape" }],
  },
  {
    name: "another namespace than this checkout's",
    rows: [{ key: "outputs/x.yaml", bytes: "x", namespace: "acme" }],
    files: [{ key: "outputs/x.yaml", bytes: "x", namespace: "acme" }],
  },
  {
    name: "a file entry in a namespace its state does not hold",
    rows: ROWS,
    files: [...ROWS, { key: "outputs/x.yaml", bytes: "x", namespace: "../up" }],
  },
  {
    name: "an absolute key",
    rows: [{ key: "/etc/swamp-join-escape", bytes: "x" }],
    files: [{ key: "/etc/swamp-join-escape", bytes: "x" }],
  },
  {
    name: "a stream short of what its state shows",
    rows: ROWS,
    files: [ROWS[0]],
  },
  {
    name: "two paths that fold to one name",
    rows: [
      { key: "outputs/Same.yaml", bytes: "1" },
      { key: "outputs/same.yaml", bytes: "2" },
    ],
    files: [
      { key: "outputs/Same.yaml", bytes: "1" },
      { key: "outputs/same.yaml", bytes: "2" },
    ],
  },
  {
    name: "a key outside the datastore's directories",
    rows: [{ key: "notadatastoredir/x.yaml", bytes: "x" }],
    files: [{ key: "notadatastoredir/x.yaml", bytes: "x" }],
  },
  {
    name: "a file already at its path",
    rows: ROWS,
    files: ROWS,
    before: async (repoDir) => {
      await Deno.mkdir(join(repoDir, ".swamp", "outputs"), { recursive: true });
      await Deno.writeTextFile(join(repoDir, ".swamp", ROWS[1].key), "local");
    },
  },
];

if (Deno.build.os !== "windows") {
  refusals.push({
    name: "a parent directory that is a link",
    rows: ROWS,
    files: ROWS,
    before: async (repoDir, dir) => {
      await Deno.mkdir(join(dir, "elsewhere"), { recursive: true });
      await Deno.mkdir(join(repoDir, ".swamp"), { recursive: true });
      await Deno.symlink(
        join(dir, "elsewhere"),
        join(repoDir, ".swamp", "outputs"),
        { type: "dir" },
      );
    },
  });
}

for (const refusal of refusals) {
  Deno.test(`SqliteReadModel.installJoin: refuses ${refusal.name}`, async () => {
    await withFreshReadModel(async ({ dir, repoDir, readModel }) => {
      await refusal.before?.(repoDir, dir);
      await assertRejects(
        () =>
          readModel.installJoin({
            ...source(dir, refusal.rows),
            files: entries(refusal.files),
          }, signal()),
        Error,
      );
      // nothing lands outside the checkout, whatever the snapshot named
      for (const outside of [join(dir, "escape"), join(dir, "repo", "up")]) {
        await assertRejects(() => Deno.lstat(outside), Deno.errors.NotFound);
      }
    });
  });
}

Deno.test("SqliteReadModel.installJoin: a refusal is a JoinInstallRefusedError, and takes back every file and directory it made", async () => {
  for (const kept of [false, true]) {
    await withFreshReadModel(async ({ dir, repoDir, readModel }) => {
      const many: Row[] = Array.from({ length: 40 }, (_, i) => ({
        key: `outputs/o-${i}.yaml`,
        bytes: `o ${i}`,
      }));
      const outputs = join(repoDir, ".swamp", "outputs");
      if (kept) {
        // a directory that was there first, and a file of its own
        await Deno.mkdir(outputs, { recursive: true });
        await Deno.writeTextFile(join(outputs, "mine.txt"), "mine");
      }
      async function* failing(): AsyncGenerator<JoinFileEntry> {
        yield* entries(many.slice(0, 30));
        throw new JoinInstallRefusedError("the stream broke");
      }
      await assertRejects(
        () =>
          readModel.installJoin(
            { ...source(dir, many), files: failing() },
            signal(),
          ),
        JoinInstallRefusedError,
      );
      const left = async () => {
        const names: string[] = [];
        try {
          for await (const entry of Deno.readDir(outputs)) {
            names.push(entry.name);
          }
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
          return undefined;
        }
        return names;
      };
      assertEquals(await left(), kept ? ["mine.txt"] : undefined);
    });
  }
});

Deno.test("ReadModelState.installJoinFrom: refuses another schema and a state that is not fresh", async () => {
  // node:sqlite refuses a path through a symlink, as macOS temp dirs are
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-join-state-" }),
  );
  try {
    const { stateDb } = source(dir, ROWS);
    const target = ReadModelState.open(join(dir, "target.sqlite"));
    try {
      const other = join(dir, "other.sqlite");
      await Deno.copyFile(stateDb, other);
      const db = new DatabaseSync(other);
      db.exec("PRAGMA user_version = 1");
      db.close();
      assertThrows(() => target.installJoinFrom(other, [""]));
      target.installJoinFrom(stateDb, [""]);
      assertEquals(target.cursor(), 7);
      assertFalse(target.isComplete());
      assertThrows(() => target.installJoinFrom(stateDb, [""]));
    } finally {
      target.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CatalogStore.installJoinRowsFrom: refuses another schema and a catalog holding rows", async () => {
  // node:sqlite refuses a path through a symlink, as macOS temp dirs are
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-join-catalog-" }),
  );
  try {
    const { catalogDb } = source(dir, []);
    const target = new CatalogStore(join(dir, "target.sqlite"));
    try {
      const other = join(dir, "other.sqlite");
      await Deno.copyFile(catalogDb, other);
      const db = new DatabaseSync(other);
      db.exec(
        "UPDATE catalog_meta SET value = '1' WHERE key = 'schema_version'",
      );
      db.close();
      assertThrows(() => target.installJoinRowsFrom(other));
      const generation = target.generation();
      target.installJoinRowsFrom(catalogDb);
      assertEquals(target.generation(), generation);
    } finally {
      target.close();
    }
    const held = join(dir, "held.sqlite");
    new CatalogStore(held).close();
    const db = new DatabaseSync(held);
    db.exec(
      "INSERT INTO catalog_renames (namespace, type_normalized, model_id, data_name, renamed_to) VALUES ('', 't', 'm', 'a', 'b')",
    );
    db.close();
    const holding = new CatalogStore(held);
    try {
      assertThrows(() => holding.installJoinRowsFrom(catalogDb));
    } finally {
      holding.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

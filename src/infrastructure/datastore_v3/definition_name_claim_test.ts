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

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import {
  ChunkIntegrityError,
  ChunkMissingError,
} from "../../domain/datastore_v3/chunk_store.ts";
import { createIntent } from "../../domain/datastore_v3/intent.ts";
import { type Op, putOp, tombstoneOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { modelCommit } from "../../domain/datastore_v3/v3_test_helpers.ts";
import {
  type ContentReader,
  definitionNamesOf,
} from "./definition_name_claim.ts";
import { SqliteCommitStore } from "./sqlite_commit_store.ts";
import type { SqliteReadModel } from "./sqlite_read_model.ts";

const signal = new AbortController().signal;
const auto = (id: string) => partitionOf({ kind: "definition", id });
const config = (name: string) =>
  partitionOf({ kind: "config", definitionKind: "model", name });

interface Content {
  readonly blob?: BlobRef;
}

function save(
  id: string,
  name: string,
  { file = name, type = "test", blob }: Content & {
    readonly file?: string;
    readonly type?: string;
  } = {},
): Promise<Op> {
  return putOp({
    intent: createIntent({
      kind: "auto-definition.save",
      autoDefinition: { id },
    }),
    key: RecordKey.create(`auto-definitions/${type}/${file}.yaml`),
    ...(blob === undefined
      ? { inline: btoa(`id: ${id}\nname: "${name}"\n`) }
      : { blob }),
  });
}

function remove(id: string, file: string): Op {
  return tombstoneOp({
    intent: createIntent({
      kind: "auto-definition.delete",
      autoDefinition: { id },
    }),
    key: RecordKey.create(`auto-definitions/test/${file}.yaml`),
  });
}

function author(
  id: string,
  name: string,
  { type = "test", blob }: Content & { readonly type?: string } = {},
): Promise<Op> {
  return putOp({
    intent: createIntent({
      kind: "definition.create",
      definition: { kind: "model", name },
    }),
    key: RecordKey.create(`config/models/${type}/${id}.yaml`),
    ...(blob === undefined
      ? { inline: btoa(`id: ${id}\nname: ${name}\ntype: ${type}\n`) }
      : { blob }),
  });
}

function unauthor(id: string, name: string): Op {
  return tombstoneOp({
    intent: createIntent({
      kind: "definition.delete",
      definition: { kind: "model", name },
    }),
    key: RecordKey.create(`config/models/test/${id}.yaml`),
  });
}

function chunk(n: number): BlobRef {
  return BlobRef.create({ sha256: `${n}`.repeat(64).slice(0, 64), size: 10 });
}

/** a log other checkouts append to, and the checks of several checkouts on it */
async function withLog(
  fn: (log: ReturnType<typeof logOf>) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const store = SqliteCommitStore.open(join(dir, "commits.db"));
  try {
    await fn(logOf(store, join(dir, "commits.db")));
  } finally {
    await store.close();
    // Windows may hold the file a moment longer
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function logOf(store: SqliteCommitStore, path: string) {
  const seqs = new Map<string, number>();
  const caughtUp: string[] = [];
  const reads: string[] = [];
  const contents = new Map<string, string | Error>();
  const readContent: ContentReader = (blob) => {
    reads.push(blob.sha256);
    const content = contents.get(blob.sha256)!;
    return content instanceof Error
      ? Promise.reject(content)
      : Promise.resolve(new TextEncoder().encode(content));
  };
  /** this checkout's read model: the seq it applied, and its files */
  const copies = new Map<
    string,
    { readonly applied: number; readonly files: Record<string, string> }
  >();
  const namesOf = (isCopy = false) =>
    definitionNamesOf({
      datastorePath: "/ds",
      namespace: "",
      commitStore: store,
      readModel: {
        catchUp: () => Promise.resolve({ applied: 0, cursor: 0 }),
        catchUpPartition: (_namespace, partition) => {
          caughtUp.push(partition.toString());
          return Promise.resolve({ applied: 1, cursor: 0 });
        },
        isComplete: () => true,
        appliedSeq: (_namespace, partition) =>
          Promise.resolve(copies.get(partition.toString())?.applied ?? 0),
        liveKeysUnder: (_namespace, partition) =>
          Promise.resolve(
            Object.keys(copies.get(partition.toString())?.files ?? {}),
          ),
        recordBytes: (_namespace, partition, key) => {
          const text = copies.get(partition.toString())?.files[key];
          return Promise.resolve(
            text === undefined ? undefined : {
              record: {
                sha256: "",
                writer: undefined,
              } as unknown as NonNullable<
                Awaited<ReturnType<SqliteReadModel["recordBytes"]>>
              >["record"],
              bytes: new TextEncoder().encode(text),
            },
          );
        },
      },
      readContent,
      isCopy,
    });
  const names = namesOf();
  return {
    store,
    names,
    namesOf,
    caughtUp,
    copies,
    reads,
    contents,
    /** the stored body of a commit no longer reads as one */
    damage(partition: ReturnType<typeof auto>, seq: number) {
      const db = new DatabaseSync(path);
      try {
        db.prepare(
          "UPDATE commits SET body = 'damaged' WHERE partition = ? AND seq = ?",
        ).run(partition.toString(), seq);
      } finally {
        db.close();
      }
    },
    async land(
      partition: ReturnType<typeof auto>,
      ...ops: (Op | Promise<Op>)[]
    ) {
      const key = partition.toString();
      const seq = (seqs.get(key) ?? 0) + 1;
      seqs.set(key, seq);
      await store.append(modelCommit(seq, await Promise.all(ops), {
        partition,
        txnId: crypto.randomUUID(),
      }));
    },
    async taken(op: Op | Promise<Op>, partition: ReturnType<typeof auto>) {
      return (await names.taken(partition, [await op], signal))?.name;
    },
    async autoTaken(name: string, type = "test") {
      const id = crypto.randomUUID();
      return (await names.taken(
        auto(id),
        [await save(id, name, { type })],
        signal,
      ))?.name;
    },
    async authoredTaken(name: string, id: string = crypto.randomUUID()) {
      return (await names.taken(config(name), [await author(id, name)], signal))
        ?.name;
    },
  };
}

async function captureWarnings(fn: () => Promise<void>): Promise<string[]> {
  const records: LogRecord[] = [];
  await configure({
    sinks: { capture: (record: LogRecord) => records.push(record) },
    loggers: [{
      category: ["datastore", "v3", "names"],
      lowestLevel: "warning",
      sinks: ["capture"],
    }],
    reset: true,
  });
  try {
    await fn();
  } finally {
    await reset();
  }
  return records.map((record) => record.message.map(String).join(""));
}

Deno.test("definitionNamesOf: a name one tier holds is taken for the other tier and for its own", async () => {
  await withLog(async (log) => {
    const [made, written] = [crypto.randomUUID(), crypto.randomUUID()];
    await log.land(auto(made), save(made, "made"));
    await log.land(config("written"), author(written, "written"));
    assertEquals(await log.autoTaken("made"), "made");
    assertEquals(await log.authoredTaken("made"), "made");
    assertEquals(log.caughtUp, [auto(made), auto(made)].map(String));
    assertEquals(await log.autoTaken("written"), "written");
    assertEquals(await log.authoredTaken("written"), "written");
    assertEquals(await log.autoTaken("free"), undefined);
    assertEquals(await log.authoredTaken("free"), undefined);
  });
});

Deno.test("definitionNamesOf: a definition's own copy in the other tier, and a save under the name it has, are not refused", async () => {
  await withLog(async (log) => {
    const [id, rival] = [crypto.randomUUID(), crypto.randomUUID()];
    await log.land(auto(id), save(id, "mine"));
    assertEquals(await log.authoredTaken("mine", id), undefined);
    // a pair an older swamp left: neither is refused an edit
    await log.land(auto(rival), save(rival, "mine"));
    assertEquals(await log.taken(save(id, "mine"), auto(id)), undefined);
    assertEquals(await log.taken(save(rival, "mine"), auto(rival)), undefined);
    assertEquals(await log.autoTaken("mine"), "mine");
  });
});

Deno.test("definitionNamesOf: a name is free again once its definition is deleted or renamed, in either tier", async () => {
  await withLog(async (log) => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    await log.land(auto(a), save(a, "gone"));
    await log.land(config("old"), author(b, "old"));
    assertEquals(await log.autoTaken("gone"), "gone");
    assertEquals(await log.autoTaken("old"), "old");
    await log.land(auto(a), remove(a, "gone"), save(a, "renamed"));
    await log.land(config("old"), unauthor(b, "old"));
    assertEquals(await log.autoTaken("gone"), undefined);
    assertEquals(await log.autoTaken("renamed"), "renamed");
    assertEquals(await log.autoTaken("old"), undefined);
  });
});

Deno.test("definitionNamesOf: a definition stored under its id holds the name its newest content declares", async () => {
  await withLog(async (log) => {
    const id = crypto.randomUUID();
    await log.land(auto(id), save(id, "@acme/it's", { file: id }));
    assertEquals(await log.autoTaken("@acme/it's"), "@acme/it's");
    await log.land(auto(id), save(id, "@acme/renamed", { file: id }));
    assertEquals(await log.autoTaken("@acme/it's"), undefined);
    assertEquals(await log.autoTaken("@acme/renamed"), "@acme/renamed");
    await log.land(auto(id), remove(id, id));
    assertEquals(await log.autoTaken("@acme/renamed"), undefined);
  });
});

Deno.test("definitionNamesOf: a type named within its type shares its name with another type, and any other type is judged against every type", async () => {
  await withLog(async (log) => {
    const id = crypto.randomUUID();
    const type = "swamp/serve-member";
    await log.land(auto(id), save(id, "edge", { type }));
    assertEquals(await log.autoTaken("edge", "swamp/serve-share"), undefined);
    assertEquals(await log.autoTaken("edge", type), "edge");
    for (const other of ["test", "swamp/group", "swamp/added-later"]) {
      assertEquals(await log.autoTaken("edge", other), "edge", other);
    }
  });
});

Deno.test("definitionNamesOf: chunked content is read for the name it declares, once per file held", async () => {
  await withLog(async (log) => {
    const [a, b, mine] = [1, 2, 3].map(() => crypto.randomUUID() as string);
    log.contents.set(chunk(1).sha256, "name: big\n");
    log.contents.set(chunk(2).sha256, `id: ${b}\nname: page\ntype: test\n`);
    await log.land(auto(a), save(a, "", { file: a, blob: chunk(1) }));
    await log.land(config("page"), author(b, "page", { blob: chunk(2) }));
    assertEquals(await log.autoTaken("big"), "big");
    assertEquals(await log.autoTaken("big"), "big");
    assertEquals(log.reads, [chunk(1).sha256]);
    assertEquals(await log.autoTaken("page"), "page");
    log.contents.set(chunk(3).sha256, "name: big\n");
    assertEquals(
      await log.taken(
        save(mine, "", { file: mine, blob: chunk(3) }),
        auto(mine),
      ),
      "big",
    );
  });
});

Deno.test("definitionNamesOf: a commit whose own content cannot be read is refused, and a damaged authored file still holds its name", async () => {
  await withLog(async (log) => {
    const [a, b, mine] = [1, 2, 3].map(() => crypto.randomUUID() as string);
    log.contents.set(chunk(1).sha256, new ChunkIntegrityError("damaged"));
    log.contents.set(chunk(2).sha256, new ChunkMissingError("", "2"));
    await log.land(auto(a), save(a, "", { file: a, blob: chunk(1) }));
    await log.land(config("page"), author(b, "page", { blob: chunk(2) }));
    assertEquals(await log.autoTaken("page"), "page");
    assertEquals(await log.autoTaken("other"), undefined);
    for (
      const [n, error] of [[1, ChunkIntegrityError], [
        2,
        ChunkMissingError,
      ]] as const
    ) {
      await assertRejects(
        () =>
          log.taken(
            save(mine, "", { file: mine, blob: chunk(n) }),
            auto(mine),
          ),
        error,
      );
    }
  });
});

Deno.test("definitionNamesOf: a held file storage cannot read for now fails the check, and is read again by the next", async () => {
  await withLog(async (log) => {
    const id = crypto.randomUUID();
    log.contents.set(chunk(1).sha256, new Error("timed out"));
    await log.land(auto(id), save(id, "", { file: id, blob: chunk(1) }));
    await assertRejects(() => log.autoTaken("big"), Error, "timed out");
    log.contents.set(chunk(1).sha256, "name: big\n");
    assertEquals(await log.autoTaken("big"), "big");
  });
});

Deno.test("definitionNamesOf: claims of one name run one at a time across handles on one datastore", async () => {
  await withLog(async (log) => {
    const [a, b] = [log.namesOf(), log.namesOf()];
    const order: string[] = [];
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const first = a.exclusively(["n", "o"], async () => {
      order.push("a in");
      entered.resolve();
      await gate;
      order.push("a out");
    });
    await entered.promise;
    const second = b.exclusively(["o"], () => {
      order.push("b in");
      return Promise.resolve();
    });
    await b.exclusively(["m"], () => {
      order.push("other name");
      release();
      return Promise.resolve();
    });
    await Promise.all([first, second]);
    assertEquals(order, ["a in", "other name", "a out", "b in"]);
  });
});

Deno.test("definitionNamesOf: what it keeps between checks answers as a fresh read of the log does, across saves, deletes and compactions", async () => {
  // a fixed sequence, so a failure repeats
  let state = 20261229;
  const random = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor(state / 65536) % n;
  };
  await withLog(async (log) => {
    const ids = [1, 2, 3, 4].map(() => crypto.randomUUID() as string);
    const authored = crypto.randomUUID();
    const names = ["a", "b", "c", "d"];
    const files = new Map<string, string>();
    const written = new Set<string>();
    const [kept, copy] = [log.namesOf(), log.namesOf(true)];
    for (let step = 0; step < 150; step++) {
      const [id, name] = [ids[random(4)], names[random(4)]];
      const file = files.get(id);
      const action = random(10);
      if (action < 6) {
        const next = random(2) === 0 ? name : id;
        await log.land(
          auto(id),
          ...(file === undefined || file === next ? [] : [remove(id, file)]),
          save(id, name, { file: next }),
        );
        files.set(id, next);
      } else if (action < 7 && file !== undefined) {
        await log.land(auto(id), remove(id, file));
        files.delete(id);
      } else if (action < 9) {
        await log.land(
          config(name),
          written.has(name) ? unauthor(authored, name) : author(authored, name),
        );
        if (!written.delete(name)) written.add(name);
      } else await log.store.compactHistory(Number.MAX_SAFE_INTEGER);
      const claimant = crypto.randomUUID();
      for (const claimed of names) {
        const ops = [await save(claimant, claimed)];
        const [fresh, ...held] = await Promise.all(
          [log.namesOf(), kept, copy].map(async (names) =>
            (await names.taken(auto(claimant), ops, signal))?.name
          ),
        );
        assertEquals(held, [fresh, fresh], `step ${step}, name ${claimed}`);
      }
    }
  });
});

for (const tier of ["auto", "authored"] as const) {
  Deno.test(`definitionNamesOf: a commit whose body cannot be read (${tier}) blocks no other name, and what it said is judged by the copy that applied it (swamp-club#6580)`, async () => {
    await withLog(async (log) => {
      const id = crypto.randomUUID();
      const [partition, first] = tier === "auto"
        ? [auto(id), save(id, "old")]
        : [config("old"), author(id, "old")];
      await log.land(partition, first);
      await log.land(partition, tier === "auto" ? save(id, "new") : first);
      log.damage(partition, 2);
      const taken = async (name: string) => {
        const mine = crypto.randomUUID();
        return (await log.namesOf().taken(
          auto(mine),
          [await save(mine, name)],
          signal,
        ))?.name;
      };
      // not applied here: what the rest of the log says still holds
      assertEquals(await taken("old"), "old");
      assertEquals(await taken("other"), undefined);
      // the file it wrote is not known, which a report says
      const unknown = async () => (await log.namesOf().all(signal)).unknown;
      assertEquals(await unknown(), [{
        partition: partition.toString(),
        ...(tier === "auto" ? { id } : {}),
      }]);
      const names = log.namesOf();
      const warnings = await captureWarnings(async () => {
        for (const name of ["other", "another"]) {
          const mine = crypto.randomUUID();
          await names.taken(auto(mine), [await save(mine, name)], signal);
          // an authored holder is read only for its own name
          await names.taken(auto(mine), [await save(mine, "old")], signal);
        }
      });
      assertEquals(warnings.length, 1);
      assertStringIncludes(warnings[0], partition.toString());

      // the body was a rename, or an edit
      const [name, key] = tier === "auto"
        ? ["new", "auto-definitions/test/new.yaml"]
        : ["old", `config/models/test/${id}.yaml`];
      log.copies.set(partition.toString(), {
        applied: 2,
        files: { [key]: `id: ${id}\nname: ${name}\n` },
      });
      assertEquals(await taken(name), name);
      assertEquals(await unknown(), []);
      if (tier === "auto") assertEquals(await taken("old"), undefined);
      assertEquals(await taken("other"), undefined);
      assertEquals(
        (await log.namesOf().all(signal)).definitions.map((
          held,
        ) => [held.id, held.name]),
        [[id, name]],
      );

      // the body was its delete
      log.copies.set(partition.toString(), { applied: 2, files: {} });
      assertEquals(await taken(name), undefined);

      // and a readable commit after it is judged by the log
      await log.land(partition, first);
      assertEquals(await taken("old"), "old");
    });
  });
}

Deno.test("definitionNamesOf: a damaged commit another check has read past stays judged by the copy (swamp-club#6580)", async () => {
  await withLog(async (log) => {
    const id = crypto.randomUUID();
    await log.land(auto(id), save(id, "one"));
    log.damage(auto(id), 1);
    log.copies.set(auto(id).toString(), {
      applied: 1,
      files: { "auto-definitions/test/one.yaml": `name: one\n` },
    });
    assertEquals(await log.autoTaken("one"), "one");
    await log.land(
      auto(id),
      putOp({
        intent: createIntent({
          kind: "auto-definition.save",
          autoDefinition: { id },
        }),
        key: RecordKey.create("auto-definitions/test/two.yaml"),
        inline: btoa("name: two\n"),
      }),
    );
    assertEquals(await log.autoTaken("one"), "one");
    assertEquals(await log.autoTaken("two"), "two");
  });
});

Deno.test("definitionNamesOf: a holder whose content is gone from storage keeps its name by the copy's file, and one with no copy blocks no other name (swamp-club#6580)", async () => {
  await withLog(async (log) => {
    const id = crypto.randomUUID();
    log.contents.set(chunk(1).sha256, new ChunkMissingError("", "1"));
    await log.land(auto(id), save(id, "", { file: id, blob: chunk(1) }));
    assertEquals(await log.autoTaken("big"), undefined);
    assertEquals(await log.names.all(signal), {
      definitions: [],
      unknown: [{
        partition: auto(id).toString(),
        id,
        key: `auto-definitions/test/${id}.yaml`,
      }],
    });
    log.copies.set(auto(id).toString(), {
      applied: 1,
      files: { [`auto-definitions/test/${id}.yaml`]: "name: big\n" },
    });
    assertEquals(await log.autoTaken("big"), "big");
    assertEquals(await log.authoredTaken("big"), "big");
    assertEquals(await log.autoTaken("other"), undefined);
    assertEquals((await log.names.all(signal)).unknown, []);
  });
});

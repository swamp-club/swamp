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
import type { Commit } from "../../domain/datastore_v3/commit.ts";
import { createIntent } from "../../domain/datastore_v3/intent.ts";
import { type Op, putOp, tombstoneOp } from "../../domain/datastore_v3/op.ts";
import { partitionOf } from "../../domain/datastore_v3/partition_key.ts";
import { RecordKey } from "../../domain/datastore_v3/record_key.ts";
import { modelCommit } from "../../domain/datastore_v3/v3_test_helpers.ts";
import { definitionNamesOf } from "./definition_name_claim.ts";
import type { DefinitionOpRow } from "./sqlite_commit_store.ts";

const signal = new AbortController().signal;

function intentOf(kind: string, id: string) {
  return createIntent({ kind, autoDefinition: { id } });
}

function save(
  id: string,
  name: string,
  file = name,
  type = "test",
): Promise<Op> {
  return putOp({
    intent: intentOf("auto-definition.save", id),
    key: RecordKey.create(`auto-definitions/${type}/${file}.yaml`),
    inline: btoa(`id: ${id}\nname: "${name}"\n`),
  });
}

function remove(id: string, file: string): Op {
  return tombstoneOp({
    intent: intentOf("auto-definition.delete", id),
    key: RecordKey.create(`auto-definitions/test/${file}.yaml`),
  });
}

/** a log other checkouts append to, and this checkout's copy of it */
function fixture(compacted: ReadonlyMap<string, number> = new Map()) {
  const log = new Map<string, Commit[]>();
  const applied = new Map<string, number>();
  const files = new Map<string, { owner: string; bytes: Uint8Array }>();
  const reads: string[] = [];
  const caughtUp: string[] = [];
  const base: { partition: string; key: string; inline: string | null }[] = [];
  const opened: string[] = [];
  const newest: { row: Partial<DefinitionOpRow> } = { row: {} };
  const apply = (key: string) => {
    for (const commit of log.get(key)!.slice(applied.get(key) ?? 0)) {
      for (const op of commit.ops) {
        if (op.kind === "put" && "inline" in op.content) {
          files.set(op.key.toString(), {
            owner: key,
            bytes: new TextEncoder().encode(atob(op.content.inline)),
          });
        } else if (op.kind === "tombstone") files.delete(op.key.toString());
      }
    }
    applied.set(key, log.get(key)!.length);
  };
  let complete = true;
  const keyOf = (id: string) =>
    partitionOf({ kind: "definition", id }).toString();
  const names = definitionNamesOf("/ds", "", {
    definitionHeads: () =>
      [...log].map(([partition, commits]) => ({
        partition,
        seq: commits.length,
      })),
    baseDefinitionRecords: () => base,
    definitionOpsAfter: (_namespace, after) =>
      after.flatMap(({ partition, seq }) => {
        reads.push(partition);
        const from = Math.max(seq, compacted.get(partition) ?? 0);
        return log.get(partition)!.slice(from).flatMap((commit) =>
          commit.ops.map((op) => ({
            partition,
            seq: commit.seq,
            kind: op.kind,
            key: "key" in op ? op.key.toString() : null,
            inline: op.kind === "put" && "inline" in op.content
              ? op.content.inline
              : null,
            ...(commit.seq === log.get(partition)!.length ? newest.row : {}),
          }))
        );
      }),
  }, {
    appliedDefinitionSeqs: () => Promise.resolve(applied),
    catchUpPartition: (_namespace, partition) => {
      const key = partition.toString();
      caughtUp.push(key);
      if (compacted.has(key)) complete = false;
      apply(key);
      return Promise.resolve({ applied: 1, cursor: 0 });
    },
    isComplete: () => complete,
    catchUp: () => {
      complete = true;
      caughtUp.push("all");
      for (const key of log.keys()) apply(key);
      return Promise.resolve({ applied: 0, cursor: 0 });
    },
    presentFilesUnder: () =>
      Promise.resolve([...files].map(([key, f]) => ({ key, owner: f.owner }))),
    recordBytes: (_namespace, _partition, key) => {
      opened.push(key);
      return Promise.resolve({
        record: undefined as never,
        bytes: files.get(key)!.bytes,
      });
    },
  });
  return {
    names,
    reads,
    caughtUp,
    base,
    opened,
    newest,
    keyOf,
    async land(id: string, op: Op | Promise<Op>) {
      const partition = partitionOf({ kind: "definition", id });
      const commits = log.get(partition.toString()) ?? [];
      commits.push(
        modelCommit(commits.length + 1, [await op], {
          partition,
          txnId: crypto.randomUUID(),
        }),
      );
      log.set(partition.toString(), commits);
    },
    taken: (
      name: string,
      id: string = crypto.randomUUID(),
      type = "test",
      file = name,
    ) =>
      names.isTaken(
        name,
        partitionOf({ kind: "definition", id }),
        `auto-definitions/${type}/${file}.yaml`,
        signal,
      ),
  };
}

Deno.test("definitionNamesOf: applies only the definitions that bear on the name, and reads each new commit once", async () => {
  const f = fixture();
  const [wanted, other] = [crypto.randomUUID(), crypto.randomUUID()];
  await f.land(other, save(other, "other"));
  assertEquals(await f.taken("wanted"), false);
  await f.land(wanted, save(wanted, "wanted"));
  assertEquals(await f.taken("wanted"), true);
  assertEquals(await f.taken("wanted", wanted), false, "its own name");
  assertEquals(f.caughtUp, [f.keyOf(wanted)]);
  assertEquals(f.reads, [f.keyOf(other), f.keyOf(wanted)]);
});

Deno.test("definitionNamesOf: a record kept by type and name shares its name with another type, never with its own", async () => {
  const f = fixture();
  const [member, id] = [crypto.randomUUID(), crypto.randomUUID()];
  await f.land(member, save(member, "edge-1", "edge-1", "swamp/serve-member"));
  await f.land(id, save(id, "@acme/edge", id, "swamp/serve-member"));
  const taken = (name: string, type: string, file = name) =>
    f.taken(name, undefined, type, file);
  assertEquals(await taken("edge-1", "swamp/serve-share"), false);
  assertEquals(await taken("edge-1", "swamp/serve-member"), true);
  assertEquals(await taken("@acme/edge", "swamp/serve-share", id), false);
  assertEquals(await taken("@acme/edge", "swamp/serve-member", id), true);
});

Deno.test("definitionNamesOf: a type that is not listed as named within its type is judged against every type", async () => {
  const f = fixture();
  const member = crypto.randomUUID();
  await f.land(member, save(member, "edge-1", "edge-1", "swamp/serve-member"));
  for (const type of ["test", "swamp/group", "swamp/added-later"]) {
    assertEquals(await f.taken("edge-1", undefined, type), true, type);
  }
});

Deno.test("definitionNamesOf: a name is free again once its definition's delete is in the log", async () => {
  const f = fixture();
  const id = crypto.randomUUID();
  await f.land(id, save(id, "gone"));
  assertEquals(await f.taken("gone"), true);
  await f.land(id, remove(id, "gone"));
  assertEquals(await f.taken("gone"), false);
});

Deno.test("definitionNamesOf: a definition stored under its id holds the name its content declares, until its delete", async () => {
  const f = fixture();
  const id = crypto.randomUUID();
  await f.land(id, save(id, "@acme/thing", id));
  assertEquals(await f.taken("@acme/other"), false);
  assertEquals(f.caughtUp, [], "its name is known from the log");
  assertEquals(await f.taken("@acme/thing"), true);
  await f.land(id, remove(id, id));
  assertEquals(await f.taken("@acme/thing"), false);
});

Deno.test("definitionNamesOf: a definition stored under its id is judged by its newest committed content, without opening its file", async () => {
  const f = fixture();
  const id = crypto.randomUUID();
  await f.land(id, save(id, "@acme/it's", id));
  assertEquals(await f.taken("@acme/it's"), true);
  assertEquals(await f.taken("@acme/other"), false);
  await f.land(id, save(id, "@acme/renamed", id));
  assertEquals(await f.taken("@acme/renamed"), true);
  assertEquals(await f.taken("@acme/it's"), false);
  assertEquals(f.opened, []);
});

for (
  const [what, row] of [
    ["is chunked", { inline: null }],
    ["is in an op that names no file", { key: null, inline: null }],
    ["is in a commit that does not read as one", {
      kind: null,
      key: null,
      inline: null,
    }],
  ] as const
) {
  Deno.test(`definitionNamesOf: a definition stored under its id is judged by its file when its newest content ${what}`, async () => {
    const f = fixture();
    const id = crypto.randomUUID();
    await f.land(id, save(id, "@acme/old", id));
    await f.land(id, save(id, "@acme/new", id));
    f.newest.row = row;
    assertEquals(await f.taken("@acme/old"), false);
    assertEquals(await f.taken("@acme/new"), true);
  });
}

Deno.test("definitionNamesOf: after a compaction one definition loads the base and one catch-up does the rest", async () => {
  const ids = [1, 2, 3].map(() => crypto.randomUUID());
  const keys = ids.map((id) =>
    partitionOf({ kind: "definition", id }).toString()
  );
  const f = fixture(new Map(keys.map((key) => [key, 1])));
  for (const id of ids) await f.land(id, save(id, `n-${id}`));
  assertEquals(await f.taken(`n-${ids[2]}`), true);
  assertEquals(f.caughtUp, [keys[0], "all"]);
});

Deno.test("definitionNamesOf: a definition stored under its id is judged by the compacted base when the log no longer holds it, and by its file when neither does", async () => {
  const id = crypto.randomUUID();
  const partition = partitionOf({ kind: "definition", id }).toString();
  const f = fixture(new Map([[partition, 1]]));
  await f.land(id, save(id, "@acme/old", id));
  const key = `auto-definitions/test/${id}.yaml`;
  assertEquals(await f.taken("@acme/old"), true);
  assertEquals(f.opened, [key]);
  f.base.push({
    partition,
    key,
    inline: btoa(`id: ${id}\nname: "@acme/old"\n`),
  });
  assertEquals(await f.taken("@acme/old"), true);
  assertEquals(await f.taken("@acme/other"), false);
  assertEquals(f.opened, [key]);
});

Deno.test("definitionNamesOf: a definition whose commits were compacted away is applied, never taken as free", async () => {
  const id = crypto.randomUUID();
  const f = fixture(
    new Map([[partitionOf({ kind: "definition", id }).toString(), 1]]),
  );
  await f.land(id, save(id, "old"));
  assertEquals(await f.taken("old"), true);
  assertEquals(f.caughtUp, [f.keyOf(id), "all"], "and the copy is complete");
});

Deno.test("definitionNamesOf: a definition with only its older commits compacted away is applied, never judged from the rest", async () => {
  const id = crypto.randomUUID();
  const f = fixture(
    new Map([[partitionOf({ kind: "definition", id }).toString(), 1]]),
  );
  await f.land(id, save(id, "old"));
  await f.land(id, save(id, "newer"));
  assertEquals(await f.taken("old"), true);
});

Deno.test("definitionNamesOf: claims of one name run one at a time across handles on one datastore", async () => {
  const [a, b] = [fixture().names, fixture().names];
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  const first = a.exclusively("n", async () => {
    order.push("a in");
    await gate;
    order.push("a out");
  });
  const second = b.exclusively("n", () => {
    order.push("b in");
    return Promise.resolve();
  });
  await b.exclusively("m", () => {
    order.push("other name");
    release();
    return Promise.resolve();
  });
  await Promise.all([first, second]);
  assertEquals(order, ["a in", "other name", "a out", "b in"]);
});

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

import { assertEquals, assertRejects } from "@std/assert";
import { basename, join } from "@std/path";
import type { ExecutionStatus } from "../../domain/models/model_output.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { OutputSummary } from "../../domain/models/output_summary.ts";
import { DirectRunIndex, type DirectRunIndexDeps } from "./direct_run_index.ts";

const TYPE = ModelType.create("test/direct");
const DAY = Date.UTC(2026, 0, 1);

interface Record {
  id: string;
  at: number;
  triggeredBy?: "manual" | "workflow" | "model";
  status?: ExecutionStatus;
}

function summary(record: Record): OutputSummary {
  return {
    id: record.id,
    definitionId: "def",
    methodName: "run",
    status: record.status ?? "succeeded",
    startedAt: new Date(DAY + record.at),
    provenance: { triggeredBy: record.triggeredBy ?? "manual" },
  };
}

const DENIED = join("no", "such", "place");

async function withIndex(
  fn: (f: {
    index: DirectRunIndex;
    write(record: Record): Promise<string>;
    ids(): Promise<string[]>;
    reads: string[];
    clock: { now: number };
    state: { generation: string };
  }) => Promise<void>,
  overrides: Partial<DirectRunIndexDeps> = {},
) {
  const root = await Deno.makeTempDir();
  const dir = join(root, "run");
  await Deno.mkdir(dir);
  const reads: string[] = [];
  // Far enough ahead that every directory time is old enough to trust.
  const clock = { now: Date.now() + 60_000 };
  const state = { generation: "a" };
  const index = new DirectRunIndex({
    types: () => Promise.resolve([TYPE]),
    typeDir: (type) => type.normalized === TYPE.normalized ? root : DENIED,
    mtimeOf: async (path) => {
      try {
        return (await Deno.stat(path)).mtime!.getTime();
      } catch {
        return undefined;
      }
    },
    summariesOf: async (_type, files) => {
      const found = new Map<string, OutputSummary>();
      for (const { name, path } of files) {
        reads.push(name);
        const text = await Deno.readTextFile(path);
        if (text !== "") found.set(path, summary(JSON.parse(text)));
      }
      return found;
    },
    generation: () => Promise.resolve(state.generation),
    now: () => clock.now,
    waitMs: 60_000,
    ...overrides,
  });
  let mtime = DAY;
  const write = async (record: Record) => {
    const path = join(dir, `${record.id}.yaml`);
    await Deno.writeTextFile(path, JSON.stringify(record));
    mtime += 1000;
    await Deno.utime(dir, new Date(mtime), new Date(mtime));
    return path;
  };
  try {
    await fn({
      index,
      write,
      reads,
      clock,
      state,
      ids: async () => (await index.read()).runs.map((run) => run.id),
    });
  } finally {
    index.stop();
    await index.settled();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("DirectRunIndex: lists only direct runs, newest first, and reads each record once", async () => {
  await withIndex(async ({ write, ids, reads }) => {
    await write({ id: "old", at: 1 });
    await write({ id: "step", at: 2, triggeredBy: "workflow" });
    await write({ id: "nested", at: 3, triggeredBy: "model" });
    await write({ id: "new", at: 4 });
    assertEquals(await ids(), ["new", "old"]);
    assertEquals(reads.length, 4);
    await write({ id: "middle", at: 2 });
    assertEquals(await ids(), ["new", "middle", "old"]);
    assertEquals(reads.slice(4), ["middle.yaml"]);
    assertEquals(await ids(), ["new", "middle", "old"]);
    assertEquals(reads.length, 5);
  });
});

Deno.test("DirectRunIndex: a removed record leaves the list, as do all of a removed method", async () => {
  await withIndex(async ({ write, ids }) => {
    const gone = await write({ id: "gone", at: 1 });
    await write({ id: "kept", at: 2 });
    assertEquals(await ids(), ["kept", "gone"]);
    await Deno.remove(gone);
    await write({ id: "later", at: 3 });
    assertEquals(await ids(), ["later", "kept"]);
    await Deno.remove(join(gone, ".."), { recursive: true });
    assertEquals(await ids(), []);
  });
});

Deno.test("DirectRunIndex: an unreadable record and a run still going are read again until they settle", async () => {
  await withIndex(async ({ write, ids, index }) => {
    const path = await write({ id: "torn", at: 1 });
    await Deno.writeTextFile(path, "");
    await write({ id: "going", at: 2, status: "running" });
    assertEquals(await ids(), ["going"]);
    await Deno.writeTextFile(path, JSON.stringify({ id: "torn", at: 1 }));
    await Deno.writeTextFile(
      path.replace("torn", "going"),
      JSON.stringify({ id: "going", at: 2 }),
    );
    const { runs } = await index.read();
    assertEquals(runs.map((run) => [run.id, run.status]), [
      ["going", "succeeded"],
      ["torn", "succeeded"],
    ]);
  });
});

Deno.test("DirectRunIndex: records rewound under their names are read afresh", async () => {
  await withIndex(async ({ write, ids, state, index }) => {
    const path = await write({ id: "a", at: 1, status: "failed" });
    assertEquals(await ids(), ["a"]);
    await Deno.writeTextFile(path, JSON.stringify({ id: "a", at: 1 }));
    state.generation = "b";
    assertEquals((await index.read()).runs.map((run) => run.status), [
      "succeeded",
    ]);
  });
});

Deno.test("DirectRunIndex: a slow listing rests before the next, while a saved run shows at once", async () => {
  let cost = 0;
  const clock = { now: Date.now() + 60_000 };
  let listing = false;
  await withIndex(async ({ index, write, ids }) => {
    await write({ id: "a", at: 1 });
    cost = 100;
    assertEquals(await ids(), ["a"]);
    cost = 0;
    await write({ id: "b", at: 2 });
    assertEquals(await ids(), ["a"]);
    const path = await write({ id: "c", at: 3 });
    index.saved(TYPE, "run", path, summary({ id: "c", at: 3 }));
    index.saved(
      TYPE,
      "run",
      path,
      summary({ id: "step", at: 4, triggeredBy: "workflow" }),
    );
    assertEquals(await ids(), ["c", "a"]);
    clock.now += 100 * 19;
    assertEquals(await ids(), ["c", "b", "a"]);
  }, {
    now: () => {
      // The second reading of the clock around a listing carries its cost.
      if (listing) clock.now += cost;
      return clock.now;
    },
    mtimeOf: async (path) => {
      listing = basename(path) === "run";
      return (await Deno.stat(path)).mtime!.getTime();
    },
  });
});

Deno.test("DirectRunIndex: the first read shows the newest runs, whole for a recent window, before older ones", async () => {
  const older = Promise.withResolvers<void>();
  const stamp = (at: number) =>
    new Date(DAY + at).toISOString().replace(/[:.]/g, "-");
  const day = 24 * 60 * 60 * 1000;
  const batches: number[] = [];
  await withIndex(async ({ index, write }) => {
    // 300 runs a day for three days, and one file whose name has no date
    for (let i = 0; i < 900; i++) {
      const at = Math.floor(i / 300) * day + i;
      await write({ id: `def-${stamp(at)}`, at });
    }
    await write({ id: "undated", at: 0 });
    let window = await index.read(undefined, DAY + day);
    while (window.state === "loading") {
      window = await index.read(undefined, DAY + day);
    }
    assertEquals([window.state, window.runs.length], ["refreshing", 601]);
    const all = await index.read();
    assertEquals([all.state, all.runs.length], ["loading", 601]);
    older.resolve();
    await index.refresh();
    const whole = await index.read();
    assertEquals([whole.state, whole.runs.length], ["current", 901]);
    assertEquals(batches.slice(0, 2), [601, 300]);
  }, {
    waitMs: 20,
    summariesOf: async (_type, files) => {
      batches.push(files.length);
      if (batches.length > 1) await older.promise;
      const found = new Map<string, OutputSummary>();
      for (const { path } of files) {
        found.set(path, summary(JSON.parse(await Deno.readTextFile(path))));
      }
      return found;
    },
  });
});

Deno.test("DirectRunIndex: a directory that cannot be read hides only its own runs", async () => {
  await withIndex(async ({ write, ids, clock }) => {
    await write({ id: "a", at: 1 });
    assertEquals(await ids(), ["a"]);
    await write({ id: "b", at: 2 });
    clock.now += 60_000;
    assertEquals(await ids(), ["b", "a"]);
  }, {
    types: () => Promise.resolve([ModelType.create("test/denied"), TYPE]),
    mtimeOf: async (path) => {
      if (path === DENIED) throw new Deno.errors.PermissionDenied(path);
      return (await Deno.stat(path)).mtime!.getTime();
    },
  });
});

Deno.test("DirectRunIndex: a refresh that fails answers with the runs already read", async () => {
  let fails = false;
  await withIndex(async ({ index, write, ids }) => {
    await write({ id: "a", at: 1 });
    assertEquals(await ids(), ["a"]);
    fails = true;
    const { runs, state } = await index.read();
    assertEquals([runs.map((run) => run.id), state], [["a"], "refreshing"]);
  }, {
    types: () =>
      fails ? Promise.reject(new Error("no types")) : Promise.resolve([TYPE]),
  });
});

Deno.test("DirectRunIndex: a cancelled read rejects, and stopping ends a refresh", async () => {
  await withIndex(async ({ index }) => {
    const controller = new AbortController();
    const read = index.read(controller.signal);
    controller.abort(new Error("cancelled"));
    await assertRejects(() => read, Error, "cancelled");
    index.stop();
    await index.settled();
    await assertRejects(() => index.refresh());
  });
});

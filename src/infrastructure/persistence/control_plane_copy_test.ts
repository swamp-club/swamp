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
import { dirname, join } from "@std/path";
import type { ControlPlaneStore } from "../../domain/datastore/control_plane_store.ts";
import {
  clearControlPlaneMoved,
  controlPlaneCarryConcurrency,
  ControlPlaneCopyError,
  type ControlPlaneCopyProgress,
  controlPlaneMovedTo,
  copyControlPlaneToStore,
  gatherControlPlane,
  leftBehindGroups,
  markControlPlaneMoved,
  progressEvery,
  sourceControlKeys,
  writeControlPlaneToFilesystem,
} from "./control_plane_copy.ts";

async function sourceOf(dir: string): Promise<Map<string, Uint8Array>> {
  return new Map((await gatherControlPlane([dir])).source);
}

function memoryStore(
  options: { putIfAbsent?: boolean; corrupt?: boolean } = {},
): ControlPlaneStore & { held: Map<string, Uint8Array> } {
  const held = new Map<string, Uint8Array>();
  return {
    held,
    put: (key, data) => {
      held.set(key, options.corrupt ? new Uint8Array([0]) : data);
      return Promise.resolve();
    },
    ...(options.putIfAbsent === false ? {} : {
      putIfAbsent: (key: string, data: Uint8Array) => {
        if (held.has(key)) return Promise.resolve(false);
        held.set(key, options.corrupt ? new Uint8Array([0]) : data);
        return Promise.resolve(true);
      },
    }),
    get: (key) => Promise.resolve(held.get(key) ?? null),
    delete: (key) => Promise.resolve(void held.delete(key)),
    list: (prefix) =>
      Promise.resolve([...held.keys()].filter((k) => k.startsWith(prefix))),
  };
}

async function withSource(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "control-copy-" });
  try {
    for (const [key, text] of Object.entries(files)) {
      const path = join(dir, "_control", ...key.split("/"));
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(path, text);
    }
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const SOURCE = {
  "pending-runs/run-1.json": "queued",
  "waits/w1.json": "wait",
  "heartbeats/serve-1": "alive",
  "token-secrets/encryption-key": "key-a",
  "token-secrets/values/worker": "secret",
  "active-runs/run-2": "owned-by-old-serve",
  "datastore-format": '{"format":2}',
  "pending-runs/x.json.tmp": "partial",
};

const CARRIED = [
  "heartbeats/serve-1",
  "pending-runs/run-1.json",
  "token-secrets/encryption-key",
  "token-secrets/values/worker",
  "waits/w1.json",
];

Deno.test("sourceControlKeys: carries everything but active-runs/, the marker and temp files, and names what stays (swamp-club#5574)", async () => {
  await withSource(SOURCE, async (dir) => {
    assertEquals(await sourceControlKeys(dir), {
      carried: CARRIED,
      leftBehind: ["active-runs/run-2"],
    });
  });
  assertEquals(
    leftBehindGroups(["active-runs/a", "active-runs/b"]),
    [{ prefix: "active-runs/", count: 2 }],
  );
});

Deno.test("copyControlPlaneToStore: copies the carried keys, the token key first, and resumes on equal bytes (swamp-club#5574)", async () => {
  await withSource(SOURCE, async (dir) => {
    for (const putIfAbsent of [true, false]) {
      const store = memoryStore({ putIfAbsent });
      assertEquals(
        await copyControlPlaneToStore(store, await sourceOf(dir), dir),
        {
          copied: 5,
          present: 0,
        },
      );
      assertEquals([...store.held.keys()][0], "token-secrets/encryption-key");
      assertEquals(
        await copyControlPlaneToStore(store, await sourceOf(dir), dir),
        {
          copied: 0,
          present: 5,
        },
      );
    }
  });
});

Deno.test("copyControlPlaneToStore: another token key in the target refuses before any value lands; other conflicts and a failed read-back refuse (swamp-club#5574)", async () => {
  await withSource(SOURCE, async (dir) => {
    const keyed = memoryStore();
    keyed.held.set(
      "token-secrets/encryption-key",
      new TextEncoder().encode("key-b"),
    );
    await assertRejects(
      async () =>
        await copyControlPlaneToStore(keyed, await sourceOf(dir), dir),
      ControlPlaneCopyError,
      "remove " + join(dir, "_control", "token-secrets") +
        ", run setup again, and mint those tokens again",
    );
    assertEquals(keyed.held.has("token-secrets/values/worker"), false);
    const conflicting = memoryStore();
    conflicting.held.set(
      "pending-runs/run-1.json",
      new TextEncoder().encode("other"),
    );
    await assertRejects(
      async () =>
        await copyControlPlaneToStore(conflicting, await sourceOf(dir), dir),
      ControlPlaneCopyError,
      "1 control-plane keys with other content: pending-runs/run-1.json. Nothing was copied",
    );
    assertEquals(
      [...conflicting.held.keys()],
      ["pending-runs/run-1.json"],
      "a conflict found first writes nothing",
    );
    await assertRejects(
      async () =>
        await copyControlPlaneToStore(
          memoryStore({ corrupt: true }),
          await sourceOf(dir),
          dir,
        ),
      ControlPlaneCopyError,
      "did not read back",
    );
  });
});

Deno.test("sourceControlKeys: a datastore with no _control has none (swamp-club#5574)", async () => {
  await withSource({}, async (dir) => {
    assertEquals(await sourceControlKeys(dir), { carried: [], leftBehind: [] });
  });
});

Deno.test("sourceControlKeys: a v3 datastore's own records in the same _control are neither carried nor a reason to refuse (swamp-club#5574)", async () => {
  await withSource({
    "writer/fence-000000000001": "lease",
    "writer.checkout.json": "{}",
    "lineage/000000000001/started.json": "{}",
    "ns/_/pending-runs/p2": "namespaced",
  }, async (dir) => {
    assertEquals((await sourceControlKeys(dir)).carried, []);
  });
});

Deno.test("sourceControlKeys: serve's import sentinel is the checkout's own, not a key to carry (swamp-club#5574)", async () => {
  await withSource({
    "migration/imported-to-datastore": "2026-12-08T00:00:00Z",
  }, async (dir) => {
    assertEquals(await sourceControlKeys(dir), { carried: [], leftBehind: [] });
  });
});

Deno.test("gatherControlPlane: carries both the repo's and the datastore path's plane, and names a key they hold differently (swamp-club#5574)", async () => {
  await withSource({ "pending-runs/r1": "a" }, async (repo) => {
    await withSource(
      { "waits/w1": "wait", "pending-runs/r1": "a" },
      async (ds) => {
        const gathered = await gatherControlPlane([repo, ds]);
        assertEquals([...gathered.source.keys()].sort(), [
          "pending-runs/r1",
          "waits/w1",
        ]);
        assertEquals(gathered.conflicts, []);
      },
    );
    await withSource({ "pending-runs/r1": "b" }, async (ds) => {
      assertEquals((await gatherControlPlane([repo, ds])).conflicts, [
        "pending-runs/r1",
      ]);
    });
  });
});

Deno.test("copyControlPlaneToStore: token values with no key beside them refuse, since the target's key cannot read them (swamp-club#5574)", async () => {
  await withSource({ "token-secrets/values/worker": "secret" }, async (dir) => {
    const store = memoryStore();
    await assertRejects(
      async () =>
        await copyControlPlaneToStore(store, await sourceOf(dir), dir),
      ControlPlaneCopyError,
      "no key beside them",
    );
    assertEquals(store.held.size, 0);
  });
});

Deno.test("controlPlaneMovedTo: names the setup target the plane moved to, reads serve's bare mark as moved, and clears (swamp-club#5574)", async () => {
  await withSource({}, async (dir) => {
    assertEquals(await controlPlaneMovedTo(dir), undefined);
    await markControlPlaneMoved(dir, "target-a");
    assertEquals(await controlPlaneMovedTo(dir), "target-a");
    await clearControlPlaneMoved(dir);
    assertEquals(await controlPlaneMovedTo(dir), undefined);
    await Deno.mkdir(join(dir, "_control", "migration"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "_control", "migration", "imported-to-datastore"),
      "2026-12-09T00:00:00Z",
    );
    assertEquals(await controlPlaneMovedTo(dir), "");
  });
});

Deno.test("writeControlPlaneToFilesystem: sets each local plane aside, writes waits and retention under the datastore path and the rest under .swamp, and refuses an existing set-aside name (swamp-club#5591)", async () => {
  await withSource({ "pending-runs/stale.json": "old" }, async (repo) => {
    const ds = await Deno.makeTempDir({ prefix: "control-write-ds-" });
    try {
      const source = new Map([
        ["pending-runs/r1.json", new TextEncoder().encode("run")],
        ["waits/w1.json", new TextEncoder().encode("wait")],
        ["retention/watermarks/x", new TextEncoder().encode("mark")],
      ]);
      const result = await writeControlPlaneToFilesystem(
        source,
        repo,
        ds,
        "t1",
      );
      assertEquals(result.written, 3);
      assertEquals(result.setAside, [join(repo, "_control.set-aside-t1")]);
      assertEquals(
        await Deno.readTextFile(
          join(repo, "_control", "pending-runs", "r1.json"),
        ),
        "run",
      );
      assertEquals(
        await Deno.readTextFile(join(ds, "_control", "waits", "w1.json")),
        "wait",
      );
      assertEquals(
        await Deno.readTextFile(
          join(repo, "_control.set-aside-t1", "pending-runs", "stale.json"),
        ),
        "old",
      );
      await assertRejects(
        () => writeControlPlaneToFilesystem(source, repo, ds, "t9"),
        ControlPlaneCopyError,
        "already holds a control plane, which other repositories",
      );
      await assertRejects(
        () => writeControlPlaneToFilesystem(source, repo, repo, "t1"),
        ControlPlaneCopyError,
        "already exists",
      );
    } finally {
      await Deno.remove(ds, { recursive: true });
    }
  });
});

Deno.test("copyControlPlaneToStore: a local source names what to remove, even under a path with a space; a remote one gives the --skip-migration way out (swamp-club#5591)", async () => {
  const parent = await Deno.makeTempDir({ prefix: "control copy " });
  try {
    const dir = join(parent, "Jane Doe repo");
    await Deno.mkdir(join(dir, "_control", "token-secrets", "values"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(dir, "_control", "token-secrets", "values", "t1"),
      "secret",
    );
    const keyless = await sourceOf(dir);
    await assertRejects(
      async () => await copyControlPlaneToStore(memoryStore(), keyless, dir),
      ControlPlaneCopyError,
      `Remove ${join(dir, "_control", "token-secrets")}`,
    );
    const keyed = memoryStore();
    keyed.held.set(
      "token-secrets/encryption-key",
      new TextEncoder().encode("theirs"),
    );
    const source = new Map([
      ["token-secrets/encryption-key", new TextEncoder().encode("ours")],
    ]);
    await assertRejects(
      async () => await copyControlPlaneToStore(keyed, source, undefined),
      ControlPlaneCopyError,
      "run setup with --skip-migration",
    );
  } finally {
    await Deno.remove(parent, { recursive: true });
  }
});

Deno.test("writeControlPlaneToFilesystem: a key that would leave _control is refused, nothing is written outside it, and the error says how to restore the set-aside plane (swamp-club#5591)", async () => {
  await withSource({ "pending-runs/old.json": "old" }, async (repo) => {
    await assertRejects(
      () =>
        writeControlPlaneToFilesystem(
          new Map([["pending-runs/../../escaped", new Uint8Array([1])]]),
          repo,
          repo,
          "t2",
        ),
      ControlPlaneCopyError,
      `rename ${join(repo, "_control.set-aside-t2")} back to ${
        join(repo, "_control")
      }`,
    );
    assertEquals(
      await Deno.lstat(join(repo, "escaped")).then(() => true, () => false),
      false,
    );
  });
});

Deno.test("writeControlPlaneToFilesystem: an outside target's existing plane is left alone when no waits or retention would be written there (swamp-club#5591)", async () => {
  await withSource({}, async (repo) => {
    const ds = await Deno.makeTempDir({ prefix: "control-write-shared-" });
    try {
      await Deno.mkdir(join(ds, "_control", "waits"), { recursive: true });
      await Deno.writeTextFile(join(ds, "_control", "waits", "theirs"), "x");
      const result = await writeControlPlaneToFilesystem(
        new Map([["pending-runs/r1.json", new TextEncoder().encode("run")]]),
        repo,
        ds,
        "t3",
      );
      assertEquals(result.written, 1);
      assertEquals(
        await Deno.readTextFile(join(ds, "_control", "waits", "theirs")),
        "x",
      );
    } finally {
      await Deno.remove(ds, { recursive: true });
    }
  });
});

const encode = (text: string) => new TextEncoder().encode(text);

function auditSource(count: number): Map<string, Uint8Array> {
  const source = new Map<string, Uint8Array>();
  for (let i = 0; i < count; i++) {
    const key = `_audit/default/${String(i).padStart(5, "0")}.json`;
    source.set(key, encode(`{"n":${i}}`));
  }
  return source;
}

/** every call yields first, so calls overlap whenever the caller lets them */
function trackedStore(
  options: { failPutOn?: string } = {},
): ControlPlaneStore & {
  held: Map<string, Uint8Array>;
  peak: { get: number; put: number };
  inFlight: () => number;
  putOrder: string[];
  calls: string[];
} {
  const held = new Map<string, Uint8Array>();
  const peak = { get: 0, put: 0 };
  const current = { get: 0, put: 0 };
  const putOrder: string[] = [];
  const calls: string[] = [];
  const track = async <T>(
    kind: "get" | "put",
    body: () => T,
  ): Promise<T> => {
    current[kind]++;
    peak[kind] = Math.max(peak[kind], current[kind]);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return body();
    } finally {
      current[kind]--;
    }
  };
  return {
    held,
    peak,
    putOrder,
    calls,
    inFlight: () => current.get + current.put,
    put: (key, data) =>
      track("put", () => {
        held.set(key, data);
      }),
    putIfAbsent: (key, data) => {
      calls.push(`put ${key}`);
      return track("put", () => {
        if (key === options.failPutOn) throw new Error(`put failed: ${key}`);
        if (held.has(key)) return false;
        putOrder.push(key);
        held.set(key, data);
        return true;
      });
    },
    get: (key) => {
      calls.push(`get ${key}`);
      return track("get", () => held.get(key) ?? null);
    },
    delete: (key) => Promise.resolve(void held.delete(key)),
    list: (prefix) =>
      Promise.resolve([...held.keys()].filter((k) => k.startsWith(prefix))),
  };
}

Deno.test("copyControlPlaneToStore: checks and writes keys concurrently, never more than the concurrency at once", async () => {
  const store = trackedStore();
  const source = auditSource(200);
  assertEquals(
    await copyControlPlaneToStore(store, source, undefined, {
      concurrency: 8,
    }),
    { copied: 200, present: 0 },
  );
  assertEquals(store.peak.get, 8);
  assertEquals(store.peak.put, 8);
  for (const [key, bytes] of source) assertEquals(store.held.get(key), bytes);
});

Deno.test("copyControlPlaneToStore: the token key is written and read back before any other key starts", async () => {
  const store = trackedStore();
  const source = auditSource(40);
  source.set("token-secrets/encryption-key", encode("key"));
  source.set("token-secrets/values/worker", encode("value"));
  await copyControlPlaneToStore(store, source, undefined, { concurrency: 8 });
  const writes = store.calls.slice(
    store.calls.indexOf("put token-secrets/encryption-key"),
  );
  assertEquals(writes.slice(0, 2), [
    "put token-secrets/encryption-key",
    "get token-secrets/encryption-key",
  ]);
  assertEquals(store.putOrder.length, 42);
});

Deno.test("copyControlPlaneToStore: a conflict on a late key writes nothing, however wide the check runs", async () => {
  const store = trackedStore();
  const source = auditSource(300);
  store.held.set("_audit/default/00299.json", encode("other"));
  await assertRejects(
    () =>
      copyControlPlaneToStore(store, source, undefined, { concurrency: 25 }),
    ControlPlaneCopyError,
    "1 control-plane keys with other content: _audit/default/00299.json",
  );
  assertEquals([...store.held.keys()], ["_audit/default/00299.json"]);
});

Deno.test("copyControlPlaneToStore: a failed write stops the copy, and no call is still running when it rejects", async () => {
  const store = trackedStore({ failPutOn: "_audit/default/00010.json" });
  await assertRejects(
    () =>
      copyControlPlaneToStore(store, auditSource(500), undefined, {
        concurrency: 4,
      }),
    Error,
    "put failed: _audit/default/00010.json",
  );
  assertEquals(store.inFlight(), 0);
  assertEquals(store.held.size < 500, true);
});

Deno.test("copyControlPlaneToStore: reports each stage's progress up to its total, and a resumed copy writes nothing again", async () => {
  const store = trackedStore();
  const source = auditSource(30);
  const seen: ControlPlaneCopyProgress[] = [];
  await copyControlPlaneToStore(store, source, undefined, {
    concurrency: 5,
    onProgress: (progress) => seen.push(progress),
  });
  for (const stage of ["checking", "writing"] as const) {
    assertEquals(
      seen.filter((p) => p.stage === stage).map((p) => p.done),
      Array.from({ length: 30 }, (_, i) => i + 1),
    );
  }
  const again: ControlPlaneCopyProgress[] = [];
  assertEquals(
    await copyControlPlaneToStore(store, source, undefined, {
      onProgress: (progress) => again.push(progress),
    }),
    { copied: 0, present: 30 },
  );
  assertEquals(again.every((p) => p.stage === "checking"), true);
});

Deno.test("progressEvery: passes on every step-th key of a stage but not its last, which the caller summarises", () => {
  const passed: number[] = [];
  const report = progressEvery(3, (p) => passed.push(p.done));
  for (let done = 1; done <= 10; done++) {
    report({ stage: "writing", done, total: 10 });
  }
  assertEquals(passed, [3, 6, 9]);
  const atEnd: number[] = [];
  const reportEnd = progressEvery(3, (p) => atEnd.push(p.done));
  for (let done = 1; done <= 6; done++) {
    reportEnd({ stage: "writing", done, total: 6 });
  }
  assertEquals(atEnd, [3]);
});

Deno.test("controlPlaneCarryConcurrency: takes the datastore's pushConcurrency from 1 to 1000, and 25 otherwise", () => {
  assertEquals(controlPlaneCarryConcurrency({ pushConcurrency: 1 }), 1);
  assertEquals(controlPlaneCarryConcurrency({ pushConcurrency: 100 }), 100);
  assertEquals(controlPlaneCarryConcurrency({ pushConcurrency: 1000 }), 1000);
  for (
    const value of [undefined, 0, -3, 2.5, 1001, "50", null, Number.NaN]
  ) {
    assertEquals(controlPlaneCarryConcurrency({ pushConcurrency: value }), 25);
  }
  assertEquals(controlPlaneCarryConcurrency({}), 25);
});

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
  ControlPlaneCopyError,
  copyControlPlaneToStore,
  leftBehindGroups,
  sourceControlKeys,
} from "./control_plane_copy.ts";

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
      assertEquals(await copyControlPlaneToStore(dir, store, CARRIED), {
        copied: 5,
        present: 0,
      });
      assertEquals([...store.held.keys()][0], "token-secrets/encryption-key");
      assertEquals(await copyControlPlaneToStore(dir, store, CARRIED), {
        copied: 0,
        present: 5,
      });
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
      () => copyControlPlaneToStore(dir, keyed, CARRIED),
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
      () => copyControlPlaneToStore(dir, conflicting, CARRIED),
      ControlPlaneCopyError,
      "1 control-plane keys with other content: pending-runs/run-1.json. Nothing was copied",
    );
    assertEquals(
      [...conflicting.held.keys()],
      ["pending-runs/run-1.json"],
      "a conflict found first writes nothing",
    );
    await assertRejects(
      () =>
        copyControlPlaneToStore(dir, memoryStore({ corrupt: true }), CARRIED),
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

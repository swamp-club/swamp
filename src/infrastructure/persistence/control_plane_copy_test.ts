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
  "server-tokens/a.json": "token-a",
  "approvals/run-1.json": "approved",
  "heartbeats/serve-1": "alive",
  "writer/fence-000000000001": "",
  "lineage/000000000001/started.json": "{}",
  "datastore-format": '{"format":2}',
  "approvals/x.json.tmp": "partial",
};

Deno.test("copyControlPlaneToStore: carries every key but a serve's, v3's, the marker and temp files, and reads each back (swamp-club#5574)", async () => {
  await withSource(SOURCE, async (dir) => {
    assertEquals(await sourceControlKeys(dir), [
      "approvals/run-1.json",
      "server-tokens/a.json",
    ]);
    for (const putIfAbsent of [true, false]) {
      const store = memoryStore({ putIfAbsent });
      assertEquals(await copyControlPlaneToStore(dir, store), {
        copied: 2,
        present: 0,
      });
      assertEquals(
        new TextDecoder().decode(store.held.get("server-tokens/a.json")),
        "token-a",
      );
      assertEquals(await copyControlPlaneToStore(dir, store), {
        copied: 0,
        present: 2,
      });
    }
  });
});

Deno.test("copyControlPlaneToStore: a key the target holds with other bytes, or one that does not read back, refuses (swamp-club#5574)", async () => {
  await withSource(SOURCE, async (dir) => {
    const conflicting = memoryStore();
    conflicting.held.set(
      "server-tokens/a.json",
      new TextEncoder().encode("other"),
    );
    await assertRejects(
      () => copyControlPlaneToStore(dir, conflicting),
      ControlPlaneCopyError,
      "server-tokens/a.json with other content",
    );
    await assertRejects(
      () => copyControlPlaneToStore(dir, memoryStore({ corrupt: true })),
      ControlPlaneCopyError,
      "did not read back",
    );
  });
});

Deno.test("sourceControlKeys: a datastore with no _control has none (swamp-club#5574)", async () => {
  await withSource({}, async (dir) => {
    assertEquals(await sourceControlKeys(dir), []);
  });
});

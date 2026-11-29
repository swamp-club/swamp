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

import { assert, assertEquals, assertRejects } from "@std/assert";
import { createHash } from "node:crypto";
import { join } from "@std/path";
import { withMockedEnv } from "./path_test_helpers.ts";
import {
  defaultResolvedCopyRoot,
  FileSystemResolvedCopyStore,
} from "./resolved_copy_store.ts";

const encoder = new TextEncoder();

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-resolved-copy-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function expectedOf(bytes: Uint8Array): { size: number; sha256: string } {
  return {
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function key(n: number) {
  return {
    modelType: "command/shell",
    modelId: "m-1",
    logDataId: "log-1",
    logVersion: 1,
    storedChecksum: n.toString(16).padStart(64, "0"),
    resultSha256: "f".repeat(64),
  };
}

/** a clock the test advances, so least-recently-used order is never a race */
function steppedClock(): { now: () => Date; tick: () => void } {
  let at = Date.UTC(2026, 10, 29);
  return {
    now: () => new Date(at),
    tick: () => {
      at += 60_000;
    },
  };
}

Deno.test("defaultResolvedCopyRoot: lives under SWAMP_HOME, outside any repository", async () => {
  await withTempDir(async (home) => {
    await withMockedEnv({ SWAMP_HOME: home }, () => {
      assertEquals(
        defaultResolvedCopyRoot(),
        join(home, "cache", "resolved-logs"),
      );
      return Promise.resolve();
    });
  });
});

Deno.test("FileSystemResolvedCopyStore: put writes the copy and lookup finds it", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemResolvedCopyStore(join(dir, "copies"));
    const bytes = encoder.encode("[stdout]\nhello\n[stderr]\nwarn");
    assertEquals(await store.lookup(key(1)), null);
    const path = await store.put(key(1), streamOf(bytes), expectedOf(bytes));
    assertEquals(await Deno.readFile(path), bytes);
    assertEquals(await store.lookup(key(1)), path);
    assertEquals(await store.lookup(key(2)), null);
  });
});

Deno.test("FileSystemResolvedCopyStore: a copy that does not match its digest is refused and leaves no file", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "copies");
    const store = new FileSystemResolvedCopyStore(root);
    const bytes = encoder.encode("[stdout]\nhello");
    await assertRejects(
      () =>
        store.put(key(1), streamOf(bytes), {
          size: bytes.byteLength,
          sha256: "0".repeat(64),
        }),
      Error,
      "not the",
    );
    assertEquals(await store.lookup(key(1)), null);
    assertEquals(await Array.fromAsync(Deno.readDir(root)), []);
  });
});

Deno.test("FileSystemResolvedCopyStore: past its budget the least recently used copy is evicted, never the one just written", async () => {
  await withTempDir(async (dir) => {
    const clock = steppedClock();
    const bytes = encoder.encode("x".repeat(100));
    const store = new FileSystemResolvedCopyStore(
      join(dir, "copies"),
      250,
      clock.now,
    );
    await store.put(key(1), streamOf(bytes), expectedOf(bytes));
    clock.tick();
    await store.put(key(2), streamOf(bytes), expectedOf(bytes));
    clock.tick();
    // a read makes the first copy the most recently used
    assert(await store.lookup(key(1)));
    clock.tick();
    await store.put(key(3), streamOf(bytes), expectedOf(bytes));
    assert(await store.lookup(key(1)));
    assertEquals(await store.lookup(key(2)), null);
    assert(await store.lookup(key(3)));

    const big = encoder.encode("y".repeat(1000));
    clock.tick();
    const kept = await store.put(key(4), streamOf(big), expectedOf(big));
    assertEquals(await Deno.readFile(kept), big);
  });
});

Deno.test("FileSystemResolvedCopyStore: eviction never takes the bytes from a copy open for reading", async () => {
  await withTempDir(async (dir) => {
    const clock = steppedClock();
    const store = new FileSystemResolvedCopyStore(
      join(dir, "copies"),
      150,
      clock.now,
    );
    const first = encoder.encode("a".repeat(100));
    const path = await store.put(key(1), streamOf(first), expectedOf(first));
    const reader = await Deno.open(path, { read: true });
    clock.tick();
    const second = encoder.encode("b".repeat(100));
    await store.put(key(2), streamOf(second), expectedOf(second));
    const read = await new Response(reader.readable).bytes();
    assertEquals(read, first);
  });
});

Deno.test("FileSystemResolvedCopyStore: a copy answers only for its own log, however alike the bytes, and remove takes it", async () => {
  await withTempDir(async (dir) => {
    const store = new FileSystemResolvedCopyStore(join(dir, "copies"));
    const bytes = encoder.encode("[stdout]\nhello\n");
    const path = await store.put(key(1), streamOf(bytes), expectedOf(bytes));
    for (
      const other of [
        { ...key(1), modelType: "command/other" },
        { ...key(1), modelId: "m-2" },
        { ...key(1), logDataId: "log-2" },
        { ...key(1), logVersion: 2 },
      ]
    ) {
      assertEquals(await store.lookup(other), null, JSON.stringify(other));
    }
    await store.remove(key(1));
    assertEquals(await store.lookup(key(1)), null);
    assertEquals(await Deno.stat(path).catch(() => null), null);
    await store.remove(key(1));
  });
});

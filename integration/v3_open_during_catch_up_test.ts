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
import { join } from "@std/path";
import { waitFor } from "@swamp-club/swamp-testing";
import { ReadModelState } from "../src/infrastructure/datastore_v3/read_model_state.ts";
import { startLoadedWorker } from "./graph_worker.ts";
import type {
  WriteLockHolderMessage,
  WriteLockHolderRequest,
} from "./sqlite_write_lock_holder_worker.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-v3-open-catchup-" });
  try {
    await fn(dir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/** another command's catch-up page, holding the state's write lock in a thread */
async function holdWriteLock(dbPath: string, holdMs: number) {
  const messages: WriteLockHolderMessage[] = [];
  const worker = await startLoadedWorker<WriteLockHolderMessage>(
    new URL("./sqlite_write_lock_holder_worker.ts", import.meta.url),
    {
      loadTimeoutMs: 20_000,
      attempts: 3,
      onMessage: (message) => void messages.push(message),
      onError: (event) => {
        event.preventDefault();
        messages.push({ failed: event.message });
      },
    },
  );
  worker.postMessage(
    { kind: "hold", dbPath, holdMs } satisfies WriteLockHolderRequest,
  );
  await waitFor(
    () => messages.some((m) => "locked" in m || "failed" in m),
    "the other connection holds the write lock",
  );
  return {
    messages,
    async release() {
      worker.postMessage("release" satisfies WriteLockHolderRequest);
      await waitFor(
        () => messages.some((m) => "released" in m || "failed" in m),
        "the other connection let go",
      );
      worker.terminate();
    },
  };
}

Deno.test("ReadModelState.stampFilterInputs: a checkout already stamped reads its stamp while a catch-up page holds the state's write lock", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "_read_model_v3.db");
    const first = ReadModelState.open(path);
    first.stampFilterInputs("dirs=a");
    first.close();
    const holder = await holdWriteLock(path, 0);
    try {
      const state = ReadModelState.open(path);
      try {
        // a write would wait SQLite's busy timeout here and fail
        assertEquals(state.stampFilterInputs("dirs=a"), "dirs=a");
        assertEquals(state.stampFilterInputs("dirs=b"), "dirs=a");
      } finally {
        state.close();
      }
    } finally {
      await holder.release();
    }
  });
});

Deno.test("ReadModelState.stampFilterInputs: a checkout with no stamp yet waits out a short write and then stamps", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "_read_model_v3.db");
    ReadModelState.open(path).close();
    const holdMs = 1_000;
    const holder = await holdWriteLock(path, holdMs);
    try {
      const state = ReadModelState.open(path);
      try {
        // the holder commits holdMs after this asks it to let go, inside the
        // busy timeout the stamp's write waits
        holder.messages.length = 0;
        const releasing = holder.release();
        assertEquals(state.stampFilterInputs("dirs=a"), "dirs=a");
        await releasing;
      } finally {
        state.close();
      }
    } finally {
      await holder.release().catch(() => {});
    }
  });
});

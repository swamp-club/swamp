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

import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { unlockAndClose } from "./unlock_and_close.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await fn(tempDir);
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
}

function recorder(unlock: () => void) {
  const calls: string[] = [];
  return {
    calls,
    file: {
      unlockSync: () => {
        calls.push("unlock");
        unlock();
      },
      close: () => void calls.push("close"),
    },
  };
}

Deno.test("unlockAndClose: frees the lock and closes the file", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "lock");
    const options = { read: true, write: true, create: true };
    const held = await Deno.open(path, options);
    assertEquals(held.tryLockSync(true), true);
    unlockAndClose(held);
    assertThrows(() => held.statSync());
    const next = await Deno.open(path, options);
    try {
      assertEquals(next.tryLockSync(true), true);
    } finally {
      next.close();
    }
  });
});

Deno.test("unlockAndClose: unlocks before it closes", () => {
  const { calls, file } = recorder(() => {});
  unlockAndClose(file);
  assertEquals(calls, ["unlock", "close"]);
});

Deno.test("unlockAndClose: a refused unlock still closes the file", () => {
  const { calls, file } = recorder(() => {
    throw new Error("unlock refused");
  });
  unlockAndClose(file);
  assertEquals(calls, ["unlock", "close"]);
});

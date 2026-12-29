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
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import {
  acquireHostStateLock,
  HOST_STATE_LOCK_FILE,
  hostStateLockHeld,
} from "./host_state_lock.ts";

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

Deno.test("acquireHostStateLock: a second lock on one state folder is refused, naming the folder", async () => {
  await withTempDir(async (dir) => {
    const stateDir = join(dir, "host");
    const first = await acquireHostStateLock(stateDir);
    try {
      const error = await assertRejects(
        () => acquireHostStateLock(stateDir),
        UserError,
      );
      assertStringIncludes(error.message, stateDir);
      assertEquals(error.code, "host_state_locked");
    } finally {
      first.release();
    }
  });
});

Deno.test("acquireHostStateLock: once released, the state folder can be locked again", async () => {
  await withTempDir(async (dir) => {
    const first = await acquireHostStateLock(dir);
    first.release();
    first.release();
    const second = await acquireHostStateLock(dir);
    second.release();
  });
});

Deno.test("acquireHostStateLock: a lock file left on disk by a host that died does not block the next start", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(join(dir, HOST_STATE_LOCK_FILE), "left behind");
    const lock = await acquireHostStateLock(dir);
    lock.release();
  });
});

Deno.test("acquireHostStateLock: creates the state folder when it is missing", async () => {
  await withTempDir(async (dir) => {
    const stateDir = join(dir, "data", "host");
    const lock = await acquireHostStateLock(stateDir);
    try {
      assertEquals((await Deno.stat(stateDir)).isDirectory, true);
    } finally {
      lock.release();
    }
  });
});

Deno.test("HOST_STATE_LOCK_FILE: no workspace's per-name lock can be the host's lock file", () => {
  // the root's services lock a workspace at .<name>.lock in the same folder
  assertEquals(HOST_STATE_LOCK_FILE.endsWith(".lock"), false);
});

Deno.test("acquireHostStateLock: with a retry, takes the lock once its holder lets go within the window", async () => {
  await withTempDir(async (dir) => {
    const holder = await acquireHostStateLock(dir);
    let sleeps = 0;
    const lock = await acquireHostStateLock(dir, {
      retryMs: 200,
      pollMs: 50,
      sleep: () => {
        if (++sleeps === 2) holder.release();
        return Promise.resolve();
      },
    });
    assertEquals(sleeps, 2);
    lock.release();
  });
});

Deno.test("acquireHostStateLock: with a retry, refuses as host_state_locked once the window passes", async () => {
  await withTempDir(async (dir) => {
    const holder = await acquireHostStateLock(dir);
    try {
      let sleeps = 0;
      const error = await assertRejects(
        () =>
          acquireHostStateLock(dir, {
            retryMs: 200,
            pollMs: 50,
            sleep: () => {
              sleeps++;
              return Promise.resolve();
            },
          }),
        UserError,
      );
      assertEquals((error as UserError).code, "host_state_locked");
      assertEquals(sleeps, 4);
    } finally {
      holder.release();
    }
    // the refused attempt closed its handle, so nothing keeps the lock from the next taker
    (await acquireHostStateLock(dir)).release();
  });
});

Deno.test("acquireHostStateLock: without a retry, tries once and never waits", async () => {
  await withTempDir(async (dir) => {
    const holder = await acquireHostStateLock(dir);
    try {
      let slept = false;
      await assertRejects(
        () =>
          acquireHostStateLock(dir, {
            sleep: () => {
              slept = true;
              return Promise.resolve();
            },
          }),
        UserError,
      );
      assertEquals(slept, false);
    } finally {
      holder.release();
    }
  });
});

Deno.test("hostStateLockHeld: no folder or file is not held and creates neither; a held lock is held; a probe leaves the lock free", async () => {
  await withTempDir(async (dir) => {
    const stateDir = join(dir, "state");
    assertEquals(await hostStateLockHeld(stateDir), false);
    assertEquals(await exists(stateDir), false);
    const lock = await acquireHostStateLock(stateDir);
    assertEquals(await hostStateLockHeld(stateDir), true);
    lock.release();
    assertEquals(await hostStateLockHeld(stateDir), false);
    (await acquireHostStateLock(stateDir, { retryMs: 0 })).release();
  });
});

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

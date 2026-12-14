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
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { UserError } from "../../domain/errors.ts";
import { hostedWorkspaceFileOf } from "./hosted_workspace_file_repository.ts";
import {
  takeWorkspaceOwnerLock,
  tryWorkspaceOwnerLock,
  workspaceOwnerLockFile,
} from "./workspace_owner_lock.ts";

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

Deno.test("tryWorkspaceOwnerLock: takes a free lock, and answers null while another handle holds it", async () => {
  await withTempDir(async (dir) => {
    const first = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(first !== null);
    try {
      assertEquals(await tryWorkspaceOwnerLock(dir, "edge-dns"), null);
      const other = await tryWorkspaceOwnerLock(dir, "billing");
      assert(other !== null, "each workspace has its own lock");
      other.release();
    } finally {
      first.release();
    }
  });
});

Deno.test("tryWorkspaceOwnerLock: once released, the lock can be taken again and its file stays", async () => {
  await withTempDir(async (dir) => {
    const first = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(first !== null);
    first.release();
    first.release();
    const second = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(second !== null);
    second.release();
    assert((await Deno.stat(join(dir, "edge-dns.owner-lock"))).isFile);
  });
});

Deno.test("workspaceOwnerLockFile: is no wanted or status file, and refuses a name that is not a workspace name", () => {
  const path = workspaceOwnerLockFile("state", "edge-dns");
  assertEquals(path, join("state", "edge-dns.owner-lock"));
  assertEquals(hostedWorkspaceFileOf("edge-dns.owner-lock"), null);
  assertThrows(() => workspaceOwnerLockFile("state", "../x"), UserError);
});

Deno.test("takeWorkspaceOwnerLock: retries a held lock and takes it once released, within the time", async () => {
  await withTempDir(async (dir) => {
    const held = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(held !== null);
    let clock = 0;
    let sleeps = 0;
    const lock = await takeWorkspaceOwnerLock(dir, "edge-dns", {
      withinMs: 5_000,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        if (++sleeps === 3) held.release();
        return Promise.resolve();
      },
    });
    assert(lock !== null);
    assertEquals(sleeps, 3);
    lock.release();
  });
});

Deno.test("takeWorkspaceOwnerLock: answers null once the time is up while another handle holds it", async () => {
  await withTempDir(async (dir) => {
    const held = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(held !== null);
    try {
      let clock = 0;
      const lock = await takeWorkspaceOwnerLock(dir, "edge-dns", {
        withinMs: 1_000,
        pollMs: 100,
        now: () => clock,
        sleep: (ms) => {
          clock += ms;
          return Promise.resolve();
        },
      });
      assertEquals(lock, null);
      assertEquals(clock, 1_000);
    } finally {
      held.release();
    }
  });
});

Deno.test("takeWorkspaceOwnerLock: an aborted signal stops the retry", async () => {
  await withTempDir(async (dir) => {
    const held = await tryWorkspaceOwnerLock(dir, "edge-dns");
    assert(held !== null);
    try {
      const abort = new AbortController();
      await assertRejects(() =>
        takeWorkspaceOwnerLock(dir, "edge-dns", {
          now: () => 0,
          sleep: () => {
            abort.abort();
            return Promise.resolve();
          },
          signal: abort.signal,
        })
      );
    } finally {
      held.release();
    }
  });
});

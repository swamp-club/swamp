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
import { join } from "@std/path";
import {
  HOST_STOP_REQUEST_FILE,
  hostStopRequestPath,
  MAX_STOP_REQUEST_BYTES,
  takeHostStopRequest,
  writeHostStopRequest,
} from "./host_stop_request_file.ts";
import { scanWorkspaces } from "./hosted_workspace_folder_scan.ts";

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

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

Deno.test("takeHostStopRequest: no file is no request", async () => {
  await withTempDir(async (dir) => {
    assertEquals(await takeHostStopRequest(dir), null);
  });
});

Deno.test("takeHostStopRequest: returns the written reason and removes the file", async () => {
  await withTempDir(async (dir) => {
    await writeHostStopRequest(dir, "restart");
    assertEquals(
      await Deno.readTextFile(join(dir, HOST_STOP_REQUEST_FILE)),
      "restart\n",
    );
    assertEquals(await takeHostStopRequest(dir), "restart");
    assertEquals(await exists(hostStopRequestPath(dir)), false);
    assertEquals(await takeHostStopRequest(dir), null);
  });
});

Deno.test("takeHostStopRequest: an oversize file is a stop, and is removed", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      hostStopRequestPath(dir),
      "restart".padEnd(MAX_STOP_REQUEST_BYTES + 1, " "),
    );
    assertEquals(await takeHostStopRequest(dir), "stop");
    assertEquals(await exists(hostStopRequestPath(dir)), false);
  });
});

Deno.test("takeHostStopRequest: text that is not UTF-8 is a stop, and is removed", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeFile(
      hostStopRequestPath(dir),
      new Uint8Array([0xff, 0xfe]),
    );
    assertEquals(await takeHostStopRequest(dir), "stop");
    assertEquals(await exists(hostStopRequestPath(dir)), false);
  });
});

Deno.test("takeHostStopRequest: a directory in its place is a stop, and is removed", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(hostStopRequestPath(dir));
    assertEquals(await takeHostStopRequest(dir), "stop");
    assertEquals(await exists(hostStopRequestPath(dir)), false);
  });
});

Deno.test("takeHostStopRequest: a non-empty directory in its place cannot be removed and says so", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(hostStopRequestPath(dir));
    await Deno.writeTextFile(join(hostStopRequestPath(dir), "x"), "");
    await assertRejects(() => takeHostStopRequest(dir));
  });
});

Deno.test("takeHostStopRequest: a link is removed, and its target is left", async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, "target.txt");
    await Deno.writeTextFile(target, "restart");
    await Deno.symlink(target, hostStopRequestPath(dir), { type: "file" });
    assertEquals(await takeHostStopRequest(dir), "restart");
    assertEquals(await exists(hostStopRequestPath(dir)), false);
    assertEquals(await Deno.readTextFile(target), "restart");
  });
});

Deno.test("scanWorkspaces: a stop request in the state folder is no workspace", async () => {
  await withTempDir(async (dir) => {
    await writeHostStopRequest(dir, "stop");
    assertEquals((await scanWorkspaces(dir)).wantedFiles, []);
  });
});

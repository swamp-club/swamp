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
import { stageCache } from "./staged_cache.ts";
import { assertPathEquals } from "./path_test_helpers.ts";

async function withCache(
  fn: (cache: string, dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "swamp-staged-cache-" }),
  );
  try {
    const cache = join(dir, "cache");
    await write(cache, "old");
    await fn(cache, dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((error) => {
      if (Deno.build.os !== "windows") throw error;
    });
  }
}

async function write(dir: string, content: string): Promise<void> {
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(join(dir, "record"), content);
}

const read = (dir: string) => Deno.readTextFile(join(dir, "record"));

async function names(dir: string): Promise<string[]> {
  return (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort();
}

Deno.test("stageCache: a committed swap leaves only the staged cache, in the live one's place", async () => {
  await withCache(async (cache, dir) => {
    const staged = await stageCache(cache);
    await write(staged.path, "new");
    const swap = await staged.swapIn();
    assertEquals(await read(cache), "new");
    assertEquals(await read(staged.outgoingPath), "old");
    assertEquals(await swap.commit(), undefined);
    await staged.discard();
    assertEquals(await names(dir), ["cache"]);
    assertEquals(await read(cache), "new");
  });
});

Deno.test("stageCache: a rolled-back swap leaves the live cache as it was", async () => {
  await withCache(async (cache, dir) => {
    const staged = await stageCache(cache);
    await write(staged.path, "new");
    await (await staged.swapIn()).rollback();
    await staged.discard();
    assertEquals(await names(dir), ["cache"]);
    assertEquals(await read(cache), "old");
  });
});

Deno.test("stageCache: a swap with nothing staged fails with the live cache back in place", async () => {
  await withCache(async (cache, dir) => {
    const staged = await stageCache(cache);
    await assertRejects(() => staged.swapIn(), Deno.errors.NotFound);
    assertEquals(await names(dir), ["cache"]);
    assertEquals(await read(cache), "old");
  });
});

Deno.test("stageCache: drops an interrupted move's staged copy and restores a cache it had set aside", async () => {
  await withCache(async (cache, dir) => {
    await write(`${cache}.incoming`, "half");
    await Deno.rename(cache, `${cache}.outgoing`);
    const staged = await stageCache(cache);
    assertEquals(staged.strandedPath, undefined);
    assertEquals(await names(dir), ["cache"]);
    assertEquals(await read(cache), "old");
  });
});

Deno.test("stageCache: a set-aside cache beside a live one is kept under its own name", async () => {
  await withCache(async (cache) => {
    await write(`${cache}.outgoing`, "earlier");
    const staged = await stageCache(cache);
    assertEquals(await read(staged.strandedPath!), "earlier");
    await write(staged.path, "new");
    await (await staged.swapIn()).commit();
    assertEquals(await read(staged.strandedPath!), "earlier");
    assertEquals(await read(cache), "new");
  });
});

Deno.test("stageCache: a linked cache is replaced where it lies, and the link stays", async () => {
  await withCache(async (cache, dir) => {
    const link = join(dir, "link");
    await Deno.symlink(cache, link, { type: "dir" });
    const staged = await stageCache(link);
    assertPathEquals(staged.path, `${cache}.incoming`);
    await write(staged.path, "new");
    await (await staged.swapIn()).commit();
    assertEquals((await Deno.lstat(link)).isSymlink, true);
    assertEquals(await read(link), "new");
  });
});

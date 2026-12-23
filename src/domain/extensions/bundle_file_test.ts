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
import { basename, join } from "@std/path";
import { readUsableBundle, writeBundleFile } from "./bundle_file.ts";

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "swamp_bundle_file_" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

function names(dir: string): string[] {
  return Array.from(Deno.readDirSync(dir), (e) => e.name).sort();
}

Deno.test("writeBundleFile: the old bundle stays whole until a complete one replaces it", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "item.js");
    await Deno.writeTextFile(target, "old");
    const seen: string[] = [];
    await writeBundleFile(target, "new", {
      rename: async (from, to) => {
        seen.push(await Deno.readTextFile(to), await Deno.readTextFile(from));
        assertEquals(basename(from).endsWith(".js"), false);
        await Deno.rename(from, to);
      },
    });
    assertEquals(seen, ["old", "new"]);
    assertEquals(await Deno.readTextFile(target), "new");
    assertEquals(names(dir), ["item.js"]);
  });
});

Deno.test("writeBundleFile: a failed rename keeps the old bundle and leaves no temp file", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "item.js");
    await Deno.writeTextFile(target, "old");
    let attempts = 0;
    await assertRejects(
      () =>
        writeBundleFile(target, "new", {
          isWindows: false,
          rename: () => {
            attempts++;
            return Promise.reject(new Deno.errors.PermissionDenied("no"));
          },
        }),
      Deno.errors.PermissionDenied,
    );
    assertEquals(attempts, 1);
    assertEquals(await Deno.readTextFile(target), "old");
    assertEquals(names(dir), ["item.js"]);
  });
});

Deno.test("writeBundleFile: Windows retries a refused rename, and gives up in the end", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "item.js");
    let refusals = 2;
    await writeBundleFile(target, "new", {
      isWindows: true,
      rename: (from, to) =>
        refusals-- > 0
          ? Promise.reject(new Deno.errors.PermissionDenied("busy"))
          : Deno.rename(from, to),
    });
    assertEquals(await Deno.readTextFile(target), "new");

    await assertRejects(
      () =>
        writeBundleFile(target, "newer", {
          isWindows: true,
          rename: () =>
            Promise.reject(new Deno.errors.PermissionDenied("busy")),
        }),
      Deno.errors.PermissionDenied,
    );
    assertEquals(names(dir), ["item.js"]);
  });
});

Deno.test("readUsableBundle: a blank file is not a bundle", async () => {
  await withDir(async (dir) => {
    const target = join(dir, "item.js");
    await Deno.writeTextFile(target, " \n");
    assertEquals(await readUsableBundle(target), undefined);
    await Deno.writeTextFile(target, "export {};\n");
    assertEquals(await readUsableBundle(target), "export {};\n");
  });
});

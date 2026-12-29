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
import { dirname, join, relative } from "@std/path";
import fc from "fast-check";
import {
  cleanupEmptyDirsTogether,
  cleanupEmptyParentDirs,
} from "./directory_cleanup.ts";

const SEGMENT = fc.constantFrom("a", "b", "c");
const FILE = fc.array(SEGMENT, { minLength: 1, maxLength: 4 }).map((dirs) =>
  [...dirs, "f"].join("/")
);

async function tree(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string) => {
    for await (const entry of Deno.readDir(dir)) {
      const path = join(dir, entry.name);
      found.push(relative(root, path) + (entry.isDirectory ? "/" : ""));
      if (entry.isDirectory) await walk(path);
    }
  };
  await walk(root);
  return found.sort();
}

async function plant(root: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const path = join(root, ...file.split("/"));
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, file);
  }
}

Deno.test("cleanupEmptyDirsTogether: ends as cleaning up after each removed file in turn", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-cleanup-prop-" });
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(FILE, { minLength: 1, maxLength: 12 }),
        fc.array(fc.nat(), { maxLength: 12 }),
        fc.integer({ min: 1, max: 4 }),
        async (files, picks, concurrency) => {
          // a file is never also a directory: drop any that would be
          const kept = files.filter((file) =>
            !files.some((other) => other.startsWith(file + "/"))
          );
          const removed = [
            ...new Set(picks.map((i) => kept[i % kept.length])),
          ];
          const run = crypto.randomUUID();
          const serial = join(dir, run, "serial");
          const together = join(dir, run, "together");
          for (const root of [serial, together]) {
            await Deno.mkdir(root, { recursive: true });
            await plant(root, kept);
            for (const file of removed) {
              await Deno.remove(join(root, ...file.split("/")));
            }
          }
          for (const file of removed) {
            await cleanupEmptyParentDirs(
              join(serial, ...file.split("/")),
              serial,
            );
          }
          await cleanupEmptyDirsTogether(
            removed.map((file) => dirname(join(together, ...file.split("/")))),
            together,
            concurrency,
          );
          assertEquals(await tree(together), await tree(serial));
        },
      ),
      { numRuns: 150 },
    );
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

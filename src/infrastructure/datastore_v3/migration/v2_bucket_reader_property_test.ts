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
import * as fc from "fast-check";
import { createInMemoryRemote } from "../../../../packages/testing/in_memory_remote.ts";
import type {
  DatastoreSyncService,
  RemoteIndexEntry,
} from "../../../domain/datastore/datastore_sync_service.ts";
import {
  readV2BucketTree,
  V2BucketReadRefusedError,
} from "./v2_bucket_reader.ts";

type CacheState =
  | "current"
  | "missing"
  | "stale"
  | "stale-and-edited"
  | "edited-mtime-kept";
type Md5Offer = "true" | "absent" | "not-digest";

interface FileCase {
  state: CacheState;
  md5: Md5Offer;
  /** the download record keeps no version, as an older extension's does */
  noVersion: boolean;
}

const fileCase = fc.record({
  state: fc.constantFrom<CacheState>(
    "current",
    "missing",
    "stale",
    "stale-and-edited",
    "edited-mtime-kept",
  ),
  md5: fc.constantFrom<Md5Offer>("true", "absent", "not-digest"),
  noVersion: fc.boolean(),
});

async function writeAll(dir: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, ...rel.split("/"));
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, text);
  }
}

async function treeFiles(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (rel: string) => {
    for await (const item of Deno.readDir(join(dir, ...rel.split("/")))) {
      const child = rel === "" ? item.name : `${rel}/${item.name}`;
      if (item.isDirectory) await walk(child);
      else {files[child] = await Deno.readTextFile(
          join(dir, ...child.split("/")),
        );}
    }
  };
  await walk("");
  return files;
}

Deno.test("readV2BucketTree: over any mix of cache states and md5 offers, the verified tree equals a full read", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fileCase, { minLength: 1, maxLength: 8 }),
      fc.constantFrom<string | undefined>(undefined, "team"),
      async (cases, namespace) => {
        const root = await Deno.makeTempDir({ prefix: "v2-reader-prop-" });
        try {
          const remote = createInMemoryRemote({ controlPlane: true });
          const writerCache = join(root, "writer");
          const cacheRoot = join(root, "cache");
          await Deno.mkdir(writerCache);
          await Deno.mkdir(cacheRoot);
          const writer = remote.connect(writerCache);
          const reader = remote.connect(cacheRoot);
          const rel = (i: number) => `data/m/${i}/raw`;
          const initial = Object.fromEntries(
            cases.map((_, i) => [rel(i), `v0-${i}`]),
          );
          const ns = namespace ? { namespace } : undefined;
          const writerDir = namespace
            ? join(writerCache, namespace)
            : writerCache;
          const cacheDir = namespace ? join(cacheRoot, namespace) : cacheRoot;
          await writeAll(writerDir, initial);
          await writer.markDirty(ns);
          await writer.pushChanged(ns);
          await reader.pullChanged(ns);

          // Same size, so only identity can tell the copies apart.
          const changed = Object.fromEntries(
            cases.flatMap((c, i) =>
              c.state === "stale" || c.state === "stale-and-edited"
                ? [[rel(i), `v1-${i}`]]
                : []
            ),
          );
          if (Object.keys(changed).length > 0) {
            await writeAll(writerDir, changed);
            await writer.markDirty(ns);
            await writer.pushChanged(ns);
          }
          for (const [i, c] of cases.entries()) {
            const path = join(cacheDir, ...rel(i).split("/"));
            if (c.state === "missing") await Deno.remove(path);
            if (c.state === "edited-mtime-kept") {
              // a same-size edit with its times put back, as cp -p leaves one
              const before = await Deno.stat(path);
              await Deno.writeTextFile(path, `ed-${i}`);
              await Deno.utime(path, before.atime!, before.mtime!);
            }
            if (c.state === "stale-and-edited") {
              await Deno.writeTextFile(path, `ed-${i}`);
              const later = new Date(Date.now() + 60_000);
              await Deno.utime(path, later, later);
            }
          }

          const base = reader as unknown as DatastoreSyncService;
          const service: DatastoreSyncService = {
            ...base,
            localSyncState: async (options) => {
              const state = await base.localSyncState!(options);
              return {
                ...state,
                fileRecord: (path) => {
                  const record = state.fileRecord(path);
                  const i = Number(path.split("/")[2]);
                  return record && cases[i]?.noVersion
                    ? { ...record, readVersion: undefined }
                    : record;
                },
              };
            },
            readRemoteIndex: async (options) => {
              const snapshot = await base.readRemoteIndex!(options);
              const entries: RemoteIndexEntry[] = [];
              for await (const entry of snapshot.entries) {
                const offer = cases[Number(entry.relPath.split("/")[2])]?.md5;
                const object = entry.object!;
                entries.push({
                  ...entry,
                  object: offer === "true"
                    ? object
                    : offer === "absent"
                    ? { size: object.size, version: object.version }
                    : { ...object, md5: object.md5!.toUpperCase() },
                });
              }
              return {
                fingerprint: snapshot.fingerprint,
                entries: (async function* () {
                  yield* entries;
                })(),
              };
            },
          };
          const read = readV2BucketTree({
            service,
            source: { cacheRoot },
            namespace,
            scratchDir: join(root, "tree"),
            mode: "authoritative",
          });
          // An edit to the object this cache last read is the user's work.
          if (
            cases.some((c) => c.state === "edited-mtime-kept" && !c.noVersion)
          ) {
            const err = await assertRejects(
              () => read,
              V2BucketReadRefusedError,
            );
            assertEquals(err.code, "edited_outside_swamp");
            return;
          }
          await read;
          assertEquals(
            await treeFiles(join(root, "tree")),
            { ...initial, ...changed },
          );
        } finally {
          await Deno.remove(root, { recursive: true }).catch(() => {});
        }
      },
    ),
    { numRuns: 40 },
  );
});

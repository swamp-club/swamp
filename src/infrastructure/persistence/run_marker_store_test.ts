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
import { initializeLogging } from "../logging/logger.ts";
import {
  abandonRunMarker,
  readRunMarkers,
  removeRunMarkers,
  runMarkerDir,
  writeRunMarker,
} from "./run_marker_store.ts";

await initializeLogging({});

async function withCache(fn: (cachePath: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "swamp-run-marker-" });
  try {
    await fn(join(dir, "cache"));
  } finally {
    if (Deno.build.os === "windows") {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } else {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

const MARKER = {
  modelType: "t",
  modelId: "m",
  pid: 42,
  host: "h",
  nonce: "n",
};

Deno.test("runMarkerDir: is beside the cache, not inside it", () => {
  assertEquals(
    runMarkerDir(join("home", "repos", "abc")),
    join("home", "repos", "abc.runs"),
  );
});

Deno.test("writeRunMarker: a written marker reads back live, and abandoning it keeps the behavior", async () => {
  await withCache(async (cachePath) => {
    const file = await writeRunMarker(cachePath, MARKER);
    assertEquals(await readRunMarkers(cachePath), [
      { file, ...MARKER, abandoned: false },
    ]);
    await abandonRunMarker(cachePath, { file, ...MARKER });
    assertEquals(await readRunMarkers(cachePath), [
      { file, ...MARKER, abandoned: true },
    ]);
    await removeRunMarkers(cachePath, [file, "gone.json"]);
    assertEquals(await readRunMarkers(cachePath), []);
  });
});

Deno.test("readRunMarkers: no directory reads as none, and a malformed marker is skipped and kept", async () => {
  await withCache(async (cachePath) => {
    assertEquals(await readRunMarkers(cachePath), []);
    await Deno.mkdir(runMarkerDir(cachePath), { recursive: true });
    const bad = join(runMarkerDir(cachePath), "bad.json");
    await Deno.writeTextFile(bad, "{not json");
    await Deno.writeTextFile(
      join(runMarkerDir(cachePath), "partial.json"),
      JSON.stringify({ modelType: "t" }),
    );
    assertEquals(await readRunMarkers(cachePath), []);
    assertEquals((await Deno.stat(bad)).isFile, true);
  });
});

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
import { V2Manifest } from "../../../domain/datastore_v3/migration/v2_manifest.ts";
import { readManifestFile, writeManifestFile } from "./manifest_file.ts";

function manifestOf(count: number): V2Manifest {
  return V2Manifest.fromEntries(
    Array.from({ length: count }, (_, i) => ({
      path: `outputs/test/fixture/run/m-${String(i).padStart(7, "0")}.yaml`,
      moved: {
        kind: "output" as const,
        key: `outputs/test/fixture/run/m-${String(i).padStart(7, "0")}.yaml`,
        partition: "model--test%2Ffixture--m",
      },
      fingerprint: { size: i, mtimeMs: i },
      sha256: "a".repeat(64),
    })),
  );
}

Deno.test("writeManifestFile: a large manifest round-trips line by line", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const manifest = manifestOf(25_000);
    const path = join(dir, "freeze.jsonl");
    await writeManifestFile(path, manifest);
    const again = await readManifestFile(path);
    assertEquals(again.entries(), manifest.entries());
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("readManifestFile: a file cut short refuses", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "freeze.jsonl");
    await writeManifestFile(path, manifestOf(10));
    const lines = (await Deno.readTextFile(path)).split("\n");
    await Deno.writeTextFile(path, lines.slice(0, 6).join("\n") + "\n");
    await assertRejects(() => readManifestFile(path), Error, "cut short");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

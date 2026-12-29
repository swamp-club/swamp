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
import { dirname, join } from "@std/path";
import { stringify as stringifyYaml } from "@std/yaml";
import { Data } from "../../domain/data/data.ts";
import {
  finishedNameChanges,
  finishedNames,
} from "./finished_write_recovery.ts";

const MODEL = "7c0b6a55-8f1e-4a5c-9d38-0a6d3f1b2c4e";

function key(name: string, version: number): string {
  return `data/test/kind/${MODEL}/${name}/${version}/metadata.yaml`;
}

async function withRoot(
  fn: (
    root: string,
    write: (path: string, text: string) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "swamp-finished-names-" });
  try {
    await fn(root, async (path, text) => {
      const file = join(
        root,
        "data",
        "test",
        "kind",
        MODEL,
        ...path.split("/"),
      );
      await Deno.mkdir(dirname(file), { recursive: true });
      await Deno.writeTextFile(file, text);
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("finishedNames: groups versions by data name in order, and skips keys that name no data version", () => {
  const names = finishedNames([
    key("a", 10),
    key("b", 1),
    key("a", 9),
    `data/test/kind/${MODEL}/a/latest/metadata.yaml`,
    "workflow-runs/x/1/metadata.yaml",
  ]);
  assertEquals(names.map(({ name, versions }) => ({ name, versions })), [
    { name: "a", versions: [9, 10] },
    { name: "b", versions: [1] },
  ]);
});

Deno.test("finishedNameChanges: takes whole versions above the high-water mark and leaves out committed, missing, torn and unreadable ones", async () => {
  await withRoot(async (root, write) => {
    const metadata = (version: number, checksum?: string) =>
      stringifyYaml({
        ...JSON.parse(JSON.stringify(
          Data.create({
            name: "a",
            contentType: "text/plain",
            lifetime: "infinite",
            garbageCollection: 10,
            tags: { type: "resource" },
            ownerDefinition: { ownerType: "manual", ownerRef: "test" },
          }).withNewVersion({ version, size: 3 }).toData(),
        )),
        ...(checksum === undefined ? {} : { checksum }),
      });
    for (const version of [1, 2, 4, 5, 7]) {
      await write(`a/${version}/raw`, "abc");
      await write(`a/${version}/metadata.yaml`, metadata(version));
    }
    await write("a/7/metadata.yaml", "size: 3\n");
    await write("a/4/raw", "abcdef");
    await write("a/5/metadata.yaml", metadata(5, "0".repeat(64)));
    await write("a/6/raw", "abc");
    await write("a/6/metadata.yaml", "{ : [");
    await write("a/latest", "2");
    const [name] = finishedNames([1, 2, 3, 4, 5, 6, 7].map((v) => key("a", v)));

    const landing = await finishedNameChanges(root, name, 1);
    assertEquals(landing.versions, 1);
    const keys = landing.changes.flatMap((change) =>
      "put" in change ? [change.put.key.toString()] : []
    );
    assertEquals(
      new Set(keys.map((k) => k.split(`${MODEL}/a/`)[1])),
      new Set(["2/raw", "2/metadata.yaml", "latest"]),
    );

    assertEquals(await finishedNameChanges(root, name, 7), {
      changes: [],
      versions: 0,
    });
  });
});

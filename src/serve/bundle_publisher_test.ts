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

import { assertEquals, assertNotEquals } from "@std/assert";
import { join } from "@std/path";
import { publishBundle, sha256Hex } from "./bundle_publisher.ts";
import { BundleRegistry } from "./bundle_registry.ts";

const JS = "export const eventSource = {};";
const bundleSource = () => Promise.resolve(JS);

Deno.test("publishBundle: a bundle without files is named by its code alone", async () => {
  const registry = new BundleRegistry();
  const fingerprint = await publishBundle(registry, {
    type: "@acme/a",
    bundleSource,
  });
  assertEquals(fingerprint, await sha256Hex(JS));
  assertEquals(registry.get(fingerprint)?.js, JS);
});

Deno.test("publishBundle: a changed file gives a new fingerprint, and a missing one is listed as withheld", async () => {
  const filesRoot = await Deno.makeTempDir({ prefix: "swamp-publish-" });
  try {
    const registry = new BundleRegistry();
    const publish = () =>
      publishBundle(registry, {
        type: "@acme/a",
        bundleSource,
        filesRoot,
        readDeclaredAssets: () =>
          Promise.resolve({
            additionalFiles: ["a.txt", "b.txt"],
            binaries: [],
          }),
      });
    await Deno.writeTextFile(join(filesRoot, "a.txt"), "1");
    const first = await publish();
    assertEquals(await publish(), first);
    assertEquals(registry.get(first)?.withheld, [
      { relPath: "b.txt", field: "additionalFiles", reason: "missing" },
    ]);
    await Deno.writeTextFile(join(filesRoot, "a.txt"), "2");
    assertNotEquals(await publish(), first);
  } finally {
    await Deno.remove(filesRoot, { recursive: true });
  }
});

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
import { ProcessRuntime } from "../../infrastructure/runtime/process_runtime.ts";
import {
  bundleReplacements,
  loadedBundleCounts,
  recordLoadedBundle,
} from "./loaded_bundles.ts";

function counted(urls: string[]) {
  return new ProcessRuntime(crypto.randomUUID()).run(() => {
    const modules = urls.map(() => ({}));
    urls.forEach((url, i) => recordLoadedBundle(url, modules[i]));
    return { ...loadedBundleCounts(), replacements: bundleReplacements() };
  });
}

Deno.test("loadedBundleCounts: the same version again counts once", () => {
  assertEquals(counted(["file:///a.js?h=1", "file:///a.js?h=1"]), {
    loaded: 1,
    replaced: 0,
    replacements: 0,
  });
});

Deno.test("loadedBundleCounts: a changed version replaces one, another bundle does not", () => {
  assertEquals(
    counted(["file:///a.js?h=1", "file:///a.js?h=2", "file:///b.js?h=1"]),
    { loaded: 3, replaced: 1, replacements: 1 },
  );
});

Deno.test("loadedBundleCounts: going back to a version replaces the one after it", () => {
  assertEquals(
    counted(["file:///a.js?h=1", "file:///a.js?h=2", "file:///a.js?h=1"]),
    { loaded: 2, replaced: 1, replacements: 2 },
  );
});

Deno.test("loadedBundleCounts: a data URL is not counted", () => {
  assertEquals(counted(["data:application/javascript;base64,AA=="]), {
    loaded: 0,
    replaced: 0,
    replacements: 0,
  });
});

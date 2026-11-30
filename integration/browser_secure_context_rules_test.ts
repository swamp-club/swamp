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
import { walk } from "@std/fs";
import { fromFileUrl, relative } from "@std/path";

const ROOT = fromFileUrl(new URL("..", import.meta.url));

// code a browser runs: the dashboard, and the client and SDK every app bundles
const BROWSER_DIRS = [
  "packages/dashboard/src",
  "packages/client",
  "packages/app-sdk",
];

// plain HTTP to another host is not a secure context, where browsers withhold randomUUID
Deno.test("browser code: crypto.randomUUID is called only inside randomId", async () => {
  const offenders: string[] = [];
  for (const dir of BROWSER_DIRS) {
    for await (
      const entry of walk(`${ROOT}${dir}`, {
        exts: [".ts", ".tsx"],
        skip: [
          /node_modules/,
          /[\\/]dist[\\/]/,
          /_test\.tsx?$/,
          /[\\/]templates[\\/]/,
        ],
      })
    ) {
      const path = relative(ROOT, entry.path).replaceAll("\\", "/");
      if (path === "packages/client/random_id.ts") continue;
      const source = await Deno.readTextFile(entry.path);
      if (/crypto\s*\.\s*randomUUID\s*\(/.test(source)) offenders.push(path);
    }
  }
  assertEquals(
    offenders,
    [],
    "use randomId from packages/client/random_id.ts: crypto.randomUUID throws on a page that is not a secure context",
  );
});

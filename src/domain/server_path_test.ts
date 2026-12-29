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
import { namesServerPath, replaceServerPaths } from "./server_path.ts";

const PATHS = [
  "/tmp/a",
  "/Users/me/repo/x.yaml",
  "/Volumes/Work/repo/vaults/local/x.yaml",
  "/data/repo/x.yaml",
  "/workspace/repo/x.yaml",
  "/app/repo/x.yaml",
  "/mnt/disk/x.yaml",
  "C:\\Users\\me\\x.yaml",
  "repo/.swamp/data/x/raw",
];

for (const path of PATHS) {
  Deno.test(`namesServerPath: finds ${path} at the start, in quotes and in brackets, and replaceServerPaths replaces only it`, () => {
    for (
      const [before, after] of [["", ""], ["read '", "'"], ["bad file (", ")"]]
    ) {
      const text = `${before}${path}${after} failed`;
      assertEquals(namesServerPath(text), true, text);
      const replaced = replaceServerPaths(text, "<path>");
      assertEquals(replaced, `${before}<path>${after} failed`);
      assertEquals(namesServerPath(replaced), false);
    }
  });
}

Deno.test("namesServerPath: a type name, a relative path, a serve route and a URL are not server paths", () => {
  for (
    const text of [
      "Unknown type command/shell",
      "models/data/x.yaml is not valid",
      "GET /api/v1/data/x returned 404",
      "Data plane POST /data/query timed out",
      "Serve did not answer DELETE /data/writers/1 within 5s",
      "no app at /apps/board/index.html",
      "https://example.com/data/x refused",
    ]
  ) {
    assertEquals(namesServerPath(text), false, text);
    assertEquals(replaceServerPaths(text, "<path>"), text);
  }
});

Deno.test("replaceServerPaths: a replacement with a dollar sign is inserted as it is", () => {
  assertEquals(replaceServerPaths("at /tmp/a now", "$&"), "at $& now");
});

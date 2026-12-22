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
import { pickMessage, shellWord, workflowRerun } from "./shell_word.ts";

Deno.test("shellWord: leaves a plain path alone", () => {
  assertEquals(
    shellWord("/Users/ada/.swamp/workspaces/cert-watch"),
    "/Users/ada/.swamp/workspaces/cert-watch",
  );
  assertEquals(shellWord("cert-expiry"), "cert-expiry");
});

Deno.test("shellWord: quotes spaces, substitutions, separators and quotes", () => {
  assertEquals(
    shellWord("/Users/ada/My Projects/infra"),
    "'/Users/ada/My Projects/infra'",
  );
  assertEquals(shellWord("/tmp/$(rm -rf ~)"), "'/tmp/$(rm -rf ~)'");
  assertEquals(shellWord("/tmp/a;b"), "'/tmp/a;b'");
  assertEquals(shellWord("/tmp/it's"), "'/tmp/it'\\''s'");
});

Deno.test("shellWord: quotes a leading tilde and an empty word, so neither expands or vanishes", () => {
  assertEquals(shellWord("~ada"), "'~ada'");
  assertEquals(shellWord(""), "''");
});

Deno.test("pickMessage: an option name reaches the terminal as one line of printable text", () => {
  assertEquals(
    pickMessage("Check pods"),
    'Build "Check pods" here in this session.',
  );
  assertEquals(
    pickMessage('evil\r\x1b[2Jrm -rf ~\u009b"x"'),
    "Build \"evil [2Jrm -rf ~ 'x'\" here in this session.",
  );
});

Deno.test("workflowRerun: shows inputs plain and copies them quoted", () => {
  assertEquals(
    workflowRerun(
      "verify-deno-changes",
      ["repoPath"],
      "/Users/ada/.swamp/workspaces/full path",
    ),
    {
      shown:
        "swamp workflow run verify-deno-changes --input repoPath=<repoPath>",
      text:
        "swamp workflow run verify-deno-changes --input 'repoPath=<repoPath>' --repo-dir '/Users/ada/.swamp/workspaces/full path'",
    },
  );
  assertEquals(
    workflowRerun("nightly", [], "/ws").shown,
    "swamp workflow run nightly",
  );
});

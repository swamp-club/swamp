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
import "../src/domain/models/models.ts";
import { createRootCommand, registerCommands } from "../src/cli/mod.ts";
import { resolveTelemetryInvocation } from "../src/cli/telemetry_invocation.ts";
import { invokedCommandOf, noticeOutputMode } from "../src/cli/context.ts";

// mirrors runCli's pre-parse chain
async function noticeModeOffTerminal(args: string[]): Promise<string> {
  const root = createRootCommand(false);
  await registerCommands(root, args);
  const invocation = resolveTelemetryInvocation(root, args);
  return noticeOutputMode(
    "log",
    invokedCommandOf(root, invocation.commandPath),
    () => false,
  );
}

const FALLBACK_INVOCATIONS: string[][] = [
  ["data", "search", "q"],
  ["datastore", "type", "search"],
  ["datastore", "type", "list"],
  ["extension", "search", "aws"],
  ["behavior", "search", "q"],
  ["behaviour", "list"],
  ["model", "search"],
  ["behavior", "history", "search"],
  ["model", "method", "history", "list"],
  ["behavior", "output", "search"],
  ["model", "output", "search"],
  ["behavior", "type", "search", "aws"],
  ["model", "type", "list"],
  ["report", "search"],
  ["report", "type", "search"],
  ["vault", "search"],
  ["vault", "type", "search"],
  ["workflow", "history", "search"],
  ["workflow", "run", "search"],
  ["workflow", "search", "zzzz"],
  ["workflow", "list"],
  ["workflow", "search", "--repo-dir", "/x", "zzzz"],
  ["workflow", "search", "--server", "http://localhost:1", "zzzz"],
  ["--log-level", "debug", "workflow", "search"],
];

const PROSE_INVOCATIONS: string[][] = [
  ["inbox"],
  ["workflow", "run", "deploy"],
  ["workflow", "get", "deploy"],
  ["extension", "list"],
  ["help", "workflow", "search"],
  ["workflow", "nope"],
  ["behavior", "get", "x"],
  [],
];

Deno.test("stdin JSON fallback: every picker command hides notices off a terminal", async () => {
  const misses: string[] = [];
  for (const args of FALLBACK_INVOCATIONS) {
    if (await noticeModeOffTerminal(args) !== "json") {
      misses.push(args.join(" "));
    }
  }
  assertEquals(misses, []);
});

Deno.test("stdin JSON fallback: other commands keep their notices off a terminal", async () => {
  const hidden: string[] = [];
  for (const args of PROSE_INVOCATIONS) {
    if (await noticeModeOffTerminal(args) !== "log") {
      hidden.push(args.join(" "));
    }
  }
  assertEquals(hidden, []);
});

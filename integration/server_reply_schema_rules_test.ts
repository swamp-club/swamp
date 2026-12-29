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

import { assertGreater } from "@std/assert";
import { walk } from "@std/fs/walk";
import { join, relative } from "@std/path";
import {
  assertPinnedSet,
  callArguments,
  toPosixPath,
} from "./arch_fitness_helpers.ts";

const ROOT = join(import.meta.dirname!, "..");

/** the argument each sender takes its reply schema in */
const SCHEMA_ARGUMENT: Record<string, number> = {
  requestServerResponse: 2,
  requestNewerServerResponse: 3,
  requestServerParts: 2,
  sendWorkspaceRequest: 3,
  sendPromotionRequest: 2,
};

const SENDER = new RegExp(
  `\\b(${Object.keys(SCHEMA_ARGUMENT).join("|")})\\b`,
  "g",
);

/** the index just past a call's `(`, skipping type arguments; -1 when not a call */
function callOpen(source: string, from: number): number {
  let i = from;
  while (/\s/.test(source[i] ?? "")) i++;
  if (source[i] === "<") {
    let depth = 0;
    for (; i < source.length; i++) {
      if (source[i] === "<") depth++;
      else if (source[i] === ">" && --depth === 0) break;
    }
    i++;
    while (/\s/.test(source[i] ?? "")) i++;
  }
  return source[i] === "(" ? i + 1 : -1;
}

async function uncheckedCalls(): Promise<{ all: number; unchecked: string[] }> {
  let all = 0;
  const unchecked: string[] = [];
  for await (
    const entry of walk(join(ROOT, "src/cli"), {
      exts: [".ts", ".tsx"],
      skip: [/_test\.tsx?$/],
    })
  ) {
    const rel = toPosixPath(relative(ROOT, entry.path));
    const source = await Deno.readTextFile(entry.path);
    for (const match of source.matchAll(SENDER)) {
      const before = source.slice(Math.max(0, match.index! - 9), match.index);
      if (/function\s*$/.test(before)) continue;
      const open = callOpen(source, match.index! + match[0].length);
      if (open === -1) continue;
      all++;
      const schema = callArguments(source, open)[SCHEMA_ARGUMENT[match[1]]];
      const parts = match[1] === "requestServerParts";
      // requestServerResponse forwards a whole reply, which has no parts to check
      const wantsParts = parts && rel !== "src/cli/remote_run.ts";
      if (
        schema === undefined || schema === "undefined" ||
        (parts && !/\breply\b/.test(schema)) ||
        (wantsParts && !/\bpart\b/.test(schema))
      ) {
        const line = source.slice(0, match.index).split("\n").length;
        unchecked.push(`${rel}:${line} ${match[1]}`);
      }
    }
  }
  return { all, unchecked };
}

Deno.test("server replies: every --server request passes a reply schema", async () => {
  const { all, unchecked } = await uncheckedCalls();
  assertGreater(all, 100, "too few requests found; the rule is blind");
  assertPinnedSet(
    unchecked,
    [],
    "--server requests without a reply schema",
    "Pass a schema from src/serve/reply_schemas.ts that requires what the " +
      "command or its renderer reads, so a reply this client cannot read is " +
      "refused rather than crashing the renderer.",
  );
});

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

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { SRC_DIR } from "./arch_fitness_helpers.ts";

// The read routes a join template build reaches. A template stands for every
// caller whose answers to its recorded questions match, so these must reach
// the caller only through #mayRead's decider, which the recorder records.
const TEMPLATE_READ_METHODS = [
  "compactedBase",
  "#readableBaseEntry",
  "#compactedPartition",
  "changes",
  "#changesPage",
  "#mayReadCommit",
  "partitionCommits",
  "baseIndex",
  "basePartition",
  "#basePartitionPage",
  "#anchorVerdict",
  "#behindCaller",
  "getChunks",
  "getChunk",
  "#mayReference",
  "#mayReadDefinitionChunk",
];

// the upload ledger vouches by principal; a build never takes that path
const ALLOWED = new Map([
  ["#mayReference", "this.#deps.readRecorder === undefined &&"],
]);

function methodBodies(source: string): Map<string, string> {
  const lines = source.split("\n");
  const starts: { name: string; at: number }[] = [];
  lines.forEach((line, at) => {
    const match =
      /^ {2}(?:(?:static|async|get|set|readonly)\s+|\*\s*)*(#?\w+)\s*(?:\(|=|:)/
        .exec(line);
    if (match !== null) starts.push({ name: match[1], at });
  });
  const bodies = new Map<string, string>();
  starts.forEach(({ name, at }, i) => {
    const end = starts[i + 1]?.at ?? lines.length;
    bodies.set(name, lines.slice(at, end).join("\n"));
  });
  return bodies;
}

Deno.test("join templates: the read routes a build reaches see the caller only through the recorded decider", async () => {
  const source = await Deno.readTextFile(
    join(SRC_DIR, "serve", "datastore_api.ts"),
  );
  const bodies = methodBodies(source);
  const direct: string[] = [];
  for (const name of TEMPLATE_READ_METHODS) {
    const body = bodies.get(name);
    assert(body !== undefined, `DatastoreApi no longer has ${name}`);
    if (!body.includes("this.#caller")) continue;
    const guard = ALLOWED.get(name);
    if (guard !== undefined && body.includes(guard)) continue;
    direct.push(name);
  }
  assertEquals(
    direct,
    [],
    "These read routes use the caller outside #mayRead, which a join template's transcript cannot record",
  );
});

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
import {
  assertPinnedSet,
  callArguments,
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";

/** swamp's own readers of a record it wrote, and the file that defines the option */
const UNMASKED = [
  "src/cli/commands/access_integration.ts",
  "src/libswamp/access/token_create.ts",
  "src/libswamp/access/token_revoke.ts",
  "src/libswamp/access/token_rotate.ts",
  "src/libswamp/models/run.ts",
  "src/libswamp/worker/token_create.ts",
  "src/libswamp/worker/token_revoke.ts",
  "src/libswamp/worker/token_rotate.ts",
];

/** a value spread whole into a run's input could carry the option unseen */
const SPREAD_WHOLE = [
  // serve's own timers and triggers, whose type leaves the option out
  "src/serve/deps.ts: input",
  // three callbacks, named by its return type
  "src/serve/handlers/model_handlers.ts: directRunSaves",
];

const code = (source: string) =>
  source.split("\n").filter((line) => !isCommentLine(line)).join("\n");

const NAMES_OPTION =
  /\bunmasked["']?\]?\??\s*[:=]|\{\s*unmasked\b|,\s*unmasked\s*\}|^\s*unmasked,?$|\.unmasked\b/m;

function spreadWhole(source: string): string[] {
  return [...source.matchAll(/(?<![\w.]|function\* )modelMethodRun\(/g)]
    .flatMap(({ index, 0: call }) => {
      const input = callArguments(source, index + call.length)[2] ?? "";
      if (!input.startsWith("{")) return [input];
      return [...input.matchAll(/\.\.\.([\w.]+)/g)].map(([, name]) => name);
    });
}

Deno.test("run output rules: only swamp's own readers ask for an unmasked run", async () => {
  const sites: string[] = [];
  const spreads: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    const source = code(await Deno.readTextFile(path));
    if (NAMES_OPTION.test(source)) sites.push(repoRelative(path));
    for (const name of spreadWhole(source)) {
      spreads.push(`${repoRelative(path)}: ${name}`);
    }
  }
  assertPinnedSet(
    sites,
    UNMASKED,
    "files that name the unmasked option",
    "An unmasked run holds plain vault values. Pass it only where swamp\n" +
      "reads back a record it wrote and shows none of the run's events.",
  );
  assertPinnedSet(
    spreads,
    SPREAD_WHOLE,
    "values spread whole into a modelMethodRun input",
    "Name each field instead, so a client's data cannot set an option.",
  );
});

Deno.test("run output rules: the scans see each way to name or spread the option, and not comments or prose", () => {
  for (
    const named of [
      "{ unmasked: true }",
      `{ "unmasked": true }`,
      "{ inputs, unmasked }",
      "{ unmasked, inputs }",
      "{\n  inputs,\n  unmasked,\n}",
      "input.unmasked = true",
      `input["unmasked"] = true`,
      "unmasked?: true;",
    ]
  ) {
    assertEquals(NAMES_OPTION.test(named), true, named);
  }
  assertEquals(NAMES_OPTION.test(code("  // unmasked: true")), false);
  assertEquals(NAMES_OPTION.test("`from a vault, unmasked, in`"), false);
  assertEquals(
    spreadWhole(
      "modelMethodRun(ctx, deps, { ...payload, ...(a ? { b } : {}) });" +
        "modelMethodRun(ctx, deps, request.payload);" +
        "client.modelMethodRun(payload);",
    ),
    ["payload", "request.payload"],
  );
});

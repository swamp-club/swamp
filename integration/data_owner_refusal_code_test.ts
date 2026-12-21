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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { expandGlob } from "@std/fs";
import { initializeLogging } from "../src/infrastructure/logging/logger.ts";
import {
  errorText,
  type JourneyRepo,
  openJourneyRepo,
  swamp,
} from "./lifecycle_journey_fixture.ts";
import "../src/domain/models/models.ts";

await initializeLogging({});

async function definitionFile(repo: JourneyRepo, name: string) {
  for await (const entry of expandGlob(`**/${name}.yaml`, { root: repo.dir })) {
    return entry.path;
  }
  throw new Error(`no definition file for ${name}`);
}

/** two behaviors of different types, both named edge, each holding data */
async function sharedNameRepo(): Promise<JourneyRepo> {
  const repo = await openJourneyRepo(3);
  const ok = async (args: string[]) => {
    const result = await swamp(repo, args);
    assertEquals(
      result.ok,
      true,
      `${args.join(" ")}: ${
        JSON.stringify(
          result.error instanceof Error ? result.error.message : result.error,
        )
      }`,
    );
    return result;
  };
  await ok(["model", "create", repo.journeyType.normalized, "edge"]);
  await ok(["model", "create", repo.adopterType.normalized, "edge-other"]);
  const edge = await definitionFile(repo, "edge");
  const other = await definitionFile(repo, "edge-other");
  const text = await Deno.readTextFile(other);
  await Deno.writeTextFile(
    join(other, "..", "edge.yaml"),
    text.replace(/^name: edge-other$/m, "name: edge"),
  );
  await Deno.remove(other);
  // the name no longer picks one behavior, so each runs by its id
  const idOf = (yaml: string) => yaml.match(/^id: (\S+)$/m)![1];
  await ok([
    "model",
    "method",
    "run",
    idOf(await Deno.readTextFile(edge)),
    "submit",
  ]);
  await ok(["model", "method", "run", idOf(text), "finish"]);
  return repo;
}

const COMMANDS = [
  ["data", "list", "edge"],
  ["data", "versions", "edge", "_lifecycle"],
  ["data", "delete", "edge", "_lifecycle", "--yes"],
  ["data", "delete", "edge", "--all", "--force"],
  ["data", "delete", "edge", "--prefix", "_", "--force"],
  ["data", "rename", "edge", "_lifecycle", "moved"],
];

Deno.test("data list, versions, delete and rename refuse a name several behavior types share with code validation_failed in --json", async () => {
  await using repo = await sharedNameRepo();
  for (const args of COMMANDS) {
    const result = await swamp(repo, args);
    assertStringIncludes(errorText(result), "Behaviors of several types");
    assertEquals(
      [result.ok, result.code],
      [false, "validation_failed"],
      args.join(" "),
    );
  }
});

Deno.test("data list, versions, delete and rename refuse an invalid --behavior-type with code validation_failed in --json", async () => {
  await using repo = await openJourneyRepo(3);
  await swamp(repo, ["model", "create", repo.journeyType.normalized, "edge"]);
  for (const args of COMMANDS) {
    const result = await swamp(repo, [...args, "--behavior-type", "/"]);
    assertEquals(
      [result.ok, result.code],
      [false, "validation_failed"],
      args.join(" "),
    );
  }
});

Deno.test("data rename of a missing item keeps its envelope as before, with no code", async () => {
  await using repo = await openJourneyRepo(3);
  await swamp(repo, ["model", "create", repo.journeyType.normalized, "j"]);
  const renamed = await swamp(repo, ["data", "rename", "j", "nothing", "x"]);
  assertEquals([renamed.ok, renamed.code], [false, undefined]);
});

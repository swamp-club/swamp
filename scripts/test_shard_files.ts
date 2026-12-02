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

import { join } from "@std/path";
import {
  discoverTestFiles,
  partition,
  testConfigFrom,
  WEIGHTS_FILE,
} from "./test_shards.ts";

export interface ShardSelection {
  index: number;
  count: number;
}

export function parseShardSelection(args: readonly string[]): ShardSelection {
  const match = args.length === 1 ? /^(\d+)\/(\d+)$/.exec(args[0]) : null;
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || count < 1 || index < 1 || index > count) {
    throw new Error(
      `test_shard_files needs one <index>/<count> argument with 1 <= index <= count, not ${
        args.join(" ") || "nothing"
      }`,
    );
  }
  return { index, count };
}

/** the same split on every runner, so the shards together run each file once */
export function shardFiles(
  files: readonly string[],
  weights: Readonly<Record<string, number>>,
  { index, count }: ShardSelection,
): string[] {
  const shard = partition(files, weights, count)[index - 1];
  // a shard that runs nothing would pass without testing anything
  if (shard.length === 0) {
    throw new Error(`shard ${index}/${count} has no test files`);
  }
  return shard;
}

async function readWeights(root: string): Promise<Record<string, number>> {
  const parsed = JSON.parse(await Deno.readTextFile(join(root, WEIGHTS_FILE)));
  return (parsed?.secondsByFile ?? {}) as Record<string, number>;
}

async function main(args: string[]): Promise<void> {
  const selection = parseShardSelection(args);
  const root = Deno.cwd();
  const denoJson = JSON.parse(await Deno.readTextFile(join(root, "deno.json")));
  const files = await discoverTestFiles(root, testConfigFrom(denoJson));
  const shard = shardFiles(files, await readWeights(root), selection);
  console.log(shard.join("\n"));
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }
}

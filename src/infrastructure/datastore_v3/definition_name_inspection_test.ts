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
  type PartitionKey,
  PartitionKey as Key,
} from "../../domain/datastore_v3/partition_key.ts";
import { orphanedBehaviors } from "./definition_name_inspection.ts";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const TYPE = "test/orphans";

/** data of ids 1 up, in order, each by one member under name-<n> */
function store(
  types: readonly string[],
  landed: readonly string[] = [],
): Parameters<typeof orphanedBehaviors>[0] {
  return {
    repoDir: "/none",
    namespace: "",
    readModel: {
      memberWritersIn: () =>
        Promise.resolve(types.map((type, i) => ({
          partition: Key.forModel(type, id(i + 1)).toString(),
          writer: "user:alice",
        }))),
    },
    commitStore: {
      head: (_: string, partition: PartitionKey) =>
        Promise.resolve({ seq: landed.includes(partition.toString()) ? 2 : 0 }),
    },
    catalogStore: {
      recordedNames: (_: string, modelId: string) => [`name-${modelId.at(-1)}`],
    },
  } as unknown as Parameters<typeof orphanedBehaviors>[0];
}

const ids = async (
  handle: Parameters<typeof orphanedBehaviors>[0],
  live: string[] = [],
  authoredAreLogged = true,
) =>
  (await orphanedBehaviors(handle, new Set(live), authoredAreLogged)).map((
    { id },
  ) => id);

Deno.test("orphaned behaviors: a member's data whose definition never landed is named with who recorded it (swamp-club#6615)", async () => {
  assertEquals(await orphanedBehaviors(store([TYPE]), new Set(), true), [{
    id: id(1),
    type: TYPE,
    name: "name-1",
    recordedBy: ["user:alice"],
    here: false,
  }]);
});

Deno.test("orphaned behaviors: a live one, a deleted one and a deleted authored one are not listed (swamp-club#6615)", async () => {
  const handle = store([TYPE, TYPE, TYPE, TYPE], [
    `definition--${id(2)}`,
    "config--model--name-3",
  ]);
  assertEquals(await ids(handle, [id(1)]), [id(4)]);
});

Deno.test("orphaned behaviors: workflow reports and serve's own types are not listed (swamp-club#6615)", async () => {
  assertEquals(
    await ids(store(["workflow", "swamp/server-token", TYPE])),
    [id(3)],
  );
});

Deno.test("orphaned behaviors: where models/ is not in the log, another checkout may hold the id, so nothing is said (swamp-club#6615)", async () => {
  assertEquals(await ids(store([TYPE]), [], false), []);
});

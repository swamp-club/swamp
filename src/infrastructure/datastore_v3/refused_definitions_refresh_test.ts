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
import type { RefusedCreate } from "../../domain/datastore_v3/refused_create.ts";
import {
  refusedDefinitionsOf,
  setRefusedDefinitions,
} from "../persistence/refused_definitions.ts";
import { refreshRefusedDefinitions } from "./refused_definitions_refresh.ts";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** a store of this checkout's own copies, counting what is asked of each */
async function refresh(
  refused: readonly RefusedCreate[],
  landed: readonly string[] = [],
) {
  const repoDir = await Deno.makeTempDir();
  const asked = { outbox: 0, log: 0 };
  let forgotten: readonly string[] = [];
  try {
    await refreshRefusedDefinitions(
      {
        repoDir,
        namespace: "",
        commitStore: {
          head: (_: string, partition: unknown) => {
            asked.log++;
            return Promise.resolve({
              seq: landed.includes(String(partition)) ? 1 : 0,
            });
          },
        },
        outbox: {
          refusedCreates: () => {
            asked.outbox++;
            return Promise.resolve(refused);
          },
          forgetRefusedCreates: (_: string, ids: readonly string[]) => {
            forgotten = ids;
            return Promise.resolve();
          },
        },
      } as unknown as Parameters<typeof refreshRefusedDefinitions>[0],
    );
    return { asked, forgotten, set: refusedDefinitionsOf(repoDir, "") };
  } finally {
    setRefusedDefinitions(repoDir, "", {
      ids: new Set(),
      withoutData: new Set(),
      stopped: new Map(),
    });
    await Deno.remove(repoDir, { recursive: true });
  }
}

const refusal = (
  n: number,
  kind: RefusedCreate["kind"] = "refused",
): RefusedCreate => ({
  namespace: "",
  id: id(n),
  kind,
  type: "test/refused",
  name: `job-${n}`,
});

Deno.test("refused definitions: with nothing refused, the log is not asked and nothing is kept (swamp-club#6615)", async () => {
  const { asked, set } = await refresh([]);
  assertEquals(asked, { outbox: 1, log: 0 });
  assertEquals(set, undefined);
});

Deno.test("refused definitions: each refusal costs two lookups in this checkout's copy of the log (swamp-club#6615)", async () => {
  const many = Array.from({ length: 1_000 }, (_, n) => refusal(n));
  const { asked, set } = await refresh(many);
  assertEquals(asked, { outbox: 1, log: 2_000 });
  assertEquals([set?.ids.size, set?.withoutData.size], [1_000, 1_000]);
});

Deno.test("refused definitions: one that landed is forgotten, one with data is hidden only as a definition (swamp-club#6615)", async () => {
  const { forgotten, set } = await refresh(
    [refusal(1), refusal(2), refusal(3), refusal(4, "stopped")],
    [`definition--${id(1)}`, `model--test%2Frefused--${id(2)}`],
  );
  assertEquals(forgotten, [id(1)]);
  assertEquals([...set!.ids], [id(2), id(3)]);
  assertEquals([...set!.withoutData], [id(3)]);
  assertEquals([...set!.stopped!.keys()], [id(4)]);
});

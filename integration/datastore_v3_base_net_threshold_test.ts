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
  modelCommit,
  savePut,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import { BASE_NET_MIN_COMMITS } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { withCapturedSpans } from "../src/infrastructure/tracing/span_test_helpers.ts";
import { readTree, withV3Env } from "./datastore_v3_read_model_helpers.ts";

/** a base of 10 saves, then `tail` more; whether the load net-planned, and the tree */
async function loadWithTail(
  tail: number,
): Promise<{ planned: boolean; tree: unknown; full: unknown }> {
  let planned = false;
  let tree: unknown;
  let full: unknown;
  await withV3Env(async (env) => {
    let seq = 0;
    for (let i = 0; i < 10 + tail; i++) {
      seq++;
      await env.store.append(
        modelCommit(seq, [
          await savePut(`n${seq % 7}`, seq),
          versionOp(`n${seq % 7}`, seq),
        ], { fence: 1, txnId: `t-${seq}` }),
      );
    }
    await env.store.compactHistory(10);
    await withCapturedSpans(async (spans) => {
      const readModel = env.openReadModel({ netReplay: true });
      try {
        await readModel.catchUp(AbortSignal.timeout(120_000));
      } finally {
        await readModel.close();
      }
      planned = spans.some((span) =>
        span.name === "swamp.datastore.v3.readmodel.base_net_plan"
      );
    });
    tree = await readTree(env.cacheRoot(""));
  });
  await withV3Env(async (env) => {
    let seq = 0;
    for (let i = 0; i < 10 + tail; i++) {
      seq++;
      await env.store.append(
        modelCommit(seq, [
          await savePut(`n${seq % 7}`, seq),
          versionOp(`n${seq % 7}`, seq),
        ], { fence: 1, txnId: `t-${seq}` }),
      );
    }
    await env.store.compactHistory(10);
    const readModel = env.openReadModel({ netReplay: false });
    try {
      await readModel.catchUp(AbortSignal.timeout(120_000));
    } finally {
      await readModel.close();
    }
    full = await readTree(env.cacheRoot(""));
  });
  return { planned, tree, full };
}

Deno.test("read model: a base's net plan runs only from BASE_NET_MIN_COMMITS tail commits, and either side ends as a full replay", async () => {
  const below = await loadWithTail(BASE_NET_MIN_COMMITS - 1);
  assertEquals(below.planned, false);
  assertEquals(below.tree, below.full);
  const at = await loadWithTail(BASE_NET_MIN_COMMITS);
  assertEquals(at.planned, true);
  assertEquals(at.tree, at.full);
});

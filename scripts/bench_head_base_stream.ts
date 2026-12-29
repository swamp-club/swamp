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
import { putOp, tombstoneOp } from "../src/domain/datastore_v3/op.ts";
import { RecordKey } from "../src/domain/datastore_v3/record_key.ts";
import {
  deleteVersion,
  MODEL_ID,
  MODEL_TYPE,
  modelCommit,
  modelIntent,
  savePut,
  versionOp,
} from "../src/domain/datastore_v3/v3_test_helpers.ts";
import {
  newHeadBaseReadStats,
  stageHeadBase,
} from "../src/infrastructure/datastore_v3/head_base_reader.ts";
import {
  ObservedBaseStaging,
  SqliteCommitStore,
} from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { Definition } from "../src/domain/definitions/definition.ts";
import type { BaseReadFilter } from "../src/infrastructure/datastore_v3/head_base/base_entry_projection.ts";
import { memoized } from "../src/serve/commit_read_filter.ts";
import { streamHeadBase } from "../src/serve/head_base/head_base_route.ts";

// the follower's stream and the member's read of it, each timed alone
const NAMES = Number(Deno.env.get("BENCH_NAMES") ?? 116);
const VERSIONS = Number(Deno.env.get("BENCH_VERSIONS") ?? 1400);
const KEEP = Number(Deno.env.get("BENCH_KEEP") ?? 200);
const RUNS = Number(Deno.env.get("BENCH_RUNS") ?? 3);
// "real" streams as serve does for any caller: a fresh filter per page, a
// resolver lookup and an access decision per entry; "none" skips both
const FILTERED = (Deno.env.get("BENCH_FILTER") ?? "real") === "real";

// a fresh one per page, as serve's filterNow() gives
function filterNow(): BaseReadFilter | undefined {
  if (!FILTERED) return undefined;
  return {
    resolver: memoized({
      model: (ref) =>
        Promise.resolve({
          type: MODEL_TYPE,
          definition: Definition.create({
            id: ref.id,
            name: "bench",
            globalArguments: {},
          }),
        }),
      definitionTags: () => Promise.resolve(undefined),
      workflow: () => Promise.resolve(undefined),
      keyOwner: () => Promise.resolve(undefined),
      isRestrictedType: () => false,
      isAdminDefinedType: () => Promise.resolve(false),
      runRecordGuarded: () => Promise.resolve(false),
    }),
    mayRead: (required) => required.length >= 0,
  };
}

const dir = await Deno.makeTempDir({ prefix: "swamp-head-base-stream-" });
try {
  const path = join(dir, "generation.db");
  const store = SqliteCommitStore.open(path);
  const metadataKey = (n: number, version: number) =>
    RecordKey.create(
      `data/${MODEL_TYPE.normalized}/${MODEL_ID}/name-${n}/${version}/metadata.yaml`,
    );
  let seq = 0;
  for (let version = 1; version <= VERSIONS; version++) {
    const ops = [];
    for (let n = 0; n < NAMES; n++) {
      ops.push(await savePut(`name-${n}`, version, `v${version} of ${n}`));
      ops.push(
        await putOp({
          intent: modelIntent({ kind: "data.save", name: `name-${n}`, version }),
          key: metadataKey(n, version),
          inline: btoa(`name: name-${n}\nversion: ${version}\n`),
        }),
      );
      ops.push(versionOp(`name-${n}`, version));
    }
    await store.append(modelCommit(++seq, ops, { fence: 1 }));
  }
  for (let version = 1; version <= VERSIONS - KEEP; version++) {
    const ops = [];
    for (let n = 0; n < NAMES; n++) {
      ops.push(deleteVersion(`name-${n}`, version));
      ops.push(tombstoneOp({
        intent: modelIntent({ kind: "data.delete", name: `name-${n}`, version }),
        key: metadataKey(n, version),
      }));
    }
    await store.append(modelCommit(++seq, ops, { fence: 1 }));
  }
  await store.compactHistory(seq);
  const logId = store.logId();
  await store.close();

  const checker = SqliteCommitStore.open(path);
  const source = {
    hold: () => ({
      generation: {
        generation: "bench",
        path,
        head: seq,
        compactMs: 0,
        copyMs: 0,
        bytes: 0,
      },
      logId,
      // as a follower checks its copy each page
      stillApplied: () =>
        Promise.resolve(checker.highWaterMark().cursor >= seq),
      release: () => {},
    }),
  };
  try {
    for (let run = 1; run <= RUNS; run++) {
      const produced = performance.now();
      const response = streamHeadBase(source, "", "bench", filterNow);
      const gz = new Uint8Array(await response.arrayBuffer());
      const produceMs = Math.round(performance.now() - produced);

      const stagingPath = join(dir, `staging-${run}.db`);
      const staging = ObservedBaseStaging.create(stagingPath, "");
      const stats = newHeadBaseReadStats();
      const consumed = performance.now();
      try {
        await stageHeadBase(
          new Blob([gz]).stream(),
          "",
          staging,
          new AbortController().signal,
          undefined,
          stats,
        );
      } finally {
        staging.close();
        ObservedBaseStaging.remove(stagingPath);
      }
      const consumeMs = Math.round(performance.now() - consumed);
      console.log(JSON.stringify({
        filter: FILTERED ? "real" : "none",
        run,
        produceMs,
        consumeMs,
        ...stats,
      }));
    }
  } finally {
    await checker.close();
  }
} finally {
  await Deno.remove(dir, { recursive: true });
}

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
import { ChunkStore } from "../src/domain/datastore_v3/chunk_store.ts";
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
import { readModelStateDir } from "../src/infrastructure/datastore_v3/record_path_guard.ts";
import { SqliteCommitStore } from "../src/infrastructure/datastore_v3/sqlite_commit_store.ts";
import { SqliteReadModel } from "../src/infrastructure/datastore_v3/sqlite_read_model.ts";
import { FileSystemStorage } from "../src/infrastructure/persistence/fs_datastore_storage.ts";
import { swampPath } from "../src/infrastructure/persistence/paths.ts";
import { withCapturedSpans } from "../src/infrastructure/tracing/span_test_helpers.ts";

// shaped like a gate-2 join: about 46k base writes over 116 names
const NAMES = Number(Deno.env.get("BENCH_NAMES") ?? 116);
const VERSIONS = Number(Deno.env.get("BENCH_VERSIONS") ?? 200);
const POOLS = (Deno.env.get("BENCH_POOLS") ?? "16").split(",").map(Number);
const RUNS = Number(Deno.env.get("BENCH_RUNS") ?? 3);
// "pairs" stores a metadata.yaml beside each raw, as a real version directory holds
const PAIRS = Deno.env.get("BENCH_SHAPE") === "pairs";
// only the newest KEEP versions of each name stay present; the rest are
// tombstoned, so the base holds their file rows as a real one does
const KEEP = Number(Deno.env.get("BENCH_KEEP") ?? VERSIONS);
const KEYS = [
  "base_files_ms",
  "base_target_ms",
  "base_sql_ms",
  "base_stage_ms",
  "base_stage_read_ms",
  "base_stage_write_ms",
  "base_finish_ms",
  "base_writes",
  "base_writes_owed",
  "lookahead_ahead",
  "lookahead_by_take",
  "lookahead_held",
  "drain_wait_ms",
  "pool_wait_ms",
  "write_ms",
];

const dir = await Deno.makeTempDir({ prefix: "swamp-base-load-bench-" });
try {
  const storePath = join(dir, "commits.db");
  const store = SqliteCommitStore.open(storePath);
  let seq = 0;
  for (let version = 1; version <= VERSIONS; version++) {
    const ops = [];
    for (let n = 0; n < NAMES; n++) {
      ops.push(await savePut(`name-${n}`, version, `v${version} of ${n}`));
      if (PAIRS) {
        ops.push(
          await putOp({
            intent: modelIntent({
              kind: "data.save",
              name: `name-${n}`,
              version,
            }),
            key: RecordKey.create(
              `data/${MODEL_TYPE.normalized}/${MODEL_ID}/name-${n}/${version}/metadata.yaml`,
            ),
            inline: btoa(`name: name-${n}\nversion: ${version}\n`),
          }),
        );
      }
      ops.push(versionOp(`name-${n}`, version));
    }
    await store.append(modelCommit(++seq, ops, { fence: 1 }));
  }
  const metadataKey = (n: number, version: number) =>
    RecordKey.create(
      `data/${MODEL_TYPE.normalized}/${MODEL_ID}/name-${n}/${version}/metadata.yaml`,
    );
  for (let version = 1; version <= VERSIONS - KEEP; version++) {
    const ops = [];
    for (let n = 0; n < NAMES; n++) {
      ops.push(deleteVersion(`name-${n}`, version));
      if (PAIRS) {
        ops.push(tombstoneOp({
          intent: modelIntent({
            kind: "data.delete",
            name: `name-${n}`,
            version,
          }),
          key: metadataKey(n, version),
        }));
      }
    }
    await store.append(modelCommit(++seq, ops, { fence: 1 }));
  }
  await store.compactHistory(seq);
  await store.close();

  for (const pool of POOLS) {
    for (let run = 1; run <= RUNS; run++) {
      const repoDir = join(dir, `repo-${crypto.randomUUID()}`);
      const copy = SqliteCommitStore.open(storePath);
      const readModel = SqliteReadModel.open({
        commitStore: copy,
        chunkStore: new ChunkStore(
          new FileSystemStorage(join(dir, "datastore")),
        ),
        cacheRoot: (namespace) =>
          namespace === "" ? swampPath(repoDir) : swampPath(repoDir, namespace),
        stateDir: readModelStateDir(repoDir),
        pooledWrites: pool,
      });
      try {
        await withCapturedSpans(async (spans) => {
          const started = performance.now();
          await readModel.catchUp(AbortSignal.timeout(600_000));
          const wall = Math.round(performance.now() - started);
          const span = spans.find((s) =>
            s.name === "swamp.datastore.v3.readmodel.catchup"
          );
          const row: Record<string, unknown> = {
            shape: PAIRS ? "pairs" : "single",
            pool,
            run,
            wall,
          };
          for (const key of KEYS) {
            row[key] = span?.attributes[`swamp.datastore.v3.${key}`];
          }
          console.log(JSON.stringify(row));
        });
      } finally {
        await readModel.close();
        await copy.close();
        await Deno.remove(repoDir, { recursive: true });
      }
    }
  }
} finally {
  await Deno.remove(dir, { recursive: true });
}

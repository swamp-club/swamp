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
import { ModelType } from "../models/model_type.ts";
import {
  COMMIT_LOG_ENTRY_KEY_LIMIT,
  commitLogEntryOf,
  commitSubjectOf,
} from "./commit_log_entry.ts";
import { leaseOp } from "./op.ts";
import { partitionOf } from "./partition_key.ts";
import {
  blobPut,
  MODEL_ID,
  MODEL_TYPE,
  modelCommit,
  savePut,
  versionOp,
} from "./v3_test_helpers.ts";
import { BlobRef } from "./blob_ref.ts";

const ID = "1e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b";
const RUN = "2f3e4d5c-6b7a-4989-8a7b-6c5d4e3f2a1b";

Deno.test("commitLogEntryOf: a data commit lists its cursor, time, principal, writer host, kind, effect, subject and each key once", async () => {
  const entry = commitLogEntryOf({
    cursor: 42,
    commit: modelCommit(3, [await savePut("a", 1), versionOp("a", 1)], {
      principal: "user:alice",
    }),
  });
  assertEquals(entry, {
    cursor: 42,
    at: "2026-10-11T00:00:00.000Z",
    principal: "user:alice",
    host: "host-a",
    namespace: "",
    kind: "model",
    effect: "runtime",
    subject: `${MODEL_TYPE.normalized} ${MODEL_ID}`,
    ops: 2,
    keys: [
      `data/${MODEL_TYPE.normalized}/${MODEL_ID}/a/1/raw`,
      `data/${MODEL_TYPE.normalized}/${MODEL_ID}/a/1/metadata.yaml`,
    ],
  });
});

Deno.test("commitLogEntryOf: a commit with no principal leaves it out, and a lease op adds no key", () => {
  const entry = commitLogEntryOf({
    cursor: 1,
    commit: modelCommit(1, [leaseOp({ holder: "serve", fence: 1 })], {
      fence: 1,
    }),
  });
  assertEquals("principal" in entry, false);
  assertEquals(entry.keys, []);
  assertEquals(entry.ops, 1);
});

Deno.test("commitLogEntryOf: keys past the limit are cut and the entry says so", async () => {
  const blob = BlobRef.create({ sha256: "a".repeat(64), size: 1 });
  const ops = [];
  for (let version = 1; version <= COMMIT_LOG_ENTRY_KEY_LIMIT + 5; version++) {
    ops.push(await blobPut("x", version, blob));
  }
  const entry = commitLogEntryOf({ cursor: 1, commit: modelCommit(1, ops) });
  assertEquals(entry.keys.length, COMMIT_LOG_ENTRY_KEY_LIMIT);
  assertEquals(entry.keysTruncated, true);
  assertEquals(entry.ops, COMMIT_LOG_ENTRY_KEY_LIMIT + 5);
});

Deno.test("commitSubjectOf: names each partition kind in words", () => {
  const cases = [
    [
      partitionOf({
        kind: "model",
        type: ModelType.create("swamp/grant"),
        id: ID,
      }),
      `swamp/grant ${ID}`,
    ],
    [
      partitionOf({ kind: "run", workflowId: ID, runId: RUN }),
      `workflow ${ID} run ${RUN}`,
    ],
    [
      partitionOf({
        kind: "config",
        definitionKind: "workflow",
        name: "nightly",
      }),
      "workflow nightly",
    ],
    [partitionOf({ kind: "lockfile" }), "extension lockfile"],
    [partitionOf({ kind: "definition", id: ID }), `definition ${ID}`],
  ] as const;
  for (const [partition, subject] of cases) {
    assertEquals(commitSubjectOf(partition.identity), subject);
  }
});

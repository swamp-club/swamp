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
import fc from "fast-check";
import { BlobRef } from "../../domain/datastore_v3/blob_ref.ts";
import type { CompactedBaseEntry } from "../../domain/datastore_v3/commit_store.ts";
import { ReadModelState } from "./read_model_state.ts";

const NAMESPACES = ["", "ns"];
const PARTITIONS = [
  "model--a--1e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b",
  "model--b--6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
];
const KEYS = ["data/a/1/raw", "data/a/1/metadata.yaml", "data/b/2/raw"];

interface StagedKey {
  namespace: number;
  key: number;
  // the record's partition, or none; the file's owner, or none
  recordIn?: number;
  content?: "inline" | "blob";
  access?: boolean;
  owner?: number;
  mark: number;
  present: boolean;
}

const arbStaged: fc.Arbitrary<StagedKey> = fc.record(
  {
    namespace: fc.nat(NAMESPACES.length - 1),
    key: fc.nat(KEYS.length - 1),
    recordIn: fc.nat(PARTITIONS.length - 1),
    content: fc.constantFrom("inline" as const, "blob" as const),
    access: fc.boolean(),
    owner: fc.nat(PARTITIONS.length - 1),
    mark: fc.integer({ min: 1, max: 9 }),
    present: fc.boolean(),
  },
  { requiredKeys: ["namespace", "key", "mark", "present"] },
);

function entriesOf(staged: readonly StagedKey[]): CompactedBaseEntry[] {
  const entries: CompactedBaseEntry[] = [];
  for (const item of staged) {
    const namespace = NAMESPACES[item.namespace];
    const key = KEYS[item.key];
    if (item.recordIn !== undefined && item.content !== undefined) {
      entries.push({
        kind: "record",
        namespace,
        partition: PARTITIONS[item.recordIn],
        key,
        record: {
          sha256: "a".repeat(64),
          content: item.content === "inline"
            ? { inline: btoa(`${namespace}:${key}`) }
            : { blob: BlobRef.create({ sha256: "b".repeat(64), size: 7 }) },
          ...(item.access ? { access: "private" } : {}),
        },
      } as CompactedBaseEntry);
    }
    if (item.owner !== undefined) {
      entries.push({
        kind: "file",
        namespace,
        key,
        ownership: {
          owner: PARTITIONS[item.owner],
          mark: item.mark,
          present: item.present,
        },
      });
    }
  }
  return entries;
}

Deno.test("ReadModelState.loadWindow: for any staged base, a window's read equals each key's own content and ownership reads", async () => {
  const dir = await Deno.makeTempDir({ prefix: "swamp-load-window-" });
  let run = 0;
  let joined = 0;
  try {
    await fc.assert(
      fc.property(
        fc.array(arbStaged, { maxLength: 12 }),
        fc.array(
          fc.record({
            namespace: fc.nat(NAMESPACES.length - 1),
            key: fc.nat(KEYS.length - 1),
          }),
          { maxLength: 8 },
        ),
        (staged, asked) => {
          const state = ReadModelState.open(join(dir, `${run++}.db`));
          try {
            state.beginLoad();
            state.stageBase(entriesOf(staged), { point: 3, next: undefined });
            const keys = asked.map((k) => ({
              namespace: NAMESPACES[k.namespace],
              record_key: KEYS[k.key],
            }));
            const window = state.loadWindow(keys);
            for (const { namespace, record_key } of keys) {
              const got = window.get(`${namespace}\0${record_key}`);
              const file = state.loadFile(namespace, record_key);
              const content = state.loadContent(namespace, record_key);
              assertEquals(got?.file, file);
              assertEquals(
                JSON.stringify(got?.content),
                JSON.stringify(content),
              );
              if (content !== undefined) joined++;
            }
            const asked_ = new Set(
              keys.map((k) => `${k.namespace}\0${k.record_key}`),
            );
            for (const key of window.keys()) assert(asked_.has(key));
          } finally {
            state.close();
          }
        },
      ),
      { numRuns: 200 },
    );
    assert(joined > 0, "some window keys had staged content");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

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
import fc from "fast-check";
import type { RequiredAccess } from "../../../domain/datastore_v3/commit_authorization.ts";
import type { CompactedBaseEntry } from "../../../domain/datastore_v3/commit_store.ts";
import { observedBaseEntryToJSON } from "../../../domain/datastore_v3/observed_base.ts";
import { partitionOf } from "../../../domain/datastore_v3/partition_key.ts";
import {
  metadata,
  MODEL_TYPE,
} from "../../../domain/datastore_v3/v3_test_helpers.ts";
import { DataMetadataSchema } from "../../../domain/data/data_metadata.ts";
import { Definition } from "../../../domain/definitions/definition.ts";
import {
  type BaseMarksSource,
  type BaseReadFilter,
  projectBaseEntry,
  type ProjectionCache,
} from "./base_entry_projection.ts";

const MODELS = [
  "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
  "1e2d3c4b-5a69-4878-9a6b-5c4d3e2f1a0b",
];
const type = MODEL_TYPE.normalized;

function partitionKeyOf(model: number): string {
  return partitionOf({ kind: "model", type: MODEL_TYPE, id: MODELS[model] })
    .toString();
}

// one partition can hold records of every kind, which access is judged by
function keyOf(model: number, kind: number): string {
  const id = MODELS[model];
  switch (kind) {
    case 0:
      return `data/${type}/${id}/name-a/1/raw`;
    case 1:
      return `outputs/${type}/create/${id}-2026-01-01T00-00-00-000Z.yaml`;
    case 2:
      return `definitions-evaluated/${type}/${id}.yaml`;
    default:
      return `misc/${id}.txt`;
  }
}

const arbEntry = fc.record({
  model: fc.nat(MODELS.length - 1),
  kind: fc.nat(3),
  shape: fc.constantFrom(
    "record" as const,
    "file" as const,
    "version" as const,
  ),
});

function entryOf(
  item: { model: number; kind: number; shape: "record" | "file" | "version" },
): CompactedBaseEntry {
  const partition = partitionKeyOf(item.model);
  const key = keyOf(item.model, item.kind);
  switch (item.shape) {
    case "record":
      return {
        kind: "record",
        namespace: "",
        partition,
        key,
        record: { sha256: "a".repeat(64), content: { inline: "eA==" } },
      };
    case "file":
      return {
        kind: "file",
        namespace: "",
        key,
        ownership: { owner: partition, mark: 1, present: true },
      };
    case "version":
      return {
        kind: "version",
        namespace: "",
        partition,
        version: {
          version: 1,
          metadata: DataMetadataSchema.parse(metadata("name-a", 1)),
        },
      };
  }
}

const HIDES = ['"data"', '"model"', '"admin"', MODELS[1], "never"];

function filterHiding(token: string): BaseReadFilter {
  return {
    resolver: {
      model: (ref) =>
        Promise.resolve({
          type: MODEL_TYPE,
          definition: Definition.create({
            id: ref.id,
            name: "shown",
            globalArguments: {},
          }),
        }),
      definitionTags: () => Promise.resolve(undefined),
      workflow: () => Promise.resolve(undefined),
      keyOwner: () => Promise.resolve(undefined),
      isRestrictedType: () => false,
      runRecordGuarded: () => Promise.resolve(false),
    },
    mayRead: (required: readonly RequiredAccess[]) =>
      !JSON.stringify(required).includes(token),
  };
}

const marks: BaseMarksSource = {
  compactedPartition: () =>
    Promise.resolve({ seq: 1, names: [{ name: "name-a", highWater: 1 }] }),
};

Deno.test("projectBaseEntry: a stream's cache of decisions under one filter changes nothing it sends", async () => {
  let hidden = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(arbEntry, { minLength: 1, maxLength: 30 }),
      fc.nat(HIDES.length - 1),
      async (items, hides) => {
        const filter = filterHiding(HIDES[hides]);
        const plain = new Set<string>();
        const cached = new Set<string>();
        const cache: ProjectionCache = {
          partitions: new Map(),
          decisions: new Map(),
        };
        for (const item of items) {
          const entry = entryOf(item);
          const want = await projectBaseEntry(entry, plain, marks, filter);
          const got = await projectBaseEntry(
            entry,
            cached,
            marks,
            filter,
            cache,
          );
          const json = (sent: typeof want) =>
            JSON.stringify(sent?.map((one) => observedBaseEntryToJSON(one)));
          assertEquals(json(got), json(want));
          if (want === undefined) hidden++;
        }
      },
    ),
    { numRuns: 300 },
  );
  assert(hidden > 0, "some entries were hidden from the caller");
});

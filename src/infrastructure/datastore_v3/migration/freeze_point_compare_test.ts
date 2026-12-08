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

import { assertEquals, assertThrows } from "@std/assert";
import {
  compareFreezePoint,
  RehearsalFreezePointError,
} from "./freeze_point_compare.ts";
import type { V2BucketFreezePoint } from "./v2_bucket_reader.ts";

const frozen: V2BucketFreezePoint = {
  mode: "authoritative",
  fingerprint: "seq-7",
  entries: [
    {
      relPath: "data/m/1/raw",
      objectKey: "data/m/1/raw",
      size: 3,
      sha256: "a",
      version: "v1",
    },
    { relPath: "data/m/2/raw", objectKey: "data/m/2/raw", size: 3 },
  ],
  controlPlane: {
    "schedules/a": { sha256: "s", version: "c1" },
    "schedules/b": { sha256: "t" },
  },
  indexVersions: { "index/shard-0": "i1" },
  rootControlPlane: { "_control/schedules/a": { sha256: "s", version: "r1" } },
};

const kinds = (now: V2BucketFreezePoint) =>
  compareFreezePoint(frozen, now).map((c) => `${c.kind} ${c.key} ${c.detail}`);

Deno.test("compareFreezePoint: the same point, its entries in any order, is unchanged (swamp-club#5512)", () => {
  assertEquals(kinds(structuredClone(frozen)), []);
  assertEquals(
    kinds({ ...frozen, entries: [...frozen.entries].reverse() }),
    [],
  );
});

Deno.test("compareFreezePoint: an index commit shows in the fingerprint and the whole index-object map, keys included (swamp-club#5512)", () => {
  assertEquals(kinds({ ...frozen, fingerprint: "seq-8" }), [
    "fingerprint  seq-7 -> seq-8",
  ]);
  assertEquals(kinds({ ...frozen, indexVersions: { "index/shard-0": "i2" } }), [
    "index_object index/shard-0 version i1 -> i2",
  ]);
  // a monolith index turning sharded changes the key set
  assertEquals(
    kinds({
      ...frozen,
      indexVersions: { "index/shard-0": "i1", "index/shard-1": "i9" },
    }),
    ["index_object index/shard-1 added"],
  );
  assertEquals(kinds({ ...frozen, indexVersions: undefined }), [
    "index_object  index object versions disappeared",
    "index_object index/shard-0 removed",
  ]);
});

Deno.test("compareFreezePoint: each entry's object version is compared, so an upload whose commit never ran shows (swamp-club#5512)", () => {
  const [one, two] = frozen.entries;
  assertEquals(
    kinds({ ...frozen, entries: [{ ...one, version: "v2" }, two] }),
    [
      "entry data/m/1/raw object version",
    ],
  );
  assertEquals(
    kinds({ ...frozen, entries: [{ ...one, version: undefined }, two] }),
    ["entry data/m/1/raw object vanished"],
  );
  assertEquals(
    kinds({ ...frozen, entries: [one, { ...two, version: "v1" }] }),
    [
      "entry data/m/2/raw object appeared",
    ],
  );
  assertEquals(
    kinds({ ...frozen, entries: [{ ...one, size: 4, sha256: "b" }, two] }),
    ["entry data/m/1/raw size, sha256"],
  );
  assertEquals(kinds({ ...frozen, entries: [two] }), [
    "entry data/m/1/raw removed",
  ]);
  assertEquals(
    kinds({
      ...frozen,
      entries: [...frozen.entries, {
        relPath: "data/m/3/raw",
        objectKey: "data/m/3/raw",
        size: 1,
      }],
    }),
    ["entry data/m/3/raw added"],
  );
});

Deno.test("compareFreezePoint: control-plane keys, the namespace's and the root's, are compared by content and by version where both sides read one (swamp-club#5512)", () => {
  assertEquals(
    kinds({
      ...frozen,
      controlPlane: {
        "schedules/a": { sha256: "s", version: "c2" },
        "schedules/b": { sha256: "u" },
        "schedules/c": { sha256: "w" },
      },
    }),
    [
      "control_plane schedules/a version",
      "control_plane schedules/b content",
      "control_plane schedules/c added",
    ],
  );
  // a key with no version on one side is judged by its content alone
  assertEquals(
    kinds({
      ...frozen,
      controlPlane: { ...frozen.controlPlane, "schedules/a": { sha256: "s" } },
    }),
    [],
  );
  assertEquals(kinds({ ...frozen, rootControlPlane: {} }), [
    "root_control_plane _control/schedules/a removed",
  ]);
  assertEquals(
    kinds({
      ...frozen,
      rootControlPlane: {
        "_control/schedules/a": { sha256: "s", version: "r2" },
      },
    }),
    ["root_control_plane _control/schedules/a version"],
  );
  // absent is the same as empty: a point with no root keys
  assertEquals(
    compareFreezePoint(
      { ...frozen, rootControlPlane: undefined },
      { ...frozen, rootControlPlane: {} },
    ),
    [],
  );
});

Deno.test("compareFreezePoint: only an authoritative point can be compared against (swamp-club#5512)", () => {
  assertThrows(
    () => compareFreezePoint({ ...frozen, mode: "rehearsal" }, frozen),
    RehearsalFreezePointError,
  );
});

Deno.test("compareFreezePoint: a point read for another namespace, or the root, is a change, never a match (swamp-club#5512)", () => {
  const ns = { ...frozen, namespace: "team" };
  assertEquals(compareFreezePoint(ns, { ...ns }), []);
  assertEquals(kinds({ ...frozen, namespace: "team" }), [
    "namespace  (root) -> team",
  ]);
  assertEquals(
    compareFreezePoint(ns, { ...frozen, namespace: "other" }).map((c) =>
      c.detail
    ),
    ["team -> other"],
  );
});

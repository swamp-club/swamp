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
import { compareFreezePoint } from "./freeze_point_compare.ts";
import type { FrozenEntry, V2BucketFreezePoint } from "./v2_bucket_reader.ts";

const token = fc.stringMatching(/^[a-z0-9]{1,6}$/);

const entry = fc.record({
  relPath: token.map((t) => `data/m/${t}/raw`),
  size: fc.nat({ max: 100 }),
  sha256: fc.option(token, { nil: undefined }),
  version: fc.option(token, { nil: undefined }),
}).map((e): FrozenEntry => ({
  relPath: e.relPath,
  objectKey: e.relPath,
  size: e.size,
  ...(e.sha256 === undefined ? {} : { sha256: e.sha256 }),
  ...(e.version === undefined ? {} : { version: e.version }),
}));

const plane = fc.dictionary(
  token.map((t) => `schedules/${t}`),
  fc.record({ sha256: token, version: token }),
  { maxKeys: 4 },
);

const point = fc.record({
  fingerprint: token,
  entries: fc.uniqueArray(entry, { selector: (e) => e.relPath, maxLength: 6 }),
  controlPlane: plane,
  indexVersions: fc.dictionary(token.map((t) => `index/${t}`), token, {
    minKeys: 1,
    maxKeys: 3,
  }),
  rootControlPlane: plane.map((p) =>
    Object.fromEntries(
      Object.entries(p).map(([k, v]) => [`_control/${k}`, v]),
    )
  ),
}).map((p): V2BucketFreezePoint => ({ mode: "authoritative", ...p }));

type Write =
  | { kind: "commit"; relPath: string }
  | { kind: "upload"; index: number; version: string }
  | { kind: "delete"; index: number }
  | { kind: "control"; key: string; sha256: string }
  | { kind: "root"; key: string; sha256: string };

const write: fc.Arbitrary<Write> = fc.oneof(
  token.map((t) => ({
    kind: "commit" as const,
    relPath: `data/m/new-${t}/raw`,
  })),
  fc.record({ index: fc.nat(), version: token }).map((w) => ({
    kind: "upload" as const,
    ...w,
  })),
  fc.nat().map((index) => ({ kind: "delete" as const, index })),
  fc.record({ key: token, sha256: token }).map((w) => ({
    kind: "control" as const,
    key: `schedules/${w.key}`,
    sha256: w.sha256,
  })),
  fc.record({ key: token, sha256: token }).map((w) => ({
    kind: "root" as const,
    key: `_control/schedules/${w.key}`,
    sha256: w.sha256,
  })),
);

/** the remote after one late write, and the key it must be reported under */
function apply(
  frozen: V2BucketFreezePoint,
  w: Write,
): { now: V2BucketFreezePoint; key: string } | undefined {
  const entries = [...frozen.entries];
  switch (w.kind) {
    case "commit":
      // an index commit adds the entry and moves the fingerprint
      if (entries.some((e) => e.relPath === w.relPath)) return undefined;
      return {
        now: {
          ...frozen,
          fingerprint: `${frozen.fingerprint}+`,
          entries: [...entries, {
            relPath: w.relPath,
            objectKey: w.relPath,
            size: 1,
            version: "n",
          }],
        },
        key: w.relPath,
      };
    case "upload": {
      if (entries.length === 0) return undefined;
      const i = w.index % entries.length;
      if (entries[i].version === w.version) return undefined;
      entries[i] = { ...entries[i], version: w.version };
      return { now: { ...frozen, entries }, key: entries[i].relPath };
    }
    case "delete": {
      if (entries.length === 0) return undefined;
      const i = w.index % entries.length;
      if (entries[i].version === undefined) return undefined;
      const { version: _gone, ...rest } = entries[i];
      entries[i] = rest;
      return { now: { ...frozen, entries }, key: entries[i].relPath };
    }
    case "control":
      if (frozen.controlPlane[w.key]?.sha256 === w.sha256) return undefined;
      return {
        now: {
          ...frozen,
          controlPlane: {
            ...frozen.controlPlane,
            [w.key]: { sha256: w.sha256, version: "late" },
          },
        },
        key: w.key,
      };
    case "root":
      if (frozen.rootControlPlane?.[w.key]?.sha256 === w.sha256) {
        return undefined;
      }
      return {
        now: {
          ...frozen,
          rootControlPlane: {
            ...frozen.rootControlPlane,
            [w.key]: { sha256: w.sha256, version: "late" },
          },
        },
        key: w.key,
      };
  }
}

Deno.test("compareFreezePoint: across random v2 states and one random late write, the write is reported under its key, and an unwritten state reports nothing (swamp-club#5512)", () => {
  fc.assert(
    fc.property(point, write, (frozen, w) => {
      assertEquals(compareFreezePoint(frozen, structuredClone(frozen)), []);
      const late = apply(frozen, w);
      if (late === undefined) return;
      const changes = compareFreezePoint(frozen, late.now);
      assert(
        changes.some((c) => c.key === late.key),
        `${JSON.stringify(w)} not reported: ${JSON.stringify(changes)}`,
      );
      // the comparison is symmetric in what it finds
      assertEquals(
        compareFreezePoint(late.now, frozen).map((c) => c.key).sort(),
        changes.map((c) => c.key).sort(),
      );
    }),
    { numRuns: 300 },
  );
});

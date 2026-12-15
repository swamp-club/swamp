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

import { assert } from "@std/assert";
import fc from "fast-check";
import {
  isReadableV2Version,
  planV2IndexDamageRepairs,
  type V2DataNameView,
  type V2VersionFile,
} from "./v2_index_damage.ts";

// the scanner only marks a file cached when the bucket holds no object for it
const fileArb: fc.Arbitrary<V2VersionFile> = fc.record({
  file: fc.constantFrom("metadata.yaml", "raw", "other"),
  present: fc.boolean(),
  cached: fc.boolean(),
}).map((f) => f.present ? { file: f.file, present: true } : f);

const viewArb: fc.Arbitrary<V2DataNameView> = fc.record({
  versions: fc.array(
    fc.tuple(
      fc.integer({ min: 1, max: 30 }),
      fc.array(fileArb, { minLength: 1, maxLength: 4 }),
    ),
    { maxLength: 8 },
  ).map((pairs) => new Map(pairs)),
  latest: fc.option(
    fc.oneof(
      fc.integer({ min: 0, max: 40 }),
      fc.constant("unreadable" as const),
    ),
    { nil: undefined },
  ),
  modelId: fc.uuid(),
}).map(({ versions, latest, modelId }) => ({
  modelType: "command/shell",
  modelId,
  dataName: "result",
  versions,
  ...(latest !== undefined ? { latest } : {}),
}));

Deno.test("planV2IndexDamageRepairs (property): never drops a readable version, and latest only moves to the newest readable version kept", () => {
  fc.assert(
    fc.property(fc.array(viewArb, { maxLength: 5 }), (views) => {
      const plan = planV2IndexDamageRepairs(views);
      const byId = new Map(views.map((v) => [v.modelId, v]));
      for (const repair of plan.repairs) {
        const view = byId.get(repair.modelId)!;
        const readable = [...view.versions].filter(([, f]) =>
          isReadableV2Version(f)
        )
          .map(([v]) => v);
        for (const removed of repair.removeVersions) {
          const files = view.versions.get(removed)!;
          assert(!isReadableV2Version(files));
          assert(files.every((f) => f.cached !== true));
        }
        assert(
          view.versions.get(repair.becomesLatest)!.every((f) =>
            f.present && f.cached !== true
          ),
        );
        assert(readable.includes(repair.becomesLatest));
        assert(readable.every((v) => v <= repair.becomesLatest));
        assert(!repair.removeVersions.includes(repair.becomesLatest));
      }
      for (const key of plan.unrepairable) {
        const view = byId.get(key.modelId)!;
        assert(
          [...view.versions.values()].every((f) => !isReadableV2Version(f)),
        );
      }
    }),
  );
});

Deno.test("planV2IndexDamageRepairs (property): salvage only sets aside versions the plain plan removes whose raw survives, and never moves a marker the plain plan would not", () => {
  fc.assert(
    fc.property(fc.array(viewArb, { maxLength: 5 }), (views) => {
      const plain = planV2IndexDamageRepairs(views);
      const salvaging = planV2IndexDamageRepairs(views, { salvage: true });
      const plainById = new Map(plain.repairs.map((r) => [r.modelId, r]));
      const byId = new Map(views.map((v) => [v.modelId, v]));
      for (const repair of salvaging.repairs) {
        const before = plainById.get(repair.modelId)!;
        assert(before !== undefined);
        assert(repair.becomesLatest === before.becomesLatest);
        assert(
          JSON.stringify(repair.removeVersions) ===
            JSON.stringify(before.removeVersions),
        );
        const view = byId.get(repair.modelId)!;
        for (const salvaged of repair.salvageVersions ?? []) {
          assert(repair.removeVersions.includes(salvaged.version));
          assert(
            view.versions.get(salvaged.version)!.some((f) =>
              f.file === "raw" && f.present
            ),
          );
          assert(view.latest !== salvaged.version);
        }
      }
      // a name salvage leaves alone is one whose marker names what it would set aside
      for (const repair of plain.repairs) {
        if (salvaging.repairs.some((r) => r.modelId === repair.modelId)) {
          continue;
        }
        assert(
          salvaging.unrepairable.some((k) => k.modelId === repair.modelId),
        );
      }
    }),
  );
});

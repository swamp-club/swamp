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
import {
  chooseSourceWorker,
  type SourceCandidate,
  type SourcePlacement,
} from "./source_placement.ts";

const name = fc.constantFrom("a", "b", "c", "d", "e");

const poolArb: fc.Arbitrary<SourceCandidate[]> = fc.uniqueArray(
  fc.record({
    name,
    // an instance id may be any text, another worker's name included
    instanceUuid: name,
    labels: fc.record({ site: fc.constantFrom("7", "8") }, { requiredKeys: [] })
      .map((labels) => ({ ...labels }) as Record<string, string>),
    platform: fc.constantFrom("linux", "darwin"),
    arch: fc.constantFrom("x86_64", "aarch64"),
    status: fc.constantFrom("idle", "busy", "unverified", "draining"),
    connected: fc.boolean(),
    runsEventSources: fc.boolean(),
  }),
  { selector: (worker) => worker.name },
);

const placementArb: fc.Arbitrary<SourcePlacement> = fc.oneof(
  fc.record({ target: name }),
  fc.record({
    labels: fc.record({ site: fc.constantFrom("7", "8") }),
    platform: fc.constantFrom("linux", "linux/x86_64", "darwin/aarch64"),
  }, { requiredKeys: ["labels"] }),
);

// written out apart from the code under test
function qualifies(
  { target, labels, platform }: SourcePlacement,
  worker: SourceCandidate,
): boolean {
  if (!worker.connected || !worker.runsEventSources) return false;
  if (worker.status !== "idle" && worker.status !== "busy") return false;
  if (target !== undefined) return worker.name === target;
  return worker.labels.site === labels?.site &&
    (platform === undefined || platform === worker.platform ||
      platform === `${worker.platform}/${worker.arch}`);
}

Deno.test("chooseSourceWorker: takes a worker that qualifies whenever one does, the least loaded, and the last one to fail only when alone", () => {
  fc.assert(fc.property(
    poolArb,
    placementArb,
    fc.option(name, { nil: undefined }),
    fc.dictionary(name, fc.integer({ min: 0, max: 3 })),
    (pool, placement, lastFailedOn, load) => {
      const sourcesOn = (worker: string) => load[worker] ?? 0;
      const fit = pool.filter((worker) => qualifies(placement, worker));
      const options = {
        sourcesOn,
        ...(lastFailedOn === undefined ? {} : { lastFailedOn }),
      };
      const chosen = chooseSourceWorker(placement, pool, options);
      if (fit.length === 0) return assertEquals(chosen, undefined);
      assert(chosen !== undefined && fit.includes(chosen));
      const others = fit.filter((worker) => worker.name !== lastFailedOn);
      if (chosen.name === lastFailedOn) return assertEquals(others, []);
      for (const other of others) {
        assert(sourcesOn(other.name) >= sourcesOn(chosen.name));
      }
      assertEquals(
        chooseSourceWorker(placement, [...pool].reverse(), options),
        chosen,
      );
    },
  ));
});

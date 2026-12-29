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
  chooseSourceWorker,
  isPlaced,
  type SourceCandidate,
  type SourcePlacement,
} from "./source_placement.ts";

function candidate(
  name: string,
  overrides: Partial<SourceCandidate> = {},
): SourceCandidate {
  return {
    name,
    instanceUuid: `uuid-${name}`,
    labels: { site: "7" },
    platform: "linux",
    arch: "x86_64",
    status: "idle",
    connected: true,
    runsEventSources: true,
    ...overrides,
  };
}

function choose(
  placement: SourcePlacement,
  candidates: SourceCandidate[],
  options: { on?: Record<string, number>; lastFailedOn?: string } = {},
): string | undefined {
  return chooseSourceWorker(placement, candidates, {
    sourcesOn: (worker) => options.on?.[worker] ?? 0,
    ...(options.lastFailedOn ? { lastFailedOn: options.lastFailedOn } : {}),
  })?.name;
}

const SITE = { labels: { site: "7" } };

Deno.test("isPlaced: only a target, labels or a platform place a source", () => {
  assertEquals(isPlaced({}), false);
  assertEquals(isPlaced({ target: "a" }), true);
  assertEquals(isPlaced(SITE), true);
  assertEquals(isPlaced({ platform: "linux" }), true);
});

Deno.test("chooseSourceWorker: passes over a worker that cannot run sources now", () => {
  for (
    const unfit of [
      { connected: false },
      { runsEventSources: false },
      { status: "unverified" as const },
      { status: "draining" as const },
      { labels: { site: "8" } },
    ]
  ) {
    assertEquals(choose(SITE, [candidate("a", unfit)]), undefined);
    assertEquals(
      choose(SITE, [candidate("a", unfit), candidate("b")]),
      "b",
    );
  }
  assertEquals(choose(SITE, [candidate("a", { status: "busy" })]), "a");
});

Deno.test("chooseSourceWorker: labels and platform must both match", () => {
  const placement = { ...SITE, platform: "linux/aarch64" };
  assertEquals(choose(placement, [candidate("a")]), undefined);
  assertEquals(
    choose(placement, [candidate("a"), candidate("b", { arch: "aarch64" })]),
    "b",
  );
});

Deno.test("chooseSourceWorker: a target is a worker's name, never the instance id it sends, and stands in for the rest", () => {
  const imitator = candidate("other", { instanceUuid: "plant-7" });
  assertEquals(choose({ target: "plant-7" }, [imitator]), undefined);
  assertEquals(
    choose({ target: "plant-7", labels: { site: "8" }, platform: "darwin" }, [
      imitator,
      candidate("plant-7"),
    ]),
    "plant-7",
  );
});

Deno.test("chooseSourceWorker: the fewest sources, then the name, and the worker it last failed on only when alone", () => {
  const pool = [candidate("c"), candidate("b"), candidate("a")];
  assertEquals(choose(SITE, pool), "a");
  assertEquals(choose(SITE, pool, { on: { a: 1, b: 1 } }), "c");
  assertEquals(
    choose(SITE, pool, { on: { b: 1, c: 2 }, lastFailedOn: "a" }),
    "b",
  );
  assertEquals(choose(SITE, [candidate("a")], { lastFailedOn: "a" }), "a");
});

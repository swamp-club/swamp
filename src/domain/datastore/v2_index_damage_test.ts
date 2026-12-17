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
  parseLatestMarker,
  parseV2DataPath,
  planV2IndexDamageRepairs,
  V2DataNameViewBuilder,
} from "./v2_index_damage.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const base = "data/command/shell/m1/result";

function viewsOf(
  files: Array<[string, boolean]>,
  latest?: string,
) {
  const builder = new V2DataNameViewBuilder();
  for (const [path, present] of files) builder.add(path, present);
  for (const marker of builder.markers()) {
    builder.setLatest(marker, latest === undefined ? null : encode(latest));
  }
  return builder.views();
}

const version = (n: number, present = { meta: true, raw: true }) =>
  [
    [`${base}/${n}/metadata.yaml`, present.meta],
    [`${base}/${n}/raw`, present.raw],
  ] as Array<[string, boolean]>;

Deno.test("parseV2DataPath: reads a nested type, a version file and a marker, and refuses anything else", () => {
  assertEquals(parseV2DataPath("data/@a/b/c/m1/out/3/raw"), {
    kind: "version",
    modelType: "@a/b/c",
    modelId: "m1",
    dataName: "out",
    version: 3,
    file: "raw",
  });
  assertEquals(parseV2DataPath("data/a/m1/out/latest"), {
    kind: "latest",
    modelType: "a",
    modelId: "m1",
    dataName: "out",
  });
  assertEquals(parseV2DataPath("data/a/m1/out/x/raw"), undefined);
  assertEquals(parseV2DataPath("outputs/a/m1/out/3/raw"), undefined);
  assertEquals(parseV2DataPath("data/m1/out/3/raw"), undefined);
  assertEquals(parseV2DataPath("data/a//out/3/raw"), undefined);
  assertEquals(parseV2DataPath("data/x/../../../tmp/evil/1/raw"), undefined);
  assertEquals(parseV2DataPath("data/./m1/out/3/raw"), undefined);
});

Deno.test("parseLatestMarker: a version number, else unreadable", () => {
  assertEquals(parseLatestMarker(encode("12\n")), 12);
  assertEquals(parseLatestMarker(encode("../3")), "unreadable");
  assertEquals(parseLatestMarker(null), "unreadable");
});

Deno.test("planV2IndexDamageRepairs: a marker behind the newest readable version moves forward (swamp-club#5827)", () => {
  const plan = planV2IndexDamageRepairs(
    viewsOf([...version(1), ...version(2), ...version(3), [
      `${base}/latest`,
      true,
    ]], "2"),
  );
  assertEquals(plan.repairs, [{
    modelType: "command/shell",
    modelId: "m1",
    dataName: "result",
    removeVersions: [],
    latestFrom: 2,
    becomesLatest: 3,
  }]);
  assertEquals(plan.unrepairable, []);
});

Deno.test("planV2IndexDamageRepairs: a listed version whose object is gone, or with only raw listed, is dropped and latest moves to the newest readable one (swamp-club#5827)", () => {
  const plan = planV2IndexDamageRepairs(
    viewsOf([
      ...version(1),
      ...version(2),
      ...version(3, { meta: false, raw: true }),
      [`${base}/4/raw`, true],
      [`${base}/latest`, true],
    ], "4"),
  );
  assertEquals(
    plan.repairs.map((r) => [r.removeVersions, r.latestFrom, r.becomesLatest]),
    [
      [[4, 3], 4, 2],
    ],
  );
});

Deno.test("planV2IndexDamageRepairs: a marker naming a version the listing lacks is realigned; a sound name needs nothing", () => {
  const ahead = planV2IndexDamageRepairs(
    viewsOf([...version(1), ...version(2), [`${base}/latest`, true]], "3"),
  );
  assertEquals(ahead.repairs.map((r) => [r.latestFrom, r.becomesLatest]), [[
    3,
    2,
  ]]);
  const sound = planV2IndexDamageRepairs(
    viewsOf([...version(1), ...version(2), [`${base}/latest`, true]], "2"),
  );
  assertEquals(sound, { repairs: [], unrepairable: [] });
  const unreadableMarker = planV2IndexDamageRepairs(
    viewsOf([...version(1), [`${base}/latest`, true]], "garbage"),
  );
  assertEquals(
    unreadableMarker.repairs.map((r) => [r.latestFrom, r.becomesLatest]),
    [["unreadable", 1]],
  );
});

Deno.test("planV2IndexDamageRepairs: a name with no readable version left is reported, never planned for deletion", () => {
  const plan = planV2IndexDamageRepairs(
    viewsOf([...version(1, { meta: false, raw: true }), [
      `${base}/latest`,
      true,
    ]], "1"),
  );
  assertEquals(plan.repairs, []);
  assertEquals(plan.unrepairable, [{
    modelType: "command/shell",
    modelId: "m1",
    dataName: "result",
  }]);
});

Deno.test("planV2IndexDamageRepairs: a version whose object the bucket lost but the cache holds is kept and listed, never removed or made latest, even when partly lost", () => {
  const builder = new V2DataNameViewBuilder();
  for (
    const [path, present] of [...version(1), ...version(2), [
      `${base}/latest`,
      true,
    ]] as Array<[string, boolean]>
  ) {
    builder.add(path, present);
  }
  builder.add(`${base}/3/metadata.yaml`, false, true);
  builder.add(`${base}/3/raw`, true);
  for (const marker of builder.markers()) {
    builder.setLatest(marker, encode("2"));
  }
  const plan = planV2IndexDamageRepairs(builder.views());
  // the marker stays at 2: the bucket cannot serve version 3 until restored
  assertEquals(plan.repairs, []);
  assertEquals(plan.cachedOnly, [{
    modelType: "command/shell",
    modelId: "m1",
    dataName: "result",
    version: 3,
  }]);
  const partly = new V2DataNameViewBuilder();
  partly.add(`${base}/1/metadata.yaml`, true);
  partly.add(`${base}/1/raw`, true);
  partly.add(`${base}/2/metadata.yaml`, false, true);
  partly.add(`${base}/2/raw`, false);
  partly.add(`${base}/latest`, true);
  for (const marker of partly.markers()) {
    partly.setLatest(marker, encode("2"));
  }
  // latest names the cached version, so the name waits for its restore
  const kept = planV2IndexDamageRepairs(partly.views());
  assertEquals(kept.repairs, []);
  assertEquals(kept.cachedOnly?.map((v) => v.version), [2]);
});

Deno.test("planV2IndexDamageRepairs: with salvage, a version whose metadata is gone and raw survives is salvaged before removal, with the raw's indexed sha256", () => {
  const builder = new V2DataNameViewBuilder();
  builder.add(`${base}/1/raw`, true, false, "a".repeat(64));
  for (const [path, present] of version(2)) builder.add(path, present);
  builder.add(`${base}/latest`, true);
  for (const marker of builder.markers()) {
    builder.setLatest(marker, encode("2"));
  }
  const views = builder.views();
  assertEquals(
    planV2IndexDamageRepairs(views).repairs[0].salvageVersions,
    undefined,
  );
  const plan = planV2IndexDamageRepairs(views, { salvage: true });
  assertEquals(plan.repairs.length, 1);
  assertEquals(plan.repairs[0].removeVersions, [1]);
  assertEquals(plan.repairs[0].salvageVersions, [
    { version: 1, rawSha256: "a".repeat(64) },
  ]);
  assertEquals(plan.repairs[0].becomesLatest, 2);
});

Deno.test("planV2IndexDamageRepairs: with salvage, a version whose raw is gone too is removed without salvage", () => {
  const plan = planV2IndexDamageRepairs(
    viewsOf([
      ...version(1, { meta: false, raw: false }),
      ...version(2),
      [`${base}/latest`, true],
    ], "2"),
    { salvage: true },
  );
  assertEquals(plan.repairs[0].removeVersions, [1]);
  assertEquals(plan.repairs[0].salvageVersions, undefined);
});

Deno.test("planV2IndexDamageRepairs: with salvage, a marker naming the version salvage would set aside leaves the name unrepaired, so latest never moves", () => {
  const plan = planV2IndexDamageRepairs(
    viewsOf([
      ...version(1),
      ...version(2, { meta: false, raw: true }),
      [`${base}/latest`, true],
    ], "2"),
    { salvage: true },
  );
  assertEquals(plan.repairs, []);
  assertEquals(plan.unrepairable.map((k) => k.dataName), ["result"]);
});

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
import { join } from "@std/path";
import type {
  V2IndexDamagePlan,
  V2IndexDamageRepair,
} from "../../domain/datastore/v2_index_damage.ts";
import { createLibSwampContext } from "../context.ts";
import {
  repairV2IndexDamage,
  type RepairV2IndexDamageDeps,
  type RepairV2IndexDamageEvent,
} from "./repair_v2_index_damage.ts";

const repair = (
  modelId: string,
  removeVersions: number[],
  latestFrom: number,
  becomesLatest: number,
): V2IndexDamageRepair => ({
  modelType: "command/shell",
  modelId,
  dataName: "result",
  removeVersions,
  latestFrom,
  becomesLatest,
});

async function collect(
  deps: RepairV2IndexDamageDeps,
  confirm: boolean,
): Promise<RepairV2IndexDamageEvent[]> {
  const events: RepairV2IndexDamageEvent[] = [];
  for await (
    const event of repairV2IndexDamage(createLibSwampContext(), deps, {
      confirm,
    })
  ) events.push(event);
  return events;
}

function depsOf(
  before: V2IndexDamagePlan,
  after: V2IndexDamagePlan = before,
  refusal?: string,
) {
  const written: V2IndexDamageRepair[] = [];
  const locked: string[] = [];
  const deps: RepairV2IndexDamageDeps = {
    scan: () => Promise.resolve(before),
    writeRefusal: () => Promise.resolve(refusal),
    underModelLocks: (models, fn) => {
      locked.push(...models.map((m) => m.modelId));
      return fn({
        scan: () => Promise.resolve(after),
        repair: (r) => {
          written.push(r);
          return Promise.resolve(r.becomesLatest);
        },
      });
    },
  };
  return { deps, written, locked };
}

Deno.test("repairV2IndexDamage: nothing listed out of step needs nothing", async () => {
  const { deps } = depsOf({ repairs: [], unrepairable: [] });
  assertEquals((await collect(deps, true)).map((e) => e.kind), [
    "scanning",
    "not_needed",
  ]);
});

Deno.test("repairV2IndexDamage: without confirm it previews and writes nothing", async () => {
  const plan = { repairs: [repair("m1", [3], 2, 2)], unrepairable: [] };
  const { deps, written, locked } = depsOf(plan);
  const events = await collect(deps, false);
  assertEquals(events.at(-1), {
    kind: "preview",
    repairs: plan.repairs,
    unrepairable: [],
    cachedOnly: [],
  });
  assertEquals(written, []);
  assertEquals(locked, []);
});

Deno.test("repairV2IndexDamage: a running serve or a migration refuses before any lock or write", async () => {
  const plan = { repairs: [repair("m1", [], 2, 3)], unrepairable: [] };
  const { deps, written, locked } = depsOf(plan, plan, "A serve is running");
  const last = (await collect(deps, true)).at(-1);
  assertEquals(last?.kind, "error");
  assertEquals(
    last?.kind === "error" ? last.error.code : undefined,
    "v2_index_damage_repair_refused",
  );
  assertEquals(written, []);
  assertEquals(locked, []);
});

Deno.test("repairV2IndexDamage: under the locks it re-plans and writes only what the preview showed and is still damaged (swamp-club#5827)", async () => {
  const before = {
    repairs: [repair("m1", [4, 3], 4, 2), repair("m2", [], 1, 2)],
    unrepairable: [],
  };
  const after = {
    repairs: [repair("m1", [5, 4, 3], 4, 2), repair("m3", [], 1, 2)],
    unrepairable: [],
  };
  const { deps, written, locked } = depsOf(before, after);
  const last = (await collect(deps, true)).at(-1);
  assertEquals(locked, ["m1", "m2"]);
  assertEquals(written, [repair("m1", [4, 3], 4, 2)]);
  assertEquals(last, {
    kind: "completed",
    result: {
      repairs: [repair("m1", [4, 3], 4, 2)],
      versionsRemoved: 2,
      salvaged: [],
      markersMoved: 1,
      unrepairable: [],
      cachedOnly: [],
    },
  });
});

Deno.test("repairV2IndexDamage: a name with nothing readable is only reported, even with confirm", async () => {
  const key = { modelType: "command/shell", modelId: "m9", dataName: "result" };
  const { deps, locked } = depsOf({ repairs: [], unrepairable: [key] });
  assertEquals((await collect(deps, true)).at(-1), {
    kind: "preview",
    repairs: [],
    unrepairable: [key],
    cachedOnly: [],
  });
  assertEquals(locked, []);
});

Deno.test("repairV2IndexDamage: a failed write reports how many versions were removed first", async () => {
  const plan = {
    repairs: [repair("m1", [3], 3, 2), repair("m2", [5], 5, 4)],
    unrepairable: [],
  };
  let calls = 0;
  const deps: RepairV2IndexDamageDeps = {
    scan: () => Promise.resolve(plan),
    writeRefusal: () => Promise.resolve(undefined),
    underModelLocks: (_models, fn) =>
      fn({
        scan: () => Promise.resolve(plan),
        repair: (r) => {
          if (++calls === 2) throw new Error("disk full");
          return Promise.resolve(r.becomesLatest);
        },
      }),
  };
  const last = (await collect(deps, true)).at(-1);
  assertEquals(last?.kind, "error");
  if (last?.kind === "error") {
    assertEquals(last.error.code, "v2_index_damage_repair_failed");
    assertEquals(
      last.error.message.includes("disk full. Up to 2 unreadable version(s)"),
      true,
    );
  }
});

Deno.test("repairV2IndexDamage: a name whose marker did not reach its target is listed unrepaired only, never also as repaired", async () => {
  const plan = {
    repairs: [repair("m1", [], 2, 3), repair("m2", [5, 4], 5, 3)],
    unrepairable: [],
  };
  const written = new Map([["m1", null], ["m2", 2]]);
  const deps: RepairV2IndexDamageDeps = {
    scan: () => Promise.resolve(plan),
    writeRefusal: () => Promise.resolve(undefined),
    underModelLocks: (_models, fn) =>
      fn({
        scan: () => Promise.resolve(plan),
        repair: (r) => Promise.resolve(written.get(r.modelId) ?? null),
      }),
  };
  const last = (await collect(deps, true)).at(-1);
  assertEquals(last, {
    kind: "completed",
    result: {
      repairs: [],
      versionsRemoved: 2,
      salvaged: [],
      markersMoved: 0,
      unrepairable: [
        { modelType: "command/shell", modelId: "m1", dataName: "result" },
        { modelType: "command/shell", modelId: "m2", dataName: "result" },
      ],
      cachedOnly: [],
    },
  });
});

Deno.test("repairV2IndexDamage: with only versions this cache holds left, a restore is needed, with or without confirm, and nothing is written (swamp-club#5867)", async () => {
  const kept = {
    modelType: "command/shell",
    modelId: "m1",
    dataName: "result",
    version: 3,
  };
  const nothingReadable = {
    modelType: "command/shell",
    modelId: "m2",
    dataName: "result",
  };
  for (const confirm of [true, false]) {
    const { deps, locked, written } = depsOf({
      repairs: [],
      unrepairable: [nothingReadable],
      cachedOnly: [kept],
    });
    assertEquals((await collect(deps, confirm)).at(-1), {
      kind: "restore_needed",
      unrepairable: [nothingReadable],
      cachedOnly: [kept],
    });
    assertEquals(locked, []);
    assertEquals(written, []);
  }
});

Deno.test("repairV2IndexDamage: a repair beside versions this cache holds is still previewed, carrying them (swamp-club#5867)", async () => {
  const kept = {
    modelType: "command/shell",
    modelId: "m1",
    dataName: "result",
    version: 3,
  };
  const { deps } = depsOf({
    repairs: [repair("m2", [4], 4, 3)],
    unrepairable: [],
    cachedOnly: [kept],
  });
  assertEquals((await collect(deps, false)).at(-1), {
    kind: "preview",
    repairs: [repair("m2", [4], 4, 3)],
    unrepairable: [],
    cachedOnly: [kept],
  });
});

Deno.test("repairV2IndexDamage: a repair left with nothing to do after the re-plan is not written", async () => {
  const before = { repairs: [repair("m1", [4], 4, 3)], unrepairable: [] };
  const after = { repairs: [repair("m1", [5], 3, 3)], unrepairable: [] };
  const { deps, written } = depsOf(before, after);
  const last = (await collect(deps, true)).at(-1);
  assertEquals(written, []);
  assertEquals(
    last?.kind === "completed" ? last.result.repairs : undefined,
    [],
  );
});

Deno.test("repairV2IndexDamage: a datastore that cannot be checked is skipped, not reported sound", async () => {
  const { deps } = depsOf({ repairs: [], unrepairable: [] });
  assertEquals(
    await collect({ ...deps, unsupported: "update the extension" }, true),
    [{ kind: "skipped", reason: "update the extension" }],
  );
});

Deno.test("repairV2IndexDamage: an index that cannot be read skips the stage, so the later repair stages still run", async () => {
  const deps: RepairV2IndexDamageDeps = {
    scan: () => Promise.reject(new Error("index_shard_missing")),
    writeRefusal: () => Promise.resolve(undefined),
    underModelLocks: () => Promise.reject(new Error("unreachable")),
  };
  const last = (await collect(deps, true)).at(-1);
  assertEquals(last?.kind, "skipped");
  assertEquals(
    last?.kind === "skipped" && last.reason.includes("index_shard_missing"),
    true,
  );
});

Deno.test("repairV2IndexDamage: salvage previewed is repaired under the locks only for versions still listed, and each is reported with where it went", async () => {
  const salvaging = (versions: number[]): V2IndexDamageRepair => ({
    ...repair("m1", versions, 3, 3),
    salvageVersions: versions.map((version) => ({ version })),
  });
  const { deps, written } = depsOf(
    { repairs: [salvaging([2])], unrepairable: [] },
    { repairs: [salvaging([2, 1])], unrepairable: [] },
  );
  const last = (await collect({ ...deps, salvageDir: "salvage-run" }, true))
    .at(-1);
  assertEquals(written.map((r) => r.salvageVersions), [[{ version: 2 }]]);
  assertEquals(last?.kind, "completed");
  if (last?.kind !== "completed") return;
  assertEquals(last.result.salvaged.map((s) => s.version), [2]);
  assertEquals(
    last.result.salvaged[0].destination,
    join("salvage-run", "command", "shell", "m1", "result", "2"),
  );
});

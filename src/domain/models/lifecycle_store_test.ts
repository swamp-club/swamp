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

import { assertEquals, assertRejects } from "@std/assert";
import { CatalogStore } from "../../infrastructure/persistence/catalog_store.ts";
import { InMemoryUnifiedDataRepository } from "../../infrastructure/persistence/in_memory_data_repository.ts";
import { UserError } from "../errors.ts";
import type { LifecycleDefinition, ResolvedLifecycle } from "./lifecycle.ts";
import { LIFECYCLE_INTENT_NAME, LIFECYCLE_RECORD_NAME } from "./lifecycle.ts";
import {
  type LifecycleSubjectKey,
  type LifecycleWriteKey,
  readLifecycleHistory,
  readLifecycleIntent,
  readLifecycleRecord,
  setLifecycleState,
  writeLifecycleIntent,
  writeLifecycleRecord,
} from "./lifecycle_store.ts";
import { ModelType } from "./model_type.ts";

const LIFECYCLE: LifecycleDefinition = {
  states: ["draft", "active", "done"],
  initial: "draft",
  final: ["done"],
  transitions: {
    create: { from: ["draft"], to: "active" },
    finish: { from: ["active"], to: "done" },
  },
};
const RESOLVED: ResolvedLifecycle = {
  lifecycle: LIFECYCLE,
  owner: "@test/store",
};

async function withKey(
  fn: (key: LifecycleWriteKey) => Promise<void>,
): Promise<void> {
  const catalog = new CatalogStore(":memory:");
  try {
    await fn({
      repo: new InMemoryUnifiedDataRepository(catalog),
      type: ModelType.create("@test/store"),
      modelId: crypto.randomUUID(),
      behaviorName: "change-1",
    });
  } finally {
    catalog.close();
  }
}

async function record(key: LifecycleSubjectKey) {
  const read = await readLifecycleRecord(key);
  return read.kind === "read" ? read.value : undefined;
}

Deno.test("setLifecycleState: writes a hand-set record from the initial state", async () => {
  await withKey(async (key) => {
    const result = await setLifecycleState(key, RESOLVED, "active");
    assertEquals(result, { state: "active", previousState: "draft" });
    const stored = await record(key);
    assertEquals(stored?.state, "active");
    assertEquals(stored?.previousState, "draft");
    assertEquals(stored?.method, null);
    assertEquals(stored?.lifecycleOwner, "@test/store");
    assertEquals(stored?.runId, undefined);
  });
});

Deno.test("setLifecycleState: moves a behavior out of a final state, keeping history", async () => {
  await withKey(async (key) => {
    await setLifecycleState(key, RESOLVED, "done");
    const result = await setLifecycleState(key, RESOLVED, "draft");
    assertEquals(result.previousState, "done");
    assertEquals(
      (await key.repo.listVersions(key.type, key.modelId, "_lifecycle"))
        .length,
      2,
    );
  });
});

Deno.test("setLifecycleState: settles an unsettled intent and names its run", async () => {
  await withKey(async (key) => {
    await writeLifecycleIntent(key, {
      runId: "lost-run",
      method: "create",
      from: "draft",
      to: "active",
      startedAt: "2026-12-12T00:00:00.000Z",
      settled: false,
    });
    const result = await setLifecycleState(key, RESOLVED, "active");
    assertEquals(result.settledRunId, "lost-run");
    const intent = await readLifecycleIntent(key);
    assertEquals(intent.kind === "read" && intent.value.settled, true);
  });
});

Deno.test("setLifecycleState: a settled intent is left alone", async () => {
  await withKey(async (key) => {
    await writeLifecycleRecord(key, {
      state: "active",
      previousState: "draft",
      method: "create",
      lifecycleOwner: "@test/store",
      transitionedAt: "2026-12-12T00:00:00.000Z",
      runId: "r1",
    });
    const result = await setLifecycleState(key, RESOLVED, "done");
    assertEquals(result, { state: "done", previousState: "active" });
  });
});

Deno.test("setLifecycleState: refuses a state the lifecycle does not have, writing nothing", async () => {
  await withKey(async (key) => {
    const error = await assertRejects(
      () => setLifecycleState(key, RESOLVED, "archived"),
      UserError,
    );
    assertEquals((error as UserError).code, "lifecycle_state_unknown");
    assertEquals(await record(key), undefined);
  });
});

async function storeRaw(key: LifecycleSubjectKey, name: string) {
  const { Data } = await import("../data/data.ts");
  await key.repo.save(
    key.type,
    key.modelId,
    Data.create({
      name,
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 1,
      tags: { type: "resource", specName: name },
      ownerDefinition: { ownerType: "model-method", ownerRef: key.modelId },
    }),
    new TextEncoder().encode("not json"),
  );
}

Deno.test("setLifecycleState: replaces an intent that cannot be read with a settled one", async () => {
  await withKey(async (key) => {
    await storeRaw(key, "_lifecycle_intent");
    const result = await setLifecycleState(key, RESOLVED, "active");
    assertEquals(result.clearedUnreadableIntent, true);
    const intent = await readLifecycleIntent(key);
    assertEquals(intent.kind === "read" && intent.value.settled, true);
  });
});

Deno.test("setLifecycleState: a record that cannot be read gives no previous state", async () => {
  await withKey(async (key) => {
    await storeRaw(key, "_lifecycle");
    const result = await setLifecycleState(key, RESOLVED, "done");
    assertEquals(result.previousState, null);
    assertEquals((await record(key))?.previousState, null);
  });
});

function adopting(adopt: LifecycleDefinition["adopt"]): ResolvedLifecycle {
  return { ...RESOLVED, lifecycle: { ...LIFECYCLE, adopt } };
}

Deno.test("setLifecycleState: with no record, previousState is adopt's state", async () => {
  await withKey(async (key) => {
    const result = await setLifecycleState(
      key,
      adopting(() => "active"),
      "done",
      { name: "legacy" },
    );
    assertEquals(result, { state: "done", previousState: "active" });
    assertEquals((await record(key))?.previousState, "active");
  });
});

Deno.test("setLifecycleState: a failing adopt gives previousState null and the repair still goes through", async () => {
  await withKey(async (key) => {
    const result = await setLifecycleState(
      key,
      adopting(() => {
        throw new Error("boom");
      }),
      "active",
      { name: "legacy" },
    );
    assertEquals(result, { state: "active", previousState: null });
    assertEquals((await record(key))?.state, "active");
  });
});

Deno.test("setLifecycleState: adopt is not called once a record exists", async () => {
  await withKey(async (key) => {
    let calls = 0;
    const resolved = adopting(() => {
      calls++;
      return "active";
    });
    await setLifecycleState(key, resolved, "active", { name: "legacy" });
    await setLifecycleState(key, resolved, "done", { name: "legacy" });
    assertEquals(calls, 1);
    assertEquals((await record(key))?.previousState, "active");
  });
});

Deno.test("setLifecycleState: an intent its record answers is settled without being reported as lost", async () => {
  await withKey(async (key) => {
    await writeLifecycleIntent(key, {
      runId: "recorded-run",
      method: "create",
      from: "draft",
      to: "active",
      startedAt: "2026-12-12T00:00:00.000Z",
      settled: false,
    });
    await writeLifecycleRecord(key, {
      state: "active",
      previousState: "draft",
      method: "create",
      lifecycleOwner: "@test/store",
      transitionedAt: "2026-12-12T00:00:01.000Z",
      runId: "recorded-run",
    });
    const result = await setLifecycleState(key, RESOLVED, "draft");
    assertEquals(result, { state: "draft", previousState: "active" });
    const intent = await readLifecycleIntent(key);
    assertEquals(intent.kind === "read" && intent.value.settled, true);
  });
});

const RECORD = {
  previousState: "draft",
  method: "create",
  lifecycleOwner: "@test/store",
};

Deno.test("writeLifecycleRecord and writeLifecycleIntent: tag what they write with the behavior's name, as the catalog's modelName", async () => {
  await withKey(async (key) => {
    await writeLifecycleRecord(key, {
      ...RECORD,
      state: "active",
      transitionedAt: "2026-12-17T00:00:00.000Z",
    });
    await writeLifecycleIntent(key, {
      runId: "run-1",
      method: "finish",
      from: "active",
      to: "done",
      startedAt: "2026-12-17T00:00:01.000Z",
      settled: false,
    });
    for (const name of [LIFECYCLE_RECORD_NAME, LIFECYCLE_INTENT_NAME]) {
      const data = await key.repo.findByName(key.type, key.modelId, name);
      assertEquals(data?.tags["modelName"], "change-1", name);
    }
  });
});

async function writeVersions(key: LifecycleWriteKey, states: string[]) {
  for (const [i, state] of states.entries()) {
    await writeLifecycleRecord(key, {
      ...RECORD,
      state,
      transitionedAt: `2026-12-17T00:00:0${i}.000Z`,
    });
  }
}

Deno.test("readLifecycleHistory: newest first, a page at a time, with nextBefore until none are older", async () => {
  await withKey(async (key) => {
    await writeVersions(key, ["a", "b", "c", "d", "e"]);
    const first = await readLifecycleHistory(key, { limit: 2 });
    assertEquals(
      first.entries.map((e) => [e.version, "record" in e && e.record.state]),
      [[5, "e"], [4, "d"]],
    );
    assertEquals(first.nextBefore, 4);
    const second = await readLifecycleHistory(key, { limit: 2, before: 4 });
    assertEquals(second.entries.map((e) => e.version), [3, 2]);
    assertEquals(second.nextBefore, 2);
    const last = await readLifecycleHistory(key, { limit: 2, before: 2 });
    assertEquals(last.entries.map((e) => e.version), [1]);
    assertEquals(last.nextBefore, undefined);
  });
});

Deno.test("readLifecycleHistory: a behavior with no record has an empty page", async () => {
  await withKey(async (key) => {
    assertEquals(await readLifecycleHistory(key, { limit: 50 }), {
      entries: [],
    });
  });
});

Deno.test("readLifecycleHistory: a version that cannot be read is listed as unreadable, not dropped", async () => {
  await withKey(async (key) => {
    await writeVersions(key, ["a", "b"]);
    const reading: LifecycleSubjectKey = {
      ...key,
      repo: Object.create(key.repo, {
        getContent: {
          value: (...args: Parameters<typeof key.repo.getContent>) =>
            args[3] === 1
              ? Promise.resolve(new TextEncoder().encode("{not json"))
              : key.repo.getContent(...args),
        },
      }),
    };
    const page = await readLifecycleHistory(reading, { limit: 50 });
    assertEquals(page.entries.map((e) => [e.version, "unreadable" in e]), [
      [2, false],
      [1, true],
    ]);
  });
});

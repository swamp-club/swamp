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

import { assertEquals, assertStringIncludes } from "@std/assert";
import { collect } from "../testing.ts";
import { createLibSwampContext } from "../context.ts";
import { Definition } from "../../domain/definitions/definition.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { RecordedDataOwner } from "../../domain/data/data_query_service.ts";
import {
  modelReconnect,
  type ModelReconnectDeps,
  type ModelReconnectEvent,
} from "./reconnect.ts";

const TYPE = ModelType.create("command/shell");
const REAL = "46407732-d828-4573-a35b-d95c86faa7ef";
const SHADOW = "c11ccc07-1e2b-489f-9cb6-2b45266e4f46";
const OTHER = "5ba68ae4-0a0e-4263-843f-cf2ef42c21e6";

interface Fake {
  deps: ModelReconnectDeps;
  saved: Definition[];
  deleted: string[];
}

function fake(options: {
  current?: Definition | null;
  authored?: boolean;
  owners?: RecordedDataOwner[];
  heldIds?: string[];
}): Fake {
  const saved: Definition[] = [];
  const deleted: string[] = [];
  const current = options.current ?? null;
  return {
    saved,
    deleted,
    deps: {
      lookupDefinition: () =>
        Promise.resolve(current ? { definition: current, type: TYPE } : null),
      definitionHoldsId: (id) =>
        Promise.resolve(
          (options.heldIds ?? []).includes(id) || current?.id === id,
        ),
      isAutoDefinition: () => Promise.resolve(options.authored !== true),
      findRecordedOwners: () => Promise.resolve(options.owners ?? []),
      countData: (_type, id) => Promise.resolve(id === REAL ? 4 : 1),
      typeVersion: () => Promise.resolve("2026.02.09.1"),
      saveDefinition: (_type, definition) => {
        saved.push(definition);
        return Promise.resolve();
      },
      deleteDefinition: (_type, id) => {
        deleted.push(id);
        return Promise.resolve();
      },
    },
  };
}

function owner(id: string, name = "item-1"): RecordedDataOwner {
  return { modelType: TYPE.normalized, modelId: id, modelName: name };
}

function shadow(): Definition {
  return Definition.fromData({
    ...Definition.create({
      name: "item-1",
      type: TYPE.normalized,
      globalArguments: { tracker: "t-1" },
    }).toData(),
    id: SHADOW,
  });
}

async function run(
  f: Fake,
  input: { name: string; id?: string; write: boolean },
): Promise<ModelReconnectEvent> {
  const events = await collect(
    modelReconnect(createLibSwampContext(), f.deps, input),
  );
  assertEquals(events.length, 1);
  return events[0];
}

Deno.test("modelReconnect: a preview names both bindings and writes nothing", async () => {
  const f = fake({ current: shadow(), owners: [owner(REAL), owner(SHADOW)] });
  const event = await run(f, { name: "item-1", write: false });
  assertEquals(event.kind, "completed");
  if (event.kind !== "completed") return;
  assertEquals(event.data.current, { id: SHADOW, dataCount: 1 });
  assertEquals(event.data.target, { id: REAL, dataCount: 4 });
  assertEquals(event.data.written, false);
  assertEquals(f.saved, []);
  assertEquals(f.deleted, []);
});

Deno.test("modelReconnect: a write keeps the current body under the real id and removes the shadow", async () => {
  const f = fake({ current: shadow(), owners: [owner(REAL), owner(SHADOW)] });
  const event = await run(f, { name: "item-1", write: true });
  assertEquals(event.kind, "completed");
  if (event.kind !== "completed") return;
  assertEquals(event.data.written, true);
  assertEquals(event.data.source, "current");
  assertEquals(f.deleted, [SHADOW]);
  assertEquals(f.saved.length, 1);
  assertEquals(f.saved[0].id, REAL);
  assertEquals(f.saved[0].name, "item-1");
  assertEquals(f.saved[0].globalArguments, { tracker: "t-1" });
});

Deno.test("modelReconnect: with no binding left it writes a minimal definition for the type", async () => {
  const f = fake({ owners: [owner(REAL)] });
  const event = await run(f, { name: "item-1", write: true });
  assertEquals(event.kind, "completed");
  if (event.kind !== "completed") return;
  assertEquals(event.data.current, null);
  assertEquals(event.data.source, "minimal");
  assertEquals(f.deleted, []);
  assertEquals(f.saved[0].id, REAL);
  assertEquals(f.saved[0].type, TYPE.normalized);
});

Deno.test("modelReconnect: several ids holding the name's data need --id", async () => {
  const f = fake({ current: shadow(), owners: [owner(REAL), owner(OTHER)] });
  const event = await run(f, { name: "item-1", write: true });
  assertEquals(event.kind, "error");
  if (event.kind !== "error") return;
  assertEquals(event.error.code, "validation_failed");
  assertStringIncludes(event.error.message, REAL);
  assertStringIncludes(event.error.message, OTHER);
  assertEquals(f.saved, []);

  const chosen = await run(f, { name: "item-1", id: REAL, write: true });
  assertEquals(chosen.kind, "completed");
  assertEquals(f.saved[0].id, REAL);
});

Deno.test("modelReconnect: an id holding no data for the name is refused", async () => {
  const f = fake({
    current: shadow(),
    owners: [owner(REAL), owner(OTHER, "item-9")],
  });
  for (const id of [OTHER, "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a"]) {
    const event = await run(f, { name: "item-1", id, write: true });
    assertEquals(event.kind, "error");
    if (event.kind === "error") {
      assertEquals(event.error.code, "reconnect_refused");
    }
  }
  assertEquals(f.saved, []);
});

Deno.test("modelReconnect: an id another definition holds is refused", async () => {
  const f = fake({
    current: shadow(),
    owners: [owner(REAL)],
    heldIds: [REAL],
  });
  const event = await run(f, { name: "item-1", id: REAL, write: true });
  assertEquals(event.kind, "error");
  if (event.kind === "error") {
    assertEquals(event.error.code, "reconnect_refused");
  }
  assertEquals(f.saved, []);
});

Deno.test("modelReconnect: an authored definition is never rebound", async () => {
  const f = fake({
    current: shadow(),
    authored: true,
    owners: [owner(REAL)],
  });
  const event = await run(f, { name: "item-1", write: true });
  assertEquals(event.kind, "error");
  if (event.kind === "error") {
    assertEquals(event.error.code, "reconnect_refused");
  }
  assertEquals(f.saved, []);
});

Deno.test("modelReconnect: nothing to reconnect when no other id holds the name's data", async () => {
  const f = fake({ current: shadow(), owners: [owner(SHADOW)] });
  const event = await run(f, { name: "item-1", write: true });
  assertEquals(event.kind, "error");
  if (event.kind === "error") {
    assertEquals(event.error.code, "reconnect_nothing_to_do");
  }
  const none = await run(fake({}), { name: "item-1", write: true });
  assertEquals(none.kind, "error");
  if (none.kind === "error") {
    assertEquals(none.error.code, "reconnect_nothing_to_do");
  }
});

Deno.test("modelReconnect: a name already bound to the chosen id writes nothing", async () => {
  const bound = Definition.fromData({ ...shadow().toData(), id: REAL });
  const f = fake({ current: bound, owners: [owner(REAL)] });
  const event = await run(f, { name: "item-1", id: REAL, write: true });
  assertEquals(event.kind, "completed");
  if (event.kind !== "completed") return;
  assertEquals(event.data.alreadyConnected, true);
  assertEquals(event.data.written, false);
  assertEquals(f.saved, []);
});

Deno.test("modelReconnect: a save that fails puts the replaced binding back", async () => {
  const f = fake({ current: shadow(), owners: [owner(REAL), owner(SHADOW)] });
  let attempts = 0;
  f.deps.saveDefinition = (_type, definition) => {
    attempts++;
    if (definition.id === REAL) return Promise.reject(new Error("disk full"));
    f.saved.push(definition);
    return Promise.resolve();
  };
  let failed = false;
  try {
    await run(f, { name: "item-1", write: true });
  } catch (error) {
    failed = (error as Error).message === "disk full";
  }
  assertEquals(failed, true);
  assertEquals(attempts, 2);
  assertEquals(f.saved.map((d) => d.id), [SHADOW]);
  assertEquals(f.saved[0].globalArguments, { tracker: "t-1" });
});

Deno.test("modelReconnect: an id a renamed behavior still holds is no candidate", async () => {
  const f = fake({
    current: shadow(),
    owners: [owner(REAL), owner(OTHER)],
    heldIds: [OTHER],
  });
  const event = await run(f, { name: "item-1", write: false });
  assertEquals(event.kind, "completed");
  if (event.kind === "completed") assertEquals(event.data.target.id, REAL);

  const held = fake({
    current: shadow(),
    owners: [owner(OTHER)],
    heldIds: [OTHER],
  });
  const none = await run(held, { name: "item-1", write: false });
  assertEquals(none.kind, "error");
  if (none.kind === "error") {
    assertEquals(none.error.code, "reconnect_nothing_to_do");
  }
});

Deno.test("modelReconnect: a restore that fails too keeps the save's own error", async () => {
  const f = fake({ current: shadow(), owners: [owner(REAL), owner(SHADOW)] });
  let attempts = 0;
  f.deps.saveDefinition = (_type, definition) => {
    attempts++;
    return Promise.reject(
      new Error(definition.id === REAL ? "save failed" : "restore failed"),
    );
  };
  let message = "";
  try {
    await run(f, { name: "item-1", write: true });
  } catch (error) {
    message = (error as Error).message;
  }
  assertEquals(message, "save failed");
  assertEquals(attempts, 2);
});

Deno.test("modelReconnect: a binding that changed since the preview is refused, writing nothing", async () => {
  const f = fake({ current: shadow(), owners: [owner(REAL), owner(SHADOW)] });
  const event = (await collect(
    modelReconnect(createLibSwampContext(), f.deps, {
      name: "item-1",
      id: REAL,
      write: true,
      expectedCurrentId: OTHER,
    }),
  ))[0];
  assertEquals(event.kind, "error");
  if (event.kind === "error") {
    assertEquals(event.error.code, "reconnect_refused");
    assertStringIncludes(event.error.message, SHADOW);
  }
  assertEquals(f.saved, []);
  assertEquals(f.deleted, []);

  const same = (await collect(
    modelReconnect(createLibSwampContext(), f.deps, {
      name: "item-1",
      id: REAL,
      write: true,
      expectedCurrentId: SHADOW,
    }),
  ))[0];
  assertEquals(same.kind, "completed");
});

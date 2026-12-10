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
import { consumeStream } from "../../libswamp/stream.ts";
import type { DatastoreSyncEvent } from "../../libswamp/datastores/sync.ts";
import { createDatastoreSyncRenderer } from "./datastore_sync.ts";
import { UserError } from "../../domain/errors.ts";

async function* toStream(
  events: DatastoreSyncEvent[],
): AsyncGenerator<DatastoreSyncEvent> {
  for (const event of events) {
    yield event;
  }
}

Deno.test("LogDatastoreSyncRenderer: pull mode completes without error", async () => {
  const renderer = createDatastoreSyncRenderer("log");
  const events: DatastoreSyncEvent[] = [
    { kind: "syncing", mode: "pull" },
    { kind: "completed", data: { mode: "pull", filesPulled: 42 } },
  ];
  await consumeStream(toStream(events), renderer.handlers());
});

Deno.test("LogDatastoreSyncRenderer: push mode completes without error", async () => {
  const renderer = createDatastoreSyncRenderer("log");
  const events: DatastoreSyncEvent[] = [
    { kind: "syncing", mode: "push" },
    { kind: "completed", data: { mode: "push", filesPushed: 10 } },
  ];
  await consumeStream(toStream(events), renderer.handlers());
});

Deno.test("LogDatastoreSyncRenderer: sync mode completes without error", async () => {
  const renderer = createDatastoreSyncRenderer("log");
  const events: DatastoreSyncEvent[] = [
    { kind: "syncing", mode: "sync" },
    {
      kind: "completed",
      data: { mode: "sync", filesPulled: 3, filesPushed: 5, errors: [] },
    },
  ];
  await consumeStream(toStream(events), renderer.handlers());
});

Deno.test("LogDatastoreSyncRenderer: syncing outputs initial message per mode", () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    for (const mode of ["pull", "push", "sync"] as const) {
      logs.length = 0;
      const renderer = createDatastoreSyncRenderer("log");
      const handlers = renderer.handlers();
      handlers.syncing({ kind: "syncing", mode });

      const expected: Record<string, string> = {
        pull: "Pulling all data from remote...",
        push: "Pushing all local data to remote...",
        sync: "Syncing with remote...",
      };
      assertEquals(logs[0], expected[mode]);

      handlers.completed({
        kind: "completed",
        data: { mode, filesPulled: 0, filesPushed: 0, errors: [] },
      });
    }
  } finally {
    console.log = originalLog;
  }
});

Deno.test("LogDatastoreSyncRenderer: completed clears activity timer without leaking", async () => {
  const renderer = createDatastoreSyncRenderer("log");
  const handlers = renderer.handlers();

  handlers.syncing({ kind: "syncing", mode: "pull" });
  handlers.completed({
    kind: "completed",
    data: { mode: "pull", filesPulled: 10 },
  });

  // wait past the activity interval so a leaked timer would fire
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    await new Promise((r) => setTimeout(r, 100));
    assertEquals(logs.length, 0);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("LogDatastoreSyncRenderer: error clears activity timer without leaking", async () => {
  const renderer = createDatastoreSyncRenderer("log");
  const handlers = renderer.handlers();

  handlers.syncing({ kind: "syncing", mode: "sync" });

  try {
    handlers.error({
      kind: "error",
      error: { code: "sync_failed", message: "Connection lost" },
    });
  } catch {
    // Expected UserError
  }

  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    await new Promise((r) => setTimeout(r, 100));
    assertEquals(logs.length, 0);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("LogDatastoreSyncRenderer: error event throws UserError", () => {
  const renderer = createDatastoreSyncRenderer("log");
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "sync_failed", message: "Sync failed" },
      }),
    UserError,
    "Sync failed",
  );
});

Deno.test("JsonDatastoreSyncRenderer: completed serializes correct JSON", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createDatastoreSyncRenderer("json");
    const events: DatastoreSyncEvent[] = [
      { kind: "syncing", mode: "pull" },
      { kind: "completed", data: { mode: "pull", filesPulled: 42 } },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.mode, "pull");
    assertEquals(parsed.filesPulled, 42);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonDatastoreSyncRenderer: syncing event produces no output", () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createDatastoreSyncRenderer("json");
    const handlers = renderer.handlers();
    handlers.syncing({ kind: "syncing", mode: "pull" });
    assertEquals(logs.length, 0);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonDatastoreSyncRenderer: error event throws UserError", () => {
  const renderer = createDatastoreSyncRenderer("json");
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "sync_failed", message: "Sync failed" },
      }),
    UserError,
    "Sync failed",
  );
});

Deno.test("datastore sync renderers: hydrate reports the files hydrated in log and json modes", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  const events: DatastoreSyncEvent[] = [
    { kind: "syncing", mode: "hydrate" },
    { kind: "completed", data: { mode: "hydrate", filesHydrated: 12 } },
  ];
  try {
    await consumeStream(
      toStream(events),
      createDatastoreSyncRenderer("log").handlers(),
    );
    assertEquals(logs, [
      "Hydrating the files this checkout is owed...",
      "Hydrated 12 files",
    ]);
    logs.length = 0;
    await consumeStream(
      toStream(events),
      createDatastoreSyncRenderer("json").handlers(),
    );
    assertEquals(logs.length, 1);
    assertEquals(JSON.parse(logs[0]), { mode: "hydrate", filesHydrated: 12 });
  } finally {
    console.log = originalLog;
  }
});

Deno.test("LogDatastoreSyncRenderer: names the recorded versions published and dropped", () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const renderer = createDatastoreSyncRenderer("log");
    renderer.handlers().completed({
      kind: "completed",
      data: {
        mode: "push",
        filesPushed: 4,
        recordedVersionsPublished: 2,
        recordedVersionsDropped: 1,
      },
    });
  } finally {
    console.log = originalLog;
  }
  const out = logs.join("\n");
  assertEquals(out.includes("Published 2 data version(s) left over"), true);
  assertEquals(out.includes("dropped 1 data version(s)"), true);
  assertEquals(out.includes("Pushed 4 files"), true);
});

Deno.test("JsonDatastoreSyncRenderer: carries the recorded version counts", () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    createDatastoreSyncRenderer("json").handlers().completed({
      kind: "completed",
      data: {
        mode: "sync",
        filesPulled: 0,
        filesPushed: 0,
        recordedVersionsPublished: 3,
        recordedVersionsDropped: 0,
        errors: [],
      },
    });
  } finally {
    console.log = originalLog;
  }
  const parsed = JSON.parse(logs[0]);
  assertEquals(parsed.recordedVersionsPublished, 3);
  assertEquals(parsed.recordedVersionsDropped, 0);
});

Deno.test("LogDatastoreSyncRenderer: names the interrupted runs it published", () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    createDatastoreSyncRenderer("log").handlers().completed({
      kind: "completed",
      data: { mode: "push", filesPushed: 0, interruptedRunsPublished: 1 },
    });
  } finally {
    console.log = originalLog;
  }
  assertEquals(
    logs.join("\n").includes("Published what 1 interrupted run(s) left"),
    true,
  );
});

Deno.test("datastore sync renderers: a preview after publishing what earlier runs left reports it, and that nothing else was uploaded", () => {
  const data = {
    mode: "push" as const,
    summary: { total: 2, new: 2, changed: 0, deleted: 0 },
    recordedVersionsPublished: 3,
    interruptedRunsPublished: 1,
  };
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    createDatastoreSyncRenderer("log").handlers().preview({
      kind: "preview",
      data,
    });
    createDatastoreSyncRenderer("json").handlers().preview({
      kind: "preview",
      data,
    });
  } finally {
    console.log = originalLog;
  }
  const out = logs.join("\n");
  assertEquals(out.includes("Published 3 data version(s) left over"), true);
  assertEquals(out.includes("Published what 1 interrupted run(s) left"), true);
  assertEquals(out.includes("nothing else uploaded"), true);
  assertEquals(out.includes("no data uploaded"), false);
  const parsed = JSON.parse(logs[logs.length - 1]);
  assertEquals(
    [
      parsed.pushed,
      parsed.recordedVersionsPublished,
      parsed.interruptedRunsPublished,
    ],
    [false, 3, 1],
  );
});

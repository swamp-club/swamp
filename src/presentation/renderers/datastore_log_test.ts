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

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { configure, reset } from "@logtape/logtape";
import type {
  DatastoreLogData,
  DatastoreLogEvent,
} from "../../libswamp/datastores/log.ts";
import type { EventHandlers } from "../../libswamp/stream.ts";
import { UserError } from "../../domain/errors.ts";
import { createDatastoreLogRenderer } from "./datastore_log.ts";

async function logged(
  run: (handlers: EventHandlers<DatastoreLogEvent>) => void,
): Promise<string[]> {
  const messages: string[] = [];
  await configure({
    reset: true,
    sinks: {
      kept: (record) => {
        messages.push(record.message.map((part) => String(part)).join(""));
      },
    },
    loggers: [
      { category: ["datastore"], sinks: ["kept"], lowestLevel: "info" },
      { category: ["logtape", "meta"], sinks: [], lowestLevel: "fatal" },
    ],
  });
  try {
    run(createDatastoreLogRenderer("log").handlers());
  } finally {
    await reset();
  }
  return messages;
}

const ENTRY = {
  cursor: 12,
  at: "2026-12-17T10:00:00.000Z",
  principal: "user:alice",
  host: "mac-1",
  namespace: "",
  kind: "model" as const,
  effect: "runtime" as const,
  subject: "@swamp/aws-ec2 6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
  ops: 2,
  keys: ["data/a/1/raw"],
};

const DATA: DatastoreLogData = {
  source: "/repo/.swamp",
  since: 10,
  headCursor: 20,
  compactedThrough: 4,
  entries: [ENTRY, { ...ENTRY, cursor: 13, namespace: "acme" }],
  nextCursor: 13,
};

Deno.test("datastore log renderer: log mode names the store, the head, each commit and the next page", async () => {
  const messages = await logged((h) =>
    h.completed({ kind: "completed", data: DATA })
  );
  assertEquals(messages.length, 4);
  assertStringIncludes(messages[0], "/repo/.swamp");
  assertStringIncludes(messages[0], "head cursor 20");
  assertStringIncludes(messages[1], "12 at ");
  assertStringIncludes(messages[1], "user:alice");
  assertStringIncludes(messages[2], "namespace");
  assertStringIncludes(messages[2], "acme");
  assertStringIncludes(messages[3], "swamp datastore log --since 13");
});

Deno.test("datastore log renderer: a commit with no principal names its writer host", async () => {
  const { principal: _, ...anonymous } = ENTRY;
  const messages = await logged((h) =>
    h.completed({
      kind: "completed",
      data: { ...DATA, entries: [anonymous], nextCursor: undefined },
    })
  );
  assertStringIncludes(messages[1], "a process on mac-1");
});

Deno.test("datastore log renderer: an empty page says nothing was committed after the cursor", async () => {
  const messages = await logged((h) =>
    h.completed({
      kind: "completed",
      data: { ...DATA, entries: [], nextCursor: undefined },
    })
  );
  assertStringIncludes(messages[1], "No commits after cursor 10");
});

Deno.test("datastore log renderer: the newest page says how to reach older stored commits, and says nothing when there are none", async () => {
  const newest = {
    ...DATA,
    since: undefined,
    nextCursor: undefined,
    olderCursor: 4,
  };
  const messages = await logged((h) =>
    h.completed({ kind: "completed", data: newest })
  );
  assertStringIncludes(
    messages.at(-1)!,
    "Older commits are stored: swamp datastore log --since 4",
  );
  const all = await logged((h) =>
    h.completed({
      kind: "completed",
      data: { ...newest, olderCursor: undefined },
    })
  );
  assertEquals(all.some((m) => m.includes("Older commits")), false);
});

Deno.test("datastore log renderer: a read through serve keeps --server in the hints it prints", async () => {
  const messages: string[] = [];
  await configure({
    reset: true,
    sinks: {
      kept: (record) => {
        messages.push(record.message.map((part) => String(part)).join(""));
      },
    },
    loggers: [
      { category: ["datastore"], sinks: ["kept"], lowestLevel: "info" },
      { category: ["logtape", "meta"], sinks: [], lowestLevel: "fatal" },
    ],
  });
  try {
    const handlers = createDatastoreLogRenderer("log", {
      commandTarget: " --server https://serve.example",
    }).handlers();
    handlers.completed({ kind: "completed", data: DATA });
    handlers.completed({
      kind: "completed",
      data: {
        ...DATA,
        since: undefined,
        nextCursor: undefined,
        olderCursor: 4,
      },
    });
  } finally {
    await reset();
  }
  assertEquals(
    messages.includes(
      "More commits follow: swamp datastore log --since 13 --server https://serve.example",
    ),
    true,
    messages.join("\n"),
  );
  assertEquals(
    messages.includes(
      "Older commits are stored: swamp datastore log --since 4 --server https://serve.example",
    ),
    true,
  );
});

Deno.test("datastore log renderer: JSON mode prints the data as is", () => {
  const output: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    createDatastoreLogRenderer("json").handlers().completed({
      kind: "completed",
      data: DATA,
    });
  } finally {
    console.log = origLog;
  }
  assertEquals(JSON.parse(output.join("\n")), DATA);
});

Deno.test("datastore log renderer: an error event is a user error in both modes", () => {
  for (const mode of ["log", "json"] as const) {
    assertThrows(
      () =>
        createDatastoreLogRenderer(mode).handlers().error({
          kind: "error",
          error: { code: "commits_compacted", message: "compacted" },
        }),
      UserError,
      "compacted",
    );
  }
});

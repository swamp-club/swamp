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
import { stripAnsiCode } from "@std/fmt/colors";
import type {
  NamespaceMigrateCompletedData,
  NamespaceMigrateEvent,
} from "../../libswamp/datastores/namespace_migrate.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import { createNamespaceMigrateRenderer } from "./datastore_namespace_migrate.ts";

const FAILED = {
  source: "/repo/.swamp/team/outputs",
  destination: "/repo/.swamp/outputs",
  error: "read-only",
};

function events(
  data: Partial<NamespaceMigrateCompletedData>,
  confirm = true,
): NamespaceMigrateEvent[] {
  const shared = {
    namespace: "team",
    datastorePath: "/repo/.swamp",
    reverse: false,
    totalFiles: 0,
    totalBytes: 0,
    isExtensionDatastore: false,
    ...data,
  };
  const { migratedDirectories = [], ...rest } = shared;
  return [
    { kind: "preview", data: { ...rest, confirm, directories: [] } },
    { kind: "completed", data: { ...rest, migratedDirectories } },
  ];
}

async function render(
  mode: "log" | "json",
  stream: NamespaceMigrateEvent[],
): Promise<string> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    await consumeStream(
      (async function* () {
        yield* stream;
      })(),
      createNamespaceMigrateRenderer(mode).handlers(),
    );
  } finally {
    console.log = original;
  }
  return stripAnsiCode(lines.join("\n"));
}

Deno.test("createNamespaceMigrateRenderer: log says run logs were put back, or would be", async () => {
  assertEquals(
    await render("log", events({ runLogsReturned: 2 })),
    "Run logs put back in the checkout: 2",
  );
  assertStringIncludes(
    await render("log", events({ runLogsReturned: 2 }, false)),
    "Add --confirm to put them back.",
  );
});

Deno.test("createNamespaceMigrateRenderer: log and JSON name the run logs not put back, with or without moved records", async () => {
  for (const migratedDirectories of [[], ["data"]]) {
    const stream = events({
      migratedDirectories,
      runLogsNotReturned: [FAILED],
    });
    assertStringIncludes(
      await render("log", stream),
      `Run logs still in ${FAILED.source}, not put back in ${FAILED.destination}: read-only`,
    );
    const json = JSON.parse(await render("json", stream));
    assertEquals(json.runLogsNotReturned, [FAILED]);
  }
});

Deno.test("createNamespaceMigrateRenderer: JSON gives the count of run logs put back", async () => {
  const json = JSON.parse(
    await render(
      "json",
      events({ migratedDirectories: ["data"], runLogsReturned: 2 }),
    ),
  );
  assertEquals(json.runLogsReturned, 2);
  assertEquals("runLogsNotReturned" in json, false);
});

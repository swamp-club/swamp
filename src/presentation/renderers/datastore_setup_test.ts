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
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { consumeStream } from "../../libswamp/stream.ts";
import type { DatastoreSetupEvent } from "../../libswamp/datastores/setup.ts";
import { createDatastoreSetupRenderer } from "./datastore_setup.ts";
import { UserError } from "../../domain/errors.ts";

async function* toStream(
  events: DatastoreSetupEvent[],
): AsyncGenerator<DatastoreSetupEvent> {
  for (const event of events) {
    yield event;
  }
}

const keptWarning: DatastoreSetupEvent = {
  kind: "warning",
  data: {
    code: "remote_config_tier_kept",
    message: "kept these local config files: models/m.yaml",
    keptPaths: ["models/m.yaml"],
    localConfigPath: "/repo/.swamp/config",
  },
};

const completed: DatastoreSetupEvent = {
  kind: "completed",
  data: {
    type: "@swamp/s3-datastore",
    filesCopied: 1,
    filesPulled: 2,
    bytesCopied: 10,
    directoriesMigrated: ["data"],
    errors: [],
  },
};

async function captureConsole(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => lines.push(msg);
  try {
    await fn();
  } finally {
    console.log = originalLog;
  }
  return lines;
}

Deno.test("createDatastoreSetupRenderer: log mode prints the remote_config_tier_kept message", async () => {
  const renderer = createDatastoreSetupRenderer("log");
  const lines = await captureConsole(() =>
    consumeStream(toStream([keptWarning, completed]), renderer.handlers())
  );
  assertStringIncludes(
    lines.join("\n"),
    "kept these local config files: models/m.yaml",
  );
});

Deno.test("createDatastoreSetupRenderer: json mode lists remote_config_tier_kept in warnings", async () => {
  const renderer = createDatastoreSetupRenderer("json");
  const lines = await captureConsole(() =>
    consumeStream(toStream([keptWarning, completed]), renderer.handlers())
  );
  assertEquals(lines.length, 1);
  const output = JSON.parse(lines[0]);
  assertEquals(output.warnings, [keptWarning.data]);
});

function relocated(sourceKept: boolean): DatastoreSetupEvent {
  return {
    kind: "completed",
    data: {
      type: "filesystem",
      path: "/repo/.swamp",
      filesCopied: 1,
      filesPulled: 0,
      bytesCopied: 10,
      directoriesMigrated: ["data"],
      errors: [],
      sourcePath: "/nas/store",
      destinationPath: "/repo/.swamp",
      ...(sourceKept ? { sourceKept: true } : {}),
    },
  };
}

Deno.test("createDatastoreSetupRenderer: log mode says the external source was copied and left in place", async () => {
  const renderer = createDatastoreSetupRenderer("log");
  const lines = await captureConsole(() =>
    consumeStream(toStream([relocated(true)]), renderer.handlers())
  );
  const text = lines.join("\n");
  assertStringIncludes(text, "Copied from: /nas/store (left in place)");
  assertEquals(text.includes("Moved from:"), false);
});

Deno.test("createDatastoreSetupRenderer: log mode still says moved for a cleaned-up source", async () => {
  const renderer = createDatastoreSetupRenderer("log");
  const lines = await captureConsole(() =>
    consumeStream(toStream([relocated(false)]), renderer.handlers())
  );
  assertStringIncludes(lines.join("\n"), "Moved from: /nas/store");
});

Deno.test("createDatastoreSetupRenderer: json mode reports sourceKept", async () => {
  const renderer = createDatastoreSetupRenderer("json");
  const lines = await captureConsole(() =>
    consumeStream(toStream([relocated(true)]), renderer.handlers())
  );
  assertEquals(JSON.parse(lines.join("\n")).sourceKept, true);
});

Deno.test("createDatastoreSetupRenderer: a refusal keeps its code in both modes, with or without a UserError cause", async () => {
  const code = "datastore_records_not_carried";
  for (const mode of ["json", "log"] as const) {
    for (
      const cause of [undefined, new Error("io"), new UserError("codeless")]
    ) {
      const error = await assertRejects(
        () =>
          consumeStream(
            toStream([{
              kind: "error",
              error: { code, message: "refused", ...(cause ? { cause } : {}) },
            }]),
            createDatastoreSetupRenderer(mode).handlers(),
          ),
        UserError,
        "refused",
      );
      assertEquals(error.code, code);
    }

    const cause = new UserError("refused", "own_code");
    const rethrown = await assertRejects(() =>
      consumeStream(
        toStream([{
          kind: "error",
          error: { code: "own_code", message: "refused", cause },
        }]),
        createDatastoreSetupRenderer(mode).handlers(),
      )
    );
    assertStrictEquals(rethrown, cause);
  }
});

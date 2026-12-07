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
import { consumeStream } from "../../libswamp/stream.ts";
import type {
  ModelCreateData,
  ModelCreateEvent,
} from "../../libswamp/models/create.ts";
import { createModelCreateRenderer } from "./model_create.ts";

const created: ModelCreateData = {
  id: "def-1",
  type: "@acme/proxmox",
  name: "pve",
  path: "models/@acme/proxmox/pve.yaml",
  version: "2026.12.05.1",
};

async function* toStream(
  events: ModelCreateEvent[],
): AsyncGenerator<ModelCreateEvent> {
  for (const e of events) yield e;
}

async function capture(
  mode: "log" | "json",
  data: ModelCreateData,
): Promise<string> {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await consumeStream(
      toStream([{ kind: "creating" }, { kind: "completed", data }]),
      createModelCreateRenderer(mode).handlers(),
    );
  } finally {
    console.log = originalLog;
  }
  return stripAnsiCode(lines.join("\n"));
}

Deno.test("LogModelCreateRenderer: warns naming each required global argument not set", async () => {
  const output = await capture("log", {
    ...created,
    missingGlobalArguments: ["host", "user"],
  });
  assertStringIncludes(
    output,
    "Warning: required global arguments not set: host, user",
  );
  assertStringIncludes(output, "Validation fails");
});

Deno.test("LogModelCreateRenderer: no warning when every required global argument is set", async () => {
  const output = await capture("log", created);
  assertEquals(output.includes("Warning:"), false);
});

Deno.test("LogModelCreateRenderer: escapes control characters in a missing key", async () => {
  const output = await capture("log", {
    ...created,
    missingGlobalArguments: ["ho\x1b[2Jst"],
  });
  assertStringIncludes(output, "ho\\x1b[2Jst");
});

Deno.test("JsonModelCreateRenderer: carries missingGlobalArguments", async () => {
  const output = await capture("json", {
    ...created,
    missingGlobalArguments: ["host"],
  });
  assertEquals(JSON.parse(output).missingGlobalArguments, ["host"]);
});

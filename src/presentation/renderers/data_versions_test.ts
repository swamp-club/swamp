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
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { stripAnsiCode } from "@std/fmt/colors";
import { consumeStream } from "../../libswamp/stream.ts";
import type {
  DataVersionsData,
  DataVersionsEvent,
} from "../../libswamp/data/versions.ts";
import { createDataVersionsRenderer } from "./data_versions.ts";
import { UserError } from "../../domain/errors.ts";

async function* toStream(
  events: DataVersionsEvent[],
): AsyncGenerator<DataVersionsEvent> {
  for (const event of events) {
    yield event;
  }
}

async function render(
  mode: "log" | "json",
  data: DataVersionsData,
): Promise<string> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    await consumeStream(
      toStream([{ kind: "resolving" }, { kind: "completed", data }]),
      createDataVersionsRenderer(mode).handlers(),
    );
  } finally {
    console.log = originalLog;
  }
  return logs.join("\n");
}

const twoVersions: DataVersionsData = {
  dataName: "result",
  modelId: "def-1",
  modelName: "echo-repro",
  modelType: "command/shell",
  versions: [
    {
      version: 2,
      createdAt: "2026-12-14T18:45:32.994Z",
      size: 118,
      checksum:
        "000d9619b0597e147f31a3b6fa0b2ed39e38d6072d2c0b9bc8ed71fd311030f5",
      isLatest: true,
    },
    {
      version: 1,
      createdAt: "2026-12-14T18:45:32.036Z",
      size: 2048,
      checksum:
        "98d0d06935d656c848aa346f4e4ba744901584449029a231bc45d5bff71f4dbf",
      isLatest: false,
    },
  ],
  total: 2,
};

Deno.test("LogDataVersionsRenderer: names the data, behavior and type, and lists versions newest first", async () => {
  const output = stripAnsiCode(await render("log", twoVersions));
  const lines = output.split("\n");

  assertEquals(lines[0], "Data: result");
  assertEquals(lines[1], "Behavior: echo-repro (command/shell)");
  assertEquals(
    lines[3],
    "  v2  latest   118B  2026-12-14T18:45:32.994Z  000d9619b059",
  );
  assertEquals(
    lines[4],
    "  v1          2.0KB  2026-12-14T18:45:32.036Z  98d0d06935d6",
  );
  assertEquals(lines.at(-1), "2 versions");
});

Deno.test("LogDataVersionsRenderer: only the latest version carries the latest marker", async () => {
  const output = stripAnsiCode(await render("log", twoVersions));
  const rows = output.split("\n").filter((line) => line.startsWith("  v"));

  assertEquals(rows.length, 2);
  assertStringIncludes(rows[0], "latest");
  assert(!rows[1].includes("latest"), rows[1]);
});

Deno.test("LogDataVersionsRenderer: a single version reads as 1 version", async () => {
  const output = stripAnsiCode(
    await render("log", {
      ...twoVersions,
      versions: [twoVersions.versions[0]],
      total: 1,
    }),
  );

  assertStringIncludes(output, "  v2  latest  118B");
  assertEquals(output.split("\n").at(-1), "1 version");
});

Deno.test("LogDataVersionsRenderer: a version without size or checksum shows neither", async () => {
  const output = stripAnsiCode(
    await render("log", {
      ...twoVersions,
      versions: [{
        version: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        isLatest: true,
      }],
      total: 1,
    }),
  );

  assertEquals(
    output.split("\n")[3],
    "  v1  latest  2026-01-01T00:00:00.000Z",
  );
});

Deno.test("LogDataVersionsRenderer: output is not JSON", async () => {
  const output = await render("log", twoVersions);

  let parsed = true;
  try {
    JSON.parse(output);
  } catch {
    parsed = false;
  }
  assert(!parsed, output);
});

Deno.test("JsonDataVersionsRenderer: output parses to exactly the event data", async () => {
  const output = await render("json", twoVersions);

  assertEquals(JSON.parse(output), twoVersions);
});

Deno.test("DataVersionsRenderer - error throws UserError", () => {
  const renderer = createDataVersionsRenderer("json");
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "not_found", message: "Model not found: x" },
      }),
    UserError,
    "Model not found: x",
  );
});

Deno.test("DataVersionsRenderer: an error keeps its code in log and json mode", () => {
  for (const mode of ["log", "json"] as const) {
    for (const code of ["validation_failed", "not_found"]) {
      const handlers = createDataVersionsRenderer(mode).handlers();
      const error = assertThrows(
        () =>
          handlers.error({ kind: "error", error: { code, message: "boom" } }),
        UserError,
        "boom",
      );
      assertEquals(error.code, code);
    }
  }
});

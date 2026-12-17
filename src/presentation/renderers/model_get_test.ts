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
import { stripAnsiCode } from "@std/fmt/colors";
import type { CommandSurface } from "../command_surface.ts";
import { consumeStream } from "../../libswamp/stream.ts";
import type {
  ModelGetEvent,
  StalenessState,
} from "../../libswamp/models/get.ts";
import { UserError } from "../../domain/errors.ts";
import {
  createModelGetRenderer,
  formatMethodKind,
  formatMethodLines,
  formatSchemaAttributes,
  formatSchemaType,
} from "./model_get.ts";

const testData = {
  id: "def-1",
  name: "my-model",
  type: "command/shell",
  version: 1,
  tags: {},
  globalArguments: {},
};

async function* toStream(
  events: ModelGetEvent[],
): AsyncGenerator<ModelGetEvent> {
  for (const e of events) yield e;
}

Deno.test("LogModelGetRenderer - completed event runs without error", async () => {
  const renderer = createModelGetRenderer("log");
  const events: ModelGetEvent[] = [
    { kind: "resolving" },
    { kind: "completed", data: testData },
  ];
  await consumeStream(toStream(events), renderer.handlers());
});

Deno.test("JsonModelGetRenderer - completed serializes correct JSON", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createModelGetRenderer("json");
    const events: ModelGetEvent[] = [
      { kind: "resolving" },
      { kind: "completed", data: testData },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.id, "def-1");
    assertEquals(parsed.name, "my-model");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("LogModelGetRenderer - error event throws UserError", () => {
  const renderer = createModelGetRenderer("log");
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "not_found", message: "Model not found" },
      }),
    UserError,
    "Model not found",
  );
});

Deno.test("JsonModelGetRenderer - error event throws UserError", () => {
  const renderer = createModelGetRenderer("json");
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "not_found", message: "Model not found" },
      }),
    UserError,
    "Model not found",
  );
});

Deno.test("createModelGetRenderer - factory returns correct type per mode", () => {
  const logRenderer = createModelGetRenderer("log");
  const jsonRenderer = createModelGetRenderer("json");
  assertEquals(typeof logRenderer.handlers, "function");
  assertEquals(typeof jsonRenderer.handlers, "function");
});

Deno.test("LogModelGetRenderer - auto-created model runs without error", async () => {
  const renderer = createModelGetRenderer("log");
  const events: ModelGetEvent[] = [
    { kind: "resolving" },
    {
      kind: "completed",
      data: { ...testData, autoCreated: true },
    },
  ];
  await consumeStream(toStream(events), renderer.handlers());
});

Deno.test("JsonModelGetRenderer - auto-created flag appears in JSON output", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createModelGetRenderer("json");
    const events: ModelGetEvent[] = [
      { kind: "resolving" },
      {
        kind: "completed",
        data: { ...testData, autoCreated: true },
      },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.autoCreated, true);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonModelGetRenderer - autoCreated absent when not set", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createModelGetRenderer("json");
    const events: ModelGetEvent[] = [
      { kind: "resolving" },
      { kind: "completed", data: testData },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.autoCreated, undefined);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("formatSchemaType: returns undefined for undefined input", () => {
  assertEquals(formatSchemaType(undefined), undefined);
});

Deno.test("formatSchemaType: returns string unchanged for string input", () => {
  assertEquals(formatSchemaType("string"), "string");
  assertEquals(formatSchemaType("number"), "number");
  assertEquals(formatSchemaType("object"), "object");
});

Deno.test("formatSchemaType: joins array types with pipe separator", () => {
  assertEquals(formatSchemaType(["string", "null"]), "string | null");
  assertEquals(
    formatSchemaType(["string", "number", "null"]),
    "string | number | null",
  );
});

Deno.test("formatSchemaType: handles single-element arrays", () => {
  assertEquals(formatSchemaType(["string"]), "string");
});

Deno.test("formatSchemaType: handles empty arrays", () => {
  assertEquals(formatSchemaType([]), "");
});

Deno.test("formatSchemaAttributes: renders array-typed properties correctly", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string" },
      nickname: { type: ["string", "null"] },
    },
    required: ["name"],
  };
  const lines = formatSchemaAttributes(schema, "  ");
  assertEquals(lines.length, 2);
  assertEquals(lines[0].includes("name"), true);
  assertEquals(lines[0].includes("(string)"), true);
  assertEquals(lines[0].includes("*required"), true);
  assertEquals(lines[1].includes("nickname"), true);
  assertEquals(lines[1].includes("(string | null)"), true);
});

const staleData = {
  ...testData,
  typeVersion: "2026.01.01.1",
  currentTypeVersion: "2026.06.01.1",
  staleness: "stranded" as StalenessState,
};

async function renderLog(
  data: typeof testData | typeof staleData,
  surface?: CommandSurface,
) {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => lines.push(msg);
  try {
    const renderer = createModelGetRenderer("log", surface);
    await consumeStream(
      toStream([{ kind: "completed", data }] as ModelGetEvent[]),
      renderer.handlers(),
    );
  } finally {
    console.log = originalLog;
  }
  return lines.join("\n");
}

Deno.test("LogModelGetRenderer - shows both versions when the instance is behind", async () => {
  const output = await renderLog(staleData);
  assertStringIncludes(output, "2026.01.01.1");
  assertStringIncludes(output, "2026.06.01.1");
});

Deno.test("LogModelGetRenderer - explains a stranded instance", async () => {
  const output = await renderLog(staleData);
  assertStringIncludes(output, "no upgrade entry covers the gap");
});

Deno.test("LogModelGetRenderer - says an upgradable instance will migrate", async () => {
  const output = await renderLog({ ...staleData, staleness: "upgradable" });
  assertStringIncludes(output, "next method run will migrate it");
});

Deno.test("LogModelGetRenderer - names a malformed type version and says runs will fail", async () => {
  const output = await renderLog({
    ...staleData,
    typeVersion: "1.0",
    staleness: "invalid",
  });
  // the bad value itself must appear: model get is the command used to diagnose
  // the definition a run just failed on
  assertStringIncludes(output, "1.0");
  assertStringIncludes(output, "malformed");
  assertStringIncludes(output, "YYYY.MM.DD.MICRO");
  assertStringIncludes(output, "fail");
});

Deno.test("LogModelGetRenderer - stays quiet when the instance is current", async () => {
  const output = await renderLog({
    ...staleData,
    typeVersion: "2026.06.01.1",
    staleness: "current",
  });
  assertEquals(output.includes("Current Type Version:"), false);
  assertEquals(output.includes("behind its model type"), false);
});

Deno.test("JsonModelGetRenderer - carries typeVersion, currentTypeVersion and staleness", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    const renderer = createModelGetRenderer("json");
    await consumeStream(
      toStream([{ kind: "completed", data: staleData }] as ModelGetEvent[]),
      renderer.handlers(),
    );
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.typeVersion, "2026.01.01.1");
    assertEquals(parsed.currentTypeVersion, "2026.06.01.1");
    assertEquals(parsed.staleness, "stranded");
  } finally {
    console.log = originalLog;
  }
});

async function warningLines(
  staleness: StalenessState,
  surface?: CommandSurface,
): Promise<string[]> {
  const output = stripAnsiCode(
    await renderLog({ ...staleData, staleness }, surface),
  );
  return output.split("\n").filter((line) =>
    line.startsWith("  This") || line.startsWith("  so ")
  );
}

Deno.test("LogModelGetRenderer - legacy stale-type warnings keep their exact text", async () => {
  assertEquals(await warningLines("upgradable"), [
    "  This instance is behind its model type. The next method run will migrate it.",
  ]);
  assertEquals(await warningLines("stranded"), [
    "  This instance is behind its model type and no upgrade entry covers the gap,",
    "  so nothing will migrate it. The extension must ship a version upgrade.",
  ]);
  assertEquals(
    await renderLog(staleData, "model"),
    await renderLog(staleData),
  );
});

Deno.test("LogModelGetRenderer - the behavior surface names the behavior type", async () => {
  assertEquals(await warningLines("upgradable", "behavior"), [
    "  This instance is behind its behavior type. The next method run will migrate it.",
  ]);
  assertEquals(await warningLines("stranded", "behavior"), [
    "  This instance is behind its behavior type and no upgrade entry covers the gap,",
    "  so nothing will migrate it. The extension must ship a version upgrade.",
  ]);
  const withoutWarning = (text: string) =>
    text.split("\n").filter((line) => !line.includes("behind its"));
  assertEquals(
    withoutWarning(await renderLog(staleData, "behavior")),
    withoutWarning(await renderLog(staleData)),
  );
});

Deno.test("formatMethodLines: shows a declared kind, marks an inferred one, and shows nothing for none", () => {
  const args = { type: "object", properties: {} };
  const lines = formatMethodLines([
    {
      name: "probe",
      description: "Probe it",
      arguments: args,
      kind: "read",
      kindSource: "declared",
    },
    {
      name: "delete",
      description: "Delete it",
      arguments: args,
      kind: "delete",
      kindSource: "inferred",
    },
    {
      name: "sync",
      description: "Sync it",
      arguments: args,
      kindSource: "none",
    },
  ]).map(stripAnsiCode);

  assertEquals(lines, [
    "  probe (read) - Probe it",
    "  delete (delete, inferred) - Delete it",
    "  sync - Sync it",
  ]);
});

Deno.test("formatMethodKind: is empty when the method has no kind", () => {
  assertEquals(
    formatMethodKind({
      name: "sync",
      description: "Sync it",
      arguments: {},
      kindSource: "none",
    }),
    "",
  );
});

Deno.test("formatSchemaAttributes: tags a data-marked property and only that one", () => {
  const lines = formatSchemaAttributes({
    type: "object",
    properties: {
      payload: { type: "string", data: true },
      name: { type: "string" },
    },
  }, "  ");
  assertEquals(lines[0].includes("data"), true);
  assertEquals(lines[1].includes("data"), false);
});

async function renderedModelGet(
  mode: "log" | "json",
  data: typeof testData & Record<string, unknown>,
): Promise<string> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    await consumeStream(
      toStream([{ kind: "completed", data } as ModelGetEvent]),
      createModelGetRenderer(mode).handlers(),
    );
  } finally {
    console.log = originalLog;
  }
  return stripAnsiCode(logs.join("\n"));
}

const lifecycleData = {
  ...testData,
  lifecycle: {
    state: "in_review",
    since: "2026-12-12T01:00:00.000Z",
    isFinal: false,
    allowedMethods: [
      { method: "approve", to: ["approved"] },
      { method: "touch", to: [] },
    ],
    pendingTransition: {
      method: "approve",
      from: "in_review",
      to: "approved",
      startedAt: "2026-12-12T02:00:00.000Z",
      note: "A run may be in progress, or the transition was lost.",
    },
  },
};

Deno.test("LogModelGetRenderer: shows the lifecycle state, allowed methods and a pending transition", async () => {
  const out = await renderedModelGet("log", lifecycleData);
  for (
    const text of [
      "Lifecycle:",
      "State: in_review",
      "Since: 2026-12-12T01:00:00.000Z",
      "approve → approved",
      "touch (keeps the state)",
      "Pending transition: approve in_review → approved",
      "A run may be in progress",
    ]
  ) {
    assertStringIncludes(out, text);
  }
});

Deno.test("LogModelGetRenderer: escapes control characters in lifecycle names", async () => {
  const out = await renderedModelGet("log", {
    ...lifecycleData,
    lifecycle: { ...lifecycleData.lifecycle, state: "bad\u001b[2Jstate" },
  });
  assertEquals(out.includes("\u001b[2J"), false);
});

Deno.test("JsonModelGetRenderer: carries the lifecycle block as given", async () => {
  const parsed = JSON.parse(await renderedModelGet("json", lifecycleData));
  assertEquals(parsed.lifecycle, lifecycleData.lifecycle);
});

Deno.test("ModelGetRenderer: a behavior without a lifecycle renders exactly as before in both modes", async () => {
  assertEquals(
    await renderedModelGet("json", testData),
    JSON.stringify(testData, null, 2),
  );
  const log = await renderedModelGet("log", testData);
  assertEquals(log.includes("Lifecycle"), false);
  assertEquals(log.split("\n")[0].includes("my-model"), true);
});

Deno.test("LogModelGetRenderer: an unreadable lifecycle record shows an unknown state and the repair", async () => {
  const out = await renderedModelGet("log", {
    ...testData,
    lifecycle: {
      state: null,
      since: null,
      isFinal: false,
      allowedMethods: [],
      error: "The lifecycle record cannot be read. Set it with: swamp x",
    },
  });
  assertStringIncludes(out, "State: unknown");
  assertStringIncludes(out, "cannot be read");
});

Deno.test("LogModelGetRenderer: a state adopt gave is marked adopted; a recorded one is not", async () => {
  const adopted = await renderedModelGet("log", {
    ...lifecycleData,
    lifecycle: {
      ...lifecycleData.lifecycle,
      since: null,
      adopted: true,
    },
  });
  assertStringIncludes(adopted, "State: in_review (adopted)");
  const recorded = await renderedModelGet("log", lifecycleData);
  assertEquals(recorded.includes("(adopted)"), false);
});

Deno.test("LogModelGetRenderer: names the lifecycle's owner and select", async () => {
  const out = await renderedModelGet("log", {
    ...lifecycleData,
    lifecycle: {
      ...lifecycleData.lifecycle,
      owner: "extensions/models/prod.ts",
      select: { name: "prod-*", tags: { env: "prod" } },
    },
  });
  assertStringIncludes(out, "Owner: extensions/models/prod.ts");
  assertStringIncludes(out, "Select: name prod-*, tag env=prod");
});

Deno.test("LogModelGetRenderer: an attached lifecycle's owner is marked, an own one is not, and an empty select reads any definition", async () => {
  const attached = await renderedModelGet("log", {
    ...lifecycleData,
    lifecycle: {
      ...lifecycleData.lifecycle,
      owner: "extensions/behaviors/gate.ts",
      select: {},
    },
  });
  assertStringIncludes(
    attached,
    "Owner: extensions/behaviors/gate.ts (attached)",
  );
  assertStringIncludes(attached, "Select: any definition");

  const own = await renderedModelGet("log", {
    ...lifecycleData,
    lifecycle: { ...lifecycleData.lifecycle, owner: testData.type },
  });
  assertStringIncludes(own, `Owner: ${testData.type}`);
  assertEquals(own.includes("(attached)"), false);
});

Deno.test("LogModelGetRenderer: shows the next timer and each timer's state, and JSON carries them", async () => {
  const timers = [
    {
      in: "in_review",
      after: "72h",
      run: "reject",
      armed: true,
      dueAt: "2026-12-17T00:00:00.000Z",
    },
    { in: "draft", after: "1h", run: "submit", armed: false },
  ];
  const data = {
    ...lifecycleData,
    lifecycle: { ...lifecycleData.lifecycle, timers },
  };
  const out = await renderedModelGet("log", data);
  for (
    const text of [
      "Timers: (only swamp serve fires them)",
      "Next: reject at 2026-12-17T00:00:00.000Z",
      "reject after 72h in in_review due 2026-12-17T00:00:00.000Z",
      "submit after 1h in draft not armed",
    ]
  ) {
    assertStringIncludes(out, text);
  }
  assertEquals(
    JSON.parse(await renderedModelGet("json", data)).lifecycle.timers,
    timers,
  );
  assertEquals(
    (await renderedModelGet("log", lifecycleData)).includes("Timers:"),
    false,
  );
});

Deno.test("LogModelGetRenderer: shows each limit's use and then, and JSON carries them", async () => {
  const limits = [{
    method: "retry",
    times: 3,
    used: 2,
    then: "needs_attention",
    resetOn: ["deployed"],
  }];
  const data = {
    ...lifecycleData,
    lifecycle: { ...lifecycleData.lifecycle, limits },
  };
  const out = await renderedModelGet("log", data);
  assertStringIncludes(out, "Limits:");
  assertStringIncludes(
    out,
    "retry 2 of 3, then \u2192 needs_attention, reset on deployed",
  );
  assertEquals(
    JSON.parse(await renderedModelGet("json", data)).lifecycle.limits,
    limits,
  );
  assertEquals(
    (await renderedModelGet("log", lifecycleData)).includes("Limits:"),
    false,
  );
});

const graphData = {
  ...lifecycleData,
  lifecycle: {
    ...lifecycleData.lifecycle,
    graph: {
      owner: "@test/change",
      states: ["draft", "in_review", "approved"],
      initial: "draft",
      final: ["approved"],
      transitions: [
        { method: "submit", from: ["draft"], to: "in_review" },
        { method: "approve", from: ["in_review"], to: "approved" },
      ],
      methodsWithoutTransition: [],
      transitionsWithoutMethod: [],
    },
  },
};

Deno.test("LogModelGetRenderer: prints the lifecycle graph only when the block carries one", async () => {
  const withGraph = await renderedModelGet("log", graphData);
  assertStringIncludes(withGraph, "Lifecycle graph:");
  assertStringIncludes(withGraph, "submit");
  assertStringIncludes(withGraph, "approved");
  const without = await renderedModelGet("log", lifecycleData);
  assertEquals(without.includes("Lifecycle graph:"), false);
});

Deno.test("JsonModelGetRenderer: carries the lifecycle graph as given", async () => {
  const parsed = JSON.parse(await renderedModelGet("json", graphData));
  assertEquals(parsed.lifecycle.graph, graphData.lifecycle.graph);
});

Deno.test("LogModelGetRenderer: a method with a condition is marked, and JSON carries requires", async () => {
  const data = {
    ...lifecycleData,
    lifecycle: {
      ...lifecycleData.lifecycle,
      allowedMethods: [{
        method: "approve",
        to: ["approved"],
        requires: true as const,
      }],
    },
  };
  assertStringIncludes(
    await renderedModelGet("log", data),
    "approve \u2192 approved (if its condition holds)",
  );
  assertEquals(
    JSON.parse(await renderedModelGet("json", data)).lifecycle.allowedMethods,
    [{ method: "approve", to: ["approved"], requires: true }],
  );
});

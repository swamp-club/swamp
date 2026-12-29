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
import { consumeStream } from "../../libswamp/stream.ts";
import type { TypeDescribeEvent } from "../../libswamp/types/describe.ts";
import { UserError } from "../../domain/errors.ts";
import { createTypeDescribeRenderer } from "./type_describe.ts";

const testData = {
  type: { raw: "command/shell", normalized: "command/shell" },
  version: "1.0.0",
  methods: [
    {
      name: "run",
      description: "Run",
      arguments: { type: "object", properties: {}, required: [] },
      kindSource: "none" as const,
    },
  ],
};

async function* toStream(
  events: TypeDescribeEvent[],
): AsyncGenerator<TypeDescribeEvent> {
  for (const e of events) yield e;
}

Deno.test("LogTypeDescribeRenderer - completed event runs without error", async () => {
  const renderer = createTypeDescribeRenderer("log");
  const events: TypeDescribeEvent[] = [
    { kind: "resolving" },
    { kind: "completed", data: testData },
  ];
  await consumeStream(toStream(events), renderer.handlers());
});

Deno.test("JsonTypeDescribeRenderer - completed serializes correct JSON", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createTypeDescribeRenderer("json");
    const events: TypeDescribeEvent[] = [
      { kind: "resolving" },
      { kind: "completed", data: testData },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.version, "1.0.0");
    assertEquals(parsed.type.normalized, "command/shell");
    assertEquals(parsed.methods.length, 1);
    assertEquals(parsed.methods[0].name, "run");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("LogTypeDescribeRenderer - error event throws UserError", () => {
  const renderer = createTypeDescribeRenderer("log");
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "not_found", message: "Type not found" },
      }),
    UserError,
    "Type not found",
  );
});

Deno.test("JsonTypeDescribeRenderer - error event throws UserError", () => {
  const renderer = createTypeDescribeRenderer("json");
  const handlers = renderer.handlers();
  assertThrows(
    () =>
      handlers.error({
        kind: "error",
        error: { code: "not_found", message: "Type not found" },
      }),
    UserError,
    "Type not found",
  );
});

Deno.test("LogTypeDescribeRenderer: includes feature hint footer for @swamp/* types", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createTypeDescribeRenderer("log");
    const swampData = {
      ...testData,
      type: { raw: "@swamp/aws", normalized: "@swamp/aws" },
    };
    const events: TypeDescribeEvent[] = [
      { kind: "resolving" },
      { kind: "completed", data: swampData },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    const output = logs.join("\n");
    assertStringIncludes(
      output,
      "swamp issue feature --extension @swamp/aws",
    );
  } finally {
    console.log = originalLog;
  }
});

Deno.test("LogTypeDescribeRenderer: omits feature hint footer for non-swamp types", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createTypeDescribeRenderer("log");
    const events: TypeDescribeEvent[] = [
      { kind: "resolving" },
      { kind: "completed", data: testData },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    const output = logs.join("\n");
    assertEquals(output.includes("swamp issue feature"), false);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("createTypeDescribeRenderer - factory returns correct type per mode", () => {
  const logRenderer = createTypeDescribeRenderer("log");
  const jsonRenderer = createTypeDescribeRenderer("json");
  assertEquals(typeof logRenderer.handlers, "function");
  assertEquals(typeof jsonRenderer.handlers, "function");
});

const testDataWithSpecs = {
  type: { raw: "command/shell", normalized: "command/shell" },
  version: "1.0.0",
  dataOutputSpecs: [
    {
      specName: "result",
      kind: "resource" as const,
      description: "Command result",
      schema: { type: "object", properties: { code: { type: "number" } } },
      lifetime: "infinite",
    },
  ],
  methods: [
    {
      name: "run",
      description: "Run a shell command",
      arguments: {
        type: "object",
        properties: { cmd: { type: "string" }, timeout: { type: "number" } },
        required: ["cmd"],
      },
      kindSource: "none" as const,
    },
  ],
};

Deno.test("JsonTypeDescribeRenderer compact mode: outputs spec names only and simplified arguments", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createTypeDescribeRenderer("json", true);
    const events: TypeDescribeEvent[] = [
      { kind: "resolving" },
      { kind: "completed", data: testDataWithSpecs },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    assertEquals(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.dataOutputSpecs, ["result"]);
    assertEquals(parsed.methods[0].name, "run");
    assertEquals(parsed.methods[0].arguments.properties.cmd.type, "string");
    assertEquals(typeof parsed.dataOutputSpecs[0], "string");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonTypeDescribeRenderer full mode: outputs complete spec objects at type level", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createTypeDescribeRenderer("json", false);
    const events: TypeDescribeEvent[] = [
      { kind: "resolving" },
      { kind: "completed", data: testDataWithSpecs },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.dataOutputSpecs[0].specName, "result");
    assertEquals(parsed.dataOutputSpecs[0].kind, "resource");
    assertEquals(typeof parsed.dataOutputSpecs[0].schema, "object");
    assertEquals("inputs" in parsed.methods[0], false);
  } finally {
    console.log = originalLog;
  }
});

Deno.test("JsonTypeDescribeRenderer compact mode: carries each method's kind and kindSource", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);

  try {
    const renderer = createTypeDescribeRenderer("json", true);
    const args = { type: "object", properties: {} };
    const events: TypeDescribeEvent[] = [
      { kind: "resolving" },
      {
        kind: "completed",
        data: {
          ...testData,
          methods: [
            {
              name: "get",
              description: "Get it",
              arguments: args,
              kind: "read",
              kindSource: "inferred",
            },
            {
              name: "sync",
              description: "Sync it",
              arguments: args,
              kindSource: "none",
            },
          ],
        },
      },
    ];
    await consumeStream(toStream(events), renderer.handlers());
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.methods[0].kind, "read");
    assertEquals(parsed.methods[0].kindSource, "inferred");
    assertEquals("kind" in parsed.methods[1], false);
    assertEquals(parsed.methods[1].kindSource, "none");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("type describe: a data-marked argument is tagged in log mode and kept in compact JSON", async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  const data = {
    ...testData,
    methods: [{
      ...testData.methods[0],
      arguments: {
        type: "object",
        properties: {
          payload: { type: "string", data: true },
          name: { type: "string" },
        },
        required: ["payload"],
      },
    }],
  };
  try {
    await consumeStream(
      toStream([{ kind: "completed", data }]),
      createTypeDescribeRenderer("log").handlers(),
    );
    const lines = logs.join("\n").split("\n");
    const payload = lines.find((line) => line.includes("payload"))!;
    const name = lines.find((line) => line.trimStart().startsWith("name"))!;
    assertStringIncludes(payload, "data");
    assertEquals(name.includes("data"), false);
    logs.length = 0;
    await consumeStream(
      toStream([{ kind: "completed", data }]),
      createTypeDescribeRenderer("json", true).handlers(),
    );
    const parsed = JSON.parse(logs[0]);
    assertEquals(parsed.methods[0].arguments.properties.payload, {
      type: "string",
      data: true,
    });
    assertEquals(parsed.methods[0].arguments.properties.name, {
      type: "string",
    });
  } finally {
    console.log = originalLog;
  }
});

async function renderedTypeDescribe(
  mode: "log" | "json",
  data: typeof testData & Record<string, unknown>,
): Promise<string> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: string) => logs.push(msg);
  try {
    await consumeStream(
      toStream([{ kind: "completed", data } as TypeDescribeEvent]),
      createTypeDescribeRenderer(mode).handlers(),
    );
  } finally {
    console.log = originalLog;
  }
  return stripAnsiCode(logs.join("\n"));
}

const lifecycleTypeData = {
  ...testData,
  lifecycle: {
    owner: "@acme/change",
    states: ["draft", "done"],
    initial: "draft",
    final: ["done"],
    transitions: [
      { method: "run", from: ["draft"], to: "done" },
      { method: "touch", from: "*" as const },
    ],
    methodsWithoutTransition: ["deploy"],
    transitionsWithoutMethod: ["touch"],
  },
};

Deno.test("LogTypeDescribeRenderer: shows the lifecycle graph and flags both mismatches", async () => {
  const out = await renderedTypeDescribe("log", lifecycleTypeData);
  for (
    const text of [
      "Lifecycle:",
      "Owner: @acme/change",
      "States: draft, done",
      "Initial: draft",
      "Final: done",
      "run draft → done",
      "touch * → (keeps the state)",
      "deploy changes data but has no transition",
      "touch has a transition but the type has no such method",
    ]
  ) {
    assertStringIncludes(out, text);
  }
});

Deno.test("TypeDescribeRenderer: the lifecycle block is in JSON, and a type without one renders as before", async () => {
  const parsed = JSON.parse(
    await renderedTypeDescribe("json", lifecycleTypeData),
  );
  assertEquals(parsed.lifecycle, lifecycleTypeData.lifecycle);
  assertEquals(
    await renderedTypeDescribe("json", testData),
    JSON.stringify(testData, null, 2),
  );
  assertEquals(
    (await renderedTypeDescribe("log", testData)).includes("Lifecycle"),
    false,
  );
});

Deno.test("LogTypeDescribeRenderer: each attached lifecycle shows with its owner and select", async () => {
  const graph = lifecycleTypeData.lifecycle;
  const out = await renderedTypeDescribe("log", {
    ...lifecycleTypeData,
    lifecycle: undefined,
    attachedLifecycles: [
      {
        ...graph,
        owner: "extensions/models/prod.ts",
        select: { name: "prod-*", tags: { env: "prod" } },
      },
      {
        error: 'Extension "x" failed to load.',
        owners: ["x"],
        select: { tags: { env: "dev" } },
      },
    ],
  });
  assertStringIncludes(out, "Owner: extensions/models/prod.ts");
  assertStringIncludes(out, "Select: name prod-*, tag env=prod");
  assertStringIncludes(out, "cannot be used");
  assertStringIncludes(out, "Select: tag env=dev");
});

Deno.test("LogTypeDescribeRenderer: several attached lifecycles share one header, and an empty select reads any definition", async () => {
  const graph = lifecycleTypeData.lifecycle;
  const out = await renderedTypeDescribe("log", {
    ...testData,
    attachedLifecycles: [
      {
        ...graph,
        owner: "extensions/behaviors/a.ts",
        select: { name: "prod-*" },
      },
      { ...graph, owner: "extensions/behaviors/b.ts", select: {} },
    ],
  });
  assertEquals(out.match(/Attached lifecycles:/g)?.length, 1);
  assertEquals(out.includes("Lifecycle:"), false);
  assertStringIncludes(out, "Owner: extensions/behaviors/a.ts");
  assertStringIncludes(out, "Owner: extensions/behaviors/b.ts");
  assertStringIncludes(out, "Select: name prod-*");
  assertStringIncludes(out, "Select: any definition");
});

const timedTypeData = {
  ...lifecycleTypeData,
  lifecycle: {
    ...lifecycleTypeData.lifecycle,
    timers: [{ in: "draft", after: "72h", run: "run", maxLate: "1h" }],
    triggers: [
      { on: { schedule: "0 9 * * 1" }, in: ["draft"], run: "run" },
      {
        on: { transition: { type: "@acme/release", to: "shipped" } },
        in: ["draft"],
        run: "run",
      },
    ],
  },
};

Deno.test("LogTypeDescribeRenderer: lists a lifecycle's timers and triggers, each trigger with the states it fires from", async () => {
  const out = stripAnsiCode(await renderedTypeDescribe("log", timedTypeData));
  for (
    const text of [
      "Timers:",
      "run after 72h in draft (at most 1h late)",
      "Triggers:",
      "run on schedule 0 9 * * 1 in draft",
      "run on @acme/release reaching shipped in draft",
    ]
  ) {
    assertStringIncludes(out, text);
  }
  const json = JSON.parse(await renderedTypeDescribe("json", timedTypeData));
  assertEquals(json.lifecycle.timers, timedTypeData.lifecycle.timers);
  assertEquals(json.lifecycle.triggers, timedTypeData.lifecycle.triggers);
});

Deno.test("TypeDescribeRenderer: a signal trigger shows its workflow, key, scope and payload, escaped in log", async () => {
  const signal = {
    workflow: "deploy\u001b[31m",
    key: "change-approved",
    scope: "${{ self.name }}",
    payload: { change: "${{ self.name }}", note: "a\u009b" },
  };
  const triggers = [
    { on: { transition: { to: "done" } }, in: ["done"], signal },
    {
      on: { schedule: "0 9 * * 1" },
      in: ["draft"],
      signal: { workflow: "digest", key: "daily" },
    },
  ];
  const data = {
    ...lifecycleTypeData,
    lifecycle: { ...lifecycleTypeData.lifecycle, triggers },
  };
  const raw = await renderedTypeDescribe("log", data);
  assertEquals(raw.includes("deploy\u001b[31m"), false);
  assertEquals(raw.includes("\u009b"), false);
  const out = stripAnsiCode(raw);
  for (
    const text of [
      "key change-approved on reaching done in done",
      "scope ${{ self.name }}",
      'payload {"change":"${{ self.name }}"',
      "signal digest key daily on schedule 0 9 * * 1 in draft",
    ]
  ) {
    assertStringIncludes(out, text);
  }
  const json = JSON.parse(await renderedTypeDescribe("json", data));
  assertEquals(json.lifecycle.triggers, triggers);
});

Deno.test("LogTypeDescribeRenderer: a lifecycle without timers or triggers renders exactly as before", async () => {
  const out = await renderedTypeDescribe("log", lifecycleTypeData);
  assertEquals(out.includes("Timers:"), false);
  assertEquals(out.includes("Triggers:"), false);
  const timed = await renderedTypeDescribe("log", timedTypeData);
  const extra = stripAnsiCode(timed).split("\n").filter((line) =>
    !stripAnsiCode(out).split("\n").includes(line)
  );
  assertEquals(extra.length, 5);
});

Deno.test("TypeDescribeRenderer: a transition's limit shows in log and JSON", async () => {
  const limit = { times: 3, then: "stuck", resetOn: ["done"] };
  const data = {
    ...lifecycleTypeData,
    lifecycle: {
      ...lifecycleTypeData.lifecycle,
      transitions: [{ method: "run", from: ["draft"], to: "done", limit }],
    },
  };
  assertStringIncludes(
    await renderedTypeDescribe("log", data),
    "run draft \u2192 done (at most 3, then \u2192 stuck, reset on done)",
  );
  assertEquals(
    JSON.parse(await renderedTypeDescribe("json", data)).lifecycle
      .transitions[0].limit,
    limit,
  );
});

Deno.test("TypeDescribeRenderer: a transition's condition shows its expression and message in log and JSON", async () => {
  const requires = {
    when: "${{ self.data.review.attributes.blocking == 0 }}",
    message: "The review still has blocking findings.",
  };
  const data = {
    ...lifecycleTypeData,
    lifecycle: {
      ...lifecycleTypeData.lifecycle,
      transitions: [{ method: "run", from: ["draft"], to: "done", requires }],
    },
  };
  const out = await renderedTypeDescribe("log", data);
  assertStringIncludes(
    out,
    "requires ${{ self.data.review.attributes.blocking == 0 }} \u2014 The review still has blocking findings.",
  );
  assertEquals(
    JSON.parse(await renderedTypeDescribe("json", data)).lifecycle
      .transitions[0].requires,
    requires,
  );
});

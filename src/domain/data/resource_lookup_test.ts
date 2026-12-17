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

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { z } from "zod";
import { UserError } from "../errors.ts";
import type { ResourceOutputSpec } from "../models/model.ts";
import { ModelType } from "../models/model_type.ts";
import { MAX_CAPABILITY_PREDICATE_LENGTH } from "./data_query_service.ts";
import type { DataRecord } from "./data_record.ts";
import {
  type FindResourcePorts,
  findResourcePredicate,
  findResources,
} from "./resource_lookup.ts";

const OWN = "@test/workers";
const REF = "${{ vault.get('main', 'token') }}";

function spec(schema: z.ZodTypeAny, sensitiveOutput = false) {
  return {
    schema,
    lifetime: "infinite",
    garbageCollection: 10,
    ...(sensitiveOutput ? { sensitiveOutput } : {}),
  } as ResourceOutputSpec;
}

function record(
  overrides: Partial<DataRecord> & { attributes: Record<string, unknown> },
): DataRecord {
  return {
    id: crypto.randomUUID(),
    name: "run-1",
    version: 1,
    isLatest: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    namespace: "",
    tags: { type: "resource", specName: "run" },
    modelName: "worker-a",
    modelId: "id-a",
    modelType: OWN,
    specName: "run",
    dataType: "resource",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 10,
    lifecycle: "active",
    ownerType: "model-method",
    streaming: false,
    size: 0,
    content: null,
    path: "",
    ownerRef: "",
    workflowRunId: "",
    workflowName: "",
    jobName: "",
    stepName: "",
    source: "",
    ...overrides,
  };
}

function ports(
  records: DataRecord[],
  resources: Record<string, ResourceOutputSpec> | undefined,
  seen: string[] = [],
): FindResourcePorts {
  return {
    query: (predicate) => {
      seen.push(predicate);
      return Promise.resolve(records);
    },
    callerModelType: ModelType.create(OWN),
    callerResources: resources,
  };
}

const RUN = { run: spec(z.object({ status: z.string() })) };

Deno.test("findResourcePredicate: pins type, spec and name", () => {
  assertEquals(
    findResourcePredicate({ modelType: OWN, spec: "run", name: "run-1" }),
    'modelType == "@test/workers" && specName == "run" && name == "run-1" && dataType == "resource" && lifecycle != "deleted"',
  );
});

Deno.test("findResourcePredicate: escapes quotes and backslashes", () => {
  assertEquals(
    findResourcePredicate({ modelType: OWN, spec: "run", name: 'a"b\\c' }),
    'modelType == "@test/workers" && specName == "run" && name == "a\\"b\\\\c" && dataType == "resource" && lifecycle != "deleted"',
  );
});

Deno.test("findResourcePredicate: normalizes the model type", () => {
  assertEquals(
    findResourcePredicate({
      modelType: " @Test/Workers ",
      spec: "s",
      name: "n",
    })
      .startsWith(
        `modelType == ${
          JSON.stringify(ModelType.create("@Test/Workers").normalized)
        }`,
      ),
    true,
  );
});

Deno.test("findResourcePredicate: refuses a missing or empty field", () => {
  for (
    const query of [
      { modelType: OWN, spec: "", name: "n" },
      { modelType: OWN, spec: "run", name: " " },
      { modelType: "", spec: "run", name: "n" },
      { modelType: OWN, name: "n" },
    ]
  ) {
    assertThrows(
      () =>
        findResourcePredicate(
          query as unknown as Parameters<typeof findResourcePredicate>[0],
        ),
      UserError,
      "must be a non-empty string",
    );
  }
});

Deno.test("findResourcePredicate: names the lookup when the model type does not parse", () => {
  assertThrows(
    () => findResourcePredicate({ modelType: "::", spec: "run", name: "n" }),
    UserError,
    "findResource: modelType:",
  );
});

Deno.test("findResourcePredicate: refuses a query over the worker limit", () => {
  assertThrows(
    () =>
      findResourcePredicate({
        modelType: OWN,
        spec: "run",
        name: "x".repeat(MAX_CAPABILITY_PREDICATE_LENGTH),
      }),
    UserError,
    `${MAX_CAPABILITY_PREDICATE_LENGTH}-character limit`,
  );
});

Deno.test("findResources: maps each matched record", async () => {
  const seen: string[] = [];
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports(
      [record({
        attributes: { status: "done" },
        namespace: "team",
        version: 3,
      })],
      RUN,
      seen,
    ),
  );
  assertEquals(seen.length, 1);
  assertEquals(result, {
    records: [{
      modelName: "worker-a",
      modelId: "id-a",
      modelType: OWN,
      namespace: "team",
      name: "run-1",
      version: 3,
      attributes: { status: "done" },
    }],
    invalid: [],
  });
});

Deno.test("findResources: reports an own-type record that fails its schema without throwing", async () => {
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports([
      record({ attributes: { status: 7 }, modelId: "id-bad" }),
      record({ attributes: { status: "done" }, modelId: "id-good" }),
    ], RUN),
  );
  assertEquals(result.records.map((r) => r.modelId), ["id-good"]);
  assertEquals(result.invalid.length, 1);
  assertEquals(result.invalid[0].modelId, "id-bad");
  assertEquals(
    result.invalid[0].reason,
    "the stored attributes do not match the 'run' schema",
  );
  assertEquals(result.invalid[0].issues.map((i) => i.path), [["status"]]);
});

Deno.test("findResources: masks a sensitive value in a reported issue", async () => {
  const schema = z.object({
    token: z.string().min(100).meta({ sensitive: true }),
  });
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports([record({ attributes: { token: "hunter2" } })], {
      run: spec(schema),
    }),
  );
  assertEquals(result.invalid.length, 1);
  assertEquals(
    JSON.stringify(result.invalid[0].issues).includes("hunter2"),
    false,
  );
});

Deno.test("findResources: refuses a spec the caller's own type does not declare", async () => {
  await assertRejects(
    () =>
      findResources(
        { modelType: OWN, spec: "host", name: "run-1" },
        ports([], RUN),
      ),
    UserError,
    "Declared resource specs: run",
  );
});

Deno.test("findResources: refuses an inherited object key as a spec name", async () => {
  await assertRejects(
    () =>
      findResources(
        { modelType: OWN, spec: "constructor", name: "run-1" },
        ports([], RUN),
      ),
    UserError,
    "is not a resource spec",
  );
});

Deno.test("findResources: returns another type's records as stored, unchecked", async () => {
  const result = await findResources(
    { modelType: "@test/other", spec: "anything", name: "run-1" },
    ports(
      [record({ attributes: { status: 7 }, modelType: "@test/other" })],
      RUN,
    ),
  );
  assertEquals(result.records.length, 1);
  assertEquals(result.invalid, []);
});

Deno.test("findResources: a vault reference at a tagged dot path passes the check", async () => {
  const schema = z.object({
    db: z.object({ port: z.number().meta({ sensitive: true }) }),
  });
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports([
      record({
        attributes: { db: { port: REF } },
        tags: {
          type: "resource",
          specName: "run",
          "_swamp.sensitiveFields": '["db.port"]',
        },
      }),
    ], { run: spec(schema) }),
  );
  assertEquals(result.invalid, []);
  assertEquals(result.records[0].attributes, { db: { port: REF } });
});

Deno.test("findResources: a vault reference at a key-list place passes the check", async () => {
  const schema = z.object({ "a.b": z.number().meta({ sensitive: true }) });
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports([
      record({
        attributes: { "a.b": REF },
        tags: {
          type: "resource",
          specName: "run",
          "_swamp.sensitiveFields": "[]",
          "_swamp.sensitiveFieldKeys": '[["a.b"]]',
        },
      }),
    ], { run: spec(schema) }),
  );
  assertEquals(result.invalid, []);
  assertEquals(result.records.length, 1);
});

Deno.test("findResources: a sensitiveOutput spec passes with every field vaulted", async () => {
  const schema = z.object({ port: z.number(), ok: z.boolean() });
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports([
      record({
        attributes: { port: REF, ok: REF },
        tags: { type: "resource", specName: "run" },
      }),
    ], { run: spec(schema, true) }),
  );
  assertEquals(result.invalid, []);
  assertEquals(result.records.length, 1);
});

Deno.test("findResources: a plain value at a sensitive place is still checked", async () => {
  const schema = z.object({ port: z.number().meta({ sensitive: true }) });
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports([
      record({
        attributes: { port: "not-a-reference" },
        tags: {
          type: "resource",
          specName: "run",
          "_swamp.sensitiveFields": '["port"]',
        },
      }),
    ], { run: spec(schema) }),
  );
  assertEquals(result.records, []);
  assertEquals(result.invalid.length, 1);
});

Deno.test("findResources: a malformed sensitive-fields tag is reported, not thrown", async () => {
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports([
      record({
        attributes: { status: "done" },
        tags: {
          type: "resource",
          specName: "run",
          "_swamp.sensitiveFields": "{not json",
        },
      }),
    ], RUN),
  );
  assertEquals(result.records, []);
  assertEquals(result.invalid.length, 1);
  assertEquals(
    result.invalid[0].reason.includes("Failed to read sensitive fields"),
    true,
  );
  assertEquals(result.invalid[0].issues, []);
});

Deno.test("findResources: a schema check that throws is reported without its message", async () => {
  const schema = z.object({ status: z.string() }).superRefine((value) => {
    throw new Error(`leaked ${JSON.stringify(value)}`);
  });
  const result = await findResources(
    { modelType: OWN, spec: "run", name: "run-1" },
    ports([record({ attributes: { status: "secret-ish" } })], {
      run: spec(schema),
    }),
  );
  assertEquals(result.records, []);
  assertEquals(result.invalid.length, 1);
  assertEquals(result.invalid[0].reason.includes("secret-ish"), false);
});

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

import { assert, assertEquals, assertThrows } from "@std/assert";
import { Definition } from "../definitions/definition.ts";
import { JobObjectSchema } from "../workflows/job.ts";
import { StepObjectSchema } from "../workflows/step.ts";
import { WorkflowObjectSchema } from "../workflows/workflow.ts";
import { ItemDigest } from "./item_digest.ts";
import { PromotionItem } from "./promotion_item.ts";

const ID = "3f0c8a52-6a1e-4b1c-9d52-0d6f5a1b2c3d";
const NO_TARGETS = { behaviors: [], workflows: [] };

type Fields = Record<string, unknown>;

const BEHAVIOR: Fields = { id: ID, name: "edge", version: 1 };

const STEP: Fields = {
  name: "s",
  task: { type: "workflow", workflowIdOrName: "child" },
};
const DIRECT_STEP: Fields = {
  name: "s",
  task: {
    type: "behavior",
    behaviorType: "command/shell",
    behaviorName: "edge",
    methodName: "run",
  },
};
const JOB: Fields = { name: "j", steps: [STEP] };
const WORKFLOW: Fields = {
  id: ID,
  name: "release",
  labels: { pool: "a" },
  jobs: [JOB],
};

function behaviorDigest(changes: Fields = {}): string {
  return ItemDigest.of(
    PromotionItem.behavior("command/shell", { ...BEHAVIOR, ...changes }),
  ).value;
}

function workflowDigest(changes: Fields = {}): string {
  const result = PromotionItem.workflow(
    { ...WORKFLOW, ...changes },
    NO_TARGETS,
  );
  assert(result.ok);
  return ItemDigest.of(result.item).value;
}

const BEHAVIOR_CHANGES: Fields = {
  name: "edge-two",
  description: "d",
  version: 2,
  tags: { a: "1" },
  globalArguments: { id: "x" },
  methods: { run: {} },
  inputs: { properties: { a: { type: "string" } } },
  checks: { skip: ["c"] },
  reports: { skip: ["r"] },
  resources: { r: { vaultName: "main" } },
};

const WORKFLOW_CHANGES: Fields = {
  name: "release-two",
  description: "d",
  guidance: { description: "Use for releases.", body: "Ask first." },
  trigger: { schedule: "0 * * * *" },
  tags: { a: "1" },
  inputs: { properties: { a: { type: "string" } } },
  jobs: [JOB, { ...JOB, name: "j2" }],
  version: 2,
  concurrency: 1,
  reports: { skip: ["r"] },
  affinity: true,
  writes: true,
  autoResume: true,
  autoContinue: false,
  garbageCollection: "14d",
  vaults: ["main"],
  target: "w1",
  labels: { pool: "b" },
  platform: "linux",
  queueTimeout: 5,
};

const JOB_CHANGES: Fields = {
  name: "j2",
  description: "d",
  steps: [DIRECT_STEP, { ...DIRECT_STEP, name: "s2" }],
  dependsOn: [{ job: "j", condition: { type: "succeeded" } }],
  weight: 1,
  concurrency: 1,
  affinity: true,
  writes: true,
  fanOut: "all",
  target: "w1",
  labels: { pool: "b" },
  platform: "linux",
  queueTimeout: 5,
};

const STEP_CHANGES: Fields = {
  name: "s2",
  description: "d",
  task: { type: "workflow", workflowIdOrName: "other" },
  forEach: { item: "i", in: "${{ inputs.list }}" },
  dependsOn: [{ step: "s", condition: { type: "succeeded" } }],
  weight: 1,
  concurrency: 1,
  dataOutputOverrides: [{ specName: "out" }],
  allowFailure: true,
  target: "w1",
  labels: { pool: "b" },
  platform: "linux",
  queueTimeout: 5,
  placement: "inherit",
  guard: "true",
  writes: true,
};

function assertEveryFieldCounts(
  fields: readonly string[],
  ignored: readonly string[],
  changes: Fields,
  digest: (changes: Fields) => string,
): void {
  assertEquals(
    Object.keys(changes).sort(),
    fields.filter((field) => !ignored.includes(field)).sort(),
  );
  for (const [field, value] of Object.entries(changes)) {
    assert(digest({ [field]: value }) !== digest({}), field);
  }
}

Deno.test("ItemDigest.of: every behavior field but id and typeVersion counts", () => {
  const fields = Object.keys(
    Definition.fromData(
      BEHAVIOR as Parameters<typeof Definition.fromData>[0],
    ).toData(),
  );
  assertEveryFieldCounts(
    fields,
    ["id", "typeVersion", "type"],
    BEHAVIOR_CHANGES,
    behaviorDigest,
  );
  const otherType = PromotionItem.behavior("swamp/echo", BEHAVIOR);
  assert(ItemDigest.of(otherType).value !== behaviorDigest());
});

Deno.test("ItemDigest.of: every workflow, job and step field but the workflow's id counts", () => {
  assertEveryFieldCounts(
    Object.keys(WorkflowObjectSchema.shape),
    ["id"],
    WORKFLOW_CHANGES,
    workflowDigest,
  );
  assertEveryFieldCounts(
    Object.keys(JobObjectSchema.shape),
    [],
    JOB_CHANGES,
    (changes) =>
      workflowDigest({
        jobs: [{ ...JOB, steps: [DIRECT_STEP], ...changes }],
      }),
  );
  assertEveryFieldCounts(
    Object.keys(StepObjectSchema.shape),
    [],
    STEP_CHANGES,
    (changes) =>
      workflowDigest({ jobs: [{ ...JOB, steps: [{ ...STEP, ...changes }] }] }),
  );
});

Deno.test("ItemDigest.of: id and a behavior's typeVersion do not count", () => {
  const id = crypto.randomUUID();
  assertEquals(
    behaviorDigest({ id, typeVersion: "2026.01.02.1" }),
    behaviorDigest(),
  );
  assertEquals(workflowDigest({ id }), workflowDigest());
});

Deno.test("ItemDigest.of: an omitted type or defaulted field equals one spelled out", () => {
  assertEquals(
    behaviorDigest({
      type: "Command::Shell",
      tags: {},
      globalArguments: {},
      methods: {},
    }),
    behaviorDigest(),
  );
  assertEquals(
    workflowDigest({
      version: 1,
      tags: {},
      jobs: [{
        ...JOB,
        weight: 0,
        dependsOn: [],
        steps: [{ ...STEP, weight: 0, dependsOn: [], allowFailure: false }],
      }],
    }),
    workflowDigest(),
  );
});

Deno.test("ItemDigest.of: a step naming an id has the digest of one naming the item", () => {
  const withTarget = (workflowIdOrName: string) => {
    const result = PromotionItem.workflow({
      ...WORKFLOW,
      jobs: [{
        ...JOB,
        steps: [{ ...STEP, task: { type: "workflow", workflowIdOrName } }],
      }],
    }, { behaviors: [], workflows: [{ id: ID, name: "child" }] });
    assert(result.ok);
    return ItemDigest.of(result.item).value;
  };
  assertEquals(withTarget(ID), withTarget("child"));
});

Deno.test("ItemDigest.of: each kind has a fixed digest", () => {
  assertEquals({
    extension: ItemDigest.of(
      PromotionItem.extension("@acme/tools", "2026.01.02.1"),
    ).value,
    vault: ItemDigest.of(PromotionItem.vault("local_encryption", "main")).value,
    behavior: behaviorDigest(),
    workflow: workflowDigest(),
  }, {
    extension:
      "14dbd94370c0d60a1f9be3c045391643f3e62786de70f4b079834380ec832ca5",
    vault: "3d34d2c4e0fe44e4e7481ee2de617a4b00398e414858056ecd839b0457572c21",
    behavior:
      "8fc2d886939c4cdb3aa8df9647ad3402bd5305b8af98a8b0774714af8fcbefe4",
    workflow:
      "2cf4a618d092b34e1d7aea4e97829f01aebc25c79f4d909ed3a12aa6a82d33d5",
  });
});

Deno.test("ItemDigest.parse: refuses anything but 64 lowercase hex characters", () => {
  const hex = "a".repeat(64);
  assertEquals(ItemDigest.parse(hex).value, hex);
  for (
    const text of ["", "a".repeat(63), `${hex}a`, hex.toUpperCase(), `${hex}\n`]
  ) {
    assertThrows(() => ItemDigest.parse(text));
  }
});

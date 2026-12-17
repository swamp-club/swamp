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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { z } from "zod";
import { vaultlessRefusingEvaluate } from "../expressions/expression_evaluation_service.ts";
import {
  evaluateRequires,
  type RequiresInputs,
  requiresIssues,
} from "./lifecycle_requires.ts";
import { withoutSensitiveArguments } from "./sensitive_field_extractor.ts";

const evaluate = vaultlessRefusingEvaluate();

function codes(when: string): string[] {
  return requiresIssues("approve", { when }).map((issue) => issue.code);
}

Deno.test("requiresIssues: a condition over self, lifecycle and args that names its data instances loads", () => {
  for (
    const when of [
      "${{ self.data.review.attributes.blocking == 0 }}",
      '${{ self.data["state-main"].attributes.ok && lifecycle.state == "in_review" }}',
      "${{ args.force || self.tags.env == 'prod' }}",
      "${{ has(self.data.review) }}",
    ]
  ) {
    assertEquals(codes(when), [], when);
  }
});

Deno.test("requiresIssues: text that is not one expression, or does not parse, is requires_invalid", () => {
  for (
    const when of [
      "self.data.review == null",
      "${{ self.x == }}",
      "${{ a }} ${{ b }}",
    ]
  ) {
    assertEquals(codes(when), ["requires_invalid"], when);
  }
});

Deno.test("requiresIssues: any root but self, lifecycle and args is requires_root_refused", () => {
  for (
    const when of [
      "${{ data.latest('x', 'y').attributes.ok }}",
      "${{ model.other.resource.x }}",
      "${{ env.HOME == '' }}",
      "${{ inputs.x }}",
    ]
  ) {
    assertEquals(codes(when), ["requires_root_refused"], when);
  }
});

Deno.test("requiresIssues: a computed or whole self.data read is requires_invalid", () => {
  for (
    const when of [
      "${{ self.data[args.name].attributes.ok }}",
      "${{ size(self.data) > 0 }}",
    ]
  ) {
    assertEquals(codes(when), ["requires_invalid"], when);
  }
});

function inputs(over: Partial<RequiresInputs> = {}): {
  inputs: RequiresInputs;
  reads: string[];
  argsCalls: number[];
} {
  const reads: string[] = [];
  const argsCalls: number[] = [];
  const data: Record<string, unknown> = {
    review: { blocking: 0 },
    "state-main": { ok: true },
  };
  return {
    reads,
    argsCalls,
    inputs: {
      self: {
        id: "b1",
        name: "change-1",
        version: 1,
        tags: { env: "prod" },
        globalArguments: { owner: "ana" },
      },
      lifecycle: {
        state: "in_review",
        previousState: "draft",
        since: "2026-12-17T00:00:00.000Z",
        counts: {},
      },
      readInstance: (name) => {
        reads.push(name);
        return Promise.resolve(
          Object.hasOwn(data, name)
            ? {
              attributes: data[name],
              version: 2,
              createdAt: "2026-12-17T00:00:00.000Z",
            }
            : null,
        );
      },
      args: () => {
        argsCalls.push(1);
        return { ok: true, value: { force: false } };
      },
      ...over,
    },
  };
}

Deno.test("evaluateRequires: true is met and false is not_met with the message, or the expression without one", async () => {
  const { inputs: i } = inputs();
  assertEquals(
    await evaluateRequires(
      {
        when: "${{ self.data.review.attributes.blocking == 0 }}",
      },
      i,
      evaluate,
    ),
    { kind: "met" },
  );
  assertEquals(
    await evaluateRequires(
      {
        when: "${{ lifecycle.state == 'draft' }}",
        message: "Only drafts.",
      },
      i,
      evaluate,
    ),
    { kind: "not_met", message: "Only drafts." },
  );
  const bare = await evaluateRequires(
    { when: "${{ self.tags.env == 'dev' }}" },
    i,
    evaluate,
  );
  assertEquals(bare.kind, "not_met");
  if (bare.kind === "not_met") {
    assertStringIncludes(bare.message, "self.tags.env == 'dev'");
  }
});

Deno.test("evaluateRequires: a throw or anything but a boolean is failed, never met", async () => {
  const { inputs: i } = inputs();
  for (
    const when of [
      "${{ self.data.missing.attributes.x == 1 }}",
      "${{ self.name }}",
      "${{ 1 }}",
    ]
  ) {
    const outcome = await evaluateRequires({ when }, i, evaluate);
    assertEquals(outcome.kind, "failed", when);
    if (outcome.kind === "failed") {
      assertEquals(outcome.message.includes("\n"), false, outcome.message);
    }
  }
});

Deno.test("evaluateRequires: missing data reads as null, and a hyphenated instance is read by literal index", async () => {
  const { inputs: i, reads } = inputs();
  assertEquals(
    await evaluateRequires(
      {
        when:
          '${{ self.data.absent == null && self.data["state-main"].attributes.ok }}',
      },
      i,
      evaluate,
    ),
    { kind: "met" },
  );
  assertEquals(reads.sort(), ["absent", "state-main"]);
});

Deno.test("evaluateRequires: only named instances are read, and args only when named", async () => {
  const none = inputs();
  await evaluateRequires(
    { when: "${{ lifecycle.state == 'in_review' }}" },
    none.inputs,
    evaluate,
  );
  assertEquals([none.reads, none.argsCalls], [[], []]);
  const withArgs = inputs();
  assertEquals(
    await evaluateRequires(
      { when: "${{ !args.force }}" },
      withArgs.inputs,
      evaluate,
    ),
    { kind: "met" },
  );
  assertEquals(withArgs.argsCalls, [1]);
});

Deno.test("evaluateRequires: arguments that do not parse fail with the masked reason, never met", async () => {
  const { inputs: i } = inputs({
    args: () => ({ ok: false, message: "Method arguments validation failed" }),
  });
  assertEquals(
    await evaluateRequires({ when: "${{ args.force }}" }, i, evaluate),
    { kind: "failed", message: "Method arguments validation failed" },
  );
});

// one schema, as the method's arguments and as a global argument, in each
// shape a schema can deliver
const SENSITIVE = z.object({
  token: z.string().meta({ sensitive: true }),
  name: z.string(),
});
const SHAPES: Array<[string, z.ZodTypeAny]> = [
  ["record", SENSITIVE],
  ["array", SENSITIVE.transform((v) => [v.token, v.name])],
  ["scalar", SENSITIVE.transform((v) => v.token)],
];

Deno.test("withoutSensitiveArguments: a sensitive value never reaches args or self.globalArguments, in a record, an array or a scalar", async () => {
  const value = { token: "s3cret-token", name: "visible" };
  for (const [shape, schema] of SHAPES) {
    const args = withoutSensitiveArguments(schema, schema.parse(value));
    const globals = withoutSensitiveArguments(
      z.object({ cfg: schema, other: z.string() }),
      { cfg: value, other: "kept" },
    );
    for (const seen of [args, globals]) {
      assert(
        !JSON.stringify(seen ?? null).includes("s3cret-token"),
        `${shape}: ${JSON.stringify(seen)}`,
      );
    }
    assertEquals(globals, { other: "kept" }, shape);
    const { inputs: i } = inputs({
      self: { ...inputs().inputs.self, globalArguments: globals },
      args: () => ({ ok: true, value: args }),
    });
    for (
      const when of [
        "${{ args == null || !has(args.token) }}",
        "${{ !has(self.globalArguments.cfg) }}",
      ]
    ) {
      const outcome = await evaluateRequires({ when }, i, evaluate);
      assertEquals(outcome.kind, "met", `${shape}: ${when}`);
    }
  }
  assertEquals(
    withoutSensitiveArguments(SENSITIVE, value),
    { name: "visible" },
  );
});

Deno.test("lifecycleRequiresInputs: arguments that fail to parse report a masked reason that never shows the sensitive value, in each shape", async () => {
  const { Definition } = await import("../definitions/definition.ts");
  const { lifecycleRequiresInputs } = await import(
    "./method_execution_service.ts"
  );
  const { ModelType } = await import("./model_type.ts");
  const guarded = z.object({
    // the message echoes the input, so only masking keeps the value out
    token: z.string().meta({ sensitive: true }).refine(
      (v) => v.length > 20,
      { error: (issue) => `token ${String(issue.input)} is too short` },
    ),
  });
  const shapes: Array<[string, z.ZodTypeAny]> = [
    ["record", guarded],
    ["array", guarded.transform((v) => [v.token])],
    ["scalar", guarded.transform((v) => v.token)],
  ];
  for (const [shape, schema] of shapes) {
    const definition = Definition.create({
      name: "c1",
      type: "@test/requires-args",
      methods: { approve: { arguments: { token: "s3cret-short" } } },
    });
    const built = lifecycleRequiresInputs({
      definition,
      modelDef: {
        type: ModelType.create("@test/requires-args"),
        version: "2026.12.17.1",
        methods: {},
      },
      method: {
        description: "Approve",
        arguments: schema,
        execute: () => Promise.resolve({}),
      },
      methodName: "approve",
      dataRepository: undefined as never,
      modelType: ModelType.create("@test/requires-args"),
      record: undefined,
      state: "in_review",
    });
    const args = built.args();
    assertEquals(args.ok, false, shape);
    if (!args.ok) {
      assert(
        !args.message.includes("s3cret-short"),
        `${shape}: ${args.message}`,
      );
      assertStringIncludes(args.message, "Method arguments validation failed");
    }
  }
});

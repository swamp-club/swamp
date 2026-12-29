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
import fc from "fast-check";
import { vaultlessRefusingEvaluate } from "./expressions/expression_evaluation_service.ts";
import {
  evaluateSignalTemplate,
  evaluateTemplateExpression,
  expressionProblem,
  payloadTemplateProblem,
  scopeTemplateProblem,
  soleExpression,
} from "./signal_template.ts";

const ROOTS = ["event"];
const CONTEXT = { event: { id: "e-1", body: { total: 3 } } };
const evaluate = vaultlessRefusingEvaluate();

Deno.test("soleExpression: only a text that is one expression and nothing else", () => {
  assertEquals(soleExpression(" ${{ event.id }} "), "event.id");
  assertEquals(soleExpression("a ${{ event.id }}"), undefined);
  assertEquals(soleExpression("${{ event.id }}${{ event.id }}"), undefined);
  assertEquals(soleExpression("plain"), undefined);
});

Deno.test("scopeTemplateProblem: one expression that starts from a given root", () => {
  assertEquals(scopeTemplateProblem("${{ event.id }}", ROOTS), undefined);
  assertEquals(
    scopeTemplateProblem("literal", ROOTS),
    "must be one ${{ }} expression",
  );
  assertEquals(
    scopeTemplateProblem("${{ self.name }}", ROOTS),
    "may read only event, not self",
  );
  assertEquals(
    scopeTemplateProblem("${{ [HOST-1] }}", ROOTS),
    "may read only event, not HOST",
  );
  assertEquals(
    scopeTemplateProblem("${{ event. }}", ROOTS),
    "holds an expression that does not parse",
  );
});

Deno.test("expressionProblem: a type name may be compared with and is no root, and any other name still is", async () => {
  const cel = "type(event.body) == map && type(event.body.total) == double";
  assertEquals(expressionProblem(cel, ["event"]), undefined);
  const evaluate = vaultlessRefusingEvaluate();
  for (
    const [total, expected] of [[3, true], [null, false], ["abc", false]]
  ) {
    assertEquals(
      await evaluateTemplateExpression(
        cel,
        { event: { body: { total } } },
        evaluate,
      ),
      expected,
    );
  }
  assertEquals(
    expressionProblem("type(event.body) == vault", ["event"]),
    "may read only event, not vault",
  );
});

Deno.test("payloadTemplateProblem: names the place at fault", () => {
  const problem = (payload: unknown) => payloadTemplateProblem(payload, ROOTS);
  assertEquals(problem({ a: ["${{ event.id }}", 1, null] }), undefined);
  assertStringIncludes(
    problem({ a: [1, "x ${{ event.id }}"] })!,
    "payload.a[1] must be a literal",
  );
  assertStringIncludes(
    problem({ a: { b: "${{ env.HOME }}" } })!,
    "payload.a.b may read only event, not env",
  );
  assertStringIncludes(
    problem({ "${{ event.id }}": 1 })!,
    "has a key that holds an expression",
  );
  assertStringIncludes(problem({ a: NaN })!, "must be plain JSON data");
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assertStringIncludes(problem(loop)!, "nests deeper");
});

Deno.test("evaluateSignalTemplate: every expression gives a value or nothing is ready", async () => {
  assertEquals(
    await evaluateSignalTemplate(
      {
        scope: "${{ event.id }}",
        payload: { total: "${{ event.body.total }}", kept: ["as is"] },
      },
      CONTEXT,
      evaluate,
    ),
    { kind: "ready", scope: "e-1", payload: { total: 3, kept: ["as is"] } },
  );
  const absent = await evaluateSignalTemplate(
    { payload: { total: "${{ event.body.absent }}" } },
    CONTEXT,
    evaluate,
  );
  assertEquals(absent.kind, "failed");
  if (absent.kind === "failed") {
    assertEquals(absent.code, "payload_failed");
    assertEquals(absent.expression, "event.body.absent");
  }
  const number = await evaluateSignalTemplate(
    { scope: "${{ event.body.total }}" },
    CONTEXT,
    evaluate,
  );
  assertEquals(number.kind === "failed" && number.code, "scope_failed");
});

Deno.test("evaluateSignalTemplate: a value that itself holds an expression is refused, never evaluated", async () => {
  const evaluated: string[] = [];
  for (const field of ["scope", "payload"] as const) {
    const result = await evaluateSignalTemplate(
      field === "scope"
        ? { scope: "${{ event.id }}" }
        : { payload: { id: "${{ event.id }}" } },
      { event: { id: "${{ vault.get('a', 'b') }}" } },
      (cel, context) => {
        evaluated.push(cel);
        return evaluate(cel, context);
      },
    );
    assertEquals(result.kind, "failed");
  }
  assertEquals(evaluated, ["event.id", "event.id"]);
});

Deno.test("evaluateSignalTemplate: a payload of literals comes back as given", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.dictionary(
        fc.string().filter((key) =>
          key !== "__proto__" && !key.includes("${{")
        ),
        fc.jsonValue({ maxDepth: 3, stringUnit: "grapheme-ascii" }),
      ),
      async (payload) => {
        fc.pre(!JSON.stringify(payload).includes("${{"));
        const given = JSON.parse(JSON.stringify(payload));
        const result = await evaluateSignalTemplate(
          { payload: given },
          CONTEXT,
          evaluate,
        );
        assertEquals(result, { kind: "ready", payload: given });
      },
    ),
  );
});

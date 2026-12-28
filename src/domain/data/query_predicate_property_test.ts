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

import { assertEquals } from "@std/assert";
import fc from "fast-check";
import { Environment } from "cel-js";
import { QUERY_FIELD_TYPES } from "./query_field_types.ts";
import {
  assertTypeChecks,
  type ASTNode,
  collectModelReferences,
  collectRootIdentifiers,
  extractModelCall,
} from "./query_predicate.ts";

// The same options DataQueryService parses predicates with.
const env = new Environment({
  unlistedVariablesAreDyn: true,
  homogeneousAggregateLiterals: false,
});

function ast(expr: string): ASTNode {
  return env.parse(expr).ast as ASTNode;
}

const arbCall = fc.string({ minLength: 1, maxLength: 12 }).map((ref) => ({
  ref,
  expr: `model(${JSON.stringify(ref)})`,
}));

const arbPredicate = fc.array(
  fc.tuple(
    arbCall,
    fc.constantFrom("&&", "||"),
    fc.boolean(),
    fc.boolean(),
  ),
  { minLength: 1, maxLength: 8 },
);

Deno.test("collectModelReferences: returns each referenced literal once, in first-seen order", () => {
  fc.assert(
    fc.property(arbPredicate, (parts) => {
      const expr = parts.map(([call, op, negate, withTerm], i) => {
        const term = withTerm ? `(${call.expr} && name == "x")` : call.expr;
        return `${i === 0 ? "" : ` ${op} `}${negate ? "!" : ""}${term}`;
      }).join("");
      const expected = [...new Set(parts.map(([call]) => call.ref))];
      assertEquals(collectModelReferences(ast(expr)), expected);
    }),
  );
});

Deno.test("extractModelCall: finds a model() conjunct under any AND nesting", () => {
  fc.assert(
    fc.property(
      arbCall,
      fc.array(fc.string({ maxLength: 8 }), { maxLength: 4 }),
      fc.boolean(),
      (call, names, callFirst) => {
        const others = names.map((n) => `name != ${JSON.stringify(n)}`);
        const terms = callFirst
          ? [call.expr, ...others]
          : [...others, call.expr];
        assertEquals(extractModelCall(ast(terms.join(" && "))), call.ref);
      },
    ),
  );
});

const CEL_RESERVED = new Set([
  "as",
  "break",
  "const",
  "continue",
  "else",
  "false",
  "for",
  "function",
  "if",
  "import",
  "in",
  "let",
  "loop",
  "package",
  "namespace",
  "null",
  "return",
  "true",
  "var",
  "void",
  "while",
]);

const arbBinder = fc.oneof(
  fc.constantFrom("c", "content", "name", "attributes", "tags", "x1"),
  fc.stringMatching(/^[a-z][a-z0-9_]{0,6}$/),
).filter((b) => !CEL_RESERVED.has(b));

Deno.test("collectRootIdentifiers: a macro or cel.bind binder is a root only where it is used outside its body", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("all", "exists", "exists_one", "filter", "map", "bind"),
      fc.constantFrom("attributes", "tags"),
      arbBinder,
      fc.constantFrom(null, "modelName", "content"),
      fc.boolean(),
      (macro, receiver, binder, bodyField, useOutside) => {
        const body = bodyField === null
          ? `${binder} == ${binder}`
          : `${binder} == ${bodyField}`;
        const call = macro === "bind"
          ? `cel.bind(${binder}, ${receiver}.items, ${body})`
          : `${receiver}.items.${macro}(${binder}, ${body})`;
        const predicate = macro === "filter" || macro === "map"
          ? `size(${call}) > 0`
          : call;
        const expr = useOutside ? `${predicate} && ${binder} == 1` : predicate;

        const expected = new Set<string>([receiver]);
        if (bodyField !== null && bodyField !== binder) expected.add(bodyField);
        if (useOutside) expected.add(binder);
        assertEquals(
          [...new Set(collectRootIdentifiers(ast(expr)))].sort(),
          [...expected].sort(),
        );
      },
    ),
  );
});

const FIELD_VALUES: Record<string, fc.Arbitrary<unknown>> = {
  string: fc.string({ maxLength: 4 }),
  double: fc.nat(),
  bool: fc.boolean(),
  "map<string, string>": fc.constant({ env: "prod" }),
};

const TYPED_FIELDS = Object.entries(QUERY_FIELD_TYPES).filter(([, type]) =>
  type !== "dyn"
);

const arbTypedRecord = fc.record(
  Object.fromEntries(
    TYPED_FIELDS.map(([field, type]) => [field, FIELD_VALUES[type]]),
  ),
);

const arbOperand = fc.constantFrom(
  ...TYPED_FIELDS.map(([field]) => field),
  "tags.env",
  '"x"',
  "5",
  "5.0",
  "5u",
  "true",
  "null",
  "[1]",
  "[5u]",
  '["x"]',
  '{"env": "prod"}',
  "[size]",
  "[name, size]",
  "{size: 1}",
  '{"s": version}',
);

const arbOperator = fc.constantFrom(
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "in",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&&",
  "||",
);

function passesTypeCheck(expression: string): boolean {
  try {
    assertTypeChecks(env, expression, "--select");
    return true;
  } catch {
    return false;
  }
}

Deno.test("assertTypeChecks: an accepted expression over typed fields never fails for its types on a record", () => {
  fc.assert(
    fc.property(
      arbTypedRecord,
      arbOperand,
      arbOperator,
      arbOperand,
      (record, left, operator, right) => {
        const expression = `${left} ${operator} ${right}`;
        fc.pre(passesTypeCheck(expression));
        let failure = "";
        try {
          env.parse(expression)(record);
        } catch (error) {
          failure = String(error);
        }
        assertEquals(failure.includes("overload"), false, failure);
      },
    ),
    { numRuns: 1000 },
  );
});

Deno.test("assertTypeChecks: a mismatch is refused beside any nesting of ternaries over typed fields", () => {
  const { ternary } = fc.letrec<{ ternary: string; branch: string }>((tie) => ({
    ternary: fc.tuple(tie("branch"), tie("branch")).map(([a, b]) =>
      `(isLatest ? ${a} : ${b})`
    ),
    branch: fc.oneof(
      { maxDepth: 3 },
      fc.constantFrom("name", "size", "streaming", "tags", "attributes"),
      tie("ternary"),
    ),
  }));
  fc.assert(
    fc.property(ternary, (expression) => {
      assertEquals(passesTypeCheck(expression), true, expression);
      const mismatched = `${expression} == null || name == 5`;
      assertEquals(passesTypeCheck(mismatched), false, mismatched);
    }),
  );
});

const arbSmallRecord = fc.record(
  Object.fromEntries(
    TYPED_FIELDS.map(([field, type]) => [
      field,
      type === "string"
        ? fc.constantFrom("x", "prod")
        : type === "double"
        ? fc.constantFrom(1, 5)
        : FIELD_VALUES[type],
    ]),
  ),
);

const arbAtom = fc.constantFrom(
  "name",
  "size",
  "version",
  "isLatest",
  "tags.env",
  '"x"',
  "1",
  "5",
  "5.0",
  "5u",
  "true",
  "null",
);

const arbShape = fc.constantFrom<(value: string) => string>(
  (value) => value,
  (value) => `[${value}]`,
  (value) => `[[${value}]]`,
  (value) => `{"s": ${value}}`,
  (value) => `{"s": [${value}]}`,
  (value) => `{${value}: 1}`,
);

function valueOn(record: Record<string, unknown>, expression: string): unknown {
  try {
    return env.parse(expression)(record);
  } catch {
    return undefined;
  }
}

Deno.test("assertTypeChecks: an equality or membership that holds on a record is never refused", () => {
  fc.assert(
    fc.property(
      arbSmallRecord,
      arbAtom,
      arbAtom,
      arbShape,
      fc.constantFrom<(a: string, b: string) => string>(
        (a, b) => `${a} == ${b}`,
        (a, b) => `${a} in [${b}]`,
        (a, b) => `${a} in [${b}, name]`,
      ),
      (record, a, b, shape, relate) => {
        const expression = relate(shape(a), shape(b));
        fc.pre(valueOn(record, expression) === true);
        assertEquals(passesTypeCheck(expression), true, expression);
      },
    ),
    { numRuns: 1000 },
  );
});

Deno.test("assertTypeChecks: a map key, list concatenation or list index that evaluates on a record is never refused", () => {
  fc.assert(
    fc.property(
      arbSmallRecord,
      arbAtom,
      arbAtom,
      fc.constantFrom<(a: string, b: string) => string>(
        (a, b) => `${a} in {${b}: true} ? 1 : null`,
        (a, b) => `[${a}] + [${b}]`,
        (a, b) => `[${b}, 2, 3, 4, 5, 6][${a}]`,
      ),
      (record, a, b, combine) => {
        const expression = combine(a, b);
        const value = valueOn(record, expression);
        fc.pre(value !== undefined && value !== null);
        assertEquals(passesTypeCheck(expression), true, expression);
      },
    ),
    { numRuns: 1000 },
  );
});

Deno.test("assertTypeChecks: where a refusal advises dyn(), taking the advice passes and evaluates", () => {
  fc.assert(
    fc.property(
      arbTypedRecord,
      arbOperand,
      fc.constantFrom("==", "!=", "in", "<", "+", "%"),
      arbOperand,
      (record, left, operator, right) => {
        let refusal = "";
        try {
          assertTypeChecks(env, `${left} ${operator} ${right}`, "--select");
        } catch (error) {
          refusal = String(error);
        }
        fc.pre(refusal.includes("dyn("));
        const advised = `dyn(${left}) ${operator} ${right}`;
        assertEquals(passesTypeCheck(advised), true, advised);
        assertEquals(typeof valueOn(record, advised), "boolean", advised);
      },
    ),
    { numRuns: 500 },
  );
});

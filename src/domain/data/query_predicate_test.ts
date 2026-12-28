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
import { Environment } from "cel-js";
import { UserError } from "../errors.ts";
import {
  assertTypeChecks,
  type ASTNode,
  buildSpecNameFallback,
  calledModelFunctions,
  collectLatestRunWorkflows,
  collectModelReferences,
  collectRootIdentifiers,
  extractIntegerEquality,
  extractModelCall,
  extractModelNameEquality,
  extractStringEquality,
  extractTypeTagEquality,
  extractWorkflowRunIdLatestRun,
  isLatestOnlyRunQuery,
  MAX_MODEL_REFERENCES,
  predicateConstrainsName,
  QUERY_FIELDS,
  referencesAttributes,
  referencesContent,
  selectReadsContent,
  validateFieldReferences,
} from "./query_predicate.ts";

const env = new Environment({
  unlistedVariablesAreDyn: true,
  homogeneousAggregateLiterals: false,
});

function ast(expr: string): ASTNode {
  return env.parse(expr).ast as ASTNode;
}

function specNamePredicateOf(node: ASTNode): string | null {
  return buildSpecNameFallback(node)?.specNamePredicate ?? null;
}

Deno.test("extractModelNameEquality: simple equality", () => {
  assertEquals(extractModelNameEquality(ast('modelName == "foo"')), "foo");
});

Deno.test("extractModelNameEquality: reversed operand order", () => {
  assertEquals(extractModelNameEquality(ast('"bar" == modelName')), "bar");
});

Deno.test("extractModelNameEquality: nested in AND", () => {
  assertEquals(
    extractModelNameEquality(ast('modelName == "m1" && specName == "s1"')),
    "m1",
  );
});

Deno.test("extractModelNameEquality: deeply nested AND", () => {
  assertEquals(
    extractModelNameEquality(
      ast('size > 100 && modelName == "deep" && specName == "s"'),
    ),
    "deep",
  );
});

Deno.test("extractModelNameEquality: OR returns null", () => {
  assertEquals(
    extractModelNameEquality(ast('modelName == "a" || modelName == "b"')),
    null,
  );
});

Deno.test("extractModelNameEquality: no modelName returns null", () => {
  assertEquals(
    extractModelNameEquality(ast('specName == "result"')),
    null,
  );
});

Deno.test("extractModelNameEquality: modelName compared to non-literal returns null", () => {
  assertEquals(
    extractModelNameEquality(ast("modelName == specName")),
    null,
  );
});

Deno.test("extractModelNameEquality: true literal returns null", () => {
  assertEquals(extractModelNameEquality(ast("true")), null);
});

Deno.test("extractModelNameEquality: false literal returns null", () => {
  assertEquals(extractModelNameEquality(ast("false")), null);
});

Deno.test("selectReadsContent: true for content or contentEncoding at root", () => {
  assertEquals(selectReadsContent(ast("content")), true);
  assertEquals(selectReadsContent(ast("contentEncoding")), true);
  assertEquals(
    selectReadsContent(
      ast('{"content": content, "contentEncoding": contentEncoding}'),
    ),
    true,
  );
});

Deno.test("selectReadsContent: false for other fields and string literals", () => {
  assertEquals(selectReadsContent(ast("name")), false);
  assertEquals(selectReadsContent(ast("attributes.content")), false);
  assertEquals(selectReadsContent(ast('"content"')), false);
});

Deno.test("extractStringEquality: finds the named field among AND conjuncts", () => {
  assertEquals(
    extractStringEquality(
      ast('modelName == "m" && specName == "s"'),
      "specName",
    ),
    "s",
  );
});

Deno.test("extractStringEquality: ignores a non-string literal", () => {
  assertEquals(extractStringEquality(ast("specName == 3"), "specName"), null);
});

Deno.test("extractIntegerEquality: finds an int literal among AND conjuncts in either operand order", () => {
  assertEquals(
    extractIntegerEquality(ast('name == "log" && version == 279'), "version"),
    279,
  );
  assertEquals(
    extractIntegerEquality(ast('7 == version && name == "log"'), "version"),
    7,
  );
});

Deno.test("extractIntegerEquality: leaves a double, a string, an unsafe int, an OR or a negation in CEL", () => {
  for (
    const expr of [
      "version == 3.0",
      'version == "3"',
      "version == 9007199254740993",
      'version == 3 || name == "log"',
      "!(version == 3)",
      "version >= 3",
      "specName == 3",
    ]
  ) {
    assertEquals(extractIntegerEquality(ast(expr), "version"), null, expr);
  }
});

Deno.test('extractTypeTagEquality: reads tags.type, tags["type"] and dataType equalities (swamp-club#4177)', () => {
  for (
    const expr of [
      'tags.type == "agent-session"',
      'tags["type"] == "agent-session"',
      '"agent-session" == tags.type',
      'dataType == "agent-session"',
      'name == "x" && tags.type == "agent-session"',
    ]
  ) {
    assertEquals(extractTypeTagEquality(ast(expr)), "agent-session", expr);
  }
});

Deno.test("extractTypeTagEquality: leaves an empty literal, another tag, an OR or a negation in CEL (swamp-club#4177)", () => {
  for (
    const expr of [
      'tags.type == ""',
      'dataType == ""',
      'tags.kind == "agent-session"',
      'other.type == "agent-session"',
      'tags.type == "a" || name == "b"',
      '!(tags.type == "a")',
      'tags.type != "a"',
      "tags.type == 3",
    ]
  ) {
    assertEquals(extractTypeTagEquality(ast(expr)), null, expr);
  }
});

Deno.test("buildSpecNameFallback: swaps a lone name equality", () => {
  assertEquals(
    specNamePredicateOf(ast('name == "classification"')),
    'specName == "classification"',
  );
});

Deno.test("buildSpecNameFallback: keeps the workflow scoping conjuncts", () => {
  assertEquals(
    specNamePredicateOf(
      ast(
        'workflowRunId == "run-1" && jobName == "j" && stepName == "s" && "m" == modelName && name == "classification" && version == 3',
      ),
    ),
    'workflowRunId == "run-1" && jobName == "j" && stepName == "s" && modelName == "m" && specName == "classification" && version == 3',
  );
});

Deno.test("buildSpecNameFallback: drops conjuncts that are not simple equalities", () => {
  assertEquals(
    specNamePredicateOf(
      ast(
        'name == "x" && size > 10 && tags.env == "prod" && !(stepName == "s")',
      ),
    ),
    'specName == "x"',
  );
});

Deno.test("buildSpecNameFallback: quotes literals so they round-trip", () => {
  const fallback = specNamePredicateOf(ast('name == "a\\"b\'c"'));
  assertEquals(fallback, 'specName == "a\\"b\'c"');
  assertEquals(extractStringEquality(ast(fallback!), "specName"), "a\"b'c");
});

Deno.test("buildSpecNameFallback: null without a top-level name equality", () => {
  assertEquals(specNamePredicateOf(ast('modelName == "m"')), null);
  assertEquals(
    specNamePredicateOf(ast('name == "a" || name == "b"')),
    null,
  );
  assertEquals(specNamePredicateOf(ast('!(name == "a")')), null);
  assertEquals(specNamePredicateOf(ast('name.startsWith("a")')), null);
});

Deno.test("buildSpecNameFallback: null with two name equalities", () => {
  assertEquals(
    specNamePredicateOf(ast('name == "a" && name == "b"')),
    null,
  );
});

Deno.test("buildSpecNameFallback: null when specName is already referenced", () => {
  assertEquals(
    specNamePredicateOf(ast('name == "a" && specName != "b"')),
    null,
  );
});

Deno.test("buildSpecNameFallback: null when name is compared to a non-string", () => {
  assertEquals(specNamePredicateOf(ast("name == 3")), null);
});

Deno.test("buildSpecNameFallback: namePredicate keeps the same scope by name", () => {
  assertEquals(
    buildSpecNameFallback(
      ast('workflowRunId == "run-1" && name == "result" && tags.env == "prod"'),
    ),
    {
      specNamePredicate: 'workflowRunId == "run-1" && specName == "result"',
      namePredicate: 'workflowRunId == "run-1" && name == "result"',
      droppedConjuncts: true,
    },
  );
});

Deno.test("buildSpecNameFallback: droppedConjuncts is false when every conjunct is kept", () => {
  assertEquals(
    buildSpecNameFallback(
      ast('modelName == "m" && name == "x" && version == 2'),
    )
      ?.droppedConjuncts,
    false,
  );
});

Deno.test("collectLatestRunWorkflows: returns the literal argument", () => {
  assertEquals(
    collectLatestRunWorkflows(ast('workflowRunId == latestRun("deploy")')),
    ["deploy"],
  );
});

Deno.test("collectLatestRunWorkflows: returns each workflow once", () => {
  assertEquals(
    collectLatestRunWorkflows(
      ast(
        'workflowRunId == latestRun("a") || workflowRunId == latestRun("b") || workflowRunId == latestRun("a")',
      ),
    ),
    ["a", "b"],
  );
});

Deno.test("collectLatestRunWorkflows: finds calls under NOT, ternaries, lists, maps and macros", () => {
  for (
    const expr of [
      '!(workflowRunId == latestRun("w"))',
      'true ? workflowRunId == latestRun("w") : false',
      'workflowRunId in [latestRun("w")]',
      '{"k": latestRun("w")}.k == workflowRunId',
      'tags.all(k, workflowRunId == latestRun("w"))',
      'size(latestRun("w")) > 0',
    ]
  ) {
    assertEquals(collectLatestRunWorkflows(ast(expr)), ["w"], expr);
  }
});

Deno.test("collectLatestRunWorkflows: returns nothing when latestRun is not called", () => {
  assertEquals(
    collectLatestRunWorkflows(ast('name == "latestRun" && latestRun == 1')),
    [],
  );
});

Deno.test("collectLatestRunWorkflows: rejects an argument that is not one non-empty string literal", () => {
  for (
    const expr of [
      "workflowRunId == latestRun(workflowName)",
      "workflowRunId == latestRun()",
      'workflowRunId == latestRun("a", "b")',
      "workflowRunId == latestRun(1)",
      'workflowRunId == latestRun("")',
      'workflowRunId == latestRun(latestRun("a"))',
    ]
  ) {
    assertThrows(
      () => collectLatestRunWorkflows(ast(expr)),
      UserError,
      "string literal",
      expr,
    );
  }
});

Deno.test("collectLatestRunWorkflows: rejects the receiver form", () => {
  assertThrows(
    () => collectLatestRunWorkflows(ast('workflowRunId == "w".latestRun()')),
    UserError,
    'latestRun("<workflow>")',
  );
});

Deno.test("extractWorkflowRunIdLatestRun: equality in either operand order", () => {
  assertEquals(
    extractWorkflowRunIdLatestRun(ast('workflowRunId == latestRun("w")')),
    "w",
  );
  assertEquals(
    extractWorkflowRunIdLatestRun(ast('latestRun("w") == workflowRunId')),
    "w",
  );
});

Deno.test("extractWorkflowRunIdLatestRun: nested in AND", () => {
  assertEquals(
    extractWorkflowRunIdLatestRun(
      ast(
        'name == "out" && (stepName == "s" && workflowRunId == latestRun("w"))',
      ),
    ),
    "w",
  );
});

Deno.test("extractWorkflowRunIdLatestRun: never descends into OR or NOT", () => {
  for (
    const expr of [
      'workflowRunId == latestRun("w") || name == "out"',
      '!(workflowRunId == latestRun("w"))',
      'workflowRunId != latestRun("w")',
      'stepName == latestRun("w")',
      'workflowRunId == "run-1"',
    ]
  ) {
    assertEquals(extractWorkflowRunIdLatestRun(ast(expr)), null, expr);
  }
});

Deno.test("collectModelReferences: returns distinct literals in first-seen order", () => {
  assertEquals(
    collectModelReferences(
      ast('model("b") && (model("a") || !model("b")) && name == "x"'),
    ),
    ["b", "a"],
  );
});

Deno.test("collectModelReferences: finds calls inside ternaries and lists", () => {
  assertEquals(
    collectModelReferences(
      ast('(model("a") ? [model("b")] : []).size() > 0'),
    ),
    ["a", "b"],
  );
});

Deno.test("collectModelReferences: no model() calls yields an empty list", () => {
  assertEquals(collectModelReferences(ast('modelName == "model"')), []);
});

Deno.test("collectModelReferences: rejects an argument that is not one non-empty string literal", () => {
  for (
    const expr of [
      "model(name)",
      "model(1)",
      'model("a", "b")',
      "model()",
      'model("")',
    ]
  ) {
    assertThrows(
      () => collectModelReferences(ast(expr)),
      UserError,
      "one model name or definition id",
    );
  }
});

Deno.test("collectModelReferences: rejects the receiver form", () => {
  assertThrows(
    () => collectModelReferences(ast('"x".model()')),
    UserError,
    'write model("<model>")',
  );
});

Deno.test("collectModelReferences: caps the number of distinct models", () => {
  const atCap = Array.from(
    { length: MAX_MODEL_REFERENCES },
    (_, i) => `model("m${i}")`,
  ).join(" || ");
  assertEquals(collectModelReferences(ast(atCap)).length, MAX_MODEL_REFERENCES);
  // Repeats of one reference count once.
  assertEquals(
    collectModelReferences(ast(`${atCap} || model("m0")`)).length,
    MAX_MODEL_REFERENCES,
  );
  assertThrows(
    () => collectModelReferences(ast(`${atCap} || model("over")`)),
    UserError,
    `at most ${MAX_MODEL_REFERENCES} models`,
  );
});

Deno.test("extractModelCall: top-level and AND-nested model() only", () => {
  assertEquals(extractModelCall(ast('model("a")')), "a");
  assertEquals(extractModelCall(ast('name == "x" && model("a")')), "a");
  assertEquals(extractModelCall(ast('model("a") || model("b")')), null);
  assertEquals(extractModelCall(ast('!model("a")')), null);
  assertEquals(extractModelCall(ast('name == "x"')), null);
});

Deno.test("assertTypeChecks: passes a dyn expression and names the part and the overload of one calling an undefined function", () => {
  assertTypeChecks(
    env,
    "attributes.a.b == 1 && size(name) > 0",
    "query predicate",
  );
  const predicate = assertThrows(
    () => assertTypeChecks(env, "nosuchfn() == 1", "query predicate"),
    UserError,
  );
  assertStringIncludes(predicate.message, "Invalid query predicate");
  assertStringIncludes(predicate.message, "'nosuchfn()'");
  assertStringIncludes(predicate.message, 'Functions: latestRun("<workflow>")');
  assertEquals(predicate.message.includes("cannot read the clock"), false);
  const clock = assertThrows(
    () => assertTypeChecks(env, "now() > createdAt", "query predicate"),
    UserError,
  );
  assertStringIncludes(clock.message, "A query cannot read the clock");
  assertStringIncludes(
    assertThrows(
      () => assertTypeChecks(env, "now(1) == 1", "query predicate"),
      UserError,
    ).message,
    "A query cannot read the clock",
  );
  const select = assertThrows(
    () => assertTypeChecks(env, "name.nosuch()", "--select"),
    UserError,
  );
  assertStringIncludes(select.message, "Invalid --select");
  assertStringIncludes(select.message, "'dyn.nosuch()'");
});

function refusalOf(
  expression: string,
  part: "query predicate" | "--select" = "query predicate",
): string {
  return assertThrows(
    () => assertTypeChecks(env, expression, part),
    UserError,
    undefined,
    expression,
  ).message;
}

Deno.test("assertTypeChecks: names both types of a mismatch, also where a short-circuit would hide it", () => {
  const cases: [string, string][] = [
    ["name == 5", "no such overload: string == int"],
    ["name != 5", "no such overload: string != int"],
    ['size > "a"', "no such overload: double > string"],
    ['size > "a" || true', "no such overload: double > string"],
    ['name == 1 || name == "x"', "no such overload: string == int"],
    [
      "name.startsWith(1)",
      "found no matching overload for 'string.startsWith(int)'",
    ],
  ];
  for (const [expression, reason] of cases) {
    for (const part of ["query predicate", "--select"] as const) {
      assertStringIncludes(
        refusalOf(expression, part),
        `Invalid ${part}: ${reason}`,
      );
    }
  }
});

Deno.test("assertTypeChecks: reports an integer division or modulo by a literal zero anywhere in the expression", () => {
  const cases: [string, string][] = [
    ["1/0", "division by zero"],
    ["1/0 == 1", "division by zero"],
    ["1u/0u == 1u", "division by zero"],
    ["1 % 0 == 1", "modulo by zero"],
    ["1 / -0 == 1", "division by zero"],
    ['name == "x" && size > 1/0', "division by zero"],
    ["attributes.items.exists(i, i == 1/0)", "division by zero"],
  ];
  for (const [expression, reason] of cases) {
    assertStringIncludes(
      refusalOf(expression),
      `Invalid query predicate: ${reason}\n`,
    );
  }
  assertStringIncludes(refusalOf("1/0", "--select"), "Invalid --select");
  assertTypeChecks(env, "1.0/0.0 > 1.0 || 0/1 == 0", "query predicate");
});

Deno.test("assertTypeChecks: refuses a predicate that is not a bool, and leaves --select free to be any type", () => {
  const cases: [string, string][] = [
    ["name", "string"],
    ["size", "double"],
    ["5", "int"],
    ["null", "null"],
    ["[true]", "list<bool>"],
  ];
  for (const [expression, type] of cases) {
    assertStringIncludes(
      refusalOf(expression),
      `a predicate must evaluate to bool, not ${type}`,
    );
    assertTypeChecks(env, expression, "--select");
  }
  for (const expression of ["isLatest", "true", "attributes.enabled"]) {
    assertTypeChecks(env, expression, "query predicate");
  }
});

Deno.test("assertTypeChecks: passes a ternary over two field types, which evaluates", () => {
  assertTypeChecks(env, "(isLatest ? size : 1) == 5", "query predicate");
  assertTypeChecks(env, "isLatest ? name : null", "--select");
  assertTypeChecks(
    env,
    '(isLatest ? size : (streaming ? name : 1)) == 5 && name == "x"',
    "query predicate",
  );
});

Deno.test("assertTypeChecks: a ternary over two field types does not hide a mismatch beside it, inside a branch or in its condition", () => {
  for (
    const expression of [
      "(isLatest ? size : 1) == 5 || name == 5",
      '(isLatest ? size : name) == "x" && name == 5',
      "isLatest ? name : [name == 5]",
      "(name == 5 ? size : 1) == 5",
      "isLatest ? name : (streaming ? size : name == 5)",
    ]
  ) {
    assertStringIncludes(
      refusalOf(expression),
      "no such overload: string == int",
    );
  }
});

Deno.test("assertTypeChecks: integer arithmetic on size names the cast, and a clock call names a comparison that type-checks", () => {
  assertStringIncludes(refusalOf("size % 2 == 0"), "use int(size)");
  assertStringIncludes(refusalOf("1 + version == 2"), "int(version)");
  assertEquals(refusalOf("name == 5").includes("int(size)"), false);
  assertTypeChecks(env, "int(size) % 2 == 0", "query predicate");
  assertStringIncludes(
    refusalOf("now() > timestamp(createdAt)"),
    'compare timestamp(createdAt) against a timestamp("...") literal',
  );
  assertTypeChecks(
    env,
    'timestamp(createdAt) > timestamp("2020-01-01T00:00:00Z")',
    "query predicate",
  );
});

Deno.test("assertTypeChecks: a refused equality names dyn(), and a refusal that dyn() would not help does not", () => {
  const advice = "wrap one side in dyn(), e.g. dyn(name) != 5";
  for (
    const expression of [
      "name == 5",
      'isLatest != "yes"',
      "name in [5]",
      "5 in tags",
      "[name] == [5]",
    ]
  ) {
    assertStringIncludes(refusalOf(expression), advice);
  }
  for (
    const expression of [
      "size % 2 == 0",
      "name > 5",
      '"x" in name',
      "name + 5 == name",
      "nosuchfn(name)",
      "1/0 == 1",
      "name",
    ]
  ) {
    assertEquals(refusalOf(expression).includes("dyn("), false, expression);
  }
});

Deno.test("validateFieldReferences: unknown-field error names the query functions", () => {
  const error = assertThrows(
    () => validateFieldReferences(["nope"]),
    UserError,
  );
  assertStringIncludes(error.message, 'latestRun("<workflow>")');
  assertStringIncludes(error.message, 'model("<model name or definition id>")');
});

Deno.test("buildSpecNameFallback: keeps a model() scope, in both predicates", () => {
  const fallback = buildSpecNameFallback(
    ast('model("scanner") && name == "classification"'),
  );
  assertEquals(fallback, {
    specNamePredicate: 'model("scanner") && specName == "classification"',
    namePredicate: 'model("scanner") && name == "classification"',
    droppedConjuncts: false,
  });
});

Deno.test("QUERY_FIELDS: lifecycle is a field (swamp-club#3706)", () => {
  assertEquals(QUERY_FIELDS.has("lifecycle"), true);
});

Deno.test("buildSpecNameFallback: keeps a lifecycle equality (swamp-club#3706)", () => {
  assertEquals(
    specNamePredicateOf(ast('name == "server" && lifecycle == "active"')),
    'specName == "server" && lifecycle == "active"',
  );
});

Deno.test("QUERY_FIELDS: behaviorName is a field, behaviorId and behaviorType are not", () => {
  assertEquals(QUERY_FIELDS.has("behaviorName"), true);
  assertEquals(QUERY_FIELDS.has("behaviorId"), false);
  assertEquals(QUERY_FIELDS.has("behaviorType"), false);
  validateFieldReferences(["behaviorName"]);
  assertThrows(
    () => validateFieldReferences(["behaviourName"]),
    UserError,
    '"behaviourName"',
  );
});

Deno.test("collectModelReferences: behavior() and model() fill one set", () => {
  assertEquals(
    collectModelReferences(
      ast('behavior("a") && (model("a") || behavior("b"))'),
    ),
    ["a", "b"],
  );
  // behaviour() is not a synonym: it is not collected.
  assertEquals(collectModelReferences(ast('behaviour("a")')), []);
});

Deno.test("collectModelReferences: malformed behavior() calls name behavior", () => {
  assertThrows(
    () => collectModelReferences(ast("behavior(name)")),
    UserError,
    'behavior() takes one behavior name or definition id as a string literal, e.g. behavior("my-behavior")',
  );
  assertThrows(
    () => collectModelReferences(ast('"x".behavior()')),
    UserError,
    'behavior() takes the behavior as its argument: write behavior("<behavior>")',
  );
});

Deno.test("collectModelReferences: the reference cap counts both spellings and names what was typed", () => {
  const refs = (fn: (i: number) => string) =>
    Array.from({ length: MAX_MODEL_REFERENCES + 1 }, (_, i) => fn(i)).join(
      " || ",
    );
  assertThrows(
    () => collectModelReferences(ast(refs((i) => `behavior("m${i}")`))),
    UserError,
    `at most ${MAX_MODEL_REFERENCES} behaviors with behavior(); this one names ${
      MAX_MODEL_REFERENCES + 1
    }.`,
  );
  assertThrows(
    () => collectModelReferences(ast(refs((i) => `model("m${i}")`))),
    UserError,
    `at most ${MAX_MODEL_REFERENCES} models with model(); this one names ${
      MAX_MODEL_REFERENCES + 1
    }.`,
  );
  assertThrows(
    () =>
      collectModelReferences(
        ast(refs((i) => i % 2 ? `model("m${i}")` : `behavior("m${i}")`)),
      ),
    UserError,
    "with model() and behavior()",
  );
});

Deno.test("calledModelFunctions: lists the spellings called, malformed calls included", () => {
  assertEquals(calledModelFunctions(ast('name == "x"')), []);
  assertEquals(calledModelFunctions(ast("behavior(name)")), ["behavior"]);
  assertEquals(
    calledModelFunctions(ast('behavior("a") || model("b")')),
    ["model", "behavior"],
  );
});

Deno.test("extractModelCall: a top-level behavior() conjunct pushes down", () => {
  assertEquals(extractModelCall(ast('behavior("a") && name == "x"')), "a");
  assertEquals(extractModelCall(ast('behavior("a") || name == "x"')), null);
});

Deno.test("extractModelNameEquality: behaviorName pushes down, first conjunct of either spelling wins", () => {
  assertEquals(extractModelNameEquality(ast('behaviorName == "a"')), "a");
  assertEquals(
    extractModelNameEquality(ast('behaviorName == "a" && modelName == "b"')),
    "a",
  );
  assertEquals(
    extractModelNameEquality(ast('modelName == "a" && behaviorName == "b"')),
    "a",
  );
  assertEquals(
    extractModelNameEquality(ast('behaviorName == "a" || name == "b"')),
    null,
  );
});

Deno.test("buildSpecNameFallback: keeps behaviorName and behavior() scopes as typed", () => {
  assertEquals(
    specNamePredicateOf(ast('behaviorName == "m" && name == "x"')),
    'behaviorName == "m" && specName == "x"',
  );
  assertEquals(
    specNamePredicateOf(ast('behavior("m") && name == "x"')),
    'behavior("m") && specName == "x"',
  );
  assertEquals(
    specNamePredicateOf(ast('model("m") && name == "x"')),
    'model("m") && specName == "x"',
  );
});

Deno.test("validateFieldReferences: the unknown-field message lists behavior()", () => {
  assertThrows(
    () => validateFieldReferences(["bogus"]),
    UserError,
    'model("<model name or definition id>"), behavior("<behavior name or definition id>")',
  );
});

function rootsOf(expr: string): string[] {
  return [...new Set(collectRootIdentifiers(ast(expr)))].sort();
}

Deno.test("collectRootIdentifiers: a macro's bound name is not a root inside its body", () => {
  for (
    const expr of [
      'attributes.components.exists(c, c.name == "openssl")',
      "attributes.components.all(c, has(c.name))",
      'attributes.components.exists_one(c, c.name == "openssl")',
      'attributes.components.filter(c, c.name == "openssl")',
      "attributes.components.map(c, c.name)",
      'attributes.components.map(c, c.name != "", c.version)',
    ]
  ) {
    assertEquals(rootsOf(expr), ["attributes"], expr);
  }
});

Deno.test("collectRootIdentifiers: a macro still collects its receiver", () => {
  assertEquals(rootsOf('tags.exists(k, k == "env")'), ["tags"]);
  assertEquals(
    rootsOf('modelName == "golden" && size(attributes.c.filter(x, x > 1)) > 0'),
    ["attributes", "modelName"],
  );
});

Deno.test("collectRootIdentifiers: other roots inside a macro body are still collected", () => {
  assertEquals(
    rootsOf("attributes.components.exists(c, bogus == c.name)"),
    ["attributes", "bogus"],
  );
  assertEquals(
    rootsOf("tags.exists(k, content.contains(k))"),
    ["content", "tags"],
  );
});

Deno.test("collectRootIdentifiers: a bound name used outside its macro is a root", () => {
  assertEquals(
    rootsOf('tags.exists(c, c == "x") && c == "y"'),
    ["c", "tags"],
  );
  assertEquals(
    rootsOf('[c].exists(c, c == "x")'),
    ["c"],
  );
});

Deno.test("collectRootIdentifiers: nested macros scope each binder to its own body", () => {
  assertEquals(
    rootsOf("attributes.a.exists(x, x.b.exists(y, y == x.c))"),
    ["attributes"],
  );
  assertEquals(
    rootsOf("attributes.a.exists(x, x.b.exists(y, y == x)) && y == 1"),
    ["attributes", "y"],
  );
  assertEquals(
    rootsOf("attributes.a.exists(x, x > 0) && attributes.b.all(x, x > 0)"),
    ["attributes"],
  );
});

Deno.test("collectRootIdentifiers: a binder named like a field shadows it only inside the body", () => {
  assertEquals(rootsOf('tags.exists(content, content == "a")'), ["tags"]);
  assertEquals(
    rootsOf('tags.exists(content, content == "a") || content == "b"'),
    ["content", "tags"],
  );
  assertEquals(
    referencesContent(ast('tags.exists(content, content == "a")')),
    false,
  );
  assertEquals(
    referencesContent(
      ast('tags.exists(content, content == "a") || content.contains("b")'),
    ),
    true,
  );
  assertEquals(
    referencesAttributes(ast("tags.exists(k, attributes[k] == 1)")),
    true,
  );
});

Deno.test("collectRootIdentifiers: a method that binds nothing collects every argument", () => {
  assertEquals(rootsOf("name.contains(x)"), ["name", "x"]);
  assertEquals(rootsOf("name.startsWith(modelName)"), ["modelName", "name"]);
});

Deno.test("validateFieldReferences: accepts list macros over query fields", () => {
  for (
    const expr of [
      'modelName == "golden-gce" && attributes.components.exists(c, c.name == "openssl")',
      'attributes.components.all(c, c.version != "")',
      'tags.exists_one(k, k == "env")',
      'size(attributes.components.filter(c, c.name == "zlib")) > 0',
      'attributes.components.map(c, c.name).exists(n, n == "openssl")',
      "attributes.a.exists(x, x.b.exists(y, y == x.c))",
    ]
  ) {
    validateFieldReferences(collectRootIdentifiers(ast(expr)));
  }
});

Deno.test("validateFieldReferences: still rejects an unknown field inside a macro body", () => {
  assertThrows(
    () =>
      validateFieldReferences(
        collectRootIdentifiers(
          ast("attributes.components.exists(c, bogus == c.name)"),
        ),
      ),
    UserError,
    'Unknown field "bogus"',
  );
  assertThrows(
    () =>
      validateFieldReferences(
        collectRootIdentifiers(ast('tags.exists(c, c == "x") && c == "y"')),
      ),
    UserError,
    'Unknown field "c"',
  );
});

Deno.test("collectRootIdentifiers: cel.bind binds its name in the body and skips the cel namespace", () => {
  assertEquals(rootsOf("cel.bind(v, attributes.version, v > 1)"), [
    "attributes",
  ]);
  assertEquals(
    rootsOf("cel.bind(v, attributes.components, size(v) == 1)"),
    ["attributes"],
  );
  assertEquals(
    rootsOf('cel.bind(v, 1, cel.bind(w, v + 1, w == 2 && name == "x"))'),
    ["name"],
  );
});

Deno.test("collectRootIdentifiers: cel.bind collects its init outside the binding", () => {
  assertEquals(rootsOf("cel.bind(v, v, v)"), ["v"]);
  assertEquals(rootsOf('cel.bind(name, name, name == "x")'), ["name"]);
  assertEquals(rootsOf("cel.bind(v, 1, v == 1) && v == 2"), ["v"]);
});

Deno.test("collectRootIdentifiers: cel.bind composes with list macros", () => {
  assertEquals(
    rootsOf('cel.bind(cs, attributes.components, cs.exists(c, c.name == "a"))'),
    ["attributes"],
  );
  assertEquals(
    rootsOf(
      "attributes.components.exists(c, cel.bind(n, c.name, n == tags.x))",
    ),
    ["attributes", "tags"],
  );
});

Deno.test("collectRootIdentifiers: a cel.bind binder named like a field shadows it only in the body", () => {
  assertEquals(rootsOf('cel.bind(content, "x", content == "x")'), []);
  assertEquals(
    rootsOf('cel.bind(content, "x", content == "x") || content == "y"'),
    ["content"],
  );
  assertEquals(
    referencesContent(ast('cel.bind(content, "x", content == "x")')),
    false,
  );
  assertEquals(
    referencesContent(ast("cel.bind(v, content.size(), v > 0)")),
    true,
  );
  assertEquals(
    referencesAttributes(ast("cel.bind(v, 1, attributes.n == v)")),
    true,
  );
});

Deno.test("collectRootIdentifiers: a malformed or shadowed cel.bind still reports cel", () => {
  assertEquals(rootsOf("cel"), ["cel"]);
  assertEquals(rootsOf("cel.x == 1"), ["cel"]);
  assertEquals(rootsOf("cel.bind(v, 1)"), ["cel", "v"]);
  assertEquals(rootsOf("cel.other(v, 1, v == 1)"), ["cel", "v"]);
  assertEquals(
    rootsOf("tags.exists(cel, cel.bind(v, 1, v == 1))"),
    ["tags", "v"],
  );
});

Deno.test("validateFieldReferences: accepts cel.bind and still rejects unknown fields in its init or body", () => {
  for (
    const expr of [
      "cel.bind(v, attributes.version, v > 1)",
      'cel.bind(cs, attributes.components, cs.exists(c, c.name == "a"))',
      'cel.bind(v, 1, cel.bind(w, v + 1, w == 2 && name == "x"))',
    ]
  ) {
    validateFieldReferences(collectRootIdentifiers(ast(expr)));
  }
  assertThrows(
    () =>
      validateFieldReferences(
        collectRootIdentifiers(ast("cel.bind(v, bogus, v > 1)")),
      ),
    UserError,
    'Unknown field "bogus"',
  );
  assertThrows(
    () =>
      validateFieldReferences(
        collectRootIdentifiers(ast("cel.bind(v, 1, v == bogus)")),
      ),
    UserError,
    'Unknown field "bogus"',
  );
  assertThrows(
    () => validateFieldReferences(collectRootIdentifiers(ast("cel.x == 1"))),
    UserError,
    'Unknown field "cel"',
  );
});

Deno.test("predicateConstrainsName: a top-level name equality or name list constrains the name", () => {
  for (
    const predicate of [
      'name == "run-1"',
      '"run-1" == name',
      'modelType == "@ns/workers" && name == "run-1"',
      'name in ["run-1", "run-2"] && modelType == "@ns/workers"',
    ]
  ) {
    assertEquals(predicateConstrainsName(ast(predicate)), true, predicate);
  }
});

Deno.test("predicateConstrainsName: no top-level name condition does not constrain it", () => {
  for (
    const predicate of [
      'modelType == "@ns/workers"',
      'name == "a" || name == "b"',
      '!(name == "a")',
      'name != "a"',
      'name.startsWith("run")',
      "name == 1",
      'name in ["a", attributes.x]',
    ]
  ) {
    assertEquals(predicateConstrainsName(ast(predicate)), false, predicate);
  }
});

Deno.test("predicateConstrainsName: naming the spec anywhere turns it off", () => {
  for (
    const predicate of [
      'name == "a" && specName == "run"',
      'name == "a" && (specName == "run" || specName == "host")',
      'name == "a" && tags.specName == "run"',
      'name == "a" && tags["specName"] == "run"',
      'name == "a" && tags.exists(k, k == "x") && tags.specName != ""',
    ]
  ) {
    assertEquals(predicateConstrainsName(ast(predicate)), false, predicate);
  }
  assertEquals(
    predicateConstrainsName(ast('name == "a" && tags.env == "prod"')),
    true,
  );
});

Deno.test("predicateConstrainsName: a history read turns it off", () => {
  for (
    const predicate of [
      'name == "a" && version >= 0',
      'name == "a" && version == 2',
      'name == "a" && isLatest == false',
    ]
  ) {
    assertEquals(predicateConstrainsName(ast(predicate)), false, predicate);
  }
});

Deno.test("isLatestOnlyRunQuery: uses unbound fields and the history opt-in rules", () => {
  const run = 'workflowRunId == "old"';
  for (
    const expr of [
      run,
      'workflowRunId == latestRun("deploy")',
      run + ' && attributes.version == "isLatest"',
    ]
  ) {
    assertEquals(isLatestOnlyRunQuery(ast(expr)), true, expr);
  }
  for (
    const expr of [
      'name == "workflowRunId"',
      'attributes.workflowRunId == "old"',
      "[1].exists(workflowRunId, workflowRunId == 1)",
      run + " && version >= 0",
      run + " && !isLatest",
    ]
  ) {
    assertEquals(isLatestOnlyRunQuery(ast(expr)), false, expr);
  }
});

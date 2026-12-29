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

// every assertion is set equality, never containment, so an extraction that
// matches nothing fails loudly; cel-js built-ins come from the library, so a
// dependency bump fails until it is classified

import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  isCommentLine,
  productionSourceFiles,
  repoRelative,
  ROOT,
  SRC_DIR,
} from "./arch_fitness_helpers.ts";
import {
  LATEST_RUN_FUNCTION,
  MODEL_FUNCTIONS,
} from "../src/domain/data/query_predicate.ts";
import {
  FORMAT_FUNCTION_SIGNATURE,
  FORMAT_IN_ZONE_FUNCTION_SIGNATURE,
  NOW_FUNCTION_SIGNATURE,
} from "../src/domain/expressions/cel_clock.ts";
import { LITERAL_FUNCTION_SIGNATURE } from "../src/domain/expressions/cel_grammar.ts";
import {
  createExtensionCelEnvironment,
  createInternalCelEnvironment,
} from "../src/infrastructure/cel/cel_evaluator.ts";
import { createQueryEnvironment } from "../src/domain/data/data_query_service.ts";
import { typedQueryEnvironment } from "../src/domain/data/query_field_types.ts";
import { queryViewEnvironment } from "../src/infrastructure/cel/query_view.ts";
import {
  classifyPositions,
  type Disposition,
  equalityTypes,
  functionRefusalSignatures,
  INTERNAL_FUNCTION_SIGNATURES,
  isSecretCapableType,
  parseSignature,
  qualifiedName,
  QUERY_VIEW_FUNCTION_SIGNATURES,
  SECRET_TYPE_NAME,
  secretCapableBuiltins,
  specialDispositionNames,
  SWAMP_FUNCTION_SIGNATURES,
  SWAMP_NAMESPACE_TYPES,
  SWAMP_OPERATOR_SIGNATURES,
  TYPED_VAULT_FUNCTION_SIGNATURES,
  TYPED_VAULT_NAMESPACE_TYPES,
  typeNamesInDefinitions,
} from "../src/infrastructure/cel/cel_js_secret_refusal_inventory.ts";

type Bindings = ReadonlyMap<string, readonly string[]>;

/**
 * `fn` is the loop variable data_query_service.ts registers the model functions
 * with; a ${fn} in another file is unknown there and fails the test
 */
const REGISTERING_FILES: ReadonlyMap<string, Bindings> = new Map([
  [
    "src/domain/data/data_query_service.ts",
    new Map([
      ["LATEST_RUN_FUNCTION", [LATEST_RUN_FUNCTION]],
      ["fn", [...MODEL_FUNCTIONS]],
    ]),
  ],
  [
    "src/domain/expressions/cel_clock.ts",
    new Map([
      ["NOW_FUNCTION_SIGNATURE", [NOW_FUNCTION_SIGNATURE]],
      ["FORMAT_FUNCTION_SIGNATURE", [FORMAT_FUNCTION_SIGNATURE]],
      [
        "FORMAT_IN_ZONE_FUNCTION_SIGNATURE",
        [FORMAT_IN_ZONE_FUNCTION_SIGNATURE],
      ],
    ]),
  ],
  [
    "src/domain/expressions/cel_grammar.ts",
    new Map([["LITERAL_FUNCTION_SIGNATURE", [LITERAL_FUNCTION_SIGNATURE]]]),
  ],
  [
    "src/infrastructure/cel/cel_evaluator.ts",
    new Map([["LITERAL_FUNCTION_SIGNATURE", [LITERAL_FUNCTION_SIGNATURE]]]),
  ],
]);

/**
 * these register signatures computed from the inventory, which no source scan
 * can read; the production half proves what they register instead
 */
const INVENTORY_REGISTRARS: readonly string[] = [
  "src/infrastructure/cel/secret_registrations.ts",
];

/** its overloads serve check() alone, so no value, secret or not, reaches them */
const CHECK_ONLY_REGISTRARS: readonly string[] = [
  "src/domain/data/query_field_types.ts",
];

const METHODS = ["registerFunction", "registerOperator", "registerType"];
const REGISTRATION = new RegExp(`\\b(?:${METHODS.join("|")})\\(`);

function withoutCommentLines(source: string): string {
  return source.split("\n").filter((line) => !isCommentLine(line)).join("\n");
}

function expandTemplate(template: string, bindings: Bindings): string[] {
  const match = /\$\{(\w+)\}/.exec(template);
  if (match === null) return [template];
  const values = bindings.get(match[1]);
  if (values === undefined) {
    throw new Error(`Unknown placeholder in a registration: ${match[0]}`);
  }
  return values.flatMap((value) =>
    expandTemplate(template.replace(match[0], value), bindings)
  );
}

/**
 * every call is matched, and an argument in any form other than a string
 * literal, expanded template or known constant throws, so a registration cannot
 * hide
 */
function registeredSignatures(
  source: string,
  method: string,
  bindings: Bindings,
): string[] {
  const text = withoutCommentLines(source);
  const out = new Set<string>();
  for (const call of text.matchAll(new RegExp(`\\b${method}\\(`, "g"))) {
    const rest = text.slice(call.index);
    const argument = new RegExp(
      `^${method}\\(\\s*(?:"([^"]+)"|\`([^\`]+)\`|([A-Za-z_][A-Za-z0-9_]*)\\s*[,)])`,
    ).exec(rest);
    if (argument === null) {
      throw new Error(
        `Unreadable registration argument: ${rest.slice(0, 40)}... ` +
          "(use a double-quoted literal, a template over the exported " +
          "constants, or a bare constant)",
      );
    }
    const [, literal, template, constant] = argument;
    if (literal !== undefined) out.add(literal);
    else if (template !== undefined) {
      for (const expanded of expandTemplate(template, bindings)) {
        out.add(expanded);
      }
    } else {
      const values = bindings.get(constant);
      if (values === undefined) {
        throw new Error(`Unknown constant in a registration: ${constant}`);
      }
      for (const value of values) out.add(value);
    }
  }
  return [...out].sort();
}

async function registeredAcrossFiles(method: string): Promise<string[]> {
  const out = new Set<string>();
  for (const [path, bindings] of REGISTERING_FILES) {
    const source = await Deno.readTextFile(join(ROOT, path));
    for (const signature of registeredSignatures(source, method, bindings)) {
      out.add(signature);
    }
  }
  return [...out].sort();
}

Deno.test("REGISTERING_FILES equals the production files under src/ that register with cel-js", async () => {
  const found: string[] = [];
  for await (const file of productionSourceFiles(SRC_DIR)) {
    const rel = repoRelative(file);
    // Test helpers register on test environments; nothing else is skipped,
    // so the refusal inventory itself would be caught if it ever registered.
    if (rel.endsWith("_test_helpers.ts")) continue;
    const source = withoutCommentLines(await Deno.readTextFile(file));
    if (REGISTRATION.test(source)) found.push(rel);
  }
  assertEquals(
    found.sort(),
    [
      ...REGISTERING_FILES.keys(),
      ...INVENTORY_REGISTRARS,
      ...CHECK_ONLY_REGISTRARS,
    ].sort(),
    "A production file calls registerFunction, registerOperator or " +
      "registerType but is not scanned. If the call is on a cel-js " +
      "Environment, add the file to REGISTERING_FILES and give each of its " +
      "secret-capable positions a disposition in the inventory; if it is " +
      "another registry's method of the same name, narrow REGISTRATION.",
  );
});

Deno.test("SWAMP_FUNCTION_SIGNATURES equals what the internal environment and the query view register", async () => {
  assertEquals(
    await registeredAcrossFiles("registerFunction"),
    [...SWAMP_FUNCTION_SIGNATURES].sort(),
    "Every function swamp registers must be in SWAMP_FUNCTION_SIGNATURES, " +
      "and every listed signature must be registered. A new registration " +
      "needs a disposition for each string, dyn or list parameter.",
  );
});

Deno.test("SWAMP_OPERATOR_SIGNATURES equals the operators the internal environment registers", async () => {
  assertEquals(
    await registeredAcrossFiles("registerOperator"),
    [...SWAMP_OPERATOR_SIGNATURES].sort(),
  );
  for (const signature of SWAMP_OPERATOR_SIGNATURES) {
    const operands = signature.split(/ [^ ]+ /);
    assertEquals(
      operands.some(isSecretCapableType),
      false,
      `${signature} has a secret-capable operand and needs a refusal`,
    );
  }
});

Deno.test("SWAMP_NAMESPACE_TYPES equals the receiver types the internal environment registers", async () => {
  assertEquals(
    await registeredAcrossFiles("registerType"),
    [...SWAMP_NAMESPACE_TYPES, ...TYPED_VAULT_NAMESPACE_TYPES].sort(),
  );
});

Deno.test("every secret-capable position of a cel-js built-in and of a swamp registration has a disposition", () => {
  const builtins = secretCapableBuiltins(createExtensionCelEnvironment()).map(
    (fn) => fn.signature,
  );
  assertEquals(builtins.length, 57);
  const counts: Record<Disposition, number> = {
    refusal: 0,
    "named-delivery": 0,
    "argument-walk": 0,
    container: 0,
    "type-name": 0,
  };
  for (const signature of [...builtins, ...SWAMP_FUNCTION_SIGNATURES]) {
    for (const position of classifyPositions(signature)) {
      counts[position.disposition]++;
    }
  }
  assertEquals(counts, {
    refusal: 85,
    "named-delivery": 6,
    "argument-walk": 4,
    container: 16,
    "type-name": 1,
  });
  // Pins: when one changes, the failure prints the new number, and the
  // change is a decision to record in the inventory, not a number to copy.
  assertEquals(functionRefusalSignatures(builtins).length, 56);
  assertEquals(
    functionRefusalSignatures([...SWAMP_FUNCTION_SIGNATURES]).length,
    55,
  );
  assertEquals(
    functionRefusalSignatures(INTERNAL_FUNCTION_SIGNATURES).length,
    49,
  );
  assertEquals(
    functionRefusalSignatures(QUERY_VIEW_FUNCTION_SIGNATURES).length,
    3,
  );
});

function definedFunctions(
  env: ReturnType<typeof createInternalCelEnvironment>,
): string[] {
  return env.getDefinitions().functions.map((fn) => fn.signature).sort();
}

Deno.test("production half: with typed secrets on, the internal environment defines exactly the function refusals the inventory yields for it", () => {
  const swamp = new Set(SWAMP_FUNCTION_SIGNATURES);
  const builtins = secretCapableBuiltins(createExtensionCelEnvironment())
    .map((fn) => fn.signature)
    .filter((signature) => !swamp.has(signature));
  const expected = [
    ...functionRefusalSignatures(builtins),
    ...functionRefusalSignatures(INTERNAL_FUNCTION_SIGNATURES),
    ...functionRefusalSignatures(TYPED_VAULT_FUNCTION_SIGNATURES),
  ].sort();
  assertEquals(expected.length, 108);
  const secretBearing = definedFunctions(
    createInternalCelEnvironment(),
  ).filter((signature) => {
    const parsed = parseSignature(signature);
    // cel-js registers type(Secret) itself when the type is registered.
    if (qualifiedName(parsed) === "type") return false;
    return parsed.receiverType === SECRET_TYPE_NAME ||
      parsed.params.includes(SECRET_TYPE_NAME);
  });
  assertEquals(secretBearing, expected);
});

Deno.test("production half: the query view's environment defines exactly the function refusals the inventory yields for the query service's base and the query view's own functions (typed-secrets 4.3)", () => {
  const base = createQueryEnvironment();
  const swamp = new Set(SWAMP_FUNCTION_SIGNATURES);
  const builtins = secretCapableBuiltins(base)
    .map((fn) => fn.signature)
    .filter((signature) => !swamp.has(signature));
  const expected = [
    ...functionRefusalSignatures(builtins),
    ...functionRefusalSignatures(QUERY_VIEW_FUNCTION_SIGNATURES),
  ].sort();
  assertEquals(expected.length, 59);
  const secretBearing = definedFunctions(queryViewEnvironment(base)).filter(
    (signature) => {
      const parsed = parseSignature(signature);
      if (qualifiedName(parsed) === "type") return false;
      return parsed.receiverType === SECRET_TYPE_NAME ||
        parsed.params.includes(SECRET_TYPE_NAME);
    },
  );
  assertEquals(secretBearing, expected);
});

Deno.test("production half: the query service's base environment defines no Secret, so the raw query path has none", () => {
  const base = createQueryEnvironment();
  assertEquals(
    JSON.stringify(base.getDefinitions()).includes(SECRET_TYPE_NAME),
    false,
  );
  queryViewEnvironment(base);
  assertEquals(
    JSON.stringify(base.getDefinitions()).includes(SECRET_TYPE_NAME),
    false,
  );
});

Deno.test("CHECK_ONLY_REGISTRARS: the typed query environment leaves the environments queries evaluate in as they were, and refuses to evaluate its own overloads", () => {
  const base = createQueryEnvironment();
  for (const env of [base, queryViewEnvironment(base)]) {
    const before = JSON.stringify(env.getDefinitions());
    const typed = typedQueryEnvironment(env);
    assertEquals(JSON.stringify(env.getDefinitions()), before);
    assertEquals(env.check("name == 5").valid, true);
    assertEquals(typed.check("name == 5").valid, false);
    assertEquals(env.parse("size == 5")({ size: 5 }), true);
    assertThrows(
      () => typed.parse("size == 5")({ size: 5 }),
      Error,
      "only checks expressions",
    );
  }
});

Deno.test("production half: extension CEL defines no Secret", () => {
  assertEquals(
    JSON.stringify(createExtensionCelEnvironment().getDefinitions()).includes(
      SECRET_TYPE_NAME,
    ),
    false,
  );
});

Deno.test("EQUALITY_TYPES equals the type names cel-js uses in its own definitions", () => {
  assertEquals(
    typeNamesInDefinitions(createExtensionCelEnvironment()),
    [...equalityTypes([])].filter((t) => t !== "Secret").sort(),
    "A type cel-js names in a definition has no Secret == T refusal, or a " +
      "listed type is gone. Decide it in EQUALITY_TYPES.",
  );
});

Deno.test("every special disposition names a function that exists", () => {
  const names = new Set<string>();
  for (const fn of createExtensionCelEnvironment().getDefinitions().functions) {
    names.add(qualifiedName(parseSignature(fn.signature)));
  }
  for (const signature of SWAMP_FUNCTION_SIGNATURES) {
    names.add(qualifiedName(parseSignature(signature)));
  }
  const missing = specialDispositionNames().filter((name) => !names.has(name));
  assertEquals(
    missing,
    [],
    "A special disposition names a function neither cel-js nor swamp " +
      "registers; delete it or fix the name.",
  );
});

const STUB_BINDINGS: Bindings = new Map([
  ["fn", [...MODEL_FUNCTIONS]],
  ["LITERAL_FUNCTION_SIGNATURE", [LITERAL_FUNCTION_SIGNATURE]],
]);

Deno.test("registeredSignatures reads literals, templates and constants, and ignores a comment line", () => {
  const stub = [
    '// registerFunction "CelDataNamespace.notReal(string): dyn" in a comment',
    '// env.registerFunction("CelDataNamespace.commentedOut(string): dyn", f);',
    "    this.env.registerFunction(",
    '      "CelDataNamespace.latest(string, string): dyn",',
    "      () => {},",
    "    );",
    "    env.registerFunction(`${fn}(string): bool`, matchesModel);",
    "    env.registerFunction(LITERAL_FUNCTION_SIGNATURE, literal);",
    '    env.registerOperator("double + int", () => 1);',
  ].join("\n");
  assertEquals(
    registeredSignatures(stub, "registerFunction", STUB_BINDINGS),
    [
      "CelDataNamespace.latest(string, string): dyn",
      ...[...MODEL_FUNCTIONS].map((fn) => `${fn}(string): bool`),
      LITERAL_FUNCTION_SIGNATURE,
    ].sort(),
  );
  assertEquals(
    registeredSignatures(stub, "registerOperator", STUB_BINDINGS),
    ["double + int"],
  );
  assertThrows(
    () => registeredSignatures(stub, "registerFunction", new Map()),
    Error,
    "Unknown placeholder in a registration: ${fn}",
  );
});

Deno.test("registeredSignatures fails on a form it cannot read", () => {
  const read = (source: string) =>
    registeredSignatures(source, "registerFunction", STUB_BINDINGS);
  assertThrows(
    () => read("env.registerFunction(buildSignature(), f);"),
    Error,
    "Unreadable registration argument: registerFunction(buildSignature()",
  );
  assertThrows(
    () => read("env.registerFunction('single(string): dyn', f);"),
    Error,
    "Unreadable registration argument: registerFunction('single",
  );
  assertThrows(
    () => read("env.registerFunction(UNKNOWN_CONSTANT, f);"),
    Error,
    "Unknown constant in a registration: UNKNOWN_CONSTANT",
  );
});

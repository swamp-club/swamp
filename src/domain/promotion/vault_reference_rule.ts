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

import { z } from "zod";
import { UserError } from "../errors.ts";
import type { DefinitionData } from "../definitions/definition.ts";
import { matchSingleExpression } from "../expressions/expression_scanner.ts";
import {
  analyzeVaultCalls,
  type VaultCallAnalysis,
} from "../expressions/vault_call_syntax.ts";
import type { ModelDefinition } from "../models/model.ts";
import {
  findSensitiveArgumentValues,
  isSensitiveArgument,
} from "../models/sensitive_field_extractor.ts";
import {
  appendKey,
  chainReshapes,
  type ParseEffects,
  parseEffects,
  type ValueWithMetadata,
} from "../models/zod_field_metadata.ts";
import { getObjectShape, isRecordSchema } from "../models/zod_type_coercion.ts";
import type { PromotionItem } from "./promotion_item.ts";

export type BehaviorSchemas = Pick<
  ModelDefinition,
  "globalArguments" | "methods"
>;

type ArgumentsSchema = NonNullable<BehaviorSchemas["globalArguments"]>;

const ARGUMENT = String
  .raw`(?:'([^'"\`\\\r\n]+)'|"([^'"\`\\\r\n]+)"|([A-Za-z0-9_/-]+))`;

// closed, since the AST drops comments and the lexer misreads legacy quoting
const VAULT_GET = new RegExp(
  String.raw`^vault\.get\(\s*${ARGUMENT}\s*,\s*${ARGUMENT}\s*\)$`,
);

const DECLARATION_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "description",
  "properties",
  "items",
  "required",
  "additionalProperties",
]);

const INPUTS_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
]);

/** the paths that could carry a sensitive value in cleartext; never a value */
export function refusedSensitivePaths(
  item: PromotionItem,
  type: BehaviorSchemas | undefined,
): readonly string[] {
  if (item.kind !== "behavior") {
    throw new UserError(
      `The vault-reference rule reads a behavior and was given ${item.key}.`,
    );
  }
  if (type === undefined) return ["type"];
  const behavior = item.content as unknown as DefinitionData;
  const globals = globalsParse(type.globalArguments);
  const methodSchemas = Object.values(type.methods).map((m) => m.arguments);
  const globalSchemas = globals.schemas;
  const fillSchemas = globals.filledBy(
    methodSchemas.filter((schema) => !isRecordSchema(schema)),
  );
  const schemas = [...globalSchemas, ...methodSchemas, ...fillSchemas];
  const refused = new Set<string>();
  const refuse = (paths: readonly string[]) => {
    for (const path of paths) refused.add(path);
  };

  const reached = (candidates: readonly ArgumentsSchema[], name: string) =>
    candidates.some((schema) => isSensitiveArgument(schema, name));
  // a run fills a method argument from the global of its name, except for records
  refuse(refusedArguments(
    [
      {
        schemas: globalSchemas,
        judgedWhole: (name) =>
          globals.effectsOn(name).moves && reached(globalSchemas, name),
        anyMember: (name) => {
          const { changes, transforms } = globals.effectsOn(name);
          return changes || transforms;
        },
      },
      {
        schemas: fillSchemas,
        judgedWhole: (name) => {
          const { moves, transforms } = globals.effectsOn(name);
          return (moves || transforms) && reached(fillSchemas, name);
        },
        // the parse may drop or fill the tag a stored value names a member by
        anyMember: () => true,
      },
    ],
    behavior.globalArguments,
    "globalArguments",
  ));

  for (const [name, { arguments: args }] of Object.entries(behavior.methods)) {
    if (args === undefined || Object.keys(args).length === 0) continue;
    const path = appendKey("methods", name);
    if (!Object.hasOwn(type.methods, name)) {
      refused.add(path);
      continue;
    }
    refuse(refusedArguments(
      [{ schemas: [type.methods[name].arguments] }],
      args,
      `${path}.arguments`,
    ));
  }

  for (const [name, declaration] of declaredInputs(behavior.inputs)) {
    if (schemas.some((schema) => isSensitiveArgument(schema, name))) {
      refuse(refusedKeywords(declaration, appendKey("inputs", name)));
    }
  }
  return [...refused];
}

const NO_EFFECTS: ParseEffects = {
  transforms: false,
  moves: false,
  changes: false,
  unreadable: false,
};

interface GlobalsParse {
  /** the global schema, and again as it reads what its own code moved */
  readonly schemas: readonly ArgumentsSchema[];
  effectsOn(name: string): ParseEffects;
  /** a method's schema as it reads globals that were parsed first */
  filledBy(schemas: readonly ArgumentsSchema[]): ArgumentsSchema[];
}

function globalsParse(globals: ArgumentsSchema | undefined): GlobalsParse {
  if (globals === undefined) {
    return {
      schemas: [],
      effectsOn: () => NO_EFFECTS,
      filledBy: (schemas) => [...schemas],
    };
  }
  const shape = getObjectShape(globals);
  const whole = parseEffects(globals);
  const root = shape === undefined
    ? whole
    : { ...NO_EFFECTS, moves: chainReshapes(globals) || whole.unreadable };
  const effects = new Map<string, ParseEffects>();
  return {
    schemas: root.moves ? [globals, afterReshaping(globals)] : [globals],
    effectsOn: (name) => {
      let known = effects.get(name);
      if (known === undefined) {
        known = shape !== undefined && Object.hasOwn(shape, name)
          ? parseEffects(shape[name])
          : whole;
        effects.set(name, known);
      }
      return known;
    },
    filledBy: (schemas) =>
      root.moves || root.transforms
        ? schemas.map(afterReshaping)
        : [...schemas],
  };
}

// a preprocess is the form whose every input counts as reaching its output
function afterReshaping(schema: ArgumentsSchema): ArgumentsSchema {
  return z.preprocess((value) => value, schema);
}

interface ArgumentsRead {
  readonly schemas: readonly ArgumentsSchema[];
  readonly judgedWhole?: (name: string) => boolean;
  readonly anyMember?: (name: string) => boolean;
}

function refusedArguments(
  reads: readonly ArgumentsRead[],
  args: Record<string, unknown>,
  base: string,
): string[] {
  const entries = Object.entries(args);
  const whole = entries
    .filter(([name]) => reads.some((read) => read.judgedWhole?.(name)))
    .map(([name, value]) => ({ keys: [name], value }));
  const found = reads
    .flatMap(({ schemas, anyMember }) =>
      [true, false].flatMap((any) => {
        const part = entries.filter(([name]) =>
          (anyMember?.(name) ?? false) === any
        );
        return part.length === 0
          ? []
          : schemas.flatMap((schema) =>
            findSensitiveArgumentValues(schema, Object.fromEntries(part), {
              anyMember: any,
            })
          );
      })
    )
    // arguments a root pipe may carry anywhere are judged one by one
    .flatMap<Pick<ValueWithMetadata, "keys" | "value">>((found) =>
      found.rawInput && found.keys.length === 0
        ? Object.entries(args).map(([key, value]) => ({ keys: [key], value }))
        : [found]
    );
  const refused = [...whole, ...found]
    .filter(({ value }) => !holdsOnlyVaultReferences(value));
  const places = new Set(refused.map(({ keys }) => JSON.stringify(keys)));
  return refused
    // a key inside a refused value is itself part of that value
    .filter(({ keys }) =>
      !keys.some((_, end) => places.has(JSON.stringify(keys.slice(0, end))))
    )
    .map(({ keys }) =>
      keys.reduce<string>(
        (path, key) =>
          typeof key === "number" ? `${path}[${key}]` : appendKey(path, key),
        base,
      )
    );
}

function holdsOnlyVaultReferences(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return isVaultReference(value);
  if (Array.isArray(value)) return value.every(holdsOnlyVaultReferences);
  // an object's keys are constants too, so only an empty one holds nothing
  return typeof value === "object" && Object.keys(value).length === 0;
}

function isVaultReference(text: string): boolean {
  const expression = matchSingleExpression(text, { exact: true })?.inner;
  const match = expression === undefined ? null : VAULT_GET.exec(expression);
  if (expression === undefined || match === null) return false;
  let analysis: VaultCallAnalysis;
  try {
    analysis = analyzeVaultCalls(expression);
  } catch {
    return false;
  }
  const [call] = analysis.calls;
  return analysis.calls.length === 1 && analysis.ast === call.node &&
    call.start === 0 && call.end === expression.length &&
    call.args.length === 2 &&
    call.args[0].literal === (match[1] ?? match[2] ?? match[3]) &&
    call.args[1].literal === (match[4] ?? match[5] ?? match[6]);
}

// a run reads inputs without `properties` as the declarations themselves
function declaredInputs(inputs: DefinitionData["inputs"]): [string, unknown][] {
  if (inputs === undefined) return [];
  if (inputs.properties === undefined) {
    return Object.entries(inputs).filter(([key, value]) =>
      !INPUTS_KEYWORDS.has(key) || isDeclaration(value)
    );
  }
  return [
    ...Object.entries(inputs.properties),
    ...Object.entries(inputs).filter(([key]) => !INPUTS_KEYWORDS.has(key)),
  ];
}

function isDeclaration(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refusedKeywords(declaration: unknown, base: string): string[] {
  const refused: string[] = [];
  const pending: [unknown, string][] = [[declaration, base]];
  while (pending.length > 0) {
    const [node, path] = pending.pop()!;
    if (!isDeclaration(node)) {
      refused.push(path);
      continue;
    }
    for (const [keyword, value] of Object.entries(node)) {
      const at = appendKey(path, keyword);
      if (!DECLARATION_KEYWORDS.has(keyword)) {
        refused.push(at);
      } else if (keyword === "properties" && isDeclaration(value)) {
        for (const [name, property] of Object.entries(value)) {
          pending.push([property, appendKey(at, name)]);
        }
      } else if (
        keyword === "items" || keyword === "properties" ||
        (keyword === "additionalProperties" && typeof value !== "boolean")
      ) {
        pending.push([value, at]);
      }
    }
  }
  return refused;
}

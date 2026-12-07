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

import type {
  InputsSchema,
  JsonSchemaProperty,
} from "../definitions/definition.ts";
import { stopsAtFirstFailingArgument } from "../untrusted_parse.ts";

export interface InputValidationError {
  path: string;
  message: string;
}

export interface InputValidationResult {
  valid: boolean;
  errors: InputValidationError[];
}

const JSON_SUFFIX = ":json";

/**
 * the input a `name:json` key was meant for: `:json` is parsed only from
 * command-line arguments, so anywhere else the key arrives verbatim
 */
export function jsonSuffixedInputBase(
  key: string,
  isInput: (name: string) => boolean,
): string | undefined {
  if (!key.endsWith(JSON_SUFFIX) || key.length <= JSON_SUFFIX.length) {
    return undefined;
  }
  const base = key.slice(0, -JSON_SUFFIX.length);
  return isInput(base) ? base : undefined;
}

export function jsonSuffixHint(base: string): string {
  return `the ${JSON_SUFFIX} suffix only works in command-line arguments; ` +
    `elsewhere give ${base} its value directly, under its own name`;
}

/**
 * under serve's untrusted argument policy each array and object walk stops
 * after its first failing entry, so an oversized remote input cannot collect
 * one error per entry
 */
export class InputValidationService {
  validate(
    inputs: Record<string, unknown>,
    schema: InputsSchema,
  ): InputValidationResult {
    const errors: InputValidationError[] = [];
    const required = schema.required ?? [];

    for (const key of required) {
      if (!(key in inputs) || inputs[key] === undefined) {
        errors.push({
          path: key,
          message: `${key} is required`,
        });
      }
    }

    for (const error of this.validateEntries(inputs, schema)) {
      errors.push(error);
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * validates only the supplied inputs and skips the required check, for
   * partial sets such as the override inputs of a workflow resume that merge
   * over stored inputs
   */
  validateProvided(
    inputs: Record<string, unknown>,
    schema: InputsSchema,
  ): InputValidationResult {
    const errors = this.validateEntries(inputs, schema);
    return {
      valid: errors.length === 0,
      errors,
    };
  }

  private validateEntries(
    inputs: Record<string, unknown>,
    schema: InputsSchema,
  ): InputValidationError[] {
    const errors: InputValidationError[] = [];

    for (const [key, value] of Object.entries(inputs)) {
      const propSchema = declaredProperty(schema, key);
      if (propSchema) {
        const propErrors = this.validateProperty(key, value, propSchema);
        for (const error of propErrors) errors.push(error);
      } else {
        const error = undeclaredKeyError(key, schema);
        if (error) errors.push(error);
      }
      if (errors.length > 0 && stopsAtFirstFailingArgument()) break;
    }

    return errors;
  }

  /**
   * judges keys only: values handed to a nested workflow can still be
   * expressions the child resolves, which a type check would refuse
   */
  undeclaredInputs(
    inputs: Record<string, unknown>,
    schema: InputsSchema,
  ): InputValidationError[] {
    const errors: InputValidationError[] = [];
    for (const key of Object.keys(inputs)) {
      if (declaredProperty(schema, key)) continue;
      const error = undeclaredKeyError(key, schema);
      if (error) errors.push(error);
      if (errors.length > 0 && stopsAtFirstFailingArgument()) break;
    }
    return errors;
  }

  validateValue(
    path: string,
    value: unknown,
    schema: JsonSchemaProperty,
  ): InputValidationError[] {
    return this.validateProperty(path, value, schema);
  }

  declaresInput(key: string, schema: InputsSchema): boolean {
    return declaredProperty(schema, key) !== undefined;
  }

  getMissingRequiredInputs(
    inputs: Record<string, unknown>,
    schema: InputsSchema,
  ): string[] {
    const properties = schema.properties ?? schema;
    const required = schema.required ?? [];
    const missing: string[] = [];

    for (const key of required) {
      if (!(key in inputs) || inputs[key] === undefined) {
        const propSchema = properties[key] as JsonSchemaProperty | undefined;
        if (!propSchema?.default) {
          missing.push(key);
        }
      }
    }

    return missing;
  }

  applyDefaults(
    inputs: Record<string, unknown>,
    schema: InputsSchema,
  ): Record<string, unknown> {
    const properties = schema.properties ?? schema;
    const result = { ...inputs };

    for (const [key, propSchema] of Object.entries(properties)) {
      const prop = propSchema as JsonSchemaProperty;
      if (prop.default !== undefined && !(key in result)) {
        result[key] = structuredClone(prop.default);
      }
    }

    return result;
  }

  /** applyDefaults for a check: a default's expression is resolved later */
  defaultsForCheck(
    inputs: Record<string, unknown>,
    schema: InputsSchema,
    holdsExpression: (text: string) => boolean,
  ): Record<string, unknown> {
    const properties = schema.properties ?? schema;
    const result = { ...inputs };
    for (const [key, propSchema] of Object.entries(properties)) {
      const prop = propSchema as JsonSchemaProperty;
      if (prop.default !== undefined && !(key in result)) {
        result[key] = authoredTextForCheck(prop.default, holdsExpression);
      }
    }
    return result;
  }

  private validateProperty(
    path: string,
    value: unknown,
    schema: JsonSchemaProperty,
  ): InputValidationError[] {
    const errors: InputValidationError[] = [];

    if (value === UNRESOLVED_INPUT) return errors;
    if (value === MIXED_INPUT) {
      // joined text always resolves to a string, so only a string with no
      // value constraint can be passed unseen
      const typed = schema.type !== undefined && schema.type !== "string";
      if (
        typed ||
        MIXED_REFUSING_KEYWORDS.some((key) => schema[key] !== undefined)
      ) {
        errors.push(mixedInputError(path));
      }
      return errors;
    }

    if (value === null || value === undefined) {
      if (schema.default === undefined) {
        errors.push({
          path,
          message: `${path} cannot be null or undefined`,
        });
      }
      return errors;
    }

    if (schema.type) {
      const typeError = this.validateType(path, value, schema.type);
      if (typeError) {
        errors.push(typeError);
        return errors;
      }
    }

    const standIn = schema.enum !== undefined || schema.const !== undefined
      ? standInWithin(value)
      : undefined;
    if (
      standIn === MIXED_INPUT &&
      (schema.enum !== undefined || schema.const !== undefined)
    ) {
      errors.push(mixedInputError(path));
    } else if (standIn === undefined && schema.enum && schema.enum.length > 0) {
      if (!schema.enum.includes(value)) {
        const allowedValues = schema.enum
          .map((v) => typeof v === "string" ? `"${v}"` : String(v))
          .join(", ");
        errors.push({
          path,
          message: `${path} must be one of: ${allowedValues}`,
        });
      }
    }

    if (
      standIn === undefined && schema.const !== undefined &&
      !jsonEqual(value, schema.const)
    ) {
      errors.push({
        path,
        message: `${path} must be ${describeConst(schema)}`,
      });
    }

    if (typeof value === "string") {
      for (const error of this.validateString(path, value, schema)) {
        errors.push(error);
      }
    }

    if (typeof value === "number") {
      for (const error of this.validateNumber(path, value, schema)) {
        errors.push(error);
      }
    }

    if (schema.type === "array" && Array.isArray(value)) {
      const arrayErrors = this.validateArray(path, value, schema);
      for (const error of arrayErrors) errors.push(error);
    }

    if (
      schema.type === "object" && typeof value === "object" && value !== null
    ) {
      const objectErrors = this.validateObject(
        path,
        value as Record<string, unknown>,
        schema,
      );
      for (const error of objectErrors) errors.push(error);
    }

    return errors;
  }

  // a length failure returns before the pattern runs, so an overlong value
  // never reaches an author's regex
  private validateString(
    path: string,
    value: string,
    schema: JsonSchemaProperty,
  ): InputValidationError[] {
    const malformed = malformedKeyword(path, schema, STRING_KEYWORDS);
    if (malformed) return [malformed];
    const { minLength, maxLength, pattern } = schema as {
      minLength?: number;
      maxLength?: number;
      pattern?: string;
    };
    if (minLength !== undefined || maxLength !== undefined) {
      const length = codePointLength(value);
      if (minLength !== undefined && length < minLength) {
        return [{
          path,
          message: `${path} must be at least ${minLength} character${
            minLength === 1 ? "" : "s"
          } long`,
        }];
      }
      if (maxLength !== undefined && length > maxLength) {
        return [{
          path,
          message: `${path} must be at most ${maxLength} character${
            maxLength === 1 ? "" : "s"
          } long`,
        }];
      }
    }
    const regex = pattern === undefined ? null : compileInputPattern(pattern);
    if (regex && !regex.test(value)) {
      return [{ path, message: `${path} must match the pattern ${pattern}` }];
    }
    return [];
  }

  private validateNumber(
    path: string,
    value: number,
    schema: JsonSchemaProperty,
  ): InputValidationError[] {
    // every bound comparison is false for NaN, so it would pass them all
    const bounded = schema.type === "number" ||
      NUMBER_KEYWORDS.some((keyword) => schema[keyword] !== undefined);
    if (bounded && !Number.isFinite(value)) {
      return [{ path, message: `${path} must be a finite number` }];
    }
    const malformed = malformedKeyword(path, schema, NUMBER_KEYWORDS);
    if (malformed) return [malformed];
    const declared = schema as {
      minimum?: number;
      maximum?: number;
      exclusiveMinimum?: number | boolean;
      exclusiveMaximum?: number | boolean;
    };
    // the draft-4 boolean form makes minimum or maximum itself exclusive
    const bounds = {
      minimum: declared.exclusiveMinimum === true
        ? undefined
        : declared.minimum,
      exclusiveMinimum: typeof declared.exclusiveMinimum === "boolean"
        ? declared.exclusiveMinimum ? declared.minimum : undefined
        : declared.exclusiveMinimum,
      maximum: declared.exclusiveMaximum === true
        ? undefined
        : declared.maximum,
      exclusiveMaximum: typeof declared.exclusiveMaximum === "boolean"
        ? declared.exclusiveMaximum ? declared.maximum : undefined
        : declared.exclusiveMaximum,
    };
    const errors: InputValidationError[] = [];
    if (bounds.minimum !== undefined && value < bounds.minimum) {
      errors.push({
        path,
        message: `${path} must be at least ${bounds.minimum}`,
      });
    }
    if (
      bounds.exclusiveMinimum !== undefined && value <= bounds.exclusiveMinimum
    ) {
      errors.push({
        path,
        message: `${path} must be greater than ${bounds.exclusiveMinimum}`,
      });
    }
    if (bounds.maximum !== undefined && value > bounds.maximum) {
      errors.push({
        path,
        message: `${path} must be at most ${bounds.maximum}`,
      });
    }
    if (
      bounds.exclusiveMaximum !== undefined && value >= bounds.exclusiveMaximum
    ) {
      errors.push({
        path,
        message: `${path} must be less than ${bounds.exclusiveMaximum}`,
      });
    }
    return errors;
  }

  private validateType(
    path: string,
    value: unknown,
    expectedType: string,
  ): InputValidationError | null {
    const actualType = this.getValueType(value);

    if (expectedType === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return {
          path,
          message: `${path} must be an integer`,
        };
      }
      return null;
    }

    if (actualType !== expectedType) {
      return {
        path,
        message: `${path} must be a ${expectedType}`,
      };
    }

    return null;
  }

  private getValueType(value: unknown): string {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
  }

  private validateArray(
    path: string,
    value: unknown[],
    schema: JsonSchemaProperty,
  ): InputValidationError[] {
    const errors: InputValidationError[] = [];

    const minItems = schema.minItems as number | undefined;
    if (minItems !== undefined && value.length < minItems) {
      errors.push({
        path,
        message: `${path} must have at least ${minItems} item${
          minItems === 1 ? "" : "s"
        }`,
      });
    }

    const maxItems = schema.maxItems as number | undefined;
    if (maxItems !== undefined && value.length > maxItems) {
      errors.push({
        path,
        message: `${path} must have at most ${maxItems} item${
          maxItems === 1 ? "" : "s"
        }`,
      });
    }

    const uniqueItems = schema.uniqueItems as boolean | undefined;
    if (uniqueItems) {
      const standIns = value.map(standInWithin);
      const known = value.filter((_, i) => standIns[i] === undefined);
      const unique = new Set(known.map((v) => JSON.stringify(v)));
      if (standIns.includes(MIXED_INPUT)) {
        errors.push(mixedInputError(path));
      } else if (unique.size !== known.length) {
        errors.push({
          path,
          message: `${path} must have unique items`,
        });
      }
    }

    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const itemErrors = this.validateProperty(
          `${path}[${i}]`,
          value[i],
          schema.items,
        );
        for (const error of itemErrors) errors.push(error);
        if (errors.length > 0 && stopsAtFirstFailingArgument()) break;
      }
    }

    return errors;
  }

  private validateObject(
    path: string,
    value: Record<string, unknown>,
    schema: JsonSchemaProperty,
  ): InputValidationError[] {
    const errors: InputValidationError[] = [];

    if (schema.required) {
      for (const key of schema.required) {
        // Own properties only: a required key named after an
        // Object.prototype member (toString) is not present in `{}`.
        if (!Object.hasOwn(value, key) || value[key] === undefined) {
          errors.push({
            path: `${path}.${key}`,
            message: `${path}.${key} is required`,
          });
        }
      }
    }

    if (schema.properties) {
      for (const [key, propValue] of Object.entries(value)) {
        const propSchema = Object.hasOwn(schema.properties, key)
          ? schema.properties[key]
          : undefined;
        if (propSchema) {
          const propErrors = this.validateProperty(
            `${path}.${key}`,
            propValue,
            propSchema,
          );
          for (const error of propErrors) errors.push(error);
        } else if (schema.additionalProperties === false) {
          errors.push({
            path: `${path}.${key}`,
            message: `${path}.${key} is not a valid property`,
          });
        } else if (
          typeof schema.additionalProperties === "object" &&
          schema.additionalProperties
        ) {
          const propErrors = this.validateProperty(
            `${path}.${key}`,
            propValue,
            schema.additionalProperties,
          );
          for (const error of propErrors) errors.push(error);
        }
        if (errors.length > 0 && stopsAtFirstFailingArgument()) break;
      }
    } else if (
      typeof schema.additionalProperties === "object" &&
      schema.additionalProperties
    ) {
      for (const [key, propValue] of Object.entries(value)) {
        const propErrors = this.validateProperty(
          `${path}.${key}`,
          propValue,
          schema.additionalProperties,
        );
        for (const error of propErrors) errors.push(error);
        if (errors.length > 0 && stopsAtFirstFailingArgument()) break;
      }
    }

    return errors;
  }
}

export const STRING_KEYWORDS = ["minLength", "maxLength", "pattern"] as const;

/** stands in for a value resolved after the check; it passes every keyword */
export const UNRESOLVED_INPUT: unique symbol = Symbol("unresolved input");

/** stands in for supplied data joined to text resolved after the check */
export const MIXED_INPUT: unique symbol = Symbol("mixed input");

/** an author's value with each string holding an expression as a stand-in */
export function authoredTextForCheck(
  value: unknown,
  holdsExpression: (text: string) => boolean,
): unknown {
  if (typeof value === "string") {
    return holdsExpression(value) ? UNRESOLVED_INPUT : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => authoredTextForCheck(item, holdsExpression));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        authoredTextForCheck(item, holdsExpression),
      ]),
    );
  }
  return value;
}

function mixedInputError(path: string): InputValidationError {
  return {
    path,
    message: `${path} cannot be checked here: it joins supplied data with ` +
      `text that is resolved later`,
  };
}

// enum, const and uniqueItems cannot see a stand-in's final value: a mixed one
// is refused by them, an unresolved one skips them
function standInWithin(
  value: unknown,
): typeof MIXED_INPUT | typeof UNRESOLVED_INPUT | undefined {
  let found: typeof UNRESOLVED_INPUT | undefined;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === MIXED_INPUT) return MIXED_INPUT;
    if (next === UNRESOLVED_INPUT) found = UNRESOLVED_INPUT;
    else if (Array.isArray(next)) {
      for (const item of next) pending.push(item);
    } else if (typeof next === "object" && next !== null) {
      for (const item of Object.values(next)) pending.push(item);
    }
  }
  return found;
}

export const NUMBER_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
] as const;

const MIXED_REFUSING_KEYWORDS = [
  ...STRING_KEYWORDS,
  ...NUMBER_KEYWORDS,
  "enum",
  "const",
];

const PATTERN_CACHE_LIMIT = 256;
const compiledPatterns = new Map<string, RegExp | null>();

// null when neither form compiles; the plain fallback keeps patterns written
// for non-unicode engines, such as an escaped hyphen, from refusing every value
export function compileInputPattern(pattern: string): RegExp | null {
  const cached = compiledPatterns.get(pattern);
  if (cached !== undefined) return cached;
  let compiled: RegExp | null = null;
  for (const flags of ["u", ""]) {
    try {
      compiled = new RegExp(pattern, flags);
      break;
    } catch {
      // the next form, or null when neither compiles
    }
  }
  if (compiledPatterns.size >= PATTERN_CACHE_LIMIT) compiledPatterns.clear();
  compiledPatterns.set(pattern, compiled);
  return compiled;
}

export function keywordValueProblem(
  keyword: string,
  value: unknown,
): string | undefined {
  if (keyword === "pattern") {
    if (typeof value !== "string") return "must be a string";
    return compileInputPattern(value) === null
      ? "is not a valid regular expression, with or without the u flag"
      : undefined;
  }
  if (
    (keyword === "exclusiveMinimum" || keyword === "exclusiveMaximum") &&
    typeof value === "boolean"
  ) {
    return undefined;
  }
  if (keyword === "minLength" || keyword === "maxLength") {
    return Number.isInteger(value) && (value as number) >= 0
      ? undefined
      : "must be a non-negative integer";
  }
  return typeof value === "number" && Number.isFinite(value)
    ? undefined
    : "must be a number";
}

// a keyword that cannot be applied fails closed for values of its type
function malformedKeyword(
  path: string,
  schema: JsonSchemaProperty,
  keywords: readonly string[],
): InputValidationError | undefined {
  for (const keyword of keywords) {
    if (!Object.hasOwn(schema, keyword) || schema[keyword] === undefined) {
      continue;
    }
    const problem = keywordValueProblem(keyword, schema[keyword]);
    if (problem) {
      return {
        path,
        message:
          `${path} cannot be checked: its schema's ${keyword} ${problem}`,
      };
    }
  }
  return undefined;
}

function codePointLength(value: string): number {
  let length = 0;
  for (const _ of value) length++;
  return length;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every((key) =>
      Object.hasOwn(right, key) && jsonEqual(left[key], right[key])
    );
}

function describeConst(schema: JsonSchemaProperty): string {
  const value = schema.const;
  if (typeof value === "string") return `"${value}"`;
  if (typeof value !== "object" || value === null) return String(value);
  return "the const value in its input schema";
}

function declaredProperty(
  schema: InputsSchema,
  key: string,
): JsonSchemaProperty | undefined {
  const properties = schema.properties ?? schema;
  // Own properties only: an input named after an Object.prototype member
  // (constructor, __proto__) is not a declared input.
  const propSchema = Object.hasOwn(properties, key)
    ? properties[key] as JsonSchemaProperty | undefined
    : undefined;
  return propSchema || undefined;
}

// names the key, never its value: a value meant as JSON can carry credentials
function undeclaredKeyError(
  key: string,
  schema: InputsSchema,
): InputValidationError | undefined {
  const base = jsonSuffixedInputBase(
    key,
    (name) => declaredProperty(schema, name) !== undefined,
  );
  if (base !== undefined) {
    return {
      path: key,
      message: `${key} is not an input: ${jsonSuffixHint(base)}`,
    };
  }
  if (schema.additionalProperties === false) {
    return { path: key, message: `${key} is not a valid input property` };
  }
  return undefined;
}

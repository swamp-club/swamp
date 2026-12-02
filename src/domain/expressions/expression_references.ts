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

/**
 * fails closed for authorization: anything not pinned to a named model reads
 * any data. Walks the same AST evaluation parses; the regex extractors in
 * dependency_extractor.ts are not a security boundary.
 */

import { type ASTNode, Environment } from "cel-js";
import { BINDING_MACROS, transformHyphenatedModelRefs } from "./cel_grammar.ts";
import { extractExpressions } from "./expression_parser.ts";

/**
 * accessors whose first argument names the model they read; query and findByTag
 * read across models, so any call to them reads any data
 */
export const MODEL_SCOPED_DATA_ACCESSORS: ReadonlySet<string> = new Set([
  "latest",
  "version",
  "listVersions",
  "findBySpec",
]);

/**
 * together with MODEL_SCOPED_DATA_ACCESSORS this covers every
 * DATA_NAMESPACE_ACCESSORS entry; integration/expression_accessors_rules_test.ts
 * fails on an unclassified accessor
 */
export const CROSS_MODEL_DATA_ACCESSORS: ReadonlySet<string> = new Set([
  "query",
  "findByTag",
]);

const MODEL_DATA_ACCESSORS: ReadonlySet<string> = new Set([
  "resource",
  "file",
  "execution",
]);

const MODEL_DEFINITION_ACCESSORS: ReadonlySet<string> = new Set([
  "input",
  "definition",
]);

/**
 * these readers use the local cache without downloading, so on a lazily
 * hydrating datastore content must be made local before evaluation
 */
export interface SyncDataRead {
  /** any resource read, narrowed or not; authorization reads by behavior */
  readonly resource: boolean;
  readonly allResources: boolean;
  readonly resourceSpecs: ReadonlySet<string>;
  /** spec name to the instance names read by literal key */
  readonly resourceInstances: ReadonlyMap<string, ReadonlySet<string>>;
  readonly allFiles: boolean;
  readonly fileSpecs: ReadonlySet<string>;
}

export interface ExpressionReferences {
  readonly dataTargets: ReadonlySet<string>;
  readonly modelTargets: ReadonlySet<string>;
  /**
   * models read only through the async data.* accessors (which download
   * themselves) and model.<name>.execution are not here; a computed model key
   * is reported by dataWide
   */
  readonly syncDataReads: ReadonlyMap<string, SyncDataRead>;
  readonly dataWide: boolean;
  readonly stepTargets: ReadonlySet<string>;
  readonly stepsWide: boolean;
  readonly usesEnv: boolean;
  readonly readsSelfOrInputs: boolean;
  readonly runTargets: readonly { model: string; method: string }[];
  readonly runsComputed: boolean;
  readonly unanalyzable: boolean;
}

export interface AnalyzedExpression {
  readonly raw: string;
  readonly paths: readonly string[];
  readonly references: ExpressionReferences;
}

/**
 * Must parse exactly as the evaluator's environment does
 * (`src/infrastructure/cel/cel_evaluator.ts`): an expression this reads
 * differently from evaluation would be authorized on the wrong references.
 * Text it cannot parse is assumed to read everything.
 */
const GRAMMAR = new Environment({
  unlistedVariablesAreDyn: true,
  enableOptionalTypes: true,
  homogeneousAggregateLiterals: false,
});

interface MutableSyncDataRead {
  resource: boolean;
  allResources: boolean;
  resourceSpecs: Set<string>;
  resourceInstances: Map<string, Set<string>>;
  allFiles: boolean;
  fileSpecs: Set<string>;
}

interface Accumulator {
  dataTargets: Set<string>;
  modelTargets: Set<string>;
  syncDataReads: Map<string, MutableSyncDataRead>;
  dataWide: boolean;
  stepTargets: Set<string>;
  stepsWide: boolean;
  usesEnv: boolean;
  readsSelfOrInputs: boolean;
  runTargets: { model: string; method: string }[];
  runsComputed: boolean;
  unanalyzable: boolean;
}

export function analyzeExpression(celExpression: string): ExpressionReferences {
  const acc: Accumulator = {
    dataTargets: new Set(),
    modelTargets: new Set(),
    syncDataReads: new Map(),
    dataWide: false,
    stepTargets: new Set(),
    stepsWide: false,
    usesEnv: false,
    readsSelfOrInputs: false,
    runTargets: [],
    runsComputed: false,
    unanalyzable: false,
  };
  let ast: ASTNode;
  try {
    ast = GRAMMAR.parse(transformHyphenatedModelRefs(celExpression)).ast;
  } catch {
    // Text that does not parse here is not evaluated as this parses it;
    // fail closed rather than guess what it reads.
    acc.dataWide = true;
    acc.stepsWide = true;
    acc.runsComputed = true;
    acc.usesEnv = true;
    acc.readsSelfOrInputs = true;
    acc.unanalyzable = true;
    return acc;
  }
  visit(ast, new Set(), acc);
  return acc;
}

export function analyzeContentExpressions(
  data: unknown,
  extra: Iterable<{ raw: string; celExpression: string; path: string }> = [],
): AnalyzedExpression[] {
  const seen = new Map<
    string,
    { raw: string; paths: string[]; references: ExpressionReferences }
  >();
  const add = (raw: string, cel: string, path: string) => {
    const found = seen.get(raw);
    if (found) {
      found.paths.push(path);
      return;
    }
    seen.set(raw, { raw, paths: [path], references: analyzeExpression(cel) });
  };
  for (const expr of extractExpressions(data)) {
    add(expr.raw, expr.celExpression, expr.path);
  }
  for (const expr of extra) add(expr.raw, expr.celExpression, expr.path);
  return [...seen.values()];
}

/**
 * an expression is checked whenever the edit puts it somewhere new (new raw
 * text, new path, changed scope, or retargeted via self or inputs); one left in
 * place is not re-checked
 */
export function expressionsAddedByEdit(
  before: readonly AnalyzedExpression[],
  after: readonly AnalyzedExpression[],
  retargeted: boolean,
  changedScopes: readonly string[] = [],
): AnalyzedExpression[] {
  const stored = new Map(before.map((e) => [e.raw, new Set(e.paths)]));
  const inChangedScope = (path: string) =>
    changedScopes.some((scope) =>
      path === scope || path.startsWith(`${scope}.`) ||
      path.startsWith(`${scope}[`)
    );
  return after.filter((e) => {
    const storedPaths = stored.get(e.raw);
    if (!storedPaths) return true;
    if (
      e.paths.some((path) => !storedPaths.has(path) || inChangedScope(path))
    ) {
      return true;
    }
    return retargeted && e.references.dataWide &&
      e.references.readsSelfOrInputs;
  });
}

/**
 * expression text counts because global-argument expressions are evaluated
 * before self.globalArguments is read; method arguments do not retarget
 */
export function definitionRetargetSourcesChanged(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  const sources = (d: Record<string, unknown>) => ({
    name: d.name ?? null,
    version: d.version ?? null,
    tags: d.tags ?? null,
    globalArguments: d.globalArguments ?? null,
    inputs: d.inputs ?? null,
  });
  return canonicalJson(sources(before)) !== canonicalJson(sources(after));
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v) =>
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
        : v,
  );
}

function isFree(node: ASTNode, name: string, bound: ReadonlySet<string>) {
  return node.op === "id" && node.args === name && !bound.has(name);
}

function stringLiteral(node: ASTNode | undefined): string | undefined {
  return node?.op === "value" && typeof node.args === "string" &&
      node.args !== ""
    ? node.args
    : undefined;
}

function addDataTarget(node: ASTNode | undefined, acc: Accumulator): void {
  const name = stringLiteral(node);
  if (name === undefined) {
    acc.dataWide = true;
    return;
  }
  acc.dataTargets.add(name);
}

function syncReadOf(name: string, acc: Accumulator): MutableSyncDataRead {
  let read = acc.syncDataReads.get(name);
  if (!read) {
    read = {
      resource: false,
      allResources: false,
      resourceSpecs: new Set(),
      resourceInstances: new Map(),
      allFiles: false,
      fileSpecs: new Set(),
    };
    acc.syncDataReads.set(name, read);
  }
  return read;
}

function addFileContentsRead(
  modelNode: ASTNode | undefined,
  specNode: ASTNode | undefined,
  acc: Accumulator,
): void {
  const name = stringLiteral(modelNode);
  if (name === undefined) return;
  const spec = stringLiteral(specNode);
  const read = syncReadOf(name, acc);
  if (spec === undefined) read.allFiles = true;
  else read.fileSpecs.add(spec);
}

function addModelEntry(
  name: string | undefined,
  accessor: string | undefined,
  acc: Accumulator,
  narrow?: (read: MutableSyncDataRead) => void,
): void {
  if (name === undefined) {
    acc.dataWide = true;
    return;
  }
  if (accessor !== undefined && MODEL_DEFINITION_ACCESSORS.has(accessor)) {
    acc.modelTargets.add(name);
    return;
  }
  // The data accessors, an unknown accessor and the entry used whole all
  // reach the model's data.
  if (accessor === undefined || !MODEL_DATA_ACCESSORS.has(accessor)) {
    acc.modelTargets.add(name);
  }
  acc.dataTargets.add(name);
  // `execution` holds run outputs, which are not lazily hydrated; every
  // other way in reads the resource or file maps synchronously.
  if (accessor === "execution") return;
  const read = syncReadOf(name, acc);
  if (accessor !== "file") {
    read.resource = true;
    if (narrow) narrow(read);
    else read.allResources = true;
  }
  if (accessor !== "resource") read.allFiles = true;
}

function modelEntry(
  node: ASTNode,
  bound: ReadonlySet<string>,
): { name: string | undefined; keyNode?: ASTNode } | undefined {
  if (node.op === "." || node.op === ".?") {
    const [target, field] = node.args as [ASTNode, string];
    if (isFree(target, "model", bound)) return { name: field };
  }
  if (node.op === "[]" || node.op === "[?]") {
    const [target, key] = node.args as [ASTNode, ASTNode];
    if (isFree(target, "model", bound)) {
      return { name: stringLiteral(key), keyNode: key };
    }
  }
  return undefined;
}

function selection(
  node: ASTNode,
): { target: ASTNode; key: string | undefined } | undefined {
  if (node.op === "." || node.op === ".?") {
    const [target, field] = node.args as [ASTNode, string];
    return { target, key: field };
  }
  if (node.op === "[]" || node.op === "[?]") {
    const [target, key] = node.args as [ASTNode, ASTNode];
    return { target, key: stringLiteral(key) };
  }
  return undefined;
}

/** a named behavior's resource map, model.<name>.resource in any form */
function resourceMapOf(
  node: ASTNode,
  bound: ReadonlySet<string>,
): string | undefined {
  const sel = selection(node);
  if (sel?.key !== "resource") return undefined;
  return modelEntry(sel.target, bound)?.name;
}

/**
 * Only resource.<spec> and resource.<spec>.<instance> by literal key narrow;
 * every other use of the map reaches the whole behavior through visit, so
 * nothing evaluation reads is left un-downloaded.
 */
function addNarrowResourceRead(
  node: ASTNode,
  bound: ReadonlySet<string>,
  acc: Accumulator,
): boolean {
  const outer = selection(node);
  if (outer?.key === undefined) return false;
  const spec = selection(outer.target);
  if (spec?.key !== undefined) {
    const name = resourceMapOf(spec.target, bound);
    if (name !== undefined) {
      const specName = spec.key;
      const instance = outer.key;
      addModelEntry(name, "resource", acc, (read) => {
        let instances = read.resourceInstances.get(specName);
        if (!instances) {
          instances = new Set();
          read.resourceInstances.set(specName, instances);
        }
        instances.add(instance);
      });
      return true;
    }
  }
  const name = resourceMapOf(outer.target, bound);
  if (name === undefined) return false;
  const specName = outer.key;
  addModelEntry(name, "resource", acc, (read) => {
    read.resourceSpecs.add(specName);
  });
  return true;
}

function visit(
  node: ASTNode,
  bound: ReadonlySet<string>,
  acc: Accumulator,
): void {
  if (!node || typeof node !== "object" || !("op" in node)) return;
  switch (node.op) {
    case "value":
      return;
    case "id": {
      const name = node.args as string;
      if (bound.has(name)) return;
      if (name === "env") acc.usesEnv = true;
      if (name === "self" || name === "inputs") acc.readsSelfOrInputs = true;
      // The data, model and file namespaces used anywhere other than as an
      // accessor receiver (bare, aliased with cel.bind, passed to a macro)
      // can reach any model.
      if (name === "data" || name === "model" || name === "file") {
        acc.dataWide = true;
      }
      if (name === "steps") acc.stepsWide = true;
      // An aliased model namespace (cel.bind, dyn(), a list) still
      // dispatches model.method at evaluation, so it may run any model.
      if (name === "model") acc.runsComputed = true;
      return;
    }
    case ".":
    case ".?": {
      if (addNarrowResourceRead(node, bound, acc)) return;
      const [target, field] = node.args as [ASTNode, string];
      if (isFree(target, "steps", bound)) {
        acc.stepTargets.add(field);
        return;
      }
      const entry = modelEntry(target, bound);
      if (entry) {
        addModelEntry(entry.name, field, acc);
        if (entry.keyNode) visit(entry.keyNode, bound, acc);
        return;
      }
      const own = modelEntry(node, bound);
      if (own) {
        addModelEntry(own.name, undefined, acc);
        return;
      }
      visit(target, bound, acc);
      return;
    }
    case "[]":
    case "[?]": {
      if (addNarrowResourceRead(node, bound, acc)) return;
      const [target, key] = node.args as [ASTNode, ASTNode];
      if (isFree(target, "steps", bound)) {
        const name = stringLiteral(key);
        if (name === undefined) acc.stepsWide = true;
        else acc.stepTargets.add(name);
        visit(key, bound, acc);
        return;
      }
      const entry = modelEntry(target, bound);
      if (entry) {
        addModelEntry(entry.name, stringLiteral(key), acc);
        if (entry.keyNode) visit(entry.keyNode, bound, acc);
        visit(key, bound, acc);
        return;
      }
      const own = modelEntry(node, bound);
      if (own) {
        addModelEntry(own.name, undefined, acc);
        visit(key, bound, acc);
        return;
      }
      visit(target, bound, acc);
      visit(key, bound, acc);
      return;
    }
    case "rcall": {
      const [name, receiver, args] = node.args as [string, ASTNode, ASTNode[]];
      if (isFree(receiver, "data", bound)) {
        if (MODEL_SCOPED_DATA_ACCESSORS.has(name)) {
          addDataTarget(args[0], acc);
        } else {
          acc.dataWide = true;
        }
        for (const a of args) visit(a, bound, acc);
        return;
      }
      if (isFree(receiver, "file", bound)) {
        if (name === "contents") {
          addDataTarget(args[0], acc);
          addFileContentsRead(args[0], args[1], acc);
        } else acc.dataWide = true;
        for (const a of args) visit(a, bound, acc);
        return;
      }
      if (isFree(receiver, "model", bound)) {
        // model.method("<model>", "<method>", ...) in a workflow guard or
        // assert runs the method and returns its output.
        const model = stringLiteral(args[0]);
        const method = stringLiteral(args[1]);
        if (name === "method" && model !== undefined && method !== undefined) {
          acc.runTargets.push({ model, method });
          acc.dataTargets.add(model);
        } else {
          acc.runsComputed = true;
          acc.dataWide = true;
        }
        for (const a of args) visit(a, bound, acc);
        return;
      }
      const first = args[0];
      if (
        name === "bind" && isFree(receiver, "cel", bound) &&
        args.length === 3 && first?.op === "id"
      ) {
        visit(args[1], bound, acc);
        visit(args[2], new Set(bound).add(first.args as string), acc);
        return;
      }
      visit(receiver, bound, acc);
      if (BINDING_MACROS.has(name) && first?.op === "id") {
        const inner = new Set(bound).add(first.args as string);
        for (const a of args.slice(1)) visit(a, inner, acc);
        return;
      }
      for (const a of args) visit(a, bound, acc);
      return;
    }
    case "call":
      for (const a of (node.args as [string, ASTNode[]])[1]) {
        visit(a, bound, acc);
      }
      return;
    case "!_":
    case "-_":
      visit(node.args as ASTNode, bound, acc);
      return;
    case "map":
      for (const [k, v] of node.args as Array<[ASTNode, ASTNode]>) {
        visit(k, bound, acc);
        visit(v, bound, acc);
      }
      return;
    default: {
      const args = node.args as unknown;
      if (!Array.isArray(args)) return;
      for (const a of args) {
        if (a && typeof a === "object" && "op" in a) {
          visit(a as ASTNode, bound, acc);
        }
      }
    }
  }
}

/**
 * a fitness rule pins this against DATA_NAMESPACE_ACCESSORS, so a new accessor
 * cannot skip the check
 */
export const CLASSIFIED_DATA_ACCESSORS: readonly string[] = [
  ...MODEL_SCOPED_DATA_ACCESSORS,
  ...CROSS_MODEL_DATA_ACCESSORS,
];

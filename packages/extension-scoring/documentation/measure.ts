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
 * How much of an extension's entrypoints is documented, read from the
 * archive's own source with no subprocess and no dependency download.
 * Mirrors `deno doc`: a module doc is the first JSDoc with an `@module` tag,
 * a declaration is documented by the last JSDoc before its statement, each
 * overload counts, and re-exports are followed between files inside the
 * archive. Imports from npm, JSR, URLs or bare names are never followed.
 *
 * @module
 */

import { parseExtensionModule, type SyntaxNode } from "../source/parse.ts";
import {
  type CommentSpan,
  hasModuleTag,
  isJsDoc,
  jsDocDescription,
} from "./jsdoc.ts";

/** Reads a file by its archive-relative path; null when it is missing or not a regular file. */
export type ReadSource = (path: string) => Promise<string | null>;

/** What one entrypoint documents. */
export interface EntrypointDocumentation {
  /** Archive-relative, with forward slashes. */
  path: string;
  hasModuleDoc: boolean;
  /** Exported declarations; each overload signature counts. */
  exportedSymbols: number;
  documentedSymbols: number;
}

/** The documentation measured over every entrypoint. */
export interface DocumentationMeasurement {
  entrypoints: EntrypointDocumentation[];
  /** Why an entrypoint could not be read or parsed, or null; when set, documentation scores 0. */
  failure: string | null;
}

/** Longest source, in UTF-16 code units, the measure parses. */
export const MAX_SOURCE_LENGTH = 4_000_000;
/** Most modules one measurement reads, entrypoints included. */
export const MAX_MODULES = 2_000;
/** Deepest chain of re-exports followed from an entrypoint. */
export const MAX_REEXPORT_DEPTH = 32;
/** Most exported names one measurement may resolve, summed over every module and entrypoint. */
export const MAX_EXPORT_WORK = 1_000_000;

// thrown inside the walk when the work budget runs out; becomes the measurement's failure
class WorkBudgetExceeded extends Error {}

// one entry per declaration: true when it is documented
type Docs = boolean[];

type ExportItem =
  | { kind: "decl"; name: string; docs: Docs }
  | { kind: "local"; name: string; local: string }
  | { kind: "from"; name: string; source: string; imported: string };

interface ModuleAnalysis {
  moduleDoc: boolean;
  locals: Map<string, Docs>;
  imports: Map<string, { source: string; imported: string }>;
  exports: ExportItem[];
  stars: string[];
}

type Loaded =
  | { ok: true; analysis: ModuleAnalysis }
  | { ok: false; reason: string };

const UNDOCUMENTED: Docs = [false];

/** Measure the documentation of each entrypoint, given archive-relative paths. */
export async function measureDocumentation(
  entrypoints: readonly string[],
  readSource: ReadSource,
): Promise<DocumentationMeasurement> {
  const measurer = new Measurer(readSource);
  try {
    return await measureAll(measurer, entrypoints);
  } catch (error) {
    if (!(error instanceof WorkBudgetExceeded)) throw error;
    return {
      entrypoints: [],
      failure:
        `Could not measure documentation: the archive's exports and re-exports exceed ${MAX_EXPORT_WORK} names.`,
    };
  }
}

async function measureAll(
  measurer: Measurer,
  entrypoints: readonly string[],
): Promise<DocumentationMeasurement> {
  const results: EntrypointDocumentation[] = [];
  for (const path of entrypoints) {
    measurer.startEntrypoint();
    const loaded = await measurer.load(path);
    if (!loaded.ok) {
      return { entrypoints: [], failure: loaded.reason };
    }
    const exports: Map<string, Docs> = await measurer.exportsOf(path, []) ??
      new Map();
    let exportedSymbols = 0;
    let documentedSymbols = 0;
    for (const docs of exports.values()) {
      exportedSymbols += docs.length;
      documentedSymbols += docs.filter((d) => d).length;
    }
    results.push({
      path,
      hasModuleDoc: loaded.analysis.moduleDoc,
      exportedSymbols,
      documentedSymbols,
    });
  }
  return { entrypoints: results, failure: null };
}

class Measurer {
  private readonly loads = new Map<string, Promise<Loaded>>();
  private readonly resolved = new Map<string, Map<string, Docs> | null>();
  private work = 0;

  // every name placed in a module's export map spends one unit; past the budget
  // the measurement fails
  private spend(units: number): void {
    this.work += units;
    if (this.work > MAX_EXPORT_WORK) throw new WorkBudgetExceeded();
  }

  constructor(private readonly readSource: ReadSource) {}

  // a cycle's partial views depend on where the walk entered it, so each
  // entrypoint resolves afresh and no entrypoint's order changes another's counts
  startEntrypoint(): void {
    this.resolved.clear();
  }

  load(path: string): Promise<Loaded> {
    let pending = this.loads.get(path);
    if (pending === undefined) {
      pending = this.loads.size >= MAX_MODULES
        ? Promise.resolve({
          ok: false,
          reason:
            `Could not read ${path}: the archive has more than ${MAX_MODULES} modules to measure.`,
        })
        : this.read(path);
      this.loads.set(path, pending);
    }
    return pending;
  }

  private async read(path: string): Promise<Loaded> {
    let source: string | null;
    try {
      source = await this.readSource(path);
    } catch {
      source = null;
    }
    if (source === null || source.length > MAX_SOURCE_LENGTH) {
      return { ok: false, reason: `Could not read ${path}.` };
    }
    const parsed = parseExtensionModule(source, { path });
    if (!parsed.ok) {
      return { ok: false, reason: `Could not parse ${path}: ${parsed.reason}` };
    }
    return { ok: true, analysis: analyse(parsed.program, parsed.comments) };
  }

  /** The module's exports by name, or null when it cannot be read; a cycle reads as empty. */
  async exportsOf(
    path: string,
    stack: readonly string[],
  ): Promise<Map<string, Docs> | null> {
    if (this.resolved.has(path)) return this.resolved.get(path) ?? null;
    if (stack.includes(path)) return new Map();
    if (stack.length > MAX_REEXPORT_DEPTH) return null;
    const loaded = await this.load(path);
    if (!loaded.ok) {
      this.resolved.set(path, null);
      return null;
    }
    const inner = [...stack, path];
    const { analysis } = loaded;
    const out = new Map<string, Docs>();
    const add = (name: string, docs: Docs) => {
      this.spend(docs.length);
      const existing = out.get(name);
      if (existing === undefined) out.set(name, [...docs]);
      else for (const d of docs) existing.push(d);
    };
    for (const item of analysis.exports) {
      if (item.kind === "decl") add(item.name, item.docs);
      else if (item.kind === "local") {
        add(item.name, await this.localDocs(path, analysis, item.local, inner));
      } else {
        add(
          item.name,
          await this.importedDocs(path, item.source, item.imported, inner),
        );
      }
    }
    for (const source of analysis.stars) {
      const target = resolveSpecifier(path, source);
      if (target === null) continue;
      const theirs = await this.exportsOf(target, inner);
      for (const [name, docs] of theirs ?? []) {
        this.spend(1);
        if (name !== "default" && !out.has(name)) out.set(name, docs);
      }
    }
    this.resolved.set(path, out);
    return out;
  }

  private async localDocs(
    path: string,
    analysis: ModuleAnalysis,
    local: string,
    stack: readonly string[],
  ): Promise<Docs> {
    const declared = analysis.locals.get(local);
    if (declared !== undefined) return declared;
    const imported = analysis.imports.get(local);
    if (imported === undefined || imported.imported === "*") {
      return UNDOCUMENTED;
    }
    return await this.importedDocs(
      path,
      imported.source,
      imported.imported,
      stack,
    );
  }

  private async importedDocs(
    path: string,
    source: string,
    imported: string,
    stack: readonly string[],
  ): Promise<Docs> {
    const target = resolveSpecifier(path, source);
    if (target === null) return UNDOCUMENTED;
    const theirs = await this.exportsOf(target, stack);
    return theirs?.get(imported) ?? UNDOCUMENTED;
  }
}

/**
 * An archive-relative path for a relative specifier, or null for anything
 * else or a path that climbs out of the archive.
 */
function resolveSpecifier(from: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const segments = from.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function analyse(program: SyntaxNode, comments: CommentSpan[]): ModuleAnalysis {
  const body = nodes(program.body);
  const jsDocs = comments.filter(isJsDoc);
  const moduleComment = jsDocs.find((c) => hasModuleTag(String(c.value)));
  const analysis: ModuleAnalysis = {
    moduleDoc: moduleComment !== undefined &&
      jsDocDescription(String(moduleComment.value)) !== "",
    locals: new Map(),
    imports: new Map(),
    exports: [],
    stars: [],
  };
  // comments come in source order, so one cursor walks them beside the statements
  let cursor = 0;
  let previousEnd = 0;
  for (const statement of body) {
    const start = statement.start ?? 0;
    // the last JSDoc between the previous statement and this one, as deno doc attaches it
    let last: CommentSpan | undefined;
    while (
      cursor < jsDocs.length && (jsDocs[cursor].end ?? Infinity) <= start
    ) {
      if ((jsDocs[cursor].start ?? -1) >= previousEnd) last = jsDocs[cursor];
      cursor++;
    }
    const doc = last !== undefined &&
      jsDocDescription(String(last.value)) !== "";
    previousEnd = statement.end ?? start;
    collect(statement, doc, analysis);
  }
  return analysis;
}

function collect(
  statement: SyntaxNode,
  doc: boolean,
  analysis: ModuleAnalysis,
): void {
  switch (statement.type) {
    case "ImportDeclaration": {
      const source = stringValue(statement.source);
      if (source === null) return;
      for (const spec of nodes(statement.specifiers)) {
        const local = nameOf(spec.local);
        if (local === null) continue;
        const imported = spec.type === "ImportDefaultSpecifier"
          ? "default"
          : spec.type === "ImportNamespaceSpecifier"
          ? "*"
          : nameOf(spec.imported);
        if (imported !== null) {
          analysis.imports.set(local, { source, imported });
        }
      }
      return;
    }
    case "ExportNamedDeclaration": {
      const declaration = node(statement.declaration);
      if (declaration !== null) {
        for (const name of declaredNames(declaration)) {
          addLocal(analysis, name, doc);
          analysis.exports.push({ kind: "decl", name, docs: [doc] });
        }
        return;
      }
      const source = stringValue(statement.source);
      for (const spec of nodes(statement.specifiers)) {
        const name = nameOf(spec.exported);
        if (name === null) continue;
        if (spec.type === "ExportNamespaceSpecifier") {
          analysis.exports.push({ kind: "decl", name, docs: UNDOCUMENTED });
          continue;
        }
        const local = nameOf(spec.local);
        if (local === null) continue;
        analysis.exports.push(
          source === null
            ? { kind: "local", name, local }
            : { kind: "from", name, source, imported: local },
        );
      }
      return;
    }
    case "ExportAllDeclaration": {
      const source = stringValue(statement.source);
      if (source === null) return;
      const exported = nameOf(statement.exported);
      if (exported !== null) {
        analysis.exports.push({
          kind: "decl",
          name: exported,
          docs: UNDOCUMENTED,
        });
      } else {
        analysis.stars.push(source);
      }
      return;
    }
    case "ExportDefaultDeclaration": {
      const declaration = node(statement.declaration);
      if (declaration?.type === "Identifier") {
        const local = nameOf(declaration);
        if (local !== null) {
          analysis.exports.push({ kind: "local", name: "default", local });
        }
        return;
      }
      for (
        const name of declaration === null ? [] : declaredNames(declaration)
      ) {
        addLocal(analysis, name, doc);
      }
      analysis.exports.push({ kind: "decl", name: "default", docs: [doc] });
      return;
    }
    case "TSImportEqualsDeclaration": {
      const name = nameOf(statement.id);
      if (name === null) return;
      addLocal(analysis, name, doc);
      if (statement.isExport === true) {
        analysis.exports.push({ kind: "decl", name, docs: [doc] });
      }
      return;
    }
    default:
      for (const name of declaredNames(statement)) {
        addLocal(analysis, name, doc);
      }
  }
}

function addLocal(analysis: ModuleAnalysis, name: string, doc: boolean): void {
  const existing = analysis.locals.get(name);
  if (existing === undefined) analysis.locals.set(name, [doc]);
  else existing.push(doc);
}

/** The top-level names a declaration binds. */
function declaredNames(declaration: SyntaxNode): string[] {
  switch (declaration.type) {
    case "VariableDeclaration":
      return nodes(declaration.declarations).flatMap((d) =>
        bindingNames(node(d.id))
      );
    case "FunctionDeclaration":
    case "TSDeclareFunction":
    case "ClassDeclaration":
    case "TSInterfaceDeclaration":
    case "TSTypeAliasDeclaration":
    case "TSEnumDeclaration": {
      const name = nameOf(declaration.id);
      return name === null ? [] : [name];
    }
    case "TSModuleDeclaration": {
      if (declaration.global === true || declaration.kind === "global") {
        return [];
      }
      const id = node(declaration.id);
      // `namespace A.B {}` binds A
      const name = id?.type === "TSQualifiedName"
        ? leftmost(id)
        : id?.type === "Identifier"
        ? nameOf(id)
        : null;
      return name === null ? [] : [name];
    }
    default:
      return [];
  }
}

function leftmost(qualified: SyntaxNode): string | null {
  let current: SyntaxNode | null = qualified;
  while (current?.type === "TSQualifiedName") current = node(current.left);
  return current === null ? null : nameOf(current);
}

function bindingNames(pattern: SyntaxNode | null): string[] {
  if (pattern === null) return [];
  switch (pattern.type) {
    case "Identifier": {
      const name = nameOf(pattern);
      return name === null ? [] : [name];
    }
    case "ObjectPattern":
      return nodes(pattern.properties).flatMap((p) =>
        bindingNames(node(p.type === "RestElement" ? p.argument : p.value))
      );
    case "ArrayPattern":
      return nodes(pattern.elements).flatMap((e) => bindingNames(e));
    case "AssignmentPattern":
      return bindingNames(node(pattern.left));
    case "RestElement":
      return bindingNames(node(pattern.argument));
    default:
      return [];
  }
}

function node(value: unknown): SyntaxNode | null {
  return typeof value === "object" && value !== null &&
      typeof (value as { type?: unknown }).type === "string"
    ? value as SyntaxNode
    : null;
}

function nodes(value: unknown): SyntaxNode[] {
  if (!Array.isArray(value)) return [];
  const out: SyntaxNode[] = [];
  for (const item of value) {
    const n = node(item);
    if (n !== null) out.push(n);
  }
  return out;
}

function nameOf(value: unknown): string | null {
  const n = node(value);
  if (n === null) return null;
  if (n.type === "Identifier" && typeof n.name === "string") return n.name;
  if (n.type === "StringLiteral" && typeof n.value === "string") return n.value;
  return null;
}

function stringValue(value: unknown): string | null {
  const n = node(value);
  return n?.type === "StringLiteral" && typeof n.value === "string"
    ? n.value
    : null;
}

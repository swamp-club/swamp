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
 * The spec-scoped-queries check: a `queryData` call whose literal predicate
 * picks records by `modelType` and `name` but not `specName`, which returns
 * another spec's records once a second spec of the type writes the same
 * data name. Push and the registry both decide with these.
 */

import { isAuditedCodeFile } from "../dependency_audit/specifiers.ts";
import { parseExtensionModule, type SyntaxNode } from "../source/parse.ts";
import type { ArchiveFile } from "../secret_docs/inputs.ts";

/** The review rule whose findings the `spec-scoped-queries` factor counts. */
export const UNSCOPED_DATA_QUERY_RULE = "unscoped-data-query";

/** Files larger than this are not scanned; the factor then fails. */
export const MAX_DATA_QUERY_FILE_BYTES = 1024 * 1024;

/** More code files than this are not scanned; the factor then fails. */
export const MAX_DATA_QUERY_FILES = 10_000;

/** Findings past this many stop the scan; the factor then fails. */
export const MAX_SCANNED_DATA_QUERY_FINDINGS = 1000;

/** The most findings the registry stores for one version. */
export const MAX_STORED_DATA_QUERY_FINDINGS = 50;

/** A `queryData` call whose predicate does not name its spec. */
export interface DataQueryFinding {
  /** 1-based line of the call. */
  line: number;
  message: string;
}

const QUERY_DATA = "queryData";

// Stands in for a template placeholder, so text a placeholder interpolates
// never reads as a field name.
const PLACEHOLDER = "\u0000";

const MODEL_TYPE_EQUALS = /(?<![\w$.])modelType\s*==/;
const NAME_EQUALS_OR_IN = /(?<![\w$.])name\s*(?:==|in(?![\w$]))/;
const SPEC_NAME = /(?<![\w$])specName(?![\w$])/;

const EXPRESSION_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
]);

/**
 * Whether predicate text picks records by `modelType` and `name` (an
 * equality or an `in` list) without mentioning `specName` anywhere. Any
 * `specName` token counts as scoped, even in a negated clause.
 */
export function isUnscopedPredicate(text: string): boolean {
  return MODEL_TYPE_EQUALS.test(text) && NAME_EQUALS_OR_IN.test(text) &&
    !SPEC_NAME.test(text);
}

function isNode(value: unknown): value is SyntaxNode {
  return typeof value === "object" && value !== null &&
    typeof (value as { type?: unknown }).type === "string";
}

function unwrap(node: unknown): unknown {
  let current = node;
  while (isNode(current) && EXPRESSION_WRAPPERS.has(current.type)) {
    current = current.expression;
  }
  return current;
}

function isQueryDataCallee(callee: unknown): boolean {
  const node = unwrap(callee);
  if (!isNode(node)) return false;
  if (node.type === "Identifier") return node.name === QUERY_DATA;
  if (
    node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression"
  ) {
    return false;
  }
  const property = node.property;
  if (!isNode(property)) return false;
  if (node.computed === true) {
    return property.type === "StringLiteral" && property.value === QUERY_DATA;
  }
  return property.type === "Identifier" && property.name === QUERY_DATA;
}

/**
 * The text of a string or template literal, placeholders replaced by an
 * opaque marker; null for anything built at runtime.
 */
function literalText(argument: unknown): string | null {
  const node = unwrap(argument);
  if (!isNode(node)) return null;
  if (node.type === "StringLiteral" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type !== "TemplateLiteral" || !Array.isArray(node.quasis)) {
    return null;
  }
  const parts: string[] = [];
  for (const quasi of node.quasis) {
    const value = isNode(quasi) ? quasi.value : undefined;
    const raw = typeof value === "object" && value !== null
      ? (value as { raw?: unknown }).raw
      : undefined;
    parts.push(typeof raw === "string" ? raw : "");
  }
  return parts.join(PLACEHOLDER);
}

function lineOf(node: SyntaxNode): number {
  const loc = node.loc as { start?: { line?: unknown } } | undefined;
  const line = loc?.start?.line;
  return typeof line === "number" ? line : 1;
}

const MESSAGE =
  "`queryData` predicate filters by `modelType` and `name` but not " +
  "`specName`: once another spec of the same type writes a record under " +
  'that name, it returns that spec\'s records too. Add `specName == "<spec>"` ' +
  "to the predicate.";

/**
 * Every `queryData(...)` call in the module at `path` whose first argument
 * is a string or template literal that {@link isUnscopedPredicate} flags,
 * in source order. A predicate held in a variable or built by a function
 * is not read, and a module that does not parse yields nothing.
 */
export function detectUnscopedDataQueries(
  path: string,
  source: string,
): DataQueryFinding[] {
  if (!source.includes(QUERY_DATA)) return [];
  const parsed = parseExtensionModule(source, { path });
  if (!parsed.ok) return [];
  const found: { start: number; line: number }[] = [];
  // Explicit stack: extension source can nest deeply.
  const stack: SyntaxNode[] = [parsed.program];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      (node.type === "CallExpression" ||
        node.type === "OptionalCallExpression") &&
      isQueryDataCallee(node.callee) && Array.isArray(node.arguments)
    ) {
      const text = literalText(node.arguments[0]);
      if (text !== null && isUnscopedPredicate(text)) {
        found.push({ start: node.start ?? 0, line: lineOf(node) });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "extra") continue;
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) stack.push(item);
      } else if (isNode(value)) {
        stack.push(value);
      }
    }
  }
  return found
    .sort((a, b) => a.start - b.start)
    .map(({ line }) => ({ line, message: MESSAGE }));
}

/** Whether an archive path is bundler output rather than source an author wrote. */
function isBundlePath(path: string): boolean {
  const top = path.split("/")[0];
  return top === "bundles" || top.endsWith("-bundles");
}

/**
 * The archive paths the check reads: every code module that is not a test
 * and not bundler output, sorted. A file over
 * {@link MAX_DATA_QUERY_FILE_BYTES}, or more than
 * {@link MAX_DATA_QUERY_FILES} files, is not read and marks the scan
 * truncated, which fails the factor.
 */
export function dataQueryTargets(
  files: readonly ArchiveFile[],
): { targets: string[]; truncated: boolean; unread: string[] } {
  const targets: string[] = [];
  const unread: string[] = [];
  const sorted = [...files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
  for (const file of sorted) {
    if (!isAuditedCodeFile(file.path) || isBundlePath(file.path)) continue;
    if (
      file.size > MAX_DATA_QUERY_FILE_BYTES ||
      targets.length >= MAX_DATA_QUERY_FILES
    ) {
      unread.push(file.path);
      continue;
    }
    targets.push(file.path);
  }
  return { targets, truncated: unread.length > 0, unread };
}

/** A finding with the archive file it is in. */
export interface DataQueryLocatedFinding extends DataQueryFinding {
  file: string;
}

/** Whether an author accepted a finding. */
export type DataQueryAccepted = (finding: DataQueryLocatedFinding) => boolean;

/** A declared acceptance, as the archive's content metadata carries it. */
export interface DataQueryAcceptance {
  rule: string;
  file?: string;
  line?: number;
}

/** The acceptances that cover unscoped-data-query findings, each by file and line. */
export function dataQueryAcceptanceMatcher(
  acceptances: readonly DataQueryAcceptance[] | null | undefined,
): DataQueryAccepted {
  const lines = new Set<string>();
  for (const a of acceptances ?? []) {
    if (a.rule !== UNSCOPED_DATA_QUERY_RULE) continue;
    if (a.file !== undefined && a.line !== undefined) {
      lines.add(`${a.file}\0${a.line}`);
    }
  }
  return (f) => lines.has(`${f.file}\0${f.line}`);
}

/** The spec-scoped-queries outcome for one version. */
export interface DataQueryResult {
  passed: boolean;
  /** The unaccepted findings, at most {@link MAX_STORED_DATA_QUERY_FINDINGS}. */
  findings: DataQueryLocatedFinding[];
  /** How many unaccepted findings there were; a lower bound when truncated. */
  count: number;
  /** The scan stopped early (a cap), so the source was not all checked. */
  truncated: boolean;
}

/**
 * The outcome from the unaccepted findings: passed only when there are none
 * and the scan covered everything. Unchecked source is unknown, not safe.
 */
export function summarizeDataQueries(
  findings: DataQueryLocatedFinding[],
  truncated: boolean,
): DataQueryResult {
  return {
    passed: findings.length === 0 && !truncated,
    findings: findings.slice(0, MAX_STORED_DATA_QUERY_FINDINGS),
    count: findings.length,
    truncated,
  };
}

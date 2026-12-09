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

import type { BehaviorQuery } from "../../domain/models/behavior_query.ts";
import type { BehaviorSummary } from "../../domain/models/behavior_summary.ts";
import { ModelType } from "../../domain/models/model_type.ts";
import type { WorkflowQuery } from "../../domain/workflows/workflow_query.ts";
import type { WorkflowSummary } from "../../domain/workflows/workflow_summary.ts";

// FTS5 reads a doclist for each trigram of each term over the whole index, so
// these cap the trigrams one query asks for; they change how far FTS5 narrows,
// never which results matchBehavior returns
export const MAX_FTS_TERMS = 8;
export const MAX_FTS_FRAGMENT_LENGTH = 16;
export const MAX_FTS_CHARACTERS = 48;

export const MAX_INDEXED_USES = 8;

// trigram cannot match fewer than three characters
const MIN_FTS_TERM_LENGTH = 3;

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/** the free text matchBehavior reads, one FTS5 column each */
export interface BehaviorIndexedText {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly description: string;
  readonly tags: string;
}

// FTS5 sees the strings matchBehavior compares, so SQLite's own case folding,
// which differs from toLowerCase (U+0130), never decides a match
function indexable(field: string): string {
  return field.toLowerCase().replaceAll("\0", "�");
}

export function behaviorIndexedText(
  summary: BehaviorSummary,
): BehaviorIndexedText {
  return {
    id: indexable(summary.id),
    name: indexable(summary.name),
    type: indexable(summary.type),
    description: indexable(summary.description ?? ""),
    // a separator can only add candidates, since matchBehavior checks each
    // value alone
    tags: Object.values(summary.tags).map(indexable).join("\n"),
  };
}

/** a term FTS5 answers exactly as matchBehavior would */
export function ftsAnswerableTerm(term: string): boolean {
  return term.length >= MIN_FTS_TERM_LENGTH && PRINTABLE_ASCII.test(term);
}

/**
 * Every term is bound as an FTS5 string, so query text is never FTS5 syntax.
 * Undefined when no term is answerable: every row is then a candidate.
 */
export function behaviorFtsExpression(
  query: BehaviorQuery,
): string | undefined {
  return ftsExpressionOf(query.terms);
}

export function workflowFtsExpression(
  query: WorkflowQuery,
): string | undefined {
  return ftsExpressionOf(query.terms);
}

function ftsExpressionOf(terms: readonly string[]): string | undefined {
  // a row holding a term holds its prefix, and a fragment inside a kept one
  // rules out nothing more, so dropping either only adds candidates
  const fragments = [
    ...new Set(
      terms
        .filter(ftsAnswerableTerm)
        .map((term) => term.toLowerCase().slice(0, MAX_FTS_FRAGMENT_LENGTH)),
    ),
  ].sort((a, b) => b.length - a.length);
  const kept: string[] = [];
  let characters = 0;
  for (const fragment of fragments) {
    if (kept.length === MAX_FTS_TERMS) break;
    if (characters + fragment.length > MAX_FTS_CHARACTERS) continue;
    if (kept.some((k) => k.includes(fragment))) continue;
    kept.push(fragment);
    characters += fragment.length;
  }
  if (kept.length === 0) return undefined;
  return kept.map((f) => `"${f.replaceAll('"', '""')}"`).join(" AND ");
}

/** the free text matchWorkflow reads, one FTS5 column each */
export interface WorkflowIndexedText {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tags: string;
}

export function workflowIndexedText(
  summary: WorkflowSummary,
): WorkflowIndexedText {
  return {
    id: indexable(summary.id),
    name: indexable(summary.name),
    description: indexable(summary.description ?? ""),
    tags: Object.values(summary.tags).map(indexable).join("\n"),
  };
}

/** name: a definition or workflow name; type: a normalized model type */
export interface WorkflowReferenceKey {
  readonly kind: "name" | "type";
  readonly value: string;
}

// stored and queried values take this one mapping, which can merge two
// values but never split one, so a lookup only ever gains candidates
function referenceKey(value: string): string {
  return indexable(value).toWellFormed();
}

export function workflowIndexedReferences(
  summary: WorkflowSummary,
): WorkflowReferenceKey[] {
  const keys = new Map<string, WorkflowReferenceKey>();
  const add = (kind: WorkflowReferenceKey["kind"], value: string) => {
    const key = { kind, value: referenceKey(value) };
    keys.set(`${kind}\0${key.value}`, key);
  };
  const { definitions, types, workflows } = summary.references;
  for (const name of [...definitions, ...workflows]) add("name", name);
  for (const type of types) add("type", type);
  return [...keys.values()];
}

/**
 * one uses: filter as index keys: a name equal to name, or a type equal to
 * type or under it (from type + "/" up to, not including, type + "0")
 */
export interface WorkflowUsesLookup {
  readonly name: string;
  /** absent when the value normalizes to no type */
  readonly type?: string;
}

/** at most MAX_INDEXED_USES, longest first; matchWorkflow checks the rest */
export function workflowUsesLookups(
  query: WorkflowQuery,
): WorkflowUsesLookup[] {
  const values = [...new Set(query.uses)]
    .sort((a, b) => b.length - a.length)
    .slice(0, MAX_INDEXED_USES);
  return values.map((value) => {
    const type = ModelType.normalize(value);
    return {
      name: referenceKey(value),
      ...(type.length > 0 ? { type: referenceKey(type) } : {}),
    };
  });
}

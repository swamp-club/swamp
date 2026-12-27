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

import type { ServeReply } from "../request_dispatch.ts";
import type { AgentRequester } from "./agent_request.ts";
import { fitJson, jsonBytes } from "./reply_limit.ts";

/** what a repo is made of, as the caller and the agent may both see it */
export interface FoundBehavior {
  readonly name: string;
  readonly type: string;
  readonly description?: string;
  readonly methods?: readonly { name: string; description?: string }[];
}

export interface FoundWorkflow {
  readonly name: string;
  readonly description?: string;
}

export type RepoPart = "behaviors" | "workflows";

export interface FoundInRepo {
  readonly behaviors: readonly FoundBehavior[];
  readonly workflows: readonly FoundWorkflow[];
  /** what could not be read, so its absence here means nothing */
  readonly notRead?: readonly RepoPart[];
  /** present when more matched than are listed */
  readonly more?: { readonly behaviors: number; readonly workflows: number };
}

const MAX_FOUND = 10;
/** naming methods costs a request for each behavior */
const MAX_WITH_METHODS = 5;
const MAX_WORKFLOWS_READ = 10_000;
const MAX_OVERVIEW_BYTES = 4 * 1024;

export function wordsOf(query: string): string[] {
  return [
    ...new Set(query.toLowerCase().split(/[^\p{L}\p{N}@/]+/u).filter(Boolean)),
  ];
}

/** a word in the name counts for more than one in the text beside it */
export function matchScore(
  words: readonly string[],
  name: string,
  text: string,
): number {
  const lowerName = name.toLowerCase();
  const lowerText = text.toLowerCase();
  return words.reduce(
    (score, word) =>
      score + (lowerName.includes(word) ? 3 : 0) +
      (lowerText.includes(word) ? 1 : 0),
    0,
  );
}

/** the behaviors, their methods and the workflows that fit some words */
export async function searchRepo(
  request: AgentRequester,
  query: string,
): Promise<FoundInRepo> {
  const words = wordsOf(query);
  const { behaviors, workflows, notRead } = await readRepo(request);
  const foundBehaviors = best(
    behaviors,
    (b) => matchScore(words, b.name, `${b.type} ${b.description ?? ""}`),
  );
  const foundWorkflows = best(
    workflows,
    (w) => matchScore(words, w.name, w.description ?? ""),
  );
  const listed = foundBehaviors.slice(0, MAX_FOUND);
  const withMethods = await Promise.all(
    listed.map(async (behavior, index) =>
      index < MAX_WITH_METHODS
        ? { ...behavior, ...await methodsOf(request, behavior.id) }
        : behavior
    ),
  );
  const more = {
    behaviors: Math.max(0, foundBehaviors.length - MAX_FOUND),
    workflows: Math.max(0, foundWorkflows.length - MAX_FOUND),
  };
  return {
    behaviors: withMethods.map(({ id: _id, ...behavior }) => behavior),
    workflows: foundWorkflows.slice(0, MAX_FOUND),
    ...(more.behaviors + more.workflows > 0 ? { more } : {}),
    ...(notRead.length > 0 ? { notRead } : {}),
  };
}

export interface RepoOverview {
  readonly behaviorTypes: Readonly<Record<string, readonly string[]>>;
  readonly workflows: readonly string[];
  readonly counts: { readonly behaviors: number; readonly workflows: number };
  /** some names are left out to stay small; the counts are whole */
  readonly partial: boolean;
  readonly notRead?: readonly RepoPart[];
}

/** the repo's own names, small enough to start every run with */
export async function repoOverview(
  request: AgentRequester,
  maxBytes: number = MAX_OVERVIEW_BYTES,
): Promise<RepoOverview> {
  const { behaviors, workflows, notRead } = await readRepo(request);
  const byType: Record<string, string[]> = Object.create(null);
  for (const { type, name } of behaviors) (byType[type] ??= []).push(name);
  const names = {
    behaviorTypes: byType,
    workflows: workflows.map((workflow) => workflow.name),
  };
  const partial = jsonBytes(names) > maxBytes;
  const fitted = (fitJson(names, maxBytes, "start") ?? {}) as Partial<
    typeof names
  >;
  return {
    behaviorTypes: { ...fitted.behaviorTypes },
    workflows: fitted.workflows ?? [],
    counts: { behaviors: behaviors.length, workflows: workflows.length },
    partial,
    ...(notRead.length > 0 ? { notRead } : {}),
  };
}

interface NamedBehavior extends FoundBehavior {
  readonly id: string;
}

/** the caller or the agent may read none of them, which is an answer */
const REFUSED: ReadonlySet<string> = new Set([
  "unauthorized",
  "forbidden",
  "permission_denied",
]);

async function readRepo(request: AgentRequester): Promise<{
  notRead: RepoPart[];
  behaviors: NamedBehavior[];
  workflows: FoundWorkflow[];
}> {
  const [behaviors, workflows] = await Promise.all([
    request("model.search", {}),
    request("workflow.search", { limit: MAX_WORKFLOWS_READ }),
  ]);
  const failed = (reply: ServeReply) => !reply.ok && !REFUSED.has(reply.code);
  return {
    notRead: [
      ...(failed(behaviors) ? ["behaviors" as const] : []),
      ...(failed(workflows) ? ["workflows" as const] : []),
    ],
    behaviors: resultsOf(behaviors).flatMap((entry) =>
      typeof entry.name === "string" && typeof entry.type === "string" &&
        typeof entry.id === "string"
        ? [{
          id: entry.id,
          name: entry.name,
          type: entry.type,
          ...described(entry.description),
        }]
        : []
    ),
    workflows: resultsOf(workflows).flatMap((entry) =>
      typeof entry.name === "string"
        ? [{ name: entry.name, ...described(workflowText(entry)) }]
        : []
    ),
  };
}

// guidance says when to use the workflow, which is what a search asks
function workflowText(entry: Record<string, unknown>): unknown {
  return isRecord(entry.guidance) &&
      typeof entry.guidance.description === "string"
    ? entry.guidance.description
    : entry.description;
}

async function methodsOf(
  request: AgentRequester,
  id: string,
): Promise<Pick<FoundBehavior, "methods">> {
  const reply = await request("model.get", { modelIdOrName: id });
  const methods = reply.ok && isRecord(reply.payload) &&
      isRecord(reply.payload.data)
    ? reply.payload.data.methods
    : undefined;
  if (!Array.isArray(methods)) return {};
  return {
    methods: methods.filter(isRecord).map((method) => ({
      name: String(method.name),
      ...described(method.description),
    })),
  };
}

function best<T extends { readonly name: string }>(
  entries: readonly T[],
  scoreOf: (entry: T) => number,
): T[] {
  return entries.map((entry) => ({ entry, score: scoreOf(entry) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) =>
      b.score - a.score || a.entry.name.localeCompare(b.entry.name)
    )
    .map(({ entry }) => entry);
}

function described(value: unknown): { description?: string } {
  return typeof value === "string" && value !== ""
    ? { description: value }
    : {};
}

function resultsOf(reply: ServeReply): Record<string, unknown>[] {
  if (!reply.ok || !isRecord(reply.payload)) return [];
  const data = reply.payload.data;
  const results = isRecord(data) ? data.results : undefined;
  return Array.isArray(results) ? results.filter(isRecord) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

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

import type { LibSwampContext } from "../context.ts";
import type { SwampError } from "../errors.ts";

import { withGeneratorSpan } from "../../infrastructure/tracing/mod.ts";
export interface WorkflowSearchItem {
  id: string;
  name: string;
  description?: string;
  jobCount: number;
  stepCount: number;
  hasInputs: boolean;
  trigger?: { schedule?: string; inputs?: Record<string, unknown> };
  /** the body comes from workflow get */
  guidance?: { description: string };
}

export interface WorkflowSearchData {
  query: string;
  results: WorkflowSearchItem[];
}

export type WorkflowSearchEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: WorkflowSearchData }
  | { kind: "error"; error: SwampError };

export interface WorkflowSearchDeps {
  findAllWorkflows(): Promise<
    Array<{
      id: string;
      name: string;
      description?: string;
      jobs: ReadonlyArray<{ readonly steps: readonly unknown[] }>;
      inputs?: { properties?: Record<string, unknown> };
      trigger?: { schedule?: string; inputs?: Record<string, unknown> };
      guidance?: { readonly description: string };
    }>
  >;
}

export interface WorkflowSearchInput {
  query?: string;
}

// workflowSearch returns every workflow, since the interactive picker widens its query
export function filterWorkflowSearchItems<
  T extends { id: string; name: string; description?: string },
>(items: readonly T[], query: string | undefined): T[] {
  if (!query) return [...items];
  const lowerQuery = query.toLowerCase();
  return items.filter((w) =>
    w.name.toLowerCase().includes(lowerQuery) ||
    w.id.toLowerCase().includes(lowerQuery) ||
    (w.description ?? "").toLowerCase().includes(lowerQuery)
  );
}

export async function* workflowSearch(
  _ctx: LibSwampContext,
  deps: WorkflowSearchDeps,
  input: WorkflowSearchInput,
): AsyncGenerator<WorkflowSearchEvent> {
  yield* withGeneratorSpan(
    "swamp.workflow.search",
    { "search.query": input.query ?? "" },
    (async function* () {
      yield { kind: "resolving" };

      const allWorkflows = await deps.findAllWorkflows();
      const results: WorkflowSearchItem[] = allWorkflows.map((w) => ({
        id: w.id,
        name: w.name,
        description: w.description,
        jobCount: w.jobs.length,
        stepCount: w.jobs.reduce((n, j) => n + j.steps.length, 0),
        hasInputs: Object.keys(w.inputs?.properties ?? {}).length > 0,
        trigger: w.trigger,
        ...(w.guidance !== undefined &&
          { guidance: { description: w.guidance.description } }),
      }));

      yield {
        kind: "completed",
        data: {
          query: input.query ?? "",
          results,
        },
      };
    })(),
  );
}

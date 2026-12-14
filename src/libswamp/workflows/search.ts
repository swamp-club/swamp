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

import {
  setActiveSpanAttributes,
  withGeneratorSpan,
  withSpan,
} from "../../infrastructure/tracing/mod.ts";
import type { BehaviorWorkspace } from "../../domain/models/behavior_summary.ts";
import type { DefinitionRepository } from "../../domain/definitions/repositories.ts";
import {
  type DefinitionTypeEntry,
  DefinitionTypeLookup,
  typesThroughDefinitions,
} from "../../domain/workflows/definition_types.ts";
import type { Workflow } from "../../domain/workflows/workflow.ts";
import { matchWorkflow } from "../../domain/workflows/workflow_match.ts";
import { parseWorkflowQuery } from "../../domain/workflows/workflow_query.ts";
import {
  createWorkflowSummary,
  workflowSummaryOf,
} from "../../domain/workflows/workflow_summary.ts";
import {
  lookUpCurrentWorkspace,
  lookUpRegisteredWorkspaceNames,
} from "../workspace/current_workspace.ts";
import {
  type SearchScopeWarning,
  searchScopeWarnings,
  WORKFLOW_SEARCH_FOREIGN_FILTERS,
} from "../../domain/workspace/search_scope_warnings.ts";

// tags, references, typesFromDefinitions, dynamicReferences and workspace are absent from an older serve's reply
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
  tags?: Record<string, string>;
  references?: { definitions: string[]; types: string[]; workflows: string[] };
  /** normalized types of the definitions the steps name, resolved at search time */
  typesFromDefinitions?: string[];
  dynamicReferences?: boolean;
  /** the current repo's registered name; never its folder */
  workspace?: string;
}

export interface WorkflowSearchData {
  query: string;
  results: WorkflowSearchItem[];
  /** absent from an older serve's reply */
  warnings?: SearchScopeWarning[];
}

export type WorkflowSearchEvent =
  | { kind: "resolving" }
  | { kind: "completed"; data: WorkflowSearchData }
  | { kind: "error"; error: SwampError };

export interface WorkflowSearchDeps {
  findAllWorkflows(): Promise<readonly Workflow[]>;
  currentWorkspace?: () => Promise<BehaviorWorkspace | undefined>;
  /** left out over serve, so a remote caller never learns the host's other workspaces */
  registeredWorkspaceNames?: () => Promise<readonly string[]>;
  /**
   * what uses:<type> resolves steps' definition references through; it need
   * return only definitions named or identified by `references`, and over
   * serve only what the caller may read
   */
  findDefinitions?: (
    references: readonly string[],
  ) => Promise<readonly DefinitionTypeEntry[]>;
}

/** every definition a step could name, auto-definitions included and marked */
export async function readDefinitionTypeEntries(
  definitionRepo: DefinitionRepository,
): Promise<DefinitionTypeEntry[]> {
  const found = definitionRepo.findAllIncludingAutoGlobal
    ? await definitionRepo.findAllIncludingAutoGlobal()
    : await definitionRepo.findAllGlobal();
  return found.map((entry) => ({
    id: entry.definition.id,
    name: entry.definition.name,
    type: entry.type.normalized,
    ...("auto" in entry && entry.auto ? { auto: true } : {}),
  }));
}

export interface WorkflowSearchInput {
  query?: string;
}

// workflowSearch returns every workflow, since the interactive picker widens its query;
// this is idempotent, since the remote CLI filters a reply serve already filtered
export function filterWorkflowSearchItems(
  items: readonly WorkflowSearchItem[],
  queryText: string | undefined,
): WorkflowSearchItem[] {
  const query = parseWorkflowQuery(queryText ?? "");
  return items.filter((item) =>
    matchWorkflow(query, {
      ...createWorkflowSummary({
        // matchWorkflow reads only the workspace name
        ...(item.workspace !== undefined
          ? { workspace: { name: item.workspace, folder: "" } }
          : {}),
        id: item.id,
        name: item.name,
        ...(item.description !== undefined
          ? { description: item.description }
          : {}),
        tags: item.tags ?? {},
        ...(item.references !== undefined
          ? { references: item.references }
          : {}),
      }),
      ...(item.typesFromDefinitions !== undefined
        ? { typesFromDefinitions: item.typesFromDefinitions }
        : {}),
    })
  );
}

export async function* workflowSearch(
  ctx: LibSwampContext,
  deps: WorkflowSearchDeps,
  input: WorkflowSearchInput,
): AsyncGenerator<WorkflowSearchEvent> {
  yield* withGeneratorSpan(
    "swamp.workflow.search",
    { "search.query": input.query ?? "" },
    (async function* () {
      yield { kind: "resolving" };

      const findDefinitions = deps.findDefinitions;
      const [allWorkflows, workspace, registered] = await Promise.all([
        withSpan("swamp.workflow.definitions.load", {}, async (span) => {
          const found = await deps.findAllWorkflows();
          span.setAttribute("workflows.count", found.length);
          return found;
        }),
        lookUpCurrentWorkspace(ctx, deps.currentWorkspace),
        lookUpRegisteredWorkspaceNames(ctx, deps.registeredWorkspaceNames),
      ]);
      const summarized = allWorkflows.map((w) => ({
        w,
        summary: workflowSummaryOf(w),
      }));
      const lookup = findDefinitions === undefined ? undefined : await withSpan(
        "swamp.workflow.search.definition_types",
        {},
        async (span) => {
          const references = new Set<string>();
          for (const { summary } of summarized) {
            for (const reference of summary.references.definitions) {
              references.add(reference);
            }
          }
          try {
            const entries = await findDefinitions([...references]);
            span.setAttribute("definitions.count", entries.length);
            return DefinitionTypeLookup.of(entries);
          } catch (error) {
            // a search with no uses: filter must not fail on one unreadable definition
            ctx.logger
              .warn`Definitions could not be read, so uses:<type> matched only types steps name directly: ${
              String(error)
            }`;
            return undefined;
          }
        },
      );
      const scope = parseWorkflowQuery(input.query ?? "");
      const results: WorkflowSearchItem[] = summarized.map(({ w, summary }) => {
        return {
          id: w.id,
          name: w.name,
          description: w.description,
          jobCount: summary.jobCount,
          stepCount: summary.stepCount,
          hasInputs: Object.keys(w.inputs?.properties ?? {}).length > 0,
          trigger: w.trigger,
          ...(w.guidance !== undefined &&
            { guidance: { description: w.guidance.description } }),
          tags: { ...summary.tags },
          references: {
            definitions: [...summary.references.definitions],
            types: [...summary.references.types],
            workflows: [...summary.references.workflows],
          },
          ...(lookup !== undefined
            ? {
              typesFromDefinitions: typesThroughDefinitions(
                summary.references,
                lookup,
              ),
            }
            : {}),
          dynamicReferences: summary.dynamicReferences,
          ...(workspace !== undefined ? { workspace: workspace.name } : {}),
        };
      });

      setActiveSpanAttributes({ "search.results": results.length });
      yield {
        kind: "completed",
        data: {
          query: input.query ?? "",
          results,
          warnings: searchScopeWarnings({
            workspaceFilters: scope.workspaces,
            terms: scope.terms,
            foreignFilters: WORKFLOW_SEARCH_FOREIGN_FILTERS,
            registered,
            searched: {
              kind: "current_repo",
              ...(workspace !== undefined ? { workspace: workspace.name } : {}),
            },
          }),
        },
      };
    })(),
  );
}

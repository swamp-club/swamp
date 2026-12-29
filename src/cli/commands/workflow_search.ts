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

import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  readDefinitionTypeEntries,
  workflowSearch,
  type WorkflowSearchData,
  type WorkflowSearchDeps,
} from "../../libswamp/workflows/search.ts";
import {
  createCrossWorkspaceWorkflowSearchRenderer,
  createWorkflowSearchRenderer,
  type WorkflowPreviewDetail,
  type WorkflowPreviewFetcher,
} from "../../presentation/renderers/workflow_search.tsx";
import {
  createCrossWorkspaceWorkflowSearchDeps,
  crossWorkspaceWorkflowSearch,
} from "../../libswamp/workspace/cross_workspace_workflow_search.ts";
import { UserError } from "../../domain/errors.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
  searchOutputMode,
  withStdinJsonFallback,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import {
  emptyWorkflowQuery,
  parseWorkflowQuery,
  queryNeedsDefinitionTypes,
  workflowQueryTextOf,
} from "../../domain/workflows/workflow_query.ts";
import {
  createCurrentWorkspaceLookup,
  createRegisteredWorkspaceNamesLookup,
} from "../../libswamp/workspace/current_workspace.ts";
import type { WorkflowRepository } from "../../domain/workflows/repositories.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkflowSearchResponse } from "../../serve/protocol.ts";
import { WorkflowSearchReplySchema } from "../../serve/reply_schemas.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

function createWorkflowFetchPreview(
  repo: WorkflowRepository,
): WorkflowPreviewFetcher {
  return async (
    item,
  ): Promise<WorkflowPreviewDetail> => {
    const workflow = await repo.findByName(item.name);
    if (!workflow) {
      throw new Error(`Workflow not found: ${item.name}`);
    }
    const path = repo.getPath(workflow.id);
    const yaml = await Deno.readTextFile(path);
    return { yaml, name: workflow.name };
  };
}

async function crossWorkspaceSearchAction(
  options: AnyOptions,
  query: string | undefined,
): Promise<void> {
  // SWAMP_REPO_DIR is ignored rather than refused: agents and shells export it
  if (options.repoDir !== undefined) {
    throw new UserError(
      "--repo-dir cannot be combined with --all-workspaces or --workspace: they search registered workspaces, never a current repo.",
    );
  }
  if (options.server !== undefined) {
    throw new UserError(
      "--server cannot be combined with --all-workspaces or --workspace: a cross-workspace search runs locally.",
    );
  }
  const ctx = createContext(options as GlobalOptions, ["workflow", "search"]);
  const { mode, picker } = searchOutputMode(ctx);
  const workspaces: "all" | string[] = options.allWorkspaces === true
    ? "all"
    : options.workspace as string[];
  ctx.logger.debug`Searching workspaces for workflows with query: ${
    query ?? "(none)"
  }`;

  // as in a current-repo search, the picker gets everything and filters as
  // the user types
  const renderer = createCrossWorkspaceWorkflowSearchRenderer(
    mode,
    picker ? { pickerQuery: query ?? "" } : { interactive: false },
  );
  using deps = createCrossWorkspaceWorkflowSearchDeps();
  await consumeStream(
    crossWorkspaceWorkflowSearch(
      createLibSwampContext(),
      deps,
      {
        query: picker ? emptyWorkflowQuery : parseWorkflowQuery(query ?? ""),
        scopeQuery: parseWorkflowQuery(query ?? ""),
        workspaces,
      },
    ),
    renderer.handlers(),
  );
}

export async function workflowSearchAction(
  options: AnyOptions,
  ...queryParts: string[]
): Promise<void> {
  const query = queryParts.length > 0
    ? workflowQueryTextOf(queryParts)
    : undefined;
  if (options.allWorkspaces === true || options.workspace !== undefined) {
    await crossWorkspaceSearchAction(options, query);
    return;
  }
  const ctx = createContext(options as GlobalOptions, ["workflow", "search"]);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const response = await requestServerResponse<WorkflowSearchResponse>(
      { server, token },
      {
        type: "workflow.search",
        payload: { query },
      },
      WorkflowSearchReplySchema,
    );
    // a remote search prints a plain list and never starts the picker
    const renderer = createWorkflowSearchRenderer(
      searchOutputMode(ctx).mode,
      undefined,
      { interactive: false, remote: true },
    );
    await renderer.handlers().completed({
      kind: "completed",
      data: response.data as unknown as WorkflowSearchData,
    });
    return;
  }
  const { mode: effectiveMode, picker } = searchOutputMode(ctx);
  const libCtx = createLibSwampContext();
  ctx.logger.debug`Searching workflows with query: ${query ?? "(none)"}`;

  const repoDir = resolveRepoDir(options.repoDir);
  const { repoContext } = await requireInitializedRepoReadOnly({
    repoDir,
    outputMode: effectiveMode,
  });
  const repo = repoContext.workflowRepo;

  const deps: WorkflowSearchDeps = {
    findAllWorkflows: () => repo.findAll(),
    currentWorkspace: createCurrentWorkspaceLookup(repoDir),
    registeredWorkspaceNames: createRegisteredWorkspaceNamesLookup(),
  };
  // the picker re-filters as the query is edited, so a uses: typed there needs the types
  if (picker || queryNeedsDefinitionTypes(parseWorkflowQuery(query ?? ""))) {
    deps.findDefinitions = () =>
      readDefinitionTypeEntries(repoContext.definitionRepo);
  }

  const fetchPreview = picker ? createWorkflowFetchPreview(repo) : undefined;

  const renderer = createWorkflowSearchRenderer(effectiveMode, fetchPreview, {
    interactive: picker,
  });
  await consumeStream(
    workflowSearch(libCtx, deps, { query }),
    renderer.handlers(),
  );

  const selected = renderer.selectedItem();

  if (selected) {
    ctx.logger.debug`Selected workflow: ${selected.name}`;
    const action = renderer.selectedAction();

    if (action === "run") {
      ctx.logger.debug`Running workflow: ${selected.name}`;
      const cmd = new Deno.Command(Deno.execPath(), {
        args: ["workflow", "run", selected.name, "--repo-dir", repoDir],
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      const status = await cmd.output();
      if (!status.success) {
        Deno.exit(status.code);
      }
    }
  } else {
    ctx.logger.debug`Search completed`;
  }

  ctx.logger.debug("Workflow search command completed");
}

export const workflowSearchCommand = withRemoteOptions(
  new Command()
    .name("search")
    .alias("list")
    .description(
      "Search for workflows in this repo or in registered workspaces\n\n" +
        "In a terminal this opens a picker. Piped or redirected, it prints a " +
        "plain list and exits; across workspaces that is one line per " +
        "workflow: name, job and step counts, workspace (marked untrusted " +
        "where it applies) and tags. Without a " +
        "terminal on stdin the output is JSON.",
    )
    .example("Browse all workflows", "swamp workflow search")
    .example("Search by keyword", "swamp workflow search deploy")
    .example(
      "Every word must match; quote a phrase",
      'swamp workflow search deploy "web tier"',
    )
    .example("Filter by tag", "swamp workflow search deploy tag:team=platform")
    .example(
      "Workflows whose steps call a behavior, workflow or type (directly or via a behavior of that type)",
      "swamp workflow search uses:@swamp/aws/ec2",
    )
    .example(
      "Search every registered workspace",
      "swamp workflow search deploy --all-workspaces",
    )
    .example(
      "Filter every registered workspace's results with grep",
      "swamp workflow search --all-workspaces | grep deploy",
    )
    .example(
      "Search named workspaces",
      "swamp workflow search uses:@swamp/aws/s3 --workspace infra --workspace apps",
    )
    .arguments("[...query:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--all-workspaces",
      "Search every registered workspace instead of this repo",
      { conflicts: ["workspace"] },
    )
    .option(
      "--workspace <name:string>",
      "Search this registered workspace instead of this repo (repeatable)",
      { collect: true },
    ),
).action(workflowSearchAction);

withStdinJsonFallback(workflowSearchCommand);

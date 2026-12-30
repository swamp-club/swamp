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

import { WorkflowHistorySearchReplySchema } from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import { parseTags } from "../../libswamp/data/search.ts";
import { toRunData } from "../../libswamp/workflows/run.ts";
import {
  workflowHistorySearch,
  type WorkflowHistorySearchData,
  type WorkflowHistorySearchDeps,
  type WorkflowHistorySearchItem,
} from "../../libswamp/workflows/history_search.ts";
import type { WorkflowRunView } from "../../libswamp/workflows/workflow_run_view.ts";
import { renderWorkflowRunDisplay } from "../../presentation/renderers/workflow_run_display.ts";
import { createWorkflowHistorySearchRenderer } from "../../presentation/renderers/workflow_history_search.tsx";
import type { YamlWorkflowRunRepository } from "../../infrastructure/persistence/yaml_workflow_run_repository.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
  searchOutputMode,
  withStdinJsonFallback,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { checkUnmigratedNamespaceData } from "../resolve_datastore.ts";
import {
  createWorkflowId,
  createWorkflowRunId,
} from "../../domain/workflows/workflow_id.ts";
import {
  requestServerResponse,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type { WorkflowHistorySearchResponse } from "../../serve/protocol.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

function createHistoryFetchPreview(
  runRepo: YamlWorkflowRunRepository,
): (item: WorkflowHistorySearchItem) => Promise<WorkflowRunView> {
  return async (
    item: WorkflowHistorySearchItem,
  ): Promise<WorkflowRunView> => {
    const run = await runRepo.findById(
      createWorkflowId(item.workflowId),
      createWorkflowRunId(item.runId),
    );
    if (!run) {
      throw new Error(`Run not found: ${item.runId}`);
    }
    const path = runRepo.getPath(
      createWorkflowId(item.workflowId),
      createWorkflowRunId(item.runId),
    );
    return toRunData(run, path);
  };
}

export async function workflowHistorySearchAction(
  options: AnyOptions,
  query?: string,
): Promise<void> {
  const ctx = createContext(
    options as GlobalOptions,
    ["workflow", "history", "search"],
  );
  const { mode: effectiveMode, picker } = searchOutputMode(ctx);

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const parsedInputs = options.input
      ? parseTags(options.input as string[])
      : undefined;
    const response = await requestServerResponse<
      WorkflowHistorySearchResponse
    >(
      { server, token },
      {
        type: "workflow.history.search",
        payload: {
          query,
          workflow: options.workflow as string | undefined,
          inputs: parsedInputs,
          filter: options.filter as string | undefined,
        },
      },
      WorkflowHistorySearchReplySchema,
    );
    // a remote search prints a plain list and never starts the picker
    const renderer = createWorkflowHistorySearchRenderer(
      effectiveMode,
      undefined,
      { interactive: false },
    );
    await consumeStream(
      (async function* () {
        yield {
          kind: "completed" as const,
          data: response.data as unknown as WorkflowHistorySearchData,
        };
      })(),
      renderer.handlers(),
    );
    return;
  }

  const libCtx = createLibSwampContext();
  ctx.logger.debug`Searching workflow history with query: ${query ?? "(none)"}`;

  const { repoContext, datastoreResolver } =
    await requireInitializedRepoReadOnly({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: effectiveMode,
    });
  const workflowRepo = repoContext.workflowRepo;
  const runRepo = repoContext.workflowRunRepo;

  const deps: WorkflowHistorySearchDeps = {
    findAllWorkflows: () => workflowRepo.findAll(),
    // uses the lightweight summary projection: hydrating every run with its
    // inline step outputs runs out of memory on workflows with a large history
    findAllRunsByWorkflowId: (id) =>
      runRepo.findAllSummariesFromIndex(createWorkflowId(id)),
    runInputsOf: (workflowId, runId) =>
      runRepo.findPersistedInputs(
        createWorkflowId(workflowId),
        createWorkflowRunId(runId),
      ),
    retentionWatermarks: repoContext.retentionWatermarks,
  };

  const fetchPreview = picker ? createHistoryFetchPreview(runRepo) : undefined;

  const renderer = createWorkflowHistorySearchRenderer(
    effectiveMode,
    fetchPreview,
    { interactive: picker },
  );
  const parsedInputs = options.input
    ? parseTags(options.input as string[])
    : undefined;

  let resultCount = 0;
  const handlers = renderer.handlers();
  const origCompleted = handlers.completed;
  // await the picker: an unawaited picker lets the command end under it
  handlers.completed = async (e) => {
    resultCount = e.data.results.length;
    await origCompleted(e);
  };

  await consumeStream(
    workflowHistorySearch(libCtx, deps, {
      query,
      workflow: options.workflow as string | undefined,
      inputs: parsedInputs,
      filter: options.filter as string | undefined,
    }),
    handlers,
  );

  const selected = renderer.selectedItem();
  if (selected) {
    ctx.logger.debug`Selected run: ${selected.runId}`;
    if (effectiveMode === "json") {
      const run = await runRepo.findById(
        createWorkflowId(selected.workflowId),
        createWorkflowRunId(selected.runId),
      );
      if (run) {
        const path = runRepo.getPath(
          createWorkflowId(selected.workflowId),
          createWorkflowRunId(selected.runId),
        );
        const runData = toRunData(run, path);
        renderWorkflowRunDisplay(runData, effectiveMode);
      }
    }
  } else {
    ctx.logger.debug`Search completed with no selection`;
  }

  if (resultCount === 0) {
    const dsConfig = datastoreResolver.config();
    const unmigrated = await checkUnmigratedNamespaceData(
      dsConfig,
      resolveRepoDir(options.repoDir),
    );
    if (unmigrated.length > 0) {
      ctx.logger.warn(
        "Un-migrated data found at root level ({dirs}). " +
          "Run 'swamp datastore namespace migrate' to preview, " +
          'then --confirm to move data under the "{namespace}" namespace.',
        { dirs: unmigrated.join(", "), namespace: dsConfig.namespace },
      );
    }
  }

  ctx.logger.debug("Workflow history search command completed");
}

export const workflowHistorySearchCommand = withRemoteOptions(
  new Command()
    .name("search")
    .alias("list")
    .description("Search workflow run history")
    .example("Browse run history", "swamp workflow history search")
    .example("Search runs", "swamp workflow history search deploy")
    .example(
      "Filter by commit",
      "swamp workflow history search --filter 'inputs.commit == \"b3ff3a8a\"'",
    )
    .example(
      "Filter failed runs",
      "swamp workflow history search --filter 'status == \"failed\"'",
    )
    .example(
      "Failed runs that no approval rejected",
      "swamp workflow history search --filter 'status == \"failed\" && !approvalRejected'",
    )
    .arguments("[query:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--workflow <name:string>",
      "Filter by workflow name",
    )
    .option(
      "--input <input:string>",
      "Filter by workflow input (KEY=VALUE), can be repeated",
      { collect: true },
    )
    .option(
      "--filter <expression:string>",
      "Filter results with a CEL expression over run metadata (inputs, tags, status, timing, approvalRejected)",
    ),
).action(workflowHistorySearchAction);

withStdinJsonFallback(workflowHistorySearchCommand);

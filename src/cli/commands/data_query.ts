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

import {
  DataQueryPartReplySchema,
  DataQueryReplySchema,
} from "../../serve/reply_schemas.ts";
import { Command } from "@cliffy/command";
import { consumeStream } from "../../libswamp/stream.ts";
import { createLibSwampContext } from "../../libswamp/context.ts";
import {
  dataQuery,
  type DataQueryData,
  type DataQueryDeps,
  parseQuerySort,
  type QuerySort,
  requireSingleResult,
} from "../../libswamp/data/query.ts";
import { userErrorFromSwampError } from "../../libswamp/errors.ts";
import { createDataQueryRenderer } from "../../presentation/renderers/data_query.ts";
import { renderInteractiveQuery } from "../../presentation/renderers/data_query_tui.tsx";
import type { Sink } from "../../presentation/output/json_stream.ts";
import {
  createContext,
  type GlobalOptions,
  resolveRepoDir,
} from "../context.ts";
import { requireInitializedRepoReadOnly } from "../repo_context.ts";
import { UserError } from "../../domain/errors.ts";
import { createLatestRunResolver } from "../../domain/workflows/workflow_lookup.ts";
import { createModelReferenceResolver } from "../../domain/models/model_lookup.ts";
import {
  MalformedServerReplyError,
  type RequestResponseOptions,
  requestServerParts,
  resolveServerTokenFromOptions,
  resolveServeUrl,
  withRemoteOptions,
} from "../remote_run.ts";
import type {
  DataQueryInPartsPayload,
  DataQueryPayload,
  DataQueryResponse,
} from "../../serve/protocol.ts";
import type { OutputMode } from "../../presentation/output/output.ts";
import { assembleQueryReply } from "../../serve/data_query_parts.ts";

// deno-lint-ignore no-explicit-any
type AnyOptions = any;

/**
 * a single-result query asks for two matches, enough to tell one from several;
 * safe remotely because the server filters by read access and fills the limit
 * from surviving records. The stale-row check runs on the client.
 */
export function remoteQueryPayload(
  predicate: string,
  options: {
    limit?: number;
    select?: string;
    single: boolean;
    sort?: QuerySort;
    cursor?: string;
  },
): DataQueryPayload {
  return {
    predicate,
    limit: options.single ? 2 : options.limit,
    select: options.select,
    ...(options.sort && { sort: options.sort }),
    ...(options.cursor !== undefined && { cursor: options.cursor }),
  };
}

/** in parts, so no reply is one string; a serve that predates them replies whole */
export async function requestRemoteQuery(
  target: RequestResponseOptions,
  payload: DataQueryPayload,
): Promise<DataQueryData> {
  const inParts: DataQueryInPartsPayload = { ...payload, inParts: true };
  const { payload: reply, parts } = await requestServerParts<
    DataQueryResponse
  >(
    target,
    { type: "data.query", payload: inParts },
    { reply: DataQueryReplySchema, part: DataQueryPartReplySchema },
  );
  const data = reply.data as unknown as DataQueryData;
  if (reply.partItems === undefined) return data;
  const assembled = assembleQueryReply(data, parts, reply.partItems);
  // a part cannot say whether it holds records or projections, so they are checked once placed
  const parsed = DataQueryReplySchema.safeParse({ data: assembled });
  if (!parsed.success) {
    throw new MalformedServerReplyError(
      target.server,
      "data.query",
      parsed.error.issues[0],
    );
  }
  return assembled;
}

/**
 * the match count comes from the records the response carries, not its total,
 * so a malformed response fails clearly instead of crashing the renderer.
 */
export async function renderRemoteQueryResponse(
  predicate: string,
  data: DataQueryData,
  outputMode: OutputMode,
  single: boolean,
  sink?: Sink,
  page: { limit?: number; cursor?: string; stderr?: Sink } = {},
): Promise<void> {
  if (single) {
    const matches = data.projected
      ? data.projected.shape === "scalar"
        ? data.projected.values
        : data.projected.rows
      : data.results;
    const error = requireSingleResult({
      predicate,
      total: matches?.length ?? 0,
      specNameHint: data.specNameHint,
    });
    if (error) throw userErrorFromSwampError(error);
  }
  await createDataQueryRenderer(outputMode, false, {
    single,
    sink,
    predicate,
    ...page,
  }).handlers()
    .completed({ kind: "completed", data });
}

export const dataQueryCommand = withRemoteOptions(
  new Command()
    .name("query")
    .description(
      "Query data artifacts using CEL predicates (interactive TUI when no predicate given)",
    )
    .arguments("[predicate:string]")
    .option(
      "--repo-dir <dir:string>",
      "Repository directory (env: SWAMP_REPO_DIR)",
    )
    .option(
      "--limit <n:number>",
      "Maximum results (unlimited when omitted)",
    )
    .option(
      "--select <expr:string>",
      "CEL expression to extract fields from matching records (e.g. data.name)",
    )
    .option(
      "--single",
      "Require exactly one match; with --json, print the match (or its --select value) on its own instead of a results list",
      { conflicts: ["limit", "sort", "cursor"] },
    )
    .option(
      "--sort <field:string>",
      "Order by createdAt, tags.<key> (string compare) or size (numeric), as <field>[:asc|desc] (asc by default); capped at 10000 results without --limit",
    )
    .option(
      "--cursor <token:string>",
      "Continue a sorted query after the page that printed this cursor",
      { depends: ["sort"] },
    )
    .example(
      "Interactive mode",
      "swamp data query",
    )
    .example(
      "Filter by the behavior name stored with the data (modelName also works)",
      "swamp data query 'behaviorName == \"scanner\"'",
    )
    .example(
      "Read one item, resolving the behavior as data get does (model() also works)",
      'swamp data query \'behavior("scanner") && name == "result"\' --select content',
    )
    .example(
      "Filter with size threshold",
      "swamp data query 'size > 1048576'",
    )
    .example(
      "Project a single field",
      "swamp data query 'dataType == \"resource\"' --select data.name",
    )
    .example(
      "Get exactly one record as an object",
      'swamp data query \'behaviorName == "scanner" && name == "state"\' --single --json',
    )
    .example(
      "Newest first, 50 per page; pass the printed cursor for the next page",
      "swamp data query 'tags.type == \"agent-session\"' --sort createdAt:desc --limit 50",
    )
    .example(
      "Read from a workflow's latest run",
      "swamp data query 'workflowRunId == latestRun(\"deploy\") && version >= 0'",
    ),
).action(async function (options: AnyOptions, predicate?: string) {
  const ctx = createContext(options as GlobalOptions, ["data", "query"]);
  const single = options.single === true;
  const sort = options.sort === undefined
    ? undefined
    : parseQuerySort(options.sort as string);
  const cursor = options.cursor as string | undefined;

  if (single && !predicate) {
    throw new UserError(
      "A CEL predicate is required with --single.\n" +
        'Usage: swamp data query \'modelName == "scanner" && name == "state"\' --single',
    );
  }

  const server = resolveServeUrl(options.server as string | undefined);
  if (server) {
    if (!predicate) {
      throw new UserError(
        "A CEL predicate is required when using --server.\n" +
          "Interactive TUI mode is not available for remote queries.\n" +
          "Usage: swamp data query 'modelName == \"scanner\"' --server <url>",
      );
    }
    const token = await resolveServerTokenFromOptions(
      server,
      options,
    );
    const data = await requestRemoteQuery(
      { server, token },
      remoteQueryPayload(predicate, {
        limit: options.limit as number | undefined,
        select: options.select as string | undefined,
        single,
        sort,
        cursor,
      }),
    );
    await renderRemoteQueryResponse(
      predicate,
      data,
      ctx.outputMode,
      single,
      undefined,
      { limit: options.limit, cursor },
    );
    return;
  }

  const { repoContext, datastoreResolver } =
    await requireInitializedRepoReadOnly({
      repoDir: resolveRepoDir(options.repoDir),
      outputMode: ctx.outputMode,
    });
  const showNamespace = !!datastoreResolver.config().namespace;

  if (!repoContext.catalogStore) {
    throw new UserError(
      "Data query requires a catalog store. Please report this as a bug.",
    );
  }

  const queryService = repoContext.dataQueryService;
  const latestRunResolver = createLatestRunResolver(
    repoContext.workflowRepo,
    repoContext.workflowRunRepo,
  );
  const modelResolver = createModelReferenceResolver(
    repoContext.definitionRepo,
  );

  const deps: DataQueryDeps = {
    query: (pred, opts) =>
      queryService.query(pred, { ...opts, latestRunResolver, modelResolver }),
    queryPage: (pred, opts) =>
      queryService.queryPage(pred, {
        ...opts,
        latestRunResolver,
        modelResolver,
      }),
    specNameFallback: (pred) => queryService.specNameFallback(pred),
  };

  if (!predicate && Deno.stdout.isTerminal() && ctx.outputMode !== "json") {
    await renderInteractiveQuery({
      // The TUI renders no spec-name hint, so it skips the extra probes.
      queryDeps: { query: deps.query },
      distinctFn: (col) =>
        repoContext.catalogStore!.distinctValues(
          col as Parameters<
            typeof repoContext.catalogStore.distinctValues
          >[0],
        ),
      tagKeysFn: () => repoContext.catalogStore!.distinctTagKeys(),
      tagValuesFn: (key) => repoContext.catalogStore!.distinctTagValues(key),
    });
    return;
  }

  if (!predicate) {
    throw new UserError(
      "A CEL predicate is required in non-interactive mode.\n" +
        "Usage: swamp data query 'modelName == \"scanner\"'\n" +
        "Run without arguments in a terminal for interactive mode.",
    );
  }

  const libCtx = createLibSwampContext();

  const renderer = createDataQueryRenderer(ctx.outputMode, showNamespace, {
    single,
    predicate,
    limit: options.limit,
    cursor,
  });
  await consumeStream(
    dataQuery(libCtx, deps, {
      predicate,
      select: options.select as string | undefined,
      limit: options.limit as number | undefined,
      single,
      sort,
      cursor,
    }),
    renderer.handlers(),
  );

  ctx.logger.debug("Data query command completed");
});

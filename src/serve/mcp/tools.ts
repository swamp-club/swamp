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

import { z } from "zod";
import { isIdempotencyKey } from "../../domain/workflows/signal_wait.ts";
import type { HttpCaller } from "../http_caller_auth.ts";
import {
  isServerFailureCode,
  sanitizeErrorForClient,
} from "../handlers/shared.ts";
import { MAX_HTTP_ACTION_BODY_BYTES } from "../protocol.ts";
import type { ServeReply } from "../request_dispatch.ts";
import {
  readSearchScopeWarnings,
  type SearchScopeWarning,
} from "../../domain/workspace/search_scope_warnings.ts";
import {
  isWaitScope,
  WAIT_SCOPE_FORM,
} from "../../domain/workflows/wait_scope.ts";

export interface McpToolDeps {
  dispatch(
    caller: HttpCaller,
    type: McpRequestType,
    payload: Record<string, unknown>,
  ): Promise<ServeReply>;
  health(caller: HttpCaller): Promise<unknown>;
  /** this serve's name when a host runs it as a workspace */
  readonly workspace?: string;
  /** the host's address, to name where another workspace answers */
  readonly hostAddress?: string;
}

export interface McpToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: false;
}

export interface McpTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject;
  readonly annotations: McpToolAnnotations;
  run(
    args: Record<string, unknown>,
    caller: HttpCaller,
    deps: McpToolDeps,
  ): Promise<McpToolResult>;
}

/** reads a follower answers itself */
export const MCP_READ_REQUEST_TYPES = [
  "workflow.search",
  "workflow.get",
  "workflow.history.get",
  "workflow.history.logs",
  "workflow.run.search",
  "workflow.approvals",
  "workflow.waits",
  "data.search",
  "data.query",
  "data.get",
  "model.search",
  "model.get",
  "model.type.search",
  "model.output.get",
  "model.method.history.logs",
] as const;

/** writes a follower forwards to the leader */
export const MCP_WRITE_REQUEST_TYPES = [
  "workflow.run",
  "workflow.resume",
  "workflow.approve",
  "workflow.reject",
  "workflow.cancel",
  "workflow.signal",
  "model.method.run",
] as const;

export const MCP_REQUEST_TYPES = [
  ...MCP_READ_REQUEST_TYPES,
  ...MCP_WRITE_REQUEST_TYPES,
] as const;
export type McpRequestType = typeof MCP_REQUEST_TYPES[number];

const SEARCH_DEFAULT_LIMIT = 50;
const SEARCH_MAX_LIMIT = 200;
const RUN_LIST_DEFAULT_LIMIT = 20;
const RUN_LIST_MAX_LIMIT = 100;
const LOG_DEFAULT_TAIL = 200;
const LOG_MAX_TAIL = 1000;
export const LOG_MAX_BYTES = 64 * 1024;
const DATA_DEFAULT_LIMIT = 50;
const DATA_MAX_LIMIT = 200;
export const DATA_REPLY_MAX_BYTES = 256 * 1024;
const BEHAVIOR_DEFAULT_LIMIT = 50;
const BEHAVIOR_MAX_LIMIT = 200;

/**
 * sent at connect to every caller alike, so it names no workflow; kept under
 * the 512 characters some clients weigh
 */
export const MCP_INSTRUCTIONS =
  "This swamp server runs workflows and behaviors and reads data for the member. For data, find items with data_search, filter with CEL in data_query, read one with data_get. For tasks, call workflow_search and offer the workflows that fit; on first use call workflow_get for inputs and guidance, and follow it unless it conflicts with the ask. Run with workflow_run, follow with workflow_run_get. Behaviors: behavior_search, behavior_get, behavior_run, behavior_run_get.";

/** one answer for a run or wait that is missing and one the caller may not see */
export const HIDDEN_RUN_TEXT =
  "not_found: No run or wait with that id that you may act on.";

/** one answer for data that is missing and data the caller may not read */
export const HIDDEN_DATA_TEXT =
  "not_found: No data by that name that you may read.";

/** one answer for a behavior that is missing and one the caller may not read */
export const HIDDEN_BEHAVIOR_TEXT =
  "not_found: No behavior by that name that you may read.";

/** one answer for a behavior that is missing and one the caller may not run */
export const HIDDEN_BEHAVIOR_RUN_TEXT =
  "not_found: No behavior by that name that you may run.";

/** one answer for a behavior that is missing, refused, or has never finished a run */
export const HIDDEN_LATEST_RUN_TEXT =
  "not_found: No finished run of a behavior by that name that you may read.";

/** run alone does not let a caller read the run it started */
export const HIDDEN_METHOD_RUN_TEXT =
  "not_found: No run with that id that you may read. Reading a run needs read on its behavior, not only run.";

/** a search or query refused outright: the caller may read no data at all */
export const NO_DATA_TEXT = "forbidden: Your token may not read data here.";

const READ: McpToolAnnotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const workspaceArg = z.string().min(1).max(128).optional().describe(
  "The workspace to answer for. Leave it out for this server's own workspace.",
);

const runIdArg = z.string().uuid().describe("The run's full id.");

const workflowArg = z.string().min(1).max(512).describe(
  "The workflow's name or id.",
);

const idempotencyKeyArg = z.string().min(1).max(128)
  .regex(/^[A-Za-z0-9._:-]+$/).optional();

const inputsArg = z.record(z.string(), z.unknown()).optional();

const behaviorArg = z.string().min(1).max(512).describe(
  "The behavior's name or id.",
);

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: "health",
    title: "Server health",
    description:
      "This swamp server's health: its runs, schedules and webhooks, narrowed to what your token may read.",
    inputSchema: z.object({ workspace: workspaceArg }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => ok(await deps.health(caller))),
  },
  {
    name: "workflow_search",
    title: "Search workflows",
    description:
      "Search the workflows on this swamp server that your token may read. Every word must appear in a workflow's name, id, description or a tag value; quote a phrase to keep its words together. Filters: tag:key=value, tag:key, workspace:name, and uses:x for workflows whose steps call the behavior or workflow x, or the type x (or a type below it) directly or through a behavior of that type you may read, one level deep. A result with guidance carries its description, which says when to use the workflow. Filter names ignore case; warnings say when the filters cannot match, such as workspace: naming another workspace.",
    inputSchema: z.object({
      query: z.string().max(1024).optional().describe(
        "Words, quoted phrases and tag:, workspace: or uses: filters; leave it out to list every workflow.",
      ),
      limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional()
        .describe(
          `At most this many results (default ${SEARCH_DEFAULT_LIMIT}).`,
        ),
      offset: z.number().int().min(0).optional().describe(
        "Skip this many results, to page.",
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "workflow.search", {
          ...(typeof args.query === "string" && { query: args.query }),
          limit: typeof args.limit === "number"
            ? args.limit
            : SEARCH_DEFAULT_LIMIT,
          ...(typeof args.offset === "number" && { offset: args.offset }),
        });
        if (!reply.ok) return refused(reply);
        const payload = reply.payload as {
          data?: { results?: unknown[] };
          total?: number;
        };
        return ok({
          results: payload.data?.results ?? [],
          total: payload.total ?? 0,
          warnings: scopeWarningsOf(reply.payload, deps),
        });
      }),
  },
  {
    name: "workflow_get",
    title: "Get a workflow",
    description:
      "One workflow's definition on this swamp server, by name or id, if your token may read it, with any guidance from the people who maintain it.",
    inputSchema: z.object({ workflow: workflowArg, workspace: workspaceArg }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "workflow.get", {
          workflowIdOrName: String(args.workflow),
        });
        if (!reply.ok) return refused(reply);
        return ok((reply.payload as { data?: unknown }).data ?? null);
      }),
  },
  {
    name: "workflow_run",
    title: "Run a workflow",
    description:
      "Start a run of a workflow with inputs, as you. Answers the run id as soon as the run starts; follow it with workflow_run_get. Retrying with the same idempotencyKey returns the same run.",
    inputSchema: z.object({
      workflow: workflowArg,
      inputs: inputsArg.describe("The workflow's inputs, by name."),
      idempotencyKey: idempotencyKeyArg.describe(
        "A key that makes a retry return the first run instead of starting another; one is made up when left out and returned.",
      ),
      workspace: workspaceArg,
    }),
    annotations: WRITE,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const oversized = oversizedArgument(args.inputs, "inputs");
        if (oversized) return oversized;
        const idempotencyKey = typeof args.idempotencyKey === "string"
          ? args.idempotencyKey
          : crypto.randomUUID();
        const reply = await deps.dispatch(caller, "workflow.run", {
          workflowIdOrName: String(args.workflow),
          idempotencyKey,
          ...(isRecord(args.inputs) && { inputs: args.inputs }),
        });
        if (!reply.ok) {
          return reply.code === "still_working"
            ? toolError(
              `still_working: The run may still be starting; call workflow_run again with idempotencyKey ${idempotencyKey} to read its run id.`,
            )
            : refused(reply);
        }
        return ok({ ...asRecord(reply.payload), idempotencyKey });
      }),
  },
  {
    name: "workflow_run_get",
    title: "Get a run's status",
    description:
      "One workflow run's status, jobs and steps, by its full run id, if your token may read its workflow.",
    inputSchema: z.object({ runId: runIdArg, workspace: workspaceArg }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "workflow.history.get", {
          runId: String(args.runId),
        });
        if (!reply.ok) return refusedForRun(reply);
        return ok(reply.payload);
      }),
  },
  {
    name: "workflow_run_logs",
    title: "Read a run's log",
    description:
      `The last lines of a workflow run's log, by its full run id: ${LOG_DEFAULT_TAIL} lines unless you ask for up to ${LOG_MAX_TAIL}, and at most ${
        LOG_MAX_BYTES / 1024
      } KiB, cut from the start and marked truncated.`,
    inputSchema: z.object({
      runId: runIdArg,
      tail: z.number().int().min(1).max(LOG_MAX_TAIL).optional().describe(
        `How many of the last lines to read (default ${LOG_DEFAULT_TAIL}).`,
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const runId = String(args.runId);
        const reply = await deps.dispatch(caller, "workflow.history.logs", {
          runIdOrWorkflow: runId,
          tail: typeof args.tail === "number" ? args.tail : LOG_DEFAULT_TAIL,
        });
        if (!reply.ok) return refusedForRun(reply);
        return ok(logResult(runId, reply.payload));
      }),
  },
  {
    name: "workflow_run_list",
    title: "List runs",
    description:
      "Workflow runs your token may read, newest first, filtered by workflow, status or start time.",
    inputSchema: z.object({
      workflow: z.string().min(1).max(512).optional().describe(
        "Only runs of this workflow, by exact name.",
      ),
      status: z.string().min(1).max(64).optional().describe(
        "Only runs with this status, such as running, suspended, succeeded or failed.",
      ),
      since: z.string().min(1).max(64).optional().describe(
        "Only runs started at or after this time (ISO 8601) or this long ago (such as 1h or 7d).",
      ),
      limit: z.number().int().min(1).max(RUN_LIST_MAX_LIMIT).optional()
        .describe(
          `At most this many runs (default ${RUN_LIST_DEFAULT_LIMIT}).`,
        ),
      offset: z.number().int().min(0).optional().describe(
        "Skip this many runs, to page.",
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "workflow.run.search", {
          ...(typeof args.workflow === "string" &&
            { workflows: [args.workflow] }),
          ...(typeof args.status === "string" && { status: args.status }),
          ...(typeof args.since === "string" && { since: args.since }),
          limit: typeof args.limit === "number"
            ? args.limit
            : RUN_LIST_DEFAULT_LIMIT,
          ...(typeof args.offset === "number" && { offset: args.offset }),
        });
        if (!reply.ok) return refused(reply);
        const payload = reply.payload as {
          data?: { results?: unknown[] };
          total?: number;
        };
        return ok({
          runs: payload.data?.results ?? [],
          total: payload.total ?? 0,
        });
      }),
  },
  {
    name: "workflow_approval_list",
    title: "List pending approvals",
    description:
      "Approval gates waiting for a decision in runs your token may read. Pass a gate's runId, workflow, step, job and suspendedAt to workflow_approve or workflow_reject.",
    inputSchema: z.object({
      runId: runIdArg.optional().describe("Only this run's gates."),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "workflow.approvals", {});
        if (!reply.ok) return refused(reply);
        const approvals = listOf(reply.payload, "approvals");
        return ok({ approvals: forRun(approvals, args.runId) });
      }),
  },
  decisionTool("approve"),
  decisionTool("reject"),
  {
    name: "workflow_resume",
    title: "Resume a run",
    description:
      "Resume a suspended workflow run, as you, optionally adding inputs. A run waiting at an approval gate is decided with workflow_approve instead.",
    inputSchema: z.object({
      runId: runIdArg,
      workflow: workflowArg,
      inputs: inputsArg.describe("Inputs to add to the run, by name."),
      workspace: workspaceArg,
    }),
    annotations: WRITE,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const oversized = oversizedArgument(args.inputs, "inputs");
        if (oversized) return oversized;
        const reply = await deps.dispatch(caller, "workflow.resume", {
          workflowIdOrName: String(args.workflow),
          runId: String(args.runId),
          ...(isRecord(args.inputs) && { inputs: args.inputs }),
        });
        if (!reply.ok) return refusedForRun(reply);
        return ok(reply.payload);
      }),
  },
  {
    name: "workflow_cancel",
    title: "Cancel a run",
    description:
      "Cancel a running or suspended workflow run, as you, with an optional reason.",
    inputSchema: z.object({
      runId: runIdArg,
      reason: z.string().min(1).max(1024).optional().describe(
        "Why, for the run's record.",
      ),
      workspace: workspaceArg,
    }),
    annotations: WRITE,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "workflow.cancel", {
          runId: String(args.runId),
          ...(typeof args.reason === "string" && { reason: args.reason }),
        });
        if (!reply.ok) return refusedCancel(reply);
        return ok((reply.payload as { data?: unknown }).data ?? null);
      }),
  },
  {
    name: "workflow_wait_list",
    title: "List waits",
    description:
      "Signal waits open in runs your token may read: each wait's id, key, scope and deadline. Answer one with workflow_signal.",
    inputSchema: z.object({
      runId: runIdArg.optional().describe("Only this run's waits."),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "workflow.waits", {});
        if (!reply.ok) return refused(reply);
        const waits = listOf(reply.payload, "waits");
        return ok({ waits: forRun(waits, args.runId) });
      }),
  },
  {
    name: "workflow_signal",
    title: "Send a signal",
    description:
      "Send a signal with a payload, as you: to one wait by its waitId, or by workflow and key to that key's open wait (held for its next wait if none is open yet), with scope when the key is waited for once per scope.",
    inputSchema: z.object({
      waitId: z.string().uuid().optional().describe(
        "The wait to answer, from workflow_wait_list.",
      ),
      workflow: z.string().min(1).max(512).optional().describe(
        "With key, the workflow whose wait to answer.",
      ),
      key: z.string().min(1).max(512).optional().describe(
        "With workflow, the wait's key.",
      ),
      scope: z.string().refine(isWaitScope, `must be ${WAIT_SCOPE_FORM}`)
        .optional().describe(
          "With workflow and key, the one item the wait is for, such as a change id. Needed when the key has a scope.",
        ),
      payload: z.unknown().describe(
        "The signal's payload, as the wait expects it.",
      ),
      idempotencyKey: idempotencyKeyArg.describe(
        "A key that makes a retry deliver the signal only once.",
      ),
      workspace: workspaceArg,
    }),
    annotations: WRITE,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const byWait = typeof args.waitId === "string";
        const byKey = typeof args.workflow === "string" &&
          typeof args.key === "string";
        if (
          byWait === byKey ||
          (byWait && (args.workflow !== undefined || args.key !== undefined ||
            args.scope !== undefined))
        ) {
          return toolError(
            "invalid_request: Give either waitId, or both workflow and key, with scope only beside those.",
          );
        }
        const oversized = oversizedArgument(args.payload, "payload");
        if (oversized) return oversized;
        const idempotencyKey = typeof args.idempotencyKey === "string"
          ? { idempotencyKey: args.idempotencyKey }
          : {};
        const reply = await deps.dispatch(
          caller,
          "workflow.signal",
          byWait
            ? { waitId: args.waitId, payload: args.payload, ...idempotencyKey }
            : {
              workflow: args.workflow,
              key: args.key,
              ...(args.scope !== undefined ? { scope: args.scope } : {}),
              payload: args.payload,
              ...idempotencyKey,
            },
        );
        if (!reply.ok) return byWait ? refusedForRun(reply) : refused(reply);
        return ok(reply.payload);
      }),
  },
  {
    name: "data_search",
    title: "Search data",
    description:
      `Find data items on this swamp server that your token may read, by text and filters, newest version of each: metadata only, no content. At most ${DATA_MAX_LIMIT} (default ${DATA_DEFAULT_LIMIT}). The limit is applied before items you may not read are removed, so a page can come back short and cannot be paged: use data_query with sort and cursor to page.`,
    inputSchema: z.object({
      query: z.string().max(1024).optional().describe(
        "Text to match against names, types and owners; leave it out to list.",
      ),
      behavior: z.string().min(1).max(512).optional().describe(
        "Only data written by this behavior, by name or id.",
      ),
      workflow: z.string().min(1).max(512).optional().describe(
        "Only data written by runs of this workflow.",
      ),
      type: z.string().min(1).max(256).optional().describe(
        "Only data of this type, such as resource, log or file.",
      ),
      tags: z.record(z.string().max(256), z.string().max(1024)).optional()
        .describe("Only data carrying all of these tags."),
      since: z.string().min(1).max(64).optional().describe(
        "Only data written at or after this time (ISO 8601) or this long ago (such as 1h or 7d).",
      ),
      limit: z.number().int().min(1).max(DATA_MAX_LIMIT).optional().describe(
        `At most this many items (default ${DATA_DEFAULT_LIMIT}).`,
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "data.search", {
          ...(typeof args.query === "string" && { query: args.query }),
          ...(typeof args.behavior === "string" && { model: args.behavior }),
          ...(typeof args.workflow === "string" &&
            { workflow: args.workflow }),
          ...(typeof args.type === "string" && { type: args.type }),
          ...(isRecord(args.tags) && { tags: args.tags }),
          ...(typeof args.since === "string" && { since: args.since }),
          limit: typeof args.limit === "number"
            ? args.limit
            : DATA_DEFAULT_LIMIT,
        });
        if (!reply.ok) return refusedDataList(reply);
        const data = dataOf(reply.payload);
        const results = Array.isArray(data.results) ? data.results : [];
        return ok(cappedList("results", results, {
          limited: data.limited === true,
        }, DATA_SEARCH_HINT));
      }),
  },
  {
    name: "data_query",
    title: "Query data",
    description:
      `Filter the data your token may read with a CEL predicate over each item's fields (name, modelName, modelType, specName, dataType, tags, attributes, content, createdAt, version, workflowName, workflowRunId), optionally projecting each match with a CEL select. Latest versions only unless the predicate names version or isLatest; with specName == "<spec>", each item's newest version of that spec. At most ${DATA_MAX_LIMIT} (default ${DATA_DEFAULT_LIMIT}); a reply over ${
        DATA_REPLY_MAX_BYTES / 1024
      } KiB keeps whole items and is marked truncated. To page, sort and pass the reply's nextCursor.`,
    inputSchema: z.object({
      predicate: z.string().min(1).max(4096).describe(
        'A CEL expression each item must satisfy, such as modelName == "deploy" && attributes.status == "failed".',
      ),
      select: z.string().min(1).max(4096).optional().describe(
        "A CEL expression to return per match instead of the whole item, such as attributes.service or a map.",
      ),
      sortBy: z.string().min(1).max(256).optional().describe(
        "Sort by createdAt, size or tags.<key>; needed to page with cursor.",
      ),
      sortDirection: z.enum(["asc", "desc"]).optional().describe(
        "Sort direction (default desc).",
      ),
      cursor: z.string().min(1).max(16_384).optional().describe(
        "The nextCursor of the previous page of the same sorted query.",
      ),
      limit: z.number().int().min(1).max(DATA_MAX_LIMIT).optional().describe(
        `At most this many items (default ${DATA_DEFAULT_LIMIT}).`,
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        if (
          typeof args.cursor === "string" && typeof args.sortBy !== "string"
        ) {
          return toolError(
            "invalid_request: cursor pages a sorted query; pass the same sortBy.",
          );
        }
        const reply = await deps.dispatch(caller, "data.query", {
          predicate: String(args.predicate),
          ...(typeof args.select === "string" && { select: args.select }),
          ...(typeof args.sortBy === "string" && {
            sort: {
              field: args.sortBy,
              direction: args.sortDirection === "asc" ? "asc" : "desc",
            },
          }),
          ...(typeof args.cursor === "string" && { cursor: args.cursor }),
          limit: typeof args.limit === "number"
            ? args.limit
            : DATA_DEFAULT_LIMIT,
        });
        if (!reply.ok) return refusedDataList(reply);
        return ok(queryResult(dataOf(reply.payload)));
      }),
  },
  {
    name: "data_get",
    title: "Read a data item",
    description:
      `One data item your token may read, with its text content: by the behavior that wrote it, or by workflow (and optionally run) for data a workflow's steps wrote. Content over ${
        DATA_REPLY_MAX_BYTES / 1024
      } KiB is cut and marked truncated with its full contentLength; binary content is not returned.`,
    inputSchema: z.object({
      name: z.string().min(1).max(512).describe("The data item's name."),
      behavior: z.string().min(1).max(512).optional().describe(
        "The behavior that wrote it, by name or id.",
      ),
      behaviorType: z.string().min(1).max(256).optional().describe(
        "With behavior, its type, to choose among behaviors of several types that share the name.",
      ),
      workflow: z.string().min(1).max(512).optional().describe(
        "The workflow whose run wrote it, instead of behavior.",
      ),
      runId: z.string().uuid().optional().describe(
        "With workflow, the run that wrote it (default the latest run).",
      ),
      version: z.number().int().min(1).optional().describe(
        "The version to read (default the latest).",
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const byBehavior = typeof args.behavior === "string";
        const byWorkflow = typeof args.workflow === "string";
        if (byBehavior === byWorkflow) {
          return toolError(
            "invalid_request: Give either behavior or workflow.",
          );
        }
        if (args.runId !== undefined && !byWorkflow) {
          return toolError("invalid_request: runId goes with workflow.");
        }
        if (args.behaviorType !== undefined && !byBehavior) {
          return toolError("invalid_request: behaviorType goes with behavior.");
        }
        const reply = await deps.dispatch(caller, "data.get", {
          dataName: String(args.name),
          ...(byBehavior && { modelIdOrName: args.behavior }),
          ...(typeof args.behaviorType === "string" &&
            { modelType: args.behaviorType }),
          ...(byWorkflow && { workflowName: args.workflow }),
          ...(typeof args.runId === "string" && { runId: args.runId }),
          ...(typeof args.version === "number" && { version: args.version }),
          includeContent: true,
        });
        if (!reply.ok) return refusedDataItem(reply);
        return ok(dataItem(dataOf(reply.payload)));
      }),
  },
  {
    name: "behavior_search",
    title: "Search behaviors",
    description:
      `Search the behaviors on this swamp server that your token may read, by name, type or description: each one's name, type and description. At most ${BEHAVIOR_MAX_LIMIT} (default ${BEHAVIOR_DEFAULT_LIMIT}). Describe one and its methods with behavior_get. Filter names ignore case; warnings say when the filters cannot match, such as workspace: naming another workspace.`,
    inputSchema: z.object({
      query: z.string().max(1024).optional().describe(
        "Text to match; leave it out to list every behavior.",
      ),
      limit: z.number().int().min(1).max(BEHAVIOR_MAX_LIMIT).optional()
        .describe(
          `At most this many results (default ${BEHAVIOR_DEFAULT_LIMIT}).`,
        ),
      offset: z.number().int().min(0).optional().describe(
        "Skip this many results, to page.",
      ),
      state: z.array(z.string().min(1).max(256)).min(1).max(32).optional()
        .describe(
          "Only behaviors in one of these lifecycle states, or unknown.",
        ),
      adopt: z.boolean().optional().describe(
        "With state, a behavior with no record takes the state its lifecycle's adopt reports, where your token may run it.",
      ),
      includeAuto: z.boolean().optional().describe(
        "Also search behaviors created by running a type; a search by state always does.",
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "model.search", {
          ...(typeof args.query === "string" && { query: args.query }),
          ...(Array.isArray(args.state) && { state: args.state }),
          ...(typeof args.adopt === "boolean" && { adopt: args.adopt }),
          ...(typeof args.includeAuto === "boolean" &&
            { includeAuto: args.includeAuto }),
        });
        if (!reply.ok) return refusedBehaviorList(reply);
        const results = listOf(reply.payload, "results");
        return ok({
          ...paged(results, args),
          warnings: scopeWarningsOf(reply.payload, deps),
        });
      }),
  },
  {
    name: "behavior_get",
    title: "Describe a behavior",
    description:
      "One behavior on this swamp server, by name or id, if your token may read it: its type, global arguments and each method with its arguments' schema. Sensitive values are masked.",
    inputSchema: z.object({ behavior: behaviorArg, workspace: workspaceArg }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "model.get", {
          modelIdOrName: String(args.behavior),
        });
        if (!reply.ok) return refusedBehavior(reply);
        return ok(dataOf(reply.payload));
      }),
  },
  {
    name: "behavior_type_search",
    title: "Search behavior types",
    description:
      `The behavior types this swamp server knows, matching a query. At most ${BEHAVIOR_MAX_LIMIT} (default ${BEHAVIOR_DEFAULT_LIMIT}).`,
    inputSchema: z.object({
      query: z.string().max(1024).optional().describe(
        "Text to match in the type's name; leave it out to list every type.",
      ),
      limit: z.number().int().min(1).max(BEHAVIOR_MAX_LIMIT).optional()
        .describe(
          `At most this many results (default ${BEHAVIOR_DEFAULT_LIMIT}).`,
        ),
      offset: z.number().int().min(0).optional().describe(
        "Skip this many results, to page.",
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "model.type.search", {});
        if (!reply.ok) return refusedBehaviorList(reply);
        // serve answers every type; the CLI filters as it renders, so this does too
        const wanted = typeof args.query === "string"
          ? args.query.toLowerCase()
          : "";
        const results = listOf(reply.payload, "results").filter((entry) =>
          wanted === "" ||
          (isRecord(entry) &&
            String(entry.normalized ?? entry.raw ?? "").toLowerCase()
              .includes(wanted))
        );
        return ok(paged(results, args));
      }),
  },
  {
    name: "behavior_run",
    title: "Run a behavior method",
    description:
      "Start a run of one of a behavior's methods with inputs, as you. Answers the run id as soon as the run starts; follow it with behavior_run_get. A retry starts another run, so check behavior_run_get before retrying.",
    inputSchema: z.object({
      behavior: behaviorArg,
      method: z.string().min(1).max(256).describe("The method's name."),
      inputs: inputsArg.describe(
        "The method's inputs, by name, taken as literal values: expressions such as vault.get are not evaluated.",
      ),
      workspace: workspaceArg,
    }),
    annotations: WRITE,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const oversized = oversizedArgument(args.inputs, "inputs");
        if (oversized) return oversized;
        const reply = await deps.dispatch(caller, "model.method.run", {
          modelIdOrName: String(args.behavior),
          methodName: String(args.method),
          inputs: isRecord(args.inputs) ? args.inputs : {},
          literalInputs: true,
        });
        if (!reply.ok) {
          return reply.code === "still_working"
            ? toolError(
              `still_working: The run may have started; call behavior_run_get with behavior ${
                String(args.behavior)
              } to read its latest run before retrying.`,
            )
            : HIDDEN_DATA_CODES.has(reply.code)
            ? toolError(HIDDEN_BEHAVIOR_RUN_TEXT)
            : dataFailure(reply);
        }
        return ok({
          ...asRecord(reply.payload),
          behavior: String(args.behavior),
          method: String(args.method),
        });
      }),
  },
  {
    name: "behavior_run_get",
    title: "Get a behavior run",
    description:
      "A behavior method run's status, data artifacts and error: by the run id behavior_run answered, or the behavior's latest run. A run still going answers status running. Read an artifact with data_get and the log with behavior_run_logs.",
    inputSchema: z.object({
      runId: runIdArg.optional(),
      behavior: behaviorArg.optional().describe(
        "Instead of runId, read this behavior's latest run.",
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const byRun = typeof args.runId === "string";
        if (byRun === (typeof args.behavior === "string")) {
          return toolError("invalid_request: Give either runId or behavior.");
        }
        // a run still going has no output yet, so a retry must see it first
        if (!byRun) {
          const running = await activeMethodRun(
            caller,
            deps,
            behaviorRun(
              await behaviorName(caller, deps, String(args.behavior)),
            ),
          );
          if (running) return ok(running);
        }
        const reply = await deps.dispatch(caller, "model.output.get", {
          outputIdOrModelName: String(byRun ? args.runId : args.behavior),
        });
        if (reply.ok) return ok(withoutStack(dataOf(reply.payload)));
        if (!byRun) {
          return HIDDEN_DATA_CODES.has(reply.code)
            ? toolError(HIDDEN_LATEST_RUN_TEXT)
            : dataFailure(reply);
        }
        if (reply.code === "not_found") {
          const running = await activeMethodRun(
            caller,
            deps,
            runWithId(String(args.runId)),
          );
          if (running) return ok(running);
        }
        return HIDDEN_DATA_CODES.has(reply.code)
          ? toolError(HIDDEN_METHOD_RUN_TEXT)
          : dataFailure(reply);
      }),
  },
  {
    name: "behavior_run_logs",
    title: "Read a behavior run's log",
    description:
      `The last lines of what a finished behavior method run printed, by its run id, secrets masked: ${LOG_DEFAULT_TAIL} lines unless you ask for up to ${LOG_MAX_TAIL}, and at most ${
        LOG_MAX_BYTES / 1024
      } KiB, cut from the start and marked truncated.`,
    inputSchema: z.object({
      runId: runIdArg,
      tail: z.number().int().min(1).max(LOG_MAX_TAIL).optional().describe(
        `How many of the last lines to read (default ${LOG_DEFAULT_TAIL}).`,
      ),
      workspace: workspaceArg,
    }),
    annotations: READ,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const runId = String(args.runId);
        const reply = await deps.dispatch(
          caller,
          "model.method.history.logs",
          {
            outputIdOrModelName: runId,
            tail: typeof args.tail === "number" ? args.tail : LOG_DEFAULT_TAIL,
          },
        );
        if (reply.ok) return ok({ runId, ...keptLines(runLogLines(reply)) });
        if (!HIDDEN_DATA_CODES.has(reply.code)) return dataFailure(reply);
        if (
          reply.code === "not_found" &&
          await activeMethodRun(caller, deps, runWithId(runId))
        ) {
          return toolError(
            "run_running: The run is still going; its log can be read once it finishes.",
          );
        }
        return toolError(HIDDEN_METHOD_RUN_TEXT);
      }),
  },
];

function decisionTool(verb: "approve" | "reject"): McpTool {
  const type = verb === "approve" ? "workflow.approve" : "workflow.reject";
  return {
    name: `workflow_${verb}`,
    title: verb === "approve" ? "Approve a gate" : "Reject a gate",
    description: verb === "approve"
      ? "Approve an approval gate a run waits at, as you, with an optional reason. Take the gate's fields from workflow_approval_list. The reply's autoResumed says whether the run carried on; if not, resume it with workflow_resume."
      : "Reject an approval gate a run waits at, as you, with an optional reason. Take the gate's fields from workflow_approval_list; the run then fails at the gate.",
    inputSchema: z.object({
      runId: runIdArg,
      workflow: workflowArg,
      step: z.string().min(1).max(512).describe("The gate's step name."),
      job: z.string().min(1).max(512).optional().describe(
        "The gate's job, when its step name is in more than one job.",
      ),
      suspendedAt: z.string().datetime().describe(
        "When the gate began to wait, as workflow_approval_list gave it, so a gate asked again is not decided by mistake.",
      ),
      idempotencyKey: z.string().refine(isIdempotencyKey).optional().describe(
        "A key for safely retrying this decision.",
      ),
      reason: z.string().min(1).max(1024).optional().describe(
        "Why, for the run's record.",
      ),
      workspace: workspaceArg,
    }),
    annotations: WRITE,
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, type, {
          workflowIdOrName: String(args.workflow),
          runId: String(args.runId),
          stepName: String(args.step),
          ...(typeof args.job === "string" && { jobName: args.job }),
          suspendedAt: String(args.suspendedAt),
          ...(typeof args.idempotencyKey === "string" &&
            { idempotencyKey: args.idempotencyKey }),
          ...(typeof args.reason === "string" && { reason: args.reason }),
        });
        if (!reply.ok) return refusedForRun(reply);
        return ok(reply.payload);
      }),
  };
}

async function inWorkspace(
  args: Record<string, unknown>,
  deps: McpToolDeps,
  answer: () => Promise<McpToolResult>,
): Promise<McpToolResult> {
  const asked = args.workspace;
  if (typeof asked === "string" && asked !== deps.workspace) {
    return toolError(otherWorkspaceMessage(asked, deps));
  }
  return await answer();
}

function otherWorkspaceMessage(asked: string, deps: McpToolDeps): string {
  const here = deps.workspace === undefined
    ? "this server's own workspace"
    : `workspace ${deps.workspace}`;
  const there = deps.hostAddress === undefined
    ? "that workspace's own address"
    : `${deps.hostAddress}/w/${asked}/mcp`;
  return `This endpoint answers only ${here}; connect to ${there} for ${asked}.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : { value };
}

// held to what the CLI's HTTP action path accepts
function oversizedArgument(
  value: unknown,
  name: string,
): McpToolResult | undefined {
  if (value === undefined) return undefined;
  const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  return bytes > MAX_HTTP_ACTION_BODY_BYTES
    ? toolError(
      `invalid_request: ${name} is over ${MAX_HTTP_ACTION_BODY_BYTES} bytes.`,
    )
    : undefined;
}

function listOf(payload: unknown, name: string): unknown[] {
  const data = isRecord(payload) && isRecord(payload.data)
    ? payload.data
    : payload;
  const list = isRecord(data) ? data[name] : undefined;
  return Array.isArray(list) ? list : [];
}

function forRun(entries: unknown[], runId: unknown): unknown[] {
  if (typeof runId !== "string") return entries;
  const wanted = runId.toLowerCase();
  return entries.filter((entry) =>
    isRecord(entry) && typeof entry.runId === "string" &&
    entry.runId.toLowerCase() === wanted
  );
}

function logResult(runId: string, payload: unknown): Record<string, unknown> {
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : {};
  const log = isRecord(data.log) ? data.log : undefined;
  const lines = Array.isArray(log?.lines)
    ? log.lines.filter((line): line is string => typeof line === "string")
    : [];
  return { runId, ...keptLines(lines) };
}

export function keptLines(
  lines: readonly string[],
): { lines: string[]; truncated: boolean } {
  const encoder = new TextEncoder();
  const kept: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const size = encoder.encode(lines[i]).length + 1;
    if (bytes + size > LOG_MAX_BYTES) {
      return { lines: kept.reverse(), truncated: true };
    }
    bytes += size;
    kept.push(lines[i]);
  }
  return { lines: kept.reverse(), truncated: false };
}

function dataOf(payload: unknown): Record<string, unknown> {
  return isRecord(payload) && isRecord(payload.data) ? payload.data : {};
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

// whole entries up to the reply cap; one entry over it alone keeps its identity only
function cappedList(
  name: string,
  entries: readonly unknown[],
  rest: Record<string, unknown>,
  hint: string,
): Record<string, unknown> {
  const kept: unknown[] = [];
  let bytes = jsonBytes(rest);
  for (const entry of entries) {
    const size = jsonBytes(entry) + 1;
    if (bytes + size > DATA_REPLY_MAX_BYTES) {
      if (kept.length === 0) kept.push(oversizedEntry(entry));
      return {
        [name]: kept,
        ...rest,
        truncated: true,
        kept: kept.length,
        hint,
      };
    }
    bytes += size;
    kept.push(entry);
  }
  return { [name]: kept, ...rest, truncated: false };
}

const DATA_QUERY_HINT =
  "The reply was cut to fit; narrow it with select, a tighter predicate or a smaller limit.";
const DATA_SEARCH_HINT =
  "The reply was cut to fit; narrow it with a tighter query, behavior, workflow, type, tags or since, or a smaller limit.";

function oversizedEntry(entry: unknown): unknown {
  if (!isRecord(entry)) {
    return { omitted: "This value alone is over the reply limit." };
  }
  const { attributes: _a, content: _c, ...identity } = entry;
  return {
    ...identity,
    omitted:
      "attributes and content are over the reply limit; read the item with data_get.",
  };
}

function queryResult(data: Record<string, unknown>): Record<string, unknown> {
  const rest: Record<string, unknown> = {
    total: typeof data.total === "number" ? data.total : 0,
    limited: data.limited === true,
    ...(typeof data.nextCursor === "string" &&
      { nextCursor: data.nextCursor }),
  };
  const projected = isRecord(data.projected) ? data.projected : undefined;
  if (projected) {
    const values = Array.isArray(projected.values)
      ? projected.values
      : Array.isArray(projected.rows)
      ? projected.rows
      : [];
    return cappedList("values", values, rest, DATA_QUERY_HINT);
  }
  const results = Array.isArray(data.results) ? data.results : [];
  return cappedList(
    "results",
    results.map(withoutServerPath),
    rest,
    DATA_QUERY_HINT,
  );
}

// a stack names files inside serve's own binary; the message is what an app needs
function withoutStack(
  output: Record<string, unknown>,
): Record<string, unknown> {
  if (!isRecord(output.error) || !("stack" in output.error)) return output;
  const { stack: _stack, ...error } = output.error;
  return { ...output, error };
}

function withoutServerPath(record: unknown): unknown {
  if (!isRecord(record)) return record;
  const { path: _path, ...rest } = record;
  return rest;
}

// fields for the CLI or the server's own disk, never an agent's; content comes
// back capped by cutContent
const DATA_ITEM_DROPPED = new Set([
  "contentPath",
  "warnings",
  "replacementQuery",
  "latestRunQuery",
  "content",
  "contentEncoding",
]);

function dataItem(data: Record<string, unknown>): Record<string, unknown> {
  const item: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!DATA_ITEM_DROPPED.has(key)) item[key] = value;
  }
  if (Array.isArray(item.alternatives)) {
    item.alternatives = item.alternatives.map((alternative) => {
      if (!isRecord(alternative)) return alternative;
      const { replacementQuery: _q, ...rest } = alternative;
      return rest;
    });
  }
  if (typeof data.content !== "string") return item;
  if (data.contentEncoding === "base64") {
    return {
      ...item,
      contentOmitted: "Binary content is not returned over MCP.",
    };
  }
  return { ...item, ...cutContent(data.content) };
}

export function cutContent(
  content: string,
): { content: string; truncated: boolean; contentLength: number } {
  const bytes = new TextEncoder().encode(content);
  if (bytes.length <= DATA_REPLY_MAX_BYTES) {
    return { content, truncated: false, contentLength: bytes.length };
  }
  // a character cut in half at the end decodes as U+FFFD, which is dropped
  const kept = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, DATA_REPLY_MAX_BYTES)).replace(/\uFFFD$/, "");
  return { content: kept, truncated: true, contentLength: bytes.length };
}

// worded for MCP: another workspace answers at its own endpoint, not through a flag
function mcpScopeWarningText(
  warning: SearchScopeWarning,
  deps: McpToolDeps,
): string {
  switch (warning.code) {
    case "undeclared_lifecycle_state":
      return `No lifecycle this endpoint answers for declares the state "${warning.state}", so no behavior can be in it`;
    case "adopt_left_out_auto":
      return `adopt was not run for ${warning.count} ${
        warning.count === 1 ? "behavior" : "behaviors"
      } created by running a type, so a state shown with no record is the initial one`;
    case "types_not_installed":
      return `Behaviors of these types are left out, because the types are not installed and their states cannot be read: ${
        warning.types.join(", ")
      }`;
    case "contradictory_workspace_filters":
      return `${
        warning.workspaces.map((w) => `workspace:${w}`).join(" and ")
      } can't all match: a result belongs to one workspace. Keep one`;
    case "unknown_workspace":
      return `No workspace is named "${warning.workspace}"`;
    case "workspace_not_searched": {
      const there = deps.hostAddress === undefined
        ? "that workspace's own address"
        : `${deps.hostAddress}/w/${encodeURIComponent(warning.workspace)}/mcp`;
      return `workspace:${warning.workspace} only filters the workspace this endpoint answers for${
        warning.currentWorkspace !== undefined
          ? `, "${warning.currentWorkspace}"`
          : ""
      }; connect to ${there} to search that workspace`;
    }
    case "named_workspace_skipped":
      return `Workspace "${warning.workspace}" was not searched (${warning.reason})`;
    case "foreign_filter":
      return `${warning.prefix} filters ${warning.understoodBy} search only, so "${warning.term}" was matched as text; try ${
        warning.understoodBy === "workflow"
          ? "workflow_search"
          : "behavior_search"
      }`;
  }
}

function scopeWarningsOf(
  payload: unknown,
  deps: McpToolDeps,
): Record<string, unknown>[] {
  const data = isRecord(payload) && isRecord(payload.data)
    ? payload.data
    : payload;
  return readSearchScopeWarnings(isRecord(data) ? data.warnings : undefined)
    .map((w) => ({ ...w, message: mcpScopeWarningText(w, deps) }));
}

function paged(
  entries: readonly unknown[],
  args: Record<string, unknown>,
): Record<string, unknown> {
  const offset = typeof args.offset === "number" ? args.offset : 0;
  const limit = typeof args.limit === "number"
    ? args.limit
    : BEHAVIOR_DEFAULT_LIMIT;
  return {
    results: entries.slice(offset, offset + limit),
    total: entries.length,
  };
}

// a run's output is written when it ends; until then serve's own active runs,
// narrowed to what the caller may read, are the only record of it
async function activeMethodRun(
  caller: HttpCaller,
  deps: McpToolDeps,
  matches: (run: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown> | undefined> {
  const health = await deps.health(caller);
  const runs = isRecord(health) && Array.isArray(health.activeRuns)
    ? health.activeRuns
    : [];
  const found = runs.filter((entry): entry is Record<string, unknown> =>
    isRecord(entry) && entry.kind === "method-run" &&
    typeof entry.runId === "string" && matches(entry)
  );
  const run = found.reduce<Record<string, unknown> | undefined>(
    (latest, entry) =>
      latest === undefined ||
        Number(entry.durationMs ?? 0) < Number(latest.durationMs ?? 0)
        ? entry
        : latest,
    undefined,
  );
  if (run === undefined) return undefined;
  return {
    id: run.runId,
    modelName: run.resourceName,
    ...(typeof run.methodName === "string" &&
      { methodName: run.methodName }),
    status: "running",
  };
}

function runWithId(runId: string): (run: Record<string, unknown>) => boolean {
  const wanted = runId.toLowerCase();
  return (run) => String(run.runId).toLowerCase() === wanted;
}

function behaviorRun(name: string): (run: Record<string, unknown>) => boolean {
  return (run) => run.resourceName === name;
}

// active runs name their behavior, so an id is resolved to its name first
async function behaviorName(
  caller: HttpCaller,
  deps: McpToolDeps,
  behavior: string,
): Promise<string> {
  if (!z.string().uuid().safeParse(behavior).success) return behavior;
  const reply = await deps.dispatch(caller, "model.get", {
    modelIdOrName: behavior,
  });
  const name = reply.ok ? dataOf(reply.payload).name : undefined;
  return typeof name === "string" ? name : behavior;
}

// the log's own file path is the server's, so only its lines are kept
function runLogLines(reply: Extract<ServeReply, { ok: true }>): string[] {
  const data = dataOf(reply.payload);
  const log = data.type === "log" && isRecord(data.log) ? data.log : {};
  return Array.isArray(log.lines)
    ? log.lines.filter((line): line is string => typeof line === "string")
    : [];
}

function ok(value: unknown): McpToolResult {
  const structured = isRecord(value) ? value : { value };
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: structured,
  };
}

// a server failure's message is for the operator's log, never the caller
function refused(reply: Extract<ServeReply, { ok: false }>): McpToolResult {
  const message = isServerFailureCode(reply.code)
    ? "The server could not answer; its log has the cause."
    : reply.message;
  const gate = reply.details?.gate;
  const where = isRecord(gate)
    ? ` (gate: ${
      typeof gate.job === "string" ? `job ${gate.job}, ` : ""
    }step ${gate.step})`
    : "";
  return toolError(`${reply.code}: ${message}${where}`);
}

const HIDDEN_RUN_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "forbidden",
  "unauthorized",
  "permission_denied",
  "workflow_not_found",
  "workflow_history_logs_failed",
]);

function refusedForRun(
  reply: Extract<ServeReply, { ok: false }>,
): McpToolResult {
  return HIDDEN_RUN_CODES.has(reply.code)
    ? toolError(HIDDEN_RUN_TEXT)
    : refused(reply);
}

// the handler answers a missing and a refused run with one not-found text
function refusedCancel(
  reply: Extract<ServeReply, { ok: false }>,
): McpToolResult {
  if (reply.code === "workflow_cancel_failed") {
    return reply.message.startsWith("No cancellable run with id")
      ? toolError(HIDDEN_RUN_TEXT)
      : toolError(
        `run_not_cancellable: ${sanitizeErrorForClient(reply.message)}`,
      );
  }
  return refusedForRun(reply);
}

// refused here means the caller may read no data at all, which names nothing
const NO_DATA_CODES: ReadonlySet<string> = new Set([
  "unauthorized",
  "forbidden",
  "permission_denied",
  "access_not_configured",
]);

function refusedDataList(
  reply: Extract<ServeReply, { ok: false }>,
): McpToolResult {
  return NO_DATA_CODES.has(reply.code)
    ? toolError(NO_DATA_TEXT)
    : dataFailure(reply);
}

// a data or behavior handler's *_failed carries the caller's own mistake, such
// as a CEL error, already stripped of server paths; the agent needs it to fix it
function dataFailure(
  reply: Extract<ServeReply, { ok: false }>,
): McpToolResult {
  return /^(data|model)_[a-z_]+_failed$/.test(reply.code)
    ? toolError(`${reply.code}: ${sanitizeErrorForClient(reply.message)}`)
    : refused(reply);
}

const HIDDEN_DATA_CODES: ReadonlySet<string> = new Set([
  ...NO_DATA_CODES,
  "not_found",
]);

function refusedDataItem(
  reply: Extract<ServeReply, { ok: false }>,
): McpToolResult {
  return HIDDEN_DATA_CODES.has(reply.code)
    ? toolError(HIDDEN_DATA_TEXT)
    : dataFailure(reply);
}

function refusedBehaviorList(
  reply: Extract<ServeReply, { ok: false }>,
): McpToolResult {
  return NO_DATA_CODES.has(reply.code)
    ? toolError("forbidden: Your token may not read behaviors here.")
    : dataFailure(reply);
}

function refusedBehavior(
  reply: Extract<ServeReply, { ok: false }>,
): McpToolResult {
  return HIDDEN_DATA_CODES.has(reply.code)
    ? toolError(HIDDEN_BEHAVIOR_TEXT)
    : dataFailure(reply);
}

export function toolError(message: string): McpToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

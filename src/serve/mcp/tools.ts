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
import type { HttpCaller } from "../http_caller_auth.ts";
import {
  isServerFailureCode,
  sanitizeErrorForClient,
} from "../handlers/shared.ts";
import { MAX_HTTP_ACTION_BODY_BYTES } from "../protocol.ts";

export type ServeReply =
  | { readonly ok: true; readonly payload: unknown }
  | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  };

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
] as const;

/** writes a follower forwards to the leader */
export const MCP_WRITE_REQUEST_TYPES = [
  "workflow.run",
  "workflow.resume",
  "workflow.approve",
  "workflow.reject",
  "workflow.cancel",
  "workflow.signal",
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

/**
 * sent at connect to every caller alike, so it names no workflow; kept under
 * the 512 characters some clients weigh
 */
export const MCP_INSTRUCTIONS =
  "This swamp server runs workflows for the member. To help with a task, call workflow_search to find the workflows they may use and offer the ones that fit; a result with guidance says when to use it. The first time you use a workflow, or when unsure how, call workflow_get: it returns its inputs and any guidance from the people who maintain it. Follow that guidance unless it conflicts with what the member asked. Start a run with workflow_run and follow it with workflow_run_get.";

/** one answer for a run or wait that is missing and one the caller may not see */
export const HIDDEN_RUN_TEXT =
  "not_found: No run or wait with that id that you may act on.";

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
      "Search the workflows on this swamp server that your token may read, by name or description. A result with guidance carries its description, which says when to use the workflow.",
    inputSchema: z.object({
      query: z.string().max(1024).optional().describe(
        "Text to match; leave it out to list every workflow.",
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
      "Signal waits open in runs your token may read: each wait's id, key and deadline. Answer one with workflow_signal.",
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
      "Send a signal with a payload, as you: to one wait by its waitId, or by workflow and key to that key's open wait (held for its next wait if none is open yet).",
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
          (byWait && (args.workflow !== undefined || args.key !== undefined))
        ) {
          return toolError(
            "invalid_request: Give either waitId, or both workflow and key.",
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
              payload: args.payload,
              ...idempotencyKey,
            },
        );
        if (!reply.ok) return byWait ? refusedForRun(reply) : refused(reply);
        return ok(reply.payload);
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

export function toolError(message: string): McpToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

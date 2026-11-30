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
import { isServerFailureCode } from "../handlers/shared.ts";

/** a serve request's answer: its reply payload, or its error frame */
export type ServeReply =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface McpToolDeps {
  /** runs one request through serve's own request path as the caller */
  dispatch(
    caller: HttpCaller,
    type: McpRequestType,
    payload: Record<string, unknown>,
  ): Promise<ServeReply>;
  /** the health snapshot narrowed to what the caller may read */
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

export interface McpTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject;
  run(
    args: Record<string, unknown>,
    caller: HttpCaller,
    deps: McpToolDeps,
  ): Promise<McpToolResult>;
}

/** the serve requests the tools send; all are reads a follower answers */
export const MCP_REQUEST_TYPES = ["workflow.search", "workflow.get"] as const;
export type McpRequestType = typeof MCP_REQUEST_TYPES[number];

const SEARCH_DEFAULT_LIMIT = 50;
const SEARCH_MAX_LIMIT = 200;

const workspaceArg = z.string().min(1).max(128).optional().describe(
  "The workspace to answer for. Leave it out for this server's own workspace.",
);

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: "health",
    title: "Server health",
    description:
      "This swamp server's health: its runs, schedules and webhooks, narrowed to what your token may read.",
    inputSchema: z.object({ workspace: workspaceArg }),
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => ok(await deps.health(caller))),
  },
  {
    name: "workflow_search",
    title: "Search workflows",
    description:
      "Search the workflows on this swamp server that your token may read, by name or description.",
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
      "One workflow's definition on this swamp server, by name or id, if your token may read it.",
    inputSchema: z.object({
      workflow: z.string().min(1).max(512).describe(
        "The workflow's name or id.",
      ),
      workspace: workspaceArg,
    }),
    run: (args, caller, deps) =>
      inWorkspace(args, deps, async () => {
        const reply = await deps.dispatch(caller, "workflow.get", {
          workflowIdOrName: String(args.workflow),
        });
        if (!reply.ok) return refused(reply);
        return ok((reply.payload as { data?: unknown }).data ?? null);
      }),
  },
];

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

function ok(value: unknown): McpToolResult {
  const structured = value !== null && typeof value === "object" &&
      !Array.isArray(value)
    ? value as Record<string, unknown>
    : { value };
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
  return toolError(`${reply.code}: ${message}`);
}

export function toolError(message: string): McpToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

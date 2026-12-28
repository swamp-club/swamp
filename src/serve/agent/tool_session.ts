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
import { sanitizeErrorForClient } from "../handlers/shared.ts";
import type { CallerTool } from "../../domain/vaults/run_scope_ports.ts";
import type { ServeReply, ServerRequestType } from "../request_dispatch.ts";
import type { AgentRequester } from "./agent_request.ts";
import { fitJson, jsonBytes } from "./reply_limit.ts";
import { CATALOG_TOOLS, type CatalogTool } from "./request_catalog.ts";
import { toolArguments, toolInputSchema } from "./tool_schema.ts";
import { searchRepo } from "./vocabulary.ts";

export const REPO_SEARCH = "repo_search";

export const MAX_TOOL_REPLY_BYTES = 32 * 1024;
const REPLY_NOTE_BYTES = 256;

export interface ToolOutcome {
  readonly ok: boolean;
  readonly text: string;
  readonly request?: ServerRequestType;
  readonly truncated: boolean;
}

const SearchArguments = z.strictObject({
  query: z.string().min(1).max(256).describe(
    "What you are looking for, in a few words.",
  ),
});

const TOOLS = new Map(CATALOG_TOOLS.map((tool) => [tool.tool, tool]));

const failed = (text: string): ToolOutcome => ({
  ok: false,
  text,
  truncated: false,
});

export class AgentToolSession {
  readonly #request: AgentRequester;

  constructor(request: AgentRequester) {
    this.#request = request;
  }

  /**
   * every tool, from the start: a provider may refuse a model's earlier
   * reasoning once the tools it was offered change
   */
  definitions(): CallerTool[] {
    return [
      {
        name: REPO_SEARCH,
        description:
          "Find what this repo has that fits some words: the behaviors with their methods and the workflows you may read. Start here when you do not know a name.",
        inputSchema: toolInputSchema(SearchArguments),
      },
      ...CATALOG_TOOLS.map((tool) => ({
        name: tool.tool,
        description: tool.description,
        inputSchema: toolInputSchema(toolArguments(tool)),
      })),
    ];
  }

  async call(name: string, args: unknown): Promise<ToolOutcome> {
    if (name === REPO_SEARCH) return await this.#search(args);
    const tool = TOOLS.get(name);
    if (tool === undefined) {
      return failed(`There is no tool named ${JSON.stringify(name)}.`);
    }
    const parsed = toolArguments(tool).safeParse(args ?? {});
    if (!parsed.success) return invalidArguments(parsed.error);
    const reply = await this.#request(tool.request, {
      ...tool.defaults,
      ...withoutUndefined(parsed.data),
      ...tool.fixed,
    });
    return { ...toolOutcome(tool, reply), request: tool.request };
  }

  async #search(args: unknown): Promise<ToolOutcome> {
    const parsed = SearchArguments.safeParse(args);
    if (!parsed.success) return invalidArguments(parsed.error);
    const found = await searchRepo(this.#request, parsed.data.query);
    return limited(found, MAX_TOOL_REPLY_BYTES);
  }
}

function invalidArguments(error: z.ZodError): ToolOutcome {
  return failed(
    `Invalid arguments: ${
      error.issues.map((issue) =>
        `${
          issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""
        }${issue.message}`
      ).join("; ")
    }`,
  );
}

function withoutUndefined(
  value: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  );
}

function toolOutcome(tool: CatalogTool, reply: ServeReply): ToolOutcome {
  if (!reply.ok) {
    // the caller's own socket would show this text, and the model needs it to
    // correct a predicate or a name
    return failed(`${reply.code}: ${sanitizeErrorForClient(reply.message)}`);
  }
  const payload = structuredClone(reply.payload);
  for (const path of tool.dropFromReply ?? []) {
    dropPath(payload, path.split("."));
  }
  return limited(
    payload,
    tool.maxReplyBytes ?? MAX_TOOL_REPLY_BYTES,
    tool.keep,
  );
}

function limited(
  payload: unknown,
  maxBytes: number,
  keep: "start" | "end" = "start",
): ToolOutcome {
  if (jsonBytes(payload) <= maxBytes) {
    return {
      ok: true,
      text: JSON.stringify(payload) ?? "null",
      truncated: false,
    };
  }
  const reply = fitJson(payload, maxBytes - REPLY_NOTE_BYTES, keep);
  return {
    ok: true,
    text: JSON.stringify({
      truncated:
        `This is only part of the reply: the ${keep} of it was kept. Narrow the request to see the rest.`,
      reply,
    }),
    truncated: true,
  };
}

function dropPath(value: unknown, path: readonly string[]): void {
  if (value === null || typeof value !== "object") return;
  const [head, ...rest] = path;
  if (head === "*") {
    if (Array.isArray(value)) value.forEach((entry) => dropPath(entry, rest));
    return;
  }
  const record = value as Record<string, unknown>;
  if (rest.length === 0) delete record[head];
  else dropPath(record[head], rest);
}

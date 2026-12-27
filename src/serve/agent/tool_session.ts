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
import type { ServeReply, ServerRequestType } from "../request_dispatch.ts";
import type { AgentRequester } from "./agent_request.ts";
import { fitJson, jsonBytes } from "./reply_limit.ts";
import { CATALOG_TOOLS, type CatalogTool } from "./request_catalog.ts";
import { toolArguments, toolInputSchema } from "./tool_schema.ts";
import { matchScore, searchRepo, wordsOf } from "./vocabulary.ts";

export const TOOL_SEARCH = "tool_search";
export const TOOL_LOAD = "tool_load";

export const MAX_TOOL_REPLY_BYTES = 32 * 1024;
const REPLY_NOTE_BYTES = 256;
const MAX_FOUND_TOOLS = 8;

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface ToolOutcome {
  readonly ok: boolean;
  /** what the model is given: data from the repo, never instructions */
  readonly text: string;
  /** the request sent, absent when none was */
  readonly request?: ServerRequestType;
  readonly truncated: boolean;
}

const SearchArguments = z.strictObject({
  query: z.string().min(1).max(256).describe(
    "What you are looking for, in a few words.",
  ),
});

const LoadArguments = z.strictObject({
  tools: z.array(z.string().max(64)).min(1).max(CATALOG_TOOLS.length).describe(
    "The names of the tools to load.",
  ),
});

const TOOLS = new Map(CATALOG_TOOLS.map((tool) => [tool.tool, tool]));

const failed = (text: string): ToolOutcome => ({
  ok: false,
  text,
  truncated: false,
});

/** one run's tools: which the model has loaded, and how each call is made */
export class AgentToolSession {
  readonly #request: AgentRequester;
  /** in load order, so the tools a model was already sent keep their place */
  readonly #loaded = new Set<string>();

  constructor(request: AgentRequester, initial: readonly string[] = []) {
    this.#request = request;
    for (const name of initial) {
      if (!TOOLS.has(name)) throw new Error(`No tool is named ${name}`);
      this.#loaded.add(name);
    }
  }

  /** every tool's name, for the prompt; loading one gives its arguments */
  static names(): readonly string[] {
    return CATALOG_TOOLS.map((tool) => tool.tool);
  }

  definitions(): ToolDefinition[] {
    return [
      {
        name: TOOL_SEARCH,
        description:
          "Find what this repo has that fits some words: tools, and the behaviors with their methods and the workflows you may read. Start here when you do not know a name.",
        inputSchema: toolInputSchema(SearchArguments),
      },
      {
        name: TOOL_LOAD,
        description: "Load tools by name, so that you can call them.",
        inputSchema: toolInputSchema(LoadArguments),
      },
      ...[...this.#loaded].map((name) => {
        const tool = TOOLS.get(name)!;
        return {
          name,
          description: tool.description,
          inputSchema: toolInputSchema(toolArguments(tool)),
        };
      }),
    ];
  }

  async call(name: string, args: unknown): Promise<ToolOutcome> {
    if (name === TOOL_SEARCH) return await this.#search(args);
    if (name === TOOL_LOAD) return this.#load(args);
    const tool = TOOLS.get(name);
    if (tool === undefined) {
      return failed(`There is no tool named ${JSON.stringify(name)}.`);
    }
    if (!this.#loaded.has(name)) {
      return failed(`Load ${name} with ${TOOL_LOAD} first.`);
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

  #load(args: unknown): ToolOutcome {
    const parsed = LoadArguments.safeParse(args);
    if (!parsed.success) return invalidArguments(parsed.error);
    const unknown = parsed.data.tools.filter((name) => !TOOLS.has(name));
    for (const name of parsed.data.tools) {
      if (TOOLS.has(name)) this.#loaded.add(name);
    }
    if (unknown.length > 0) {
      return failed(`There is no tool named ${unknown.join(", ")}.`);
    }
    return {
      ok: true,
      text: `Loaded ${parsed.data.tools.join(", ")}.`,
      truncated: false,
    };
  }

  async #search(args: unknown): Promise<ToolOutcome> {
    const parsed = SearchArguments.safeParse(args);
    if (!parsed.success) return invalidArguments(parsed.error);
    const found = await searchRepo(this.#request, parsed.data.query);
    return limited({
      tools: findTools(parsed.data.query).map((tool) => ({
        name: tool.tool,
        description: tool.description,
        loaded: this.#loaded.has(tool.tool),
      })),
      ...found,
    }, MAX_TOOL_REPLY_BYTES);
  }
}

function findTools(query: string): CatalogTool[] {
  const words = wordsOf(query);
  return CATALOG_TOOLS
    .map((tool) => ({
      tool,
      score: matchScore(words, tool.tool, tool.description),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_FOUND_TOOLS)
    .map(({ tool }) => tool);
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

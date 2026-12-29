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

import { z } from "npm:zod@4";
import { getTicket, listTickets, searchTickets, summary } from "./_lib/tickets_data.ts";

const GlobalArgs = z.object({
  baseUrl: z.string().describe("Tracker base URL"),
});

type Ctx = {
  globalArgs: z.infer<typeof GlobalArgs>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

const any = z.record(z.string(), z.unknown());
const res = (description: string) => ({
  description,
  schema: any,
  lifetime: "infinite" as const,
  garbageCollection: 10,
});

export const behavior = {
  type: "@acme/tickets",
  version: "2026.11.29.1",
  globalArguments: GlobalArgs,
  resources: {
    issue: res("A single ticket without its journals"),
    journals: res("The journal (comment/change history) of a ticket"),
    issues: res("A page of tickets"),
    search: res("Ticket search results"),
  },
  methods: {
    get: {
      description: "Fetch one ticket by id (without journals)",
      arguments: z.object({ id: z.number().int().describe("Ticket id") }),
      execute: async (args: { id: number }, ctx: Ctx) => {
        const t = getTicket(args.id);
        if (!t) throw new Error(`Ticket ${args.id} not found`);
        const { journals: _j, ...rest } = t;
        return { dataHandles: [await ctx.writeResource("issue", `issue-${args.id}`, rest)] };
      },
    },
    journals: {
      description: "Fetch the journal history (comments and field changes) of a ticket",
      arguments: z.object({ id: z.number().int().describe("Ticket id") }),
      execute: async (args: { id: number }, ctx: Ctx) => {
        const t = getTicket(args.id);
        if (!t) throw new Error(`Ticket ${args.id} not found`);
        return {
          dataHandles: [await ctx.writeResource("journals", `journals-${args.id}`, {
            ticket: summary(t),
            journals: t.journals,
          })],
        };
      },
    },
    list: {
      description: "List tickets, most recently updated first",
      arguments: z.object({
        status: z.enum(["open", "closed", "all"]).default("open"),
        limit: z.number().int().default(25),
        offset: z.number().int().default(0),
      }),
      execute: async (
        args: { status: "open" | "closed" | "all"; limit: number; offset: number },
        ctx: Ctx,
      ) => ({ dataHandles: [await ctx.writeResource("issues", "list", listTickets(args))] }),
    },
    search: {
      description: "Full-text search over ticket subjects, descriptions and journals",
      arguments: z.object({
        query: z.string(),
        limit: z.number().int().default(25),
      }),
      execute: async (args: { query: string; limit: number }, ctx: Ctx) => ({
        dataHandles: [await ctx.writeResource("search", "search", searchTickets(args.query, args.limit))],
      }),
    },
  },
};

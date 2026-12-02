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

type Ctx = {
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

// Stands in for Slack: a post is recorded as data, one per channel.
export const behavior = {
  type: "@acme/chat",
  version: "2026.12.02.1",
  globalArguments: z.object({}),
  resources: {
    message: {
      description: "The last message posted to a channel",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    post: {
      description: "Post a message to a Slack channel",
      arguments: z.object({
        channel: z.string().describe("Channel, such as #core-oncall"),
        text: z.string().describe("Message text"),
      }),
      execute: async (args: { channel: string; text: string }, ctx: Ctx) => ({
        dataHandles: [
          await ctx.writeResource("message", `msg-${slug(args.channel)}`, {
            channel: args.channel,
            text: args.text,
          }),
        ],
      }),
    },
  },
};

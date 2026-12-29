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

const any = z.record(z.string(), z.unknown());
const res = (description: string) => ({
  description,
  schema: any,
  lifetime: "infinite" as const,
  garbageCollection: 10,
});

// Jo Mensah is left out on purpose: their tickets route by project owner.
const PEOPLE: Record<string, string> = {
  "Ana Costa": "core", "Ben Okafor": "money", "Chen Wei": "apps",
  "Dana Kim": "core", "Eli Novak": "money", "Fatima Zahra": "apps",
  "Gus Lindqvist": "core", "Hana Sato": "money", "Ivan Petrov": "apps",
};
const TEAMS = [
  { name: "core", slack: "#core-oncall", projects: ["platform", "infra"] },
  { name: "money", slack: "#money-oncall", projects: ["billing"] },
  { name: "apps", slack: "#apps-oncall", projects: ["mobile"] },
];

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

export const behavior = {
  type: "@acme/directory",
  version: "2026.12.02.1",
  globalArguments: z.object({}),
  resources: {
    person: res("One person and the team they belong to"),
    team: res("One team, its Slack channel and the projects it owns"),
  },
  methods: {
    sync: {
      description: "Sync people and teams from the company directory",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const handles = [];
        for (const [name, team] of Object.entries(PEOPLE)) {
          handles.push(await ctx.writeResource("person", slug(name), { name, team }));
        }
        for (const t of TEAMS) {
          handles.push(await ctx.writeResource("team", t.name, t));
        }
        return { dataHandles: handles };
      },
    },
  },
};

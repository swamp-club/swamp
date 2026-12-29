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

import { assertEquals } from "@std/assert";
import type {
  CrossWorkspaceBehaviorResult,
  CrossWorkspaceSearchData,
} from "../../libswamp/workspace/cross_workspace_search.ts";
import {
  START_SEARCH_RESULT_LIMIT,
  toStartBehaviorSearchReply,
} from "./start_behavior_search.ts";

function result(
  name: string,
  extra: Partial<CrossWorkspaceBehaviorResult> = {},
): CrossWorkspaceBehaviorResult {
  return {
    workspace: { name: "infra", folder: "/repos/infra" },
    trusted: true,
    id: `id-${name}`,
    name,
    type: "command/shell",
    tags: {},
    methodOverrides: [],
    ...extra,
  };
}

function data(
  results: CrossWorkspaceBehaviorResult[],
): CrossWorkspaceSearchData {
  return { query: "web", results, scanned: [], skipped: [], warnings: [] };
}

Deno.test("toStartBehaviorSearchReply: maps each field the page shows, method overrides by name only", () => {
  const reply = toStartBehaviorSearchReply({
    query: "type:command/shell web",
    results: [
      result("web", {
        trusted: false,
        typeVersion: "2026.01.01.1",
        description: "<b>serves</b>",
        tags: { env: "prod" },
        methods: ["execute"],
        methodOverrides: ["execute"],
      }),
    ],
    scanned: [{ workspace: "infra", brokenFiles: 2, matched: 1 }],
    skipped: [
      { workspace: "gone", reason: "missing" },
      {
        workspace: "huge",
        reason: "too_large",
        limit: { name: "files", value: 3 },
      },
    ],
    warnings: [],
  });

  assertEquals(reply, {
    query: "type:command/shell web",
    results: [{
      workspace: { name: "infra", folder: "/repos/infra" },
      trusted: false,
      id: "id-web",
      name: "web",
      type: "command/shell",
      typeVersion: "2026.01.01.1",
      description: "<b>serves</b>",
      tags: { env: "prod" },
      methods: ["execute"],
      methodOverrides: ["execute"],
    }],
    total: 1,
    scanned: [{ workspace: "infra", brokenFiles: 2, matched: 1 }],
    skipped: [
      { workspace: "gone", reason: "missing" },
      {
        workspace: "huge",
        reason: "too_large",
        limit: { name: "files", value: 3 },
      },
    ],
  });
});

Deno.test("toStartBehaviorSearchReply: leaves out optional fields a result does not have", () => {
  const [mapped] = toStartBehaviorSearchReply(data([result("web")])).results;
  assertEquals(Object.keys(mapped).sort(), [
    "id",
    "methodOverrides",
    "name",
    "tags",
    "trusted",
    "type",
    "workspace",
  ]);
});

Deno.test("toStartBehaviorSearchReply: caps results in order and reports the total before the cap", () => {
  const many = Array.from(
    { length: START_SEARCH_RESULT_LIMIT + 3 },
    (_, i) => result(`b${String(i).padStart(4, "0")}`),
  );
  const reply = toStartBehaviorSearchReply(data(many));
  assertEquals(reply.results.length, START_SEARCH_RESULT_LIMIT);
  assertEquals(reply.total, START_SEARCH_RESULT_LIMIT + 3);
  assertEquals(reply.results[0].name, "b0000");
  assertEquals(
    reply.results.at(-1)?.name,
    many[START_SEARCH_RESULT_LIMIT - 1].name,
  );
});

Deno.test("toStartBehaviorSearchReply: keeps a tag named __proto__ as a tag", () => {
  const tags = Object.fromEntries([["__proto__", "x"]]);
  const [mapped] = toStartBehaviorSearchReply(data([result("web", { tags })]))
    .results;
  assertEquals(Object.entries(mapped.tags), [["__proto__", "x"]]);
});

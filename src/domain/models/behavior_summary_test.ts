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

import { assert, assertEquals } from "@std/assert";
import {
  behaviorSummaryFromData,
  behaviorSummaryToData,
  createBehaviorSummary,
} from "./behavior_summary.ts";

const ID = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

function fullSummary() {
  return createBehaviorSummary({
    workspace: { name: "infra", folder: "/home/me/src/infra" },
    id: ID,
    name: "prod-web",
    type: "@swamp/aws/ec2",
    typeVersion: "1",
    description: "The web tier",
    tags: { env: "prod" },
    methods: ["sync", "create", "create"],
    methodOverrides: ["sync", "create"],
  });
}

Deno.test("createBehaviorSummary: sorts and dedupes method names", () => {
  const summary = fullSummary();
  assertEquals(summary.methods, ["create", "sync"]);
  assertEquals(summary.methodOverrides, ["create", "sync"]);
});

Deno.test("createBehaviorSummary: leaves optional fields absent and defaults the rest", () => {
  const summary = createBehaviorSummary({ id: ID, name: "n", type: "t" });
  assertEquals(summary, {
    id: ID,
    name: "n",
    type: "t",
    tags: {},
    methodOverrides: [],
  });
  assert(!("methods" in summary));
  assert(!("workspace" in summary));
});

Deno.test("createBehaviorSummary: copies tags so later changes to the input do not reach it", () => {
  const tags: Record<string, string> = { env: "prod" };
  const summary = createBehaviorSummary({ id: ID, name: "n", type: "t", tags });
  tags.env = "dev";
  assertEquals(summary.tags, { env: "prod" });
});

Deno.test("createBehaviorSummary: keeps a __proto__ tag as an ordinary tag", () => {
  const tags = JSON.parse('{"__proto__":"x","constructor":"y"}');
  const summary = createBehaviorSummary({ id: ID, name: "n", type: "t", tags });
  assertEquals(Object.keys(summary.tags).sort(), ["__proto__", "constructor"]);
  assertEquals(Object.getPrototypeOf(summary.tags), Object.prototype);
  assertEquals(summary.tags["__proto__"], "x");
});

Deno.test("behaviorSummaryFromData: reads back what behaviorSummaryToData wrote", () => {
  const summary = fullSummary();
  const stored = JSON.parse(JSON.stringify(behaviorSummaryToData(summary)));
  assertEquals(behaviorSummaryFromData(stored), summary);
});

Deno.test("behaviorSummaryFromData: reads back a summary with empty strings, as createBehaviorSummary accepts them", () => {
  const summary = createBehaviorSummary({
    workspace: { name: "", folder: "" },
    id: "",
    name: "",
    type: "",
  });
  assertEquals(
    behaviorSummaryFromData(behaviorSummaryToData(summary)),
    summary,
  );
});

Deno.test("behaviorSummaryFromData: keeps an empty method list apart from a missing one", () => {
  const withEmpty = createBehaviorSummary({
    id: ID,
    name: "n",
    type: "t",
    methods: [],
  });
  const read = behaviorSummaryFromData(behaviorSummaryToData(withEmpty));
  assertEquals(read?.methods, []);
  const withNone = createBehaviorSummary({ id: ID, name: "n", type: "t" });
  const readNone = behaviorSummaryFromData(behaviorSummaryToData(withNone));
  assert(readNone !== undefined && !("methods" in readNone));
});

Deno.test("behaviorSummaryFromData: rejects malformed rows", () => {
  const good = behaviorSummaryToData(fullSummary());
  const bad: unknown[] = [
    null,
    "summary",
    [],
    { ...good, id: undefined },
    { ...good, name: 3 },
    { ...good, type: undefined },
    { ...good, typeVersion: 1 },
    { ...good, description: null },
    { ...good, tags: { env: 1 } },
    { ...good, tags: ["a"] },
    { ...good, tags: undefined },
    { ...good, methods: "create" },
    { ...good, methods: [1] },
    { ...good, methodOverrides: undefined },
    { ...good, workspace: { name: "infra" } },
    { ...good, workspace: "infra" },
  ];
  for (const row of bad) {
    assertEquals(behaviorSummaryFromData(row), undefined, JSON.stringify(row));
  }
});

Deno.test("behaviorSummaryToData: never carries argument values", () => {
  const data = behaviorSummaryToData(fullSummary());
  assertEquals(Object.keys(data).sort(), [
    "description",
    "id",
    "methodOverrides",
    "methods",
    "name",
    "tags",
    "type",
    "typeVersion",
    "workspace",
  ]);
});

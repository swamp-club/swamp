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
import { matchBehavior } from "./behavior_match.ts";
import { parseBehaviorQuery } from "./behavior_query.ts";
import { createBehaviorSummary } from "./behavior_summary.ts";

const web = createBehaviorSummary({
  workspace: { name: "infra", folder: "/home/me/src/infra" },
  id: "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  name: "prod-web",
  type: "@swamp/aws/ec2",
  description: "Serves the Storefront",
  tags: { env: "Prod", team: "edge" },
});

const bare = createBehaviorSummary({
  id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  name: "scratch",
  type: "command/shell",
});

function matches(text: string, summary = web): boolean {
  return matchBehavior(parseBehaviorQuery(text), summary);
}

Deno.test("matchBehavior: an empty query matches every summary", () => {
  assertEquals(matches(""), true);
  assertEquals(matches("", bare), true);
});

Deno.test("matchBehavior: every term must match, in any field", () => {
  assertEquals(matches("prod web"), true);
  assertEquals(matches("web prod"), true);
  assertEquals(matches("prod nothing"), false);
});

Deno.test("matchBehavior: terms match id, name, type, description and tag values, ignoring case", () => {
  assertEquals(matches("6F1C2A8E"), true);
  assertEquals(matches("PROD-WEB"), true);
  assertEquals(matches("aws/EC2"), true);
  assertEquals(matches("storefront"), true);
  assertEquals(matches("EDGE"), true);
});

Deno.test("matchBehavior: terms do not match tag keys or the workspace", () => {
  assertEquals(matches("team"), false);
  assertEquals(matches("infra"), false);
});

Deno.test("matchBehavior: a summary with no description, tags or workspace matches on what it has", () => {
  assertEquals(matches("scratch", bare), true);
  assertEquals(matches("shell", bare), true);
  assertEquals(matches("prod", bare), false);
});

Deno.test("matchBehavior: a type filter matches the type and every type under it", () => {
  assertEquals(matches("type:@swamp/aws/ec2"), true);
  assertEquals(matches("type:@swamp/aws"), true);
  assertEquals(matches("type:@swamp"), true);
  assertEquals(matches("type:@swamp/aw"), false);
  assertEquals(matches("type:aws/ec2"), false);
});

Deno.test("matchBehavior: a type filter is normalized like stored types", () => {
  assertEquals(matches("type:@SWAMP/AWS/EC2"), true);
  assertEquals(matches("type:@swamp::aws::ec2"), true);
  assertEquals(matches("type:@swamp.aws"), true);
  assertEquals(matches('type:"/@swamp//aws/"'), true);
  assertEquals(matches("type:command.shell", bare), true);
});

Deno.test("matchBehavior: a type filter that normalizes to nothing matches nothing", () => {
  assertEquals(matches("type:."), false);
  assertEquals(matches("type:/", bare), false);
});

Deno.test("matchBehavior: a tag filter needs the key, and the value when given, ignoring case", () => {
  assertEquals(matches("tag:env=prod"), true);
  assertEquals(matches("tag:ENV=PROD"), true);
  assertEquals(matches("tag:env=dev"), false);
  assertEquals(matches("tag:env=pro"), false);
  assertEquals(matches("tag:team"), true);
  assertEquals(matches("tag:owner"), false);
  assertEquals(matches("tag:env", bare), false);
});

Deno.test("matchBehavior: a workspace filter needs a summary in that workspace", () => {
  assertEquals(matches("workspace:infra"), true);
  assertEquals(matches("workspace:INFRA"), true);
  assertEquals(matches("workspace:other"), false);
  assertEquals(matches("workspace:infra", bare), false);
});

Deno.test("matchBehavior: repeated filters of one kind must all hold", () => {
  assertEquals(matches("type:@swamp type:@swamp/aws"), true);
  assertEquals(matches("type:@swamp/aws type:command"), false);
  assertEquals(matches("tag:env=prod tag:team=edge"), true);
  assertEquals(matches("tag:env=prod tag:env=dev"), false);
  assertEquals(matches("workspace:infra workspace:other"), false);
});

Deno.test("matchBehavior: filters are not literal text", () => {
  const typed = createBehaviorSummary({
    id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    name: "type:@swamp",
    type: "command/shell",
  });
  assertEquals(matches("type:@swamp", typed), false);
  assertEquals(matches('"type:@swamp"', typed), true);
});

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
import { matchProblem, problemKeywords } from "./problem_match.ts";
import type { SearchResult } from "./behavior_search.ts";

function behavior(
  name: string,
  extra: Partial<SearchResult> = {},
): SearchResult {
  return {
    workspace: { name: "ops", folder: "/repos/ops" },
    trusted: true,
    id: `id-${name}`,
    name,
    type: "command/shell",
    tags: {},
    methodOverrides: [],
    ...extra,
  };
}

Deno.test("problemKeywords: drops filler words, short words and plural s", () => {
  assertEquals(
    problemKeywords("I never know which TLS certificates expire soon"),
    ["tls", "certificate", "expire", "soon"],
  );
  assertEquals(problemKeywords("What is using my disk space?"), [
    "using",
    "disk",
    "space",
  ]);
  assertEquals(problemKeywords("check the pods pods"), ["pods"]);
  // a contraction splits at the apostrophe; its first half says nothing
  assertEquals(problemKeywords("I don't know which TLS certs expire"), [
    "tls",
    "cert",
    "expire",
  ]);
  assertEquals(problemKeywords(""), []);
});

Deno.test("matchProblem: needs two keywords for a longer problem, best first", () => {
  const results = [
    behavior("cert-expiry", {
      description: "Lists TLS certificates and when they expire",
    }),
    behavior("disk-usage", { description: "What is using disk space" }),
    behavior("tls-only", { description: "TLS handshake probe" }),
  ];
  const found = matchProblem(
    "I never know which TLS certificates expire soon",
    results,
  );
  assertEquals(found.map((m) => [m.result.name, m.matched]), [
    ["cert-expiry", 3],
  ]);
});

Deno.test("matchProblem: one keyword is enough for a short problem", () => {
  const found = matchProblem("disk", [
    behavior("disk-usage"),
    behavior("pod-health"),
  ]);
  assertEquals(found.map((m) => m.result.name), ["disk-usage"]);
});

Deno.test("matchProblem: matches tags and type, and stops at the limit", () => {
  const results = ["a", "b", "c", "d"].map((n) =>
    behavior(`staging-${n}`, { tags: { env: "staging" }, type: "@team/pods" })
  );
  assertEquals(
    matchProblem("which pods are failing in staging", results).length,
    3,
  );
  assertEquals(matchProblem("", results), []);
});

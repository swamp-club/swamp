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
import type { CrossWorkspaceSkipReason } from "../../../../../src/libswamp/workspace/cross_workspace_search.ts";
import {
  START_SEARCH_QUERY_MAX,
  type StartBehaviorSearchReply,
} from "../../../../../src/serve/start/start_behavior_search.ts";
import { RequestError } from "../../client/stream.ts";
import {
  brokenFileLines,
  canOpenWorkspace,
  groupByWorkspace,
  isCancelledSearch,
  LatestRequest,
  resultCountLine,
  SEARCH_QUERY_MAX,
  searchPayload,
  type SearchReply,
  type SearchResult,
  type SearchSkipReason,
  showSearchTabs,
  skippedLines,
  skipReasonText,
  truncationLine,
} from "./behavior_search.ts";

// The page's copies must stay assignable both ways to core's wire types.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const replyMatches: Same<SearchReply, StartBehaviorSearchReply> = true;
const reasonsMatch: Same<SearchSkipReason, CrossWorkspaceSkipReason> = true;

function result(
  workspace: string,
  name: string,
  extra: Partial<SearchResult> = {},
): SearchResult {
  return {
    workspace: { name: workspace, folder: `/ws/${workspace}` },
    trusted: true,
    id: `${workspace}-${name}`,
    name,
    type: "@swamp/aws/s3",
    tags: {},
    methodOverrides: [],
    ...extra,
  };
}

function reply(extra: Partial<SearchReply> = {}): SearchReply {
  return {
    query: "",
    results: [],
    total: 0,
    scanned: [],
    skipped: [],
    ...extra,
  };
}

Deno.test("behavior_search: the copied reply and skip-reason types match core", () => {
  assert(replyMatches);
  assert(reasonsMatch);
});

Deno.test("SEARCH_QUERY_MAX: matches the server's query limit", () => {
  assertEquals(SEARCH_QUERY_MAX, START_SEARCH_QUERY_MAX);
});

Deno.test("searchPayload: trims the query and sends a workspace only when one is picked", () => {
  assertEquals(searchPayload("  aws tag:env=prod ", ""), {
    query: "aws tag:env=prod",
  });
  assertEquals(searchPayload("aws", "misty-heron"), {
    query: "aws",
    workspaces: ["misty-heron"],
  });
});

Deno.test("groupByWorkspace: keeps the server's order and each workspace's folder and trust", () => {
  const groups = groupByWorkspace([
    result("b", "one"),
    result("a", "two", { trusted: false }),
    result("b", "three"),
  ]);
  assertEquals(groups.map((g) => g.workspace), ["b", "a"]);
  assertEquals(groups[0].results.map((r) => r.name), ["one", "three"]);
  assertEquals(groups[1].folder, "/ws/a");
  assertEquals(groups[1].trusted, false);
  assertEquals(groupByWorkspace([]), []);
});

Deno.test("skipReasonText: uses the CLI footer's wording for every reason", () => {
  const text = (
    reason: SearchSkipReason,
    limit?: { name: string; value: number },
  ) => skipReasonText({ workspace: "w", reason, ...(limit ? { limit } : {}) });
  assertEquals(text("missing"), "folder not found");
  assertEquals(text("not_a_repo"), "not a swamp repo");
  assertEquals(
    text("managed_config"),
    "uses a managed datastore config (not searched yet)",
  );
  assertEquals(text("unreadable"), "folder could not be read");
  assertEquals(text("too_large"), "over a scan limit");
  assertEquals(
    text("too_large", { name: "files", value: 20000 }),
    "over the files scan limit (20000)",
  );
  assertEquals(text("timed_out"), "scan timed out");
});

Deno.test("skippedLines and brokenFileLines: one line per workspace, broken files only when there are some", () => {
  const r = reply({
    skipped: [{ workspace: "old", reason: "missing" }],
    scanned: [
      { workspace: "a", brokenFiles: 2, matched: 1 },
      { workspace: "b", brokenFiles: 0, matched: 3 },
    ],
  });
  assertEquals(skippedLines(r), ["old: folder not found"]);
  assertEquals(brokenFileLines(r), ["a: 2"]);
  assertEquals(brokenFileLines(reply()), []);
});

Deno.test("truncationLine: only when the server's cap left results out", () => {
  const results = [result("a", "x"), result("a", "y")];
  assertEquals(truncationLine(reply({ results, total: 2 })), null);
  assertEquals(
    truncationLine(reply({ results, total: 39 })),
    "Showing the first 2 results. 37 more were left out: narrow the search.",
  );
});

Deno.test("resultCountLine: counts every match and the workspaces that had one", () => {
  assertEquals(
    resultCountLine(reply({
      total: 3,
      scanned: [
        { workspace: "a", brokenFiles: 0, matched: 2 },
        { workspace: "b", brokenFiles: 0, matched: 1 },
        { workspace: "c", brokenFiles: 0, matched: 0 },
      ],
    })),
    "3 behaviors in 2 workspaces",
  );
  assertEquals(
    resultCountLine(reply({
      total: 1,
      scanned: [{ workspace: "a", brokenFiles: 0, matched: 1 }],
    })),
    "1 behavior in 1 workspace",
  );
});

Deno.test("isCancelledSearch: true only for the cancelled request error", () => {
  assert(isCancelledSearch(new RequestError("replaced", "cancelled")));
  assertEquals(isCancelledSearch(new RequestError("no", "not_found")), false);
  assertEquals(isCancelledSearch(new Error("cancelled")), false);
});

Deno.test("canOpenWorkspace: only a workspace the screen still lists", () => {
  assert(canOpenWorkspace("a", ["a", "b"]));
  assertEquals(canOpenWorkspace("gone", ["a", "b"]), false);
});

Deno.test("showSearchTabs: only over a loaded, non-empty list with no form or past-sessions panel", () => {
  const view = {
    listLoaded: true,
    workspaces: 2,
    firstRun: false,
    formOpen: false,
    pastOpen: false,
  };
  assert(showSearchTabs(view));
  assertEquals(showSearchTabs({ ...view, listLoaded: false }), false);
  assertEquals(showSearchTabs({ ...view, workspaces: 0 }), false);
  assertEquals(showSearchTabs({ ...view, firstRun: true }), false);
  assertEquals(showSearchTabs({ ...view, formOpen: true }), false);
  assertEquals(showSearchTabs({ ...view, pastOpen: true }), false);
});

Deno.test("LatestRequest: an older token is stale, nothing is latest while detached, and attaching again restores it", () => {
  const latest = new LatestRequest();
  const first = latest.next();
  assert(latest.isLatest(first));
  const second = latest.next();
  assertEquals(latest.isLatest(first), false);
  assert(latest.isLatest(second));
  latest.detach();
  assertEquals(latest.isLatest(second), false);
  // StrictMode's cleanup then setup on the same instance
  latest.attach();
  assert(latest.isLatest(second));
  assert(latest.isLatest(latest.next()));
});

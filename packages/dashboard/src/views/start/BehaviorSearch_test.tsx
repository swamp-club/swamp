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

/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import type { SearchReply, SearchResult } from "./behavior_search.ts";
import {
  BehaviorSearchPanel,
  BehaviorSearchResults,
  rerunCommand,
} from "./BehaviorSearch.tsx";
import type { StartClient } from "./client.ts";

const HOSTILE = '<img src=x onerror="alert(1)"> [click](javascript:alert(1))';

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
    typeVersion: "2026.11.3",
    tags: {},
    methodOverrides: [],
    ...extra,
  };
}

function reply(extra: Partial<SearchReply> = {}): SearchReply {
  const results = extra.results ?? [];
  return {
    query: "s3",
    results,
    total: results.length,
    scanned: [],
    skipped: [],
    ...extra,
  };
}

function render(r: SearchReply, registered = ["misty-heron", "billing"]) {
  return renderToStaticMarkup(
    <BehaviorSearchResults
      reply={r}
      registered={registered}
      disabled={false}
      onOpen={() => {}}
    />,
  );
}

Deno.test("BehaviorSearchResults: groups rows under each workspace with its folder and Open", () => {
  const html = render(reply({
    results: [
      result("misty-heron", "nightly-backup", {
        description: "Copy buckets",
        tags: { env: "prod" },
      }),
      result("billing", "export"),
    ],
    scanned: [
      { workspace: "misty-heron", brokenFiles: 0, matched: 1 },
      { workspace: "billing", brokenFiles: 0, matched: 1 },
    ],
  }));
  assertStringIncludes(
    html,
    "2 behaviors in 2 workspaces for <code>s3</code>",
  );
  assertStringIncludes(html, 'aria-label="Workspace misty-heron"');
  assertStringIncludes(html, "/ws/misty-heron");
  assertStringIncludes(html, "nightly-backup");
  assertStringIncludes(html, "@swamp/aws/s3@2026.11.3");
  assertStringIncludes(html, "Copy buckets");
  assertStringIncludes(html, "<li>env=prod</li>");
  assertStringIncludes(html, 'aria-label="Open misty-heron"');
  assert(html.indexOf("misty-heron") < html.indexOf("billing"));
});

Deno.test("BehaviorSearchResults: hostile names, descriptions, tags and folders render as text", () => {
  const html = render(
    reply({
      results: [
        result(HOSTILE, HOSTILE, {
          workspace: { name: HOSTILE, folder: "javascript:alert(1)" },
          type: HOSTILE,
          description: HOSTILE,
          tags: { [HOSTILE]: HOSTILE },
          methods: [HOSTILE],
        }),
      ],
      query: HOSTILE,
      skipped: [{ workspace: HOSTILE, reason: "missing" }],
    }),
    [HOSTILE],
  );
  assertEquals(html.includes("<img"), false);
  assertEquals(html.includes("<a"), false);
  // escaped values may still read src=x; only a real attribute opens a quote
  assertEquals(/\s(?:src|href)="/i.test(html), false);
  assertStringIncludes(html, "&lt;img src=x onerror=");
  assertStringIncludes(html, "[click](javascript:alert(1))");
});

Deno.test("BehaviorSearchResults: marks only untrusted workspaces", () => {
  const html = render(reply({
    results: [
      result("misty-heron", "a"),
      result("billing", "b", { trusted: false }),
    ],
  }));
  assertEquals(html.split(">untrusted<").length - 1, 1);
  assert(html.indexOf(">untrusted<") > html.indexOf("billing"));
});

Deno.test("BehaviorSearchResults: lists methods only when the reply carries them", () => {
  const html = render(reply({
    results: [
      result("misty-heron", "check", {
        type: "command/shell",
        methods: ["execute"],
      }),
      result("misty-heron", "backup"),
    ],
  }));
  assertEquals(html.split("Methods:").length - 1, 1);
  assertStringIncludes(html, "Methods: execute");
});

Deno.test("BehaviorSearchResults: a workspace the screen no longer lists can't be opened", () => {
  const html = render(
    reply({ results: [result("gone", "a")] }),
    ["misty-heron"],
  );
  assertStringIncludes(html, "No longer registered");
  assertEquals(html.includes('aria-label="Open gone"'), false);
});

Deno.test("BehaviorSearchResults: the footer names skipped workspaces, unreadable files and the cap", () => {
  const html = render(reply({
    results: [result("misty-heron", "a")],
    total: 38,
    scanned: [{ workspace: "billing", brokenFiles: 2, matched: 0 }],
    skipped: [
      { workspace: "old-infra", reason: "missing" },
      {
        workspace: "big",
        reason: "too_large",
        limit: { name: "files", value: 20000 },
      },
    ],
  }));
  assertStringIncludes(html, "Skipped workspaces:");
  assertStringIncludes(html, "<li>old-infra: folder not found</li>");
  assertStringIncludes(html, "<li>big: over the files scan limit (20000)</li>");
  assertStringIncludes(html, "Unreadable definition files:");
  assertStringIncludes(html, "<li>billing: 2</li>");
  assertStringIncludes(
    html,
    "Showing the first 1 results. 37 more were left out: narrow the search.",
  );
});

Deno.test("BehaviorSearchResults: no footer when nothing was skipped, broken or cut", () => {
  const html = render(reply({ results: [result("misty-heron", "a")] }));
  assertEquals(html.includes("start-search-footer"), false);
});

Deno.test("BehaviorSearchResults: says so when nothing matches", () => {
  const html = render(reply());
  assertStringIncludes(html, "No behaviors match");
  assertStringIncludes(html, "<code>s3</code>");
  assertStringIncludes(html, "0 behaviors in 0 workspaces");
  assertEquals(
    render(reply({ query: "" })).includes("workspaces for"),
    false,
  );
});

// Static rendering runs no effects, so the client is never called.
const CLIENT = {} as unknown as StartClient;

Deno.test("BehaviorSearchPanel: starts idle with the query box, the workspace pick and the syntax hint", () => {
  const html = renderToStaticMarkup(
    <BehaviorSearchPanel
      client={CLIENT}
      workspaces={["misty-heron", "billing"]}
      disabled={false}
      onOpen={() => {}}
    />,
  );
  assertStringIncludes(html, 'role="search"');
  assertStringIncludes(html, 'aria-label="Search behaviors"');
  assertStringIncludes(html, 'maxLength="1024"');
  assertStringIncludes(
    html,
    '<option value="" selected="">All workspaces</option>',
  );
  assertStringIncludes(html, '<option value="billing">billing</option>');
  assertStringIncludes(html, "<code>workspace:</code> filters.");
  assertStringIncludes(html, "Results show up here, grouped by workspace.");
});

Deno.test("BehaviorSearchResults: plain mode drops folders and trust badges, and offers copy and see", () => {
  const html = renderToStaticMarkup(
    <BehaviorSearchResults
      reply={reply({
        results: [
          result("billing", "certs", {
            trusted: false,
            methods: ["list"],
            description: "Lists TLS certificates",
          }),
        ],
      })}
      registered={["billing"]}
      disabled={false}
      onOpen={() => {}}
      plain
    />,
  );
  assert(!html.includes("/ws/billing"), "no folder");
  assert(!html.includes(">untrusted<"), "no trust badge");
  assertStringIncludes(html, "swamp behavior run certs list");
  assertStringIncludes(html, ">Copy<");
  assertStringIncludes(html, "See it in its workspace");
  assertStringIncludes(html, "Open workspace");
});

Deno.test("BehaviorSearchResults: plain mode shows no command for a behavior with no method", () => {
  const html = renderToStaticMarkup(
    <BehaviorSearchResults
      reply={reply({ results: [result("billing", "certs")] })}
      registered={["billing"]}
      disabled={false}
      onOpen={() => {}}
      plain
    />,
  );
  assert(!html.includes("swamp behavior run"));
});

Deno.test("rerunCommand: prefers the method the definition configures, and copies with its repo", () => {
  assertEquals(
    rerunCommand(result("billing", "certs", {
      methods: ["list", "execute"],
      methodOverrides: ["execute"],
    })),
    {
      shown: "swamp behavior run certs execute",
      copied: "swamp behavior run certs execute --repo-dir /ws/billing",
    },
  );
  assertEquals(
    rerunCommand(result("billing", "certs", { methods: ["list"] }))?.shown,
    "swamp behavior run certs list",
  );
  assertEquals(rerunCommand(result("billing", "certs")), null);
});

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
import { assert, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import { AlreadyHave } from "./Flow.tsx";
import type { SearchResult } from "./behavior_search.ts";

function behavior(workspace: string, name: string, description: string) {
  const result: SearchResult = {
    workspace: { name: workspace, folder: `/ws/${workspace}` },
    trusted: true,
    id: `${workspace}-${name}`,
    name,
    type: "command/shell",
    description,
    tags: {},
    methodOverrides: ["execute"],
  };
  return result;
}

const RESULTS = [
  behavior(
    "cert-watch",
    "cert-expiry",
    "Lists TLS certificates and when they expire",
  ),
  behavior("disk-check", "disk-usage", "Shows what is using disk space"),
];

function render(text: string, here: string | null) {
  return renderToStaticMarkup(
    <AlreadyHave
      text={text}
      results={RESULTS}
      here={here}
      disabled={false}
      onOpen={() => {}}
    />,
  );
}

Deno.test("AlreadyHave: shows a matching behavior in another workspace, with its command and a way to see it", () => {
  const html = render("I never know which TLS certificates expire", "web-ops");
  assertStringIncludes(html, "You may already have this");
  assertStringIncludes(html, "cert-expiry");
  assertStringIncludes(html, "in cert-watch");
  assertStringIncludes(html, "swamp behavior run cert-expiry execute");
  assertStringIncludes(html, "See it in its workspace");
  assert(!html.includes("disk-usage"));
});

Deno.test("AlreadyHave: a match in the workspace open now needs no opening", () => {
  const html = render(
    "I never know which TLS certificates expire",
    "cert-watch",
  );
  assertStringIncludes(html, "in this workspace");
  assert(!html.includes("See it in its workspace"));
});

Deno.test("AlreadyHave: shows nothing when nothing matches", () => {
  assertStringIncludes(render("", "web-ops"), "");
  assert(!render("my website has broken links", "web-ops").includes("You may"));
});

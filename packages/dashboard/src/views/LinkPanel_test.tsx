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
import { filterLinks, LinkPanel } from "./LinkPanel.tsx";
import type { ItemLink } from "./artifact_links.ts";

const links: ItemLink[] = Array.from({ length: 9 }, (_, i) => ({
  label: i === 0 ? "example/Shop" : `item-${i}`,
  to: null,
}));

Deno.test("filterLinks: matches part of a name, case ignored", () => {
  assertEquals(filterLinks(links, "SHOP").map((l) => l.label), [
    "example/Shop",
  ]);
  assertEquals(filterLinks(links, "  ").length, 9);
});

Deno.test("LinkPanel: a long list gets a name filter", () => {
  const html = renderToStaticMarkup(
    <LinkPanel title="Saved items" links={links} filterId="f" />,
  );
  assertStringIncludes(html, 'id="f"');
  assertStringIncludes(html, 'aria-label="Filter saved items by name"');
  assert(!html.includes("items loaded"), "nothing was cut short");
});

Deno.test("LinkPanel: a capped list says the filter covers only what loaded", () => {
  const html = renderToStaticMarkup(
    <LinkPanel title="Saved items" links={links} filterId="f" capped />,
  );
  assertStringIncludes(html, "Covers the first 1,000");
  assertStringIncludes(html, ">9+</span>");
});

Deno.test("LinkPanel: a filtered list counts what matches", () => {
  const html = renderToStaticMarkup(
    <LinkPanel
      title="Saved items"
      links={links}
      filterId="f"
      initialQuery="item-1"
    />,
  );
  assertStringIncludes(html, "1 of 9");
});

Deno.test("LinkPanel: a short list has no filter", () => {
  const html = renderToStaticMarkup(
    <LinkPanel title="Reports" links={links.slice(0, 2)} />,
  );
  assert(!html.includes("<input"));
});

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
import {
  appLink,
  appLinkHref,
  type ClickLike,
  isPlainLeftClick,
} from "./links.ts";

const PAGE = "https://serve.example/apps/@acme/board";

function click(overrides: Partial<ClickLike> = {}) {
  const event = {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
    ...overrides,
  };
  return event;
}

function source(pageUrl?: string | null) {
  const moves: string[] = [];
  return { moves, pageUrl, navigate: (path: string) => moves.push(path) };
}

Deno.test("appLinkHref: the page URL for the root, with the path after it otherwise", () => {
  assertEquals(appLinkHref(PAGE, "/"), PAGE);
  assertEquals(appLinkHref(PAGE, "/runs/42"), `${PAGE}/runs/42`);
  assertEquals(appLinkHref(PAGE, "/f/a%20b"), `${PAGE}/f/a%20b`);
  assertEquals(appLinkHref(undefined, "/runs/42"), undefined);
  assertEquals(appLinkHref(null, "/runs/42"), undefined);
});

Deno.test("appLinkHref: no address for a path outside the app, a query or a fragment", () => {
  for (
    const path of ["runs", "/../vaults", "//evil.example", "/a?b=1", "/a#b"]
  ) {
    assertEquals(appLinkHref(PAGE, path), undefined, path);
  }
});

Deno.test("appLink: a plain left click is prevented and moves in place", () => {
  const host = source(PAGE);
  const link = appLink(host, "/runs/42");
  assertEquals(link.href, `${PAGE}/runs/42`);
  const event = click();
  link.onClick(event);
  assertEquals(event.prevented, true);
  assertEquals(host.moves, ["/runs/42"]);
});

Deno.test("appLink: modifier, other-button and already handled clicks are left to the browser", () => {
  for (
    const overrides of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
      { defaultPrevented: true },
    ]
  ) {
    const host = source(PAGE);
    const event = click(overrides);
    appLink(host, "/runs/42").onClick(event);
    assertEquals(event.prevented, false, JSON.stringify(overrides));
    assertEquals(host.moves, [], JSON.stringify(overrides));
  }
});

Deno.test("appLink: without a page URL there is no href, and a plain click still moves in place", () => {
  const host = source(undefined);
  const link = appLink(host, "/runs/42");
  assertEquals("href" in link, false);
  link.onClick(click());
  assertEquals(host.moves, ["/runs/42"]);
});

Deno.test("appLink: a refused path gets no href and its click moves nowhere", () => {
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    const host = source(PAGE);
    const link = appLink(host, "/a/../../vaults");
    assertEquals("href" in link, false);
    const event = click();
    link.onClick(event);
    assertEquals(event.prevented, true);
    assertEquals(host.moves, []);
    assertEquals(warnings.length, 1);
  } finally {
    console.warn = warn;
  }
});

Deno.test("isPlainLeftClick: only an unmodified primary click", () => {
  assertEquals(isPlainLeftClick(click()), true);
  assertEquals(isPlainLeftClick(click({ metaKey: true })), false);
  assertEquals(isPlainLeftClick(click({ button: 2 })), false);
});

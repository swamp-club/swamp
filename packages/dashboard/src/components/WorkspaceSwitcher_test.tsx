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
import {
  FIXED_REPO_NOTE,
  SingleWorkspaceSwitcher,
  WorkspaceSwitcher,
} from "./WorkspaceSwitcher.tsx";

Deno.test("SingleWorkspaceSwitcher: offers exactly the one workspace, disabled", () => {
  const html = renderToStaticMarkup(
    <SingleWorkspaceSwitcher name="demo-shop" />,
  );
  assertEquals(html.match(/<option /g)?.length, 1);
  assertStringIncludes(
    html,
    '<option value="demo-shop" selected="">demo-shop</option>',
  );
  assertStringIncludes(html, 'for="workspace-switch"');
  assert(/<select[^>]*disabled/.test(html));
  assert(!html.includes("workspace-switcher-note"));
});

Deno.test("SingleWorkspaceSwitcher: says why switching is off when given a note", () => {
  const html = renderToStaticMarkup(
    <SingleWorkspaceSwitcher name="demo-shop" note={FIXED_REPO_NOTE} />,
  );
  assertStringIncludes(
    html,
    `<p class="workspace-switcher-note">${FIXED_REPO_NOTE}</p>`,
  );
});

Deno.test("WorkspaceSwitcher: before the hub's list arrives, offers only the page's workspace", () => {
  const html = renderToStaticMarkup(<WorkspaceSwitcher current="demo-shop" />);
  assertStringIncludes(
    html,
    '<option value="demo-shop" selected="">demo-shop</option>',
  );
  assert(/<select[^>]*disabled/.test(html));
  assert(!html.includes("All workspaces and tasks"));
});

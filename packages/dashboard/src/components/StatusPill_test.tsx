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
import { assertEquals } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import { StatusPill } from "./StatusPill.tsx";

Deno.test("StatusPill: shows the status when given no label", () => {
  assertEquals(
    renderToStaticMarkup(<StatusPill status="failed" />),
    '<span class="status-pill status-pill--failed">failed</span>',
  );
});

Deno.test("StatusPill: a label replaces the text, the status keeps the colour", () => {
  assertEquals(
    renderToStaticMarkup(<StatusPill status="idle" label="local" />),
    '<span class="status-pill status-pill--idle">local</span>',
  );
});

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
import { ServerVersionRows } from "./ServerVersionRows.tsx";
import { serverVersionFrom } from "../client/server_version.ts";

const NOW = Date.UTC(2026, 11, 9, 15, 0);

function keys(html: string): string[] {
  return [...html.matchAll(/<span class="sys-key">([^<]*)<\/span>/g)].map((
    m,
  ) => m[1]);
}

Deno.test("ServerVersionRows: shows started, version and SHA", () => {
  const html = renderToStaticMarkup(
    <ServerVersionRows
      serverVersion={serverVersionFrom({
        version: "20261207.185327.0-sha.acf28990",
        gitSha: "acf28990",
      })}
      uptimeMs={3 * 3_600_000}
      now={NOW}
    />,
  );
  assertEquals(keys(html), ["Started", "Version", "Git SHA"]);
  assertStringIncludes(html, ">20261207.185327.0<");
  assertStringIncludes(html, 'title="20261207.185327.0-sha.acf28990"');
  assertStringIncludes(html, ">acf28990<");
});

Deno.test("ServerVersionRows: leaves out the version rows when serve gave none", () => {
  const html = renderToStaticMarkup(
    <ServerVersionRows serverVersion={null} uptimeMs={60_000} now={NOW} />,
  );
  assertEquals(keys(html), ["Started"]);
});

Deno.test("ServerVersionRows: leaves out Git SHA for a build without one", () => {
  const html = renderToStaticMarkup(
    <ServerVersionRows
      serverVersion={serverVersionFrom({ version: "1.2.3", gitSha: "" })}
      uptimeMs={null}
      now={NOW}
    />,
  );
  assertEquals(keys(html), ["Version"]);
  assert(!html.includes("Started"));
});

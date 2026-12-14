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
import { assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import { StaleNotice } from "./StaleNotice.tsx";
import type { RouteState } from "../routes.ts";

const to: RouteState = {
  view: "models",
  detail: {
    kind: "data",
    modelName: "gh",
    dataName: "report-swamp-method-summary",
  },
};

Deno.test("StaleNotice: the link names the destination method and version", () => {
  const html = renderToStaticMarkup(
    <StaleNotice
      to={to}
      text={{
        kind: "other-method",
        reportName: "@swamp/method-summary",
        currentMethod: "fetch_overview",
        latestMethod: "fetch_files",
        current: 305,
        latest: 306,
      }}
    />,
  );
  // the message is one flex item, so the method names stay inline
  assertStringIncludes(
    html,
    '<div class="notice notice-warning"><span>Viewing v305 from <code>fetch_overview</code>',
  );
  assertStringIncludes(
    html,
    "Latest @swamp/method-summary · fetch_files · v306",
  );
});

Deno.test("StaleNotice: a plain notice keeps the original wording", () => {
  const html = renderToStaticMarkup(
    <StaleNotice to={to} text={{ kind: "plain", current: 1, latest: 2 }} />,
  );
  assertStringIncludes(html, "Viewing v1 · latest is v2");
  assertStringIncludes(html, "View latest");
});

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
import { assertEquals, assertStringIncludes } from "@std/assert";
import { renderToStaticMarkup } from "react-dom/server";
import { LoadingProgressNotice } from "./LoadingProgress.tsx";

const retry = () => {};

Deno.test("LoadingProgressNotice: a slow read shows elapsed time and a retry", () => {
  const html = renderToStaticMarkup(
    <LoadingProgressNotice
      status={{ kind: "slow", seconds: 12 }}
      subject="the run's saved report"
      onRetry={retry}
    />,
  );
  assertStringIncludes(html, "Fetching the run&#x27;s saved report · 12s");
  assertStringIncludes(html, ">Retry</button>");
});

Deno.test("LoadingProgressNotice: a dropped socket names the wait and offers no retry", () => {
  const html = renderToStaticMarkup(
    <LoadingProgressNotice
      status={{ kind: "waiting-connection" }}
      subject="the report"
      onRetry={retry}
    />,
  );
  assertStringIncludes(html, "Waiting for the connection to serve");
  assertEquals(html.includes("Retry"), false);
});

Deno.test("LoadingProgressNotice: inside the grace period renders nothing", () => {
  assertEquals(
    renderToStaticMarkup(
      <LoadingProgressNotice
        status={{ kind: "quiet" }}
        subject="the report"
        onRetry={retry}
      />,
    ),
    "",
  );
});

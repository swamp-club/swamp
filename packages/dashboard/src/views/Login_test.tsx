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
import { OAuthLogin } from "./Login.tsx";

Deno.test("OAuthLogin: says how long a sign-in lasts before it starts", () => {
  const html = renderToStaticMarkup(
    <OAuthLogin
      onAuthenticated={() => Promise.resolve()}
      providerHost="swamp-club.com"
    />,
  );
  assertStringIncludes(
    html,
    "You stay signed in on this browser while you keep using it, for up to 30",
  );
  assertStringIncludes(html, "Log out to end it sooner.");
});

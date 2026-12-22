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
import { PageSignIn } from "./PageSignIn.tsx";

Deno.test("PageSignIn: offers to sign in and says only this machine's account can", () => {
  const html = renderToStaticMarkup(
    <PageSignIn token="tok" onSignedIn={() => {}} />,
  );
  assertStringIncludes(html, "Sign in with swamp-club");
  assertStringIncludes(html, "no other account can use it");
});

Deno.test("PageSignIn: shows the code and a link to approve it", () => {
  const html = renderToStaticMarkup(
    <PageSignIn
      token="tok"
      onSignedIn={() => {}}
      initialCode={{
        pendingId: "p",
        userCode: "ABCD-EFGH",
        verificationUri: "https://swamp-club.example/device",
        verificationUriComplete: "https://swamp-club.example/device?code=ABCD",
        intervalMs: 5000,
        expiresAt: 1,
      }}
    />,
  );
  assertStringIncludes(html, "ABCD-EFGH");
  assertStringIncludes(
    html,
    'href="https://swamp-club.example/device?code=ABCD"',
  );
});

Deno.test("PageSignIn: never links to anything but a web address", () => {
  const html = renderToStaticMarkup(
    <PageSignIn
      token="tok"
      onSignedIn={() => {}}
      initialCode={{
        pendingId: "p",
        userCode: "ABCD",
        verificationUri: "javascript:alert(1)",
        intervalMs: 5000,
        expiresAt: 1,
      }}
    />,
  );
  assert(!html.includes("javascript:"));
  assertStringIncludes(html, "ABCD");
});

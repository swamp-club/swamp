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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { errorPage, refusalPage, waitPage } from "./consent_wait_page.ts";

const XSS = `<script>alert("x")</script>`;

Deno.test("waitPage: names the app, the return host and the ceiling, escapes everything, and runs no script", async () => {
  const response = waitPage({
    appName: XSS,
    redirectHost: "claude.ai",
    localOnly: false,
    serveHost: "serve.example.com",
    ceiling: {
      version: 1,
      ceiling: [{ actions: ["read", "run"], resource: "workflow:*" }],
    },
    consentUrl: `https://club.example/link?code=a&b="c"`,
    cancelUrl: "http://127.0.0.1:6274/cb?error=access_denied",
  });
  const html = await response.text();
  assert(!html.includes("<script"), "no script element at all");
  assertStringIncludes(html, "&lt;script&gt;");
  assertStringIncludes(html, "claude.ai");
  assertStringIncludes(html, "workflow:*");
  assertStringIncludes(
    html,
    'href="https://club.example/link?code=a&amp;b=&quot;c&quot;"',
  );
  assert(!html.includes('target="_blank"'), "consent opens in the same tab");
  assert(!html.includes("runs on your own computer"));
  const csp = response.headers.get("content-security-policy") ?? "";
  assertStringIncludes(csp, "script-src 'none'");
  assertStringIncludes(csp, "frame-ancestors 'none'");
  assertEquals(response.headers.get("cache-control"), "no-store");
});

Deno.test("waitPage: shows the return host in bold on its own line, inside the redirect sentence", async () => {
  const html = await waitPage({
    appName: "Gemini",
    redirectHost: `oauth-redirect.googleusercontent.com${XSS}`,
    localOnly: false,
    serveHost: "serve.example.com",
    ceiling: { version: 1, ceiling: [] },
    consentUrl: "https://club.example/link",
    cancelUrl:
      "https://oauth-redirect.googleusercontent.com/r/my-team-project-123?error=access_denied",
  }).text();
  assertStringIncludes(
    html,
    '<p>Once you approve it will be sent back to <strong class="host">oauth-redirect.googleusercontent.com&lt;script&gt;',
  );
  assertStringIncludes(html, "&lt;/script&gt;</strong></p>");
  assertStringIncludes(html, ".host { display: block;");
  const visible = html.replace(/href="[^"]*"/g, "");
  assert(!visible.includes("my-team-project-123"), "no path is shown");
});

Deno.test("waitPage: warns when the app returns to this computer", async () => {
  const html = await waitPage({
    appName: "A local MCP client",
    redirectHost: "127.0.0.1:6274",
    localOnly: true,
    serveHost: "serve.example.com",
    ceiling: { version: 1, ceiling: [] },
    consentUrl: "https://club.example/link",
    cancelUrl: "http://127.0.0.1:6274/cb",
  }).text();
  assertStringIncludes(html, "runs on your own computer");
});

Deno.test("errorPage and refusalPage: escape their text; only a refusal links back", async () => {
  const error = await errorPage(400, XSS, XSS).text();
  assert(!error.includes("<script>alert"));
  assert(!error.includes("Back to the app"));
  const refusal = refusalPage(403, "t", "m", `https://a.example/cb?x="y"`);
  assertEquals(refusal.status, 403);
  assertStringIncludes(
    await refusal.text(),
    'href="https://a.example/cb?x=&quot;y&quot;"',
  );
});

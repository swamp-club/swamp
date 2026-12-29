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
import type { ConsoleGrant } from "../../client/host_console_access.ts";
import { ACCESS_COMMANDS, type AccessRead, AccessView } from "./AccessView.tsx";

const copy = () => Promise.resolve(true);

const ADMIN: ConsoleGrant = {
  id: "g-admin",
  subject: "user:alice",
  subjectName: "alice@example.com",
  effect: "allow",
  actions: ["admin"],
  pattern: "*",
  condition: null,
  methods: [],
};

const DENY: ConsoleGrant = {
  id: "g-deny",
  subject: "collective:acme",
  subjectName: null,
  effect: "deny",
  actions: ["write", "admin"],
  pattern: "data-*",
  condition: "principal.client == 'integration:ops'",
  methods: ["create"],
};

const render = (read: AccessRead) =>
  renderToStaticMarkup(
    <AccessView read={read} copy={copy} onRefresh={() => {}} />,
  );

Deno.test("AccessView: root admins come first, then each workspace pattern with its grants", () => {
  const html = render({
    kind: "read",
    access: {
      rootAdmins: [ADMIN],
      workspaces: [{ pattern: "data-*", grants: [DENY] }],
    },
  });
  const rootAdmins = html.indexOf(">Root admins<");
  const pattern = html.indexOf(">workspace:data-*<");
  assert(rootAdmins >= 0 && pattern > rootAdmins, html);
  assertStringIncludes(html, "alice@example.com");
  assertStringIncludes(html, "write, admin");
  assertStringIncludes(html, '<strong class="host-console-deny">Deny</strong>');
  assertStringIncludes(html, "principal.client == &#x27;integration:ops&#x27;");
  assertStringIncludes(html, "Methods: create");
  assertStringIncludes(html, "g-deny");
});

Deno.test("AccessView: no root admin grant and no workspace grants each say so", () => {
  const html = render({
    kind: "read",
    access: { rootAdmins: [], workspaces: [] },
  });
  assertStringIncludes(html, "No grant of admin on access:*.");
  assertStringIncludes(html, "No grants on workspaces");
});

Deno.test("AccessView: it changes nothing itself and gives the swamp access commands to copy", () => {
  const html = render({ kind: "loading" });
  assertStringIncludes(html, "Loading");
  assertStringIncludes(html, "This page does not change grants");
  for (const { command } of ACCESS_COMMANDS) {
    assertStringIncludes(html, command);
  }
  assert(!html.includes("<form"));
});

Deno.test("AccessView: a failed read says why", () => {
  assertStringIncludes(
    render({ kind: "failed", message: "access_not_configured" }),
    "could not be read just now: access_not_configured",
  );
});

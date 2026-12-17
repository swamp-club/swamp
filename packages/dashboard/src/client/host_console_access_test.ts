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
import { parseConsoleAccess } from "./host_console_access.ts";

function grant(
  id: string,
  resource: string,
  extra: Record<string, unknown> = {},
) {
  const [kind, pattern] = resource.split(":");
  return {
    id,
    subject: { kind: "user", name: "alice" },
    effect: "allow",
    actions: ["admin"],
    resource: { kind, pattern },
    state: "active",
    source: "method",
    instanceName: `grant-${id}`,
    ...extra,
  };
}

Deno.test("parseConsoleAccess: keeps workspace grants, grouped *, then prefixes, then single workspaces", () => {
  const access = parseConsoleAccess({
    grants: [
      grant("g1", "workspace:web"),
      grant("g2", "workspace:data-*"),
      grant("g3", "workspace:*"),
      grant("g4", "workspace:api"),
      grant("g5", "workflow:*"),
      grant("g6", "access:audit"),
    ],
  });
  assertEquals(access?.workspaces.map((g) => g.pattern), [
    "*",
    "data-*",
    "api",
    "web",
  ]);
  assertEquals(access?.rootAdmins, []);
});

Deno.test("parseConsoleAccess: admin on access:* is a root admin, and other access grants are not", () => {
  const access = parseConsoleAccess({
    grants: [
      grant("g1", "access:*"),
      grant("g2", "access:*", { actions: ["read"] }),
      grant("g3", "access:grant", { actions: ["admin"] }),
      grant("g4", "access:*", {
        subject: { kind: "group", name: "ops" },
        actions: ["read", "admin"],
      }),
    ],
  });
  assertEquals(access?.rootAdmins.map((g) => g.id), ["g4", "g1"]);
});

Deno.test("parseConsoleAccess: a row carries every action, the effect, the condition, the methods and a user's known name", () => {
  const access = parseConsoleAccess({
    grants: [
      grant("g1", "workspace:*", {
        effect: "deny",
        actions: ["write", "admin"],
        condition: "principal.client == 'integration:ops'",
        methods: ["create"],
      }),
      grant("g2", "workspace:*", {
        subject: { kind: "collective", name: "acme" },
        actions: ["read"],
      }),
    ],
    subjectDisplayNames: { alice: "alice@example.com", acme: "ignored" },
  });
  assertEquals(access?.workspaces[0].grants, [
    {
      id: "g2",
      subject: "collective:acme",
      subjectName: null,
      effect: "allow",
      actions: ["read"],
      pattern: "*",
      condition: null,
      methods: [],
    },
    {
      id: "g1",
      subject: "user:alice",
      subjectName: "alice@example.com",
      effect: "deny",
      actions: ["write", "admin"],
      pattern: "*",
      condition: "principal.client == 'integration:ops'",
      methods: ["create"],
    },
  ]);
});

Deno.test("parseConsoleAccess: a grant it cannot read is left out, and a reply with no grant list is null", () => {
  const access = parseConsoleAccess({
    grants: [
      grant("g1", "workspace:*"),
      grant("g2", "workspace:*", { effect: "maybe" }),
      grant("g3", "workspace:*", { actions: "admin" }),
      { id: "g4" },
      null,
    ],
  });
  assertEquals(access?.workspaces[0].grants.map((g) => g.id), ["g1"]);
  assertEquals(parseConsoleAccess({}), null);
  assertEquals(parseConsoleAccess(null), null);
});

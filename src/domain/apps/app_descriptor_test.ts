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

import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { UserError } from "../errors.ts";
import {
  appCollective,
  appFolderName,
  capabilityKey,
  parseAppDescriptor,
} from "./app_descriptor.ts";

const VALID = `
name: "@acme/cost"
title: Cost
bridge: 1
capabilities: [runs:read]
run: ["@acme/nightly"]
`;

Deno.test("parseAppDescriptor: reads a descriptor and defaults its entry", () => {
  const descriptor = parseAppDescriptor(VALID, "app.yaml");
  assertEquals(descriptor.name, "@acme/cost");
  assertEquals(descriptor.entry, "dist/index.html");
  assertEquals(descriptor.capabilities, ["runs:read"]);
  assertEquals(descriptor.run, ["@acme/nightly"]);
});

Deno.test("parseAppDescriptor: refuses an unknown capability", () => {
  assertThrows(
    () => parseAppDescriptor(`${VALID}\nextra: 1`, "app.yaml"),
    UserError,
  );
  assertThrows(
    () =>
      parseAppDescriptor(
        VALID.replace("runs:read", "vault:read"),
        "app.yaml",
      ),
    UserError,
    "Unknown capability",
  );
});

Deno.test("parseAppDescriptor: refuses an entry outside the app", () => {
  for (
    const entry of [
      "../secret.html",
      "/etc/passwd",
      "a/../../b.html",
      "index.html",
      "./index.html",
      "dist//index.html",
    ]
  ) {
    assertThrows(
      () => parseAppDescriptor(`${VALID}\nentry: ${entry}`, "app.yaml"),
      UserError,
      "entry",
    );
  }
});

Deno.test("parseAppDescriptor: refuses a behavior listed under methods twice", () => {
  assertThrows(
    () =>
      parseAppDescriptor(
        `${VALID}methods:
  - behavior: deploy
    type: "@acme/report"
    methods: [run]
  - model: deploy
    type: command/shell
    methods: [run]
`,
        "app.yaml",
      ),
    UserError,
    "more than once",
  );
});

Deno.test("parseAppDescriptor: reads each behavior with the methods it may run", () => {
  const descriptor = parseAppDescriptor(
    `${VALID}methods:
  - behavior: team-board
    type: "@acme/board"
    methods: [move_ticket, add_ticket]
  - model: plan
    type: "@acme/plan"
    methods: [setMeta]
`,
    "app.yaml",
  );
  assertEquals(descriptor.methods, [
    {
      behavior: "team-board",
      type: "@acme/board",
      methods: ["move_ticket", "add_ticket"],
    },
    { behavior: "plan", type: "@acme/plan", methods: ["setMeta"] },
  ]);
});

Deno.test("parseAppDescriptor: refuses a behavior entry with no method list", () => {
  for (const methods of ["", "\n    methods: []"]) {
    assertThrows(
      () =>
        parseAppDescriptor(
          `${VALID}methods:
  - model: plan
    type: "@acme/plan"${methods}
`,
          "app.yaml",
        ),
      UserError,
      "methods.0.methods: each entry lists the methods the app may run",
    );
  }
});

Deno.test("parseAppDescriptor: refuses a method listed twice", () => {
  assertThrows(
    () =>
      parseAppDescriptor(
        `${VALID}methods:
  - behavior: plan
    type: "@acme/plan"
    methods: [a, a]
`,
        "app.yaml",
      ),
    UserError,
    "lists a method more than once",
  );
});

Deno.test("parseAppDescriptor: refuses an entry naming both behavior and model", () => {
  assertThrows(
    () =>
      parseAppDescriptor(
        `${VALID}methods:
  - behavior: plan
    model: plan
    type: "@acme/plan"
    methods: [a]
`,
        "app.yaml",
      ),
    UserError,
    "not both",
  );
});

Deno.test("parseAppDescriptor: reads an entry naming no behavior as every behavior of its type", () => {
  const descriptor = parseAppDescriptor(
    `${VALID}methods:
  - type: "@swamp/swamp-ai-agent"
    methods: [run, resetHistory]
  - behavior: board
    type: "@swamp/swamp-ai-agent"
    methods: [run]
`,
    "app.yaml",
  );
  assertEquals(descriptor.methods, [
    { type: "@swamp/swamp-ai-agent", methods: ["run", "resetHistory"] },
    { behavior: "board", type: "@swamp/swamp-ai-agent", methods: ["run"] },
  ]);
  assertEquals("behavior" in descriptor.methods[0], false);
});

Deno.test("parseAppDescriptor: refuses two entries for every behavior of one type", () => {
  assertThrows(
    () =>
      parseAppDescriptor(
        `${VALID}methods:
  - type: "@acme/plan"
    methods: [a]
  - type: "@acme/plan"
    methods: [b]
`,
        "app.yaml",
      ),
    UserError,
    "more than one entry for any behavior of type @acme/plan",
  );
});

Deno.test("parseAppDescriptor: an entry for every behavior of a type still needs its methods", () => {
  assertThrows(
    () =>
      parseAppDescriptor(
        `${VALID}methods:
  - type: "@acme/plan"
`,
        "app.yaml",
      ),
    UserError,
    "each entry lists the methods",
  );
});

Deno.test("parseAppDescriptor: refuses a name with no collective", () => {
  assertThrows(
    () => parseAppDescriptor(VALID.replace("@acme/cost", "cost"), "app.yaml"),
    UserError,
  );
});

Deno.test("parseAppDescriptor: refuses a bridge this swamp does not speak", () => {
  assertThrows(
    () =>
      parseAppDescriptor(VALID.replace("bridge: 1", "bridge: 2"), "app.yaml"),
    UserError,
  );
});

Deno.test("parseAppDescriptor: accepts the microphone capability", () => {
  const descriptor = parseAppDescriptor(
    VALID.replace("[runs:read]", "[runs:read, microphone]"),
    "app.yaml",
  );
  assertEquals(descriptor.capabilities, ["runs:read", "microphone"]);
});

Deno.test("capabilityKey: asking for the microphone sends an approved app back for review", () => {
  assertEquals(
    capabilityKey({ capabilities: ["runs:read"], run: [] }, "local") ===
      capabilityKey(
        { capabilities: ["runs:read", "microphone"], run: [] },
        "local",
      ),
    false,
  );
});

Deno.test("appCollective: drops the @ and the rest of the name", () => {
  assertEquals(appCollective("@acme/tools/cost"), "acme");
});

Deno.test("capabilityKey: a new capability changes the key", () => {
  assertEquals(
    capabilityKey({ capabilities: ["runs:read"], run: [] }, "local") ===
      capabilityKey(
        { capabilities: ["runs:read", "data:read"], run: [] },
        "local",
      ),
    false,
  );
});

Deno.test("capabilityKey: a capability is not a workflow of the same name", () => {
  assertEquals(
    capabilityKey({ capabilities: ["a"], run: [] }, "local") ===
      capabilityKey({ capabilities: [], run: ["a"] }, "local"),
    false,
  );
});

Deno.test("capabilityKey: the same grant from another origin is a new key", () => {
  const grant = { capabilities: ["runs:read"], run: [] };
  assertEquals(
    capabilityKey(grant, "local") === capabilityKey(grant, "extension"),
    false,
  );
});

const grantOf = (behavior: string, type: string, methods: string[]) => ({
  capabilities: [],
  run: [],
  methods: [{ behavior, type, methods }],
});

Deno.test("capabilityKey: a space cannot move the behavior and type boundary", () => {
  assertEquals(
    capabilityKey(grantOf("a", "b c", ["m"]), "local") ===
      capabilityKey(grantOf("a b", "c", ["m"]), "local"),
    false,
  );
});

Deno.test("capabilityKey: a changed method list sends the app back for review", () => {
  const before = capabilityKey(grantOf("board", "@a/board", ["tick"]), "local");
  assertEquals(
    before ===
      capabilityKey(grantOf("board", "@a/board", ["tick", "delete"]), "local"),
    false,
  );
  assertEquals(
    before === capabilityKey(grantOf("board", "@a/board", ["delete"]), "local"),
    false,
  );
});

Deno.test("capabilityKey: a named entry keeps the key it had before type-wide entries existed", () => {
  assertEquals(
    capabilityKey(grantOf("board", "@a/board", ["tick"]), "local"),
    JSON.stringify({
      origin: "local",
      capabilities: [],
      run: [],
      methods: [JSON.stringify(["board", "@a/board", ["tick"]])],
    }),
  );
});

Deno.test("capabilityKey: an entry for every behavior of a type is its own key, and changing it sends the app back", () => {
  const typeWide = (methods: string[]) => ({
    capabilities: [],
    run: [],
    methods: [{ type: "@a/board", methods }],
  });
  const key = capabilityKey(typeWide(["tick"]), "local");
  assertNotEquals(
    key,
    capabilityKey(grantOf("board", "@a/board", ["tick"]), "local"),
  );
  assertNotEquals(key, capabilityKey(typeWide(["tick", "delete"]), "local"));
  assertNotEquals(
    key,
    capabilityKey({ capabilities: [], run: [], methods: [] }, "local"),
  );
});

Deno.test("capabilityKey: reordering the method list keeps the key", () => {
  assertEquals(
    capabilityKey(grantOf("board", "@a/board", ["a", "b"]), "local"),
    capabilityKey(grantOf("board", "@a/board", ["b", "a"]), "local"),
  );
});

Deno.test("appFolderName: takes the last segment of the name", () => {
  assertEquals(appFolderName("@acme/cost"), "cost");
  assertEquals(appFolderName("@acme/tools/cost"), "cost");
});

const FEDERATION_APP = `
name: "@acme/hub"
title: Hub
bridge: 1
capabilities: [federation:read, data:read]
`;

Deno.test("parseAppDescriptor: federation:read is an ordinary capability", () => {
  const descriptor = parseAppDescriptor(FEDERATION_APP, "app.yaml");
  assertEquals(descriptor.capabilities, ["federation:read", "data:read"]);
});

Deno.test("parseAppDescriptor: an unknown federation capability is still refused", () => {
  assertThrows(
    () =>
      parseAppDescriptor(
        FEDERATION_APP.replace("federation:read", "federation:write"),
        "app.yaml",
      ),
    UserError,
    "Unknown capability",
  );
});

const FILES_APP = `
name: "@acme/studio"
title: Studio
bridge: 1
platform: "1.8"
capabilities: [catalog:read, files:read]
files:
  - "factories/**/*.yaml"
  - "theme/**"
`;

Deno.test("parseAppDescriptor: reads files:read with its files: patterns", () => {
  const descriptor = parseAppDescriptor(FILES_APP, "app.yaml");
  assertEquals(descriptor.files, ["factories/**/*.yaml", "theme/**"]);
});

Deno.test("parseAppDescriptor: an app without files: reads as none", () => {
  assertEquals(parseAppDescriptor(VALID, "app.yaml").files, []);
});

Deno.test("parseAppDescriptor: files: needs files:read, and files:read needs files:", () => {
  assertThrows(
    () =>
      parseAppDescriptor(
        FILES_APP.replace(", files:read]", "]"),
        "app.yaml",
      ),
    UserError,
    "files: needs files:read in capabilities",
  );
  assertThrows(
    () =>
      parseAppDescriptor(
        FILES_APP.replace(/files:\n( {2}- .*\n)+/, ""),
        "app.yaml",
      ),
    UserError,
    "files:read needs a files: list",
  );
});

Deno.test("parseAppDescriptor: refuses escaping, excluded and repeated patterns", () => {
  for (
    const [pattern, message] of [
      ["../**", "segment"],
      ["/etc/**", "relative to the repository root"],
      [".git/**", "matches only excluded files"],
      ["vaults/**", "matches only excluded files"],
      ["docs/[ab].md", "only *, ** and ?"],
    ]
  ) {
    assertThrows(
      () =>
        parseAppDescriptor(
          FILES_APP.replace('"theme/**"', JSON.stringify(pattern)),
          "app.yaml",
        ),
      UserError,
      message,
    );
  }
  assertThrows(
    () =>
      parseAppDescriptor(
        FILES_APP.replace('"theme/**"', '"factories/**/*.yaml"'),
        "app.yaml",
      ),
    UserError,
    "files lists a pattern more than once",
  );
});

Deno.test("capabilityKey: an app without files keeps the key it had before files: existed", () => {
  assertEquals(
    capabilityKey({ capabilities: ["data:read"], run: [], files: [] }, "local"),
    JSON.stringify({
      origin: "local",
      capabilities: ["data:read"],
      run: [],
      methods: [],
    }),
  );
});

Deno.test("capabilityKey: a changed pattern sends the app back for review; reordering does not", () => {
  const key = (files: string[]) =>
    capabilityKey(
      { capabilities: ["files:read"], run: [], files },
      "local",
    );
  assertEquals(key(["a/**", "b/*"]), key(["b/*", "a/**"]));
  assertEquals(key(["a/**"]) === key(["a/**", "b/*"]), false);
  assertEquals(key(["a/**"]) === key(["a/*"]), false);
});

Deno.test("parseAppDescriptor: accepts the clipboard:write capability", () => {
  const descriptor = parseAppDescriptor(
    VALID.replace("[runs:read]", "[runs:read, clipboard:write]"),
    "app.yaml",
  );
  assertEquals(descriptor.capabilities, ["runs:read", "clipboard:write"]);
});

Deno.test("capabilityKey: asking for clipboard:write sends an approved app back for review", () => {
  assertNotEquals(
    capabilityKey({ capabilities: ["runs:read"], run: [] }, "local"),
    capabilityKey(
      { capabilities: ["runs:read", "clipboard:write"], run: [] },
      "local",
    ),
  );
});

Deno.test("parseAppDescriptor: accepts the downloads:write capability", () => {
  const descriptor = parseAppDescriptor(
    VALID.replace("[runs:read]", "[runs:read, downloads:write]"),
    "app.yaml",
  );
  assertEquals(descriptor.capabilities, ["runs:read", "downloads:write"]);
});

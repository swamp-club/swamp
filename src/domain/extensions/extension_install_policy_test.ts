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
import { UserError } from "../errors.ts";
import {
  canonicalCollective,
  evaluateInstallNode,
  evaluateInstallTree,
  ExtensionInstallRefusedError,
} from "./extension_install_policy.ts";

const POLICY = {
  mode: "trusted",
  allowedCollectives: ["swamp", "myorg"],
} as const;

Deno.test("canonicalCollective: returns the collective of a scoped name", () => {
  assertEquals(canonicalCollective("@acme/aws/widgets"), "acme");
  assertEquals(canonicalCollective("@swamp/git"), "swamp");
});

Deno.test("canonicalCollective: rejects names outside the lowercase scoped pattern", () => {
  for (
    const name of [
      "@ACME/x",
      "acme/x",
      "@acme",
      "@acme/",
      "@/x",
      "@acme/x@1",
      "@ac me/x",
    ]
  ) {
    assertEquals(canonicalCollective(name), null, name);
  }
});

Deno.test("evaluateInstallNode: a trusted collective passes", () => {
  assertEquals(
    evaluateInstallNode(POLICY, {
      name: "@myorg/x",
      version: "1",
      requiredBy: null,
    }),
    null,
  );
});

Deno.test("evaluateInstallNode: an untrusted collective is refused with its collective", () => {
  assertEquals(
    evaluateInstallNode(POLICY, {
      name: "@acme/x",
      version: "1",
      requiredBy: "@swamp/a",
    }),
    {
      name: "@acme/x",
      version: "1",
      requiredBy: "@swamp/a",
      collective: "acme",
      reason: "untrusted-collective",
    },
  );
});

Deno.test("evaluateInstallNode: a malformed name is refused, never sliced", () => {
  const refusal = evaluateInstallNode(POLICY, {
    name: "@SWAMP/x",
    version: null,
    requiredBy: null,
  });
  assertEquals(refusal?.reason, "invalid-name");
  assertEquals(refusal?.collective, null);
});

Deno.test("evaluateInstallTree: returns only the refused nodes, in order", () => {
  const refused = evaluateInstallTree(POLICY, [
    { name: "@swamp/a", version: "1", requiredBy: null },
    { name: "@acme/b", version: null, requiredBy: "@swamp/a" },
    { name: "@myorg/c", version: null, requiredBy: "@swamp/a" },
    { name: "@evil/d", version: null, requiredBy: "@swamp/a" },
  ]);
  assertEquals(refused.map((r) => r.name), ["@acme/b", "@evil/d"]);
});

Deno.test("ExtensionInstallRefusedError: names the package, its dependent and every trust add fix", () => {
  const error = new ExtensionInstallRefusedError([
    {
      name: "@acme/b",
      version: "2026.11.22.1",
      requiredBy: "@swamp/a",
      collective: "acme",
      reason: "untrusted-collective",
    },
    {
      name: "@evil/d",
      version: null,
      requiredBy: null,
      collective: "evil",
      reason: "untrusted-collective",
    },
    {
      name: "@acme/e",
      version: null,
      requiredBy: null,
      collective: "acme",
      reason: "untrusted-collective",
    },
  ]);
  assert(error instanceof UserError);
  assertEquals(error.code, "extension_install_refused");
  assertStringIncludes(error.message, 'extensionInstallPolicy "trusted"');
  assertStringIncludes(
    error.message,
    "@acme/b@2026.11.22.1 (required by @swamp/a)",
  );
  assertStringIncludes(
    error.message,
    "swamp extension trust add acme && swamp extension trust add evil",
  );
  assertEquals(error.partial, false);
});

Deno.test("ExtensionInstallRefusedError: offers no trust add for a refusal trust cannot fix", () => {
  const error = new ExtensionInstallRefusedError([
    {
      name: "@swamp/a",
      version: "1",
      requiredBy: null,
      collective: "swamp",
      reason: "dependencies-unknown",
    },
  ]);
  assertStringIncludes(error.message, "could not be checked");
  assertEquals(error.message.includes("trust add"), false);
});

Deno.test("ExtensionInstallRefusedError: a partial refusal points at extension list", () => {
  const error = new ExtensionInstallRefusedError([
    {
      name: "@acme/b",
      version: null,
      requiredBy: "@swamp/a",
      collective: "acme",
      reason: "untrusted-collective",
    },
  ], true);
  assertEquals(error.partial, true);
  assertStringIncludes(error.message, "swamp extension list");
});

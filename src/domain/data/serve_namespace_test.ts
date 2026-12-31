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
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  namespaceMismatchText,
  namespaceNoteText,
  reportedNamespace,
  serveNamespaceVerdict,
} from "./serve_namespace.ts";

Deno.test("serveNamespaceVerdict: refuses for the checkout's own server, notes for one the user named", () => {
  for (
    const [checkout, serve, own, named] of [
      ["team-a", "team-b", "refuse", "note"],
      ["team-a", "", "refuse", "note"],
      ["team-a", "team-a", "same", "same"],
      ["team-a", undefined, "same", "same"],
      ["", "team-b", "same", "same"],
      ["", "", "same", "same"],
    ] as const
  ) {
    assertEquals(serveNamespaceVerdict({ checkout, serve }, "checkout"), own);
    assertEquals(serveNamespaceVerdict({ checkout, serve }, "user"), named);
  }
});

Deno.test("reportedNamespace: takes only a valid name or none, since it is shown on a terminal", () => {
  assertEquals(reportedNamespace("team-b"), "team-b");
  assertEquals(reportedNamespace(""), "");
  assertEquals(reportedNamespace(" Team-B "), "team-b");
  for (const value of [undefined, 7, "\u001b[2Jteam", "Team B", "a\nb"]) {
    assertEquals(reportedNamespace(value), undefined);
  }
});

Deno.test("namespaceMismatchText: names both namespaces and the change to make", () => {
  const text = (checkout: string, serve: string | undefined) =>
    namespaceMismatchText("http://s", { checkout, serve });
  assertEquals(
    text("team-a", "team-b"),
    "This checkout is set to namespace team-a, but the serve at http://s uses namespace team-b. " +
      "Set datastore.namespace to team-b in .swamp.yaml, or connect to the serve for namespace team-a.",
  );
  assertStringIncludes(text("team-a", ""), "uses no namespace. Remove");
  assertStringIncludes(text("team-a", undefined), "uses another namespace.");
  assertStringIncludes(text("", "team-b"), "is set to no namespace,");
});

Deno.test("namespaceNoteText: says where the command runs", () => {
  assertEquals(
    namespaceNoteText("http://s", { checkout: "team-a", serve: "" }),
    "Runs on http://s in no namespace; this checkout's namespace is team-a.",
  );
});

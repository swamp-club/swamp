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

import { assertEquals, assertThrows } from "@std/assert";
import { UserError } from "../../errors.ts";
import { ContentProjection, pruneValue } from "./content_projection.ts";

const doc = {
  phase: "done",
  meta: { owner: "a", tags: ["x", "y"] },
  history: [{ id: 1, body: "big" }, { id: 2, body: "bigger" }, 7],
  secret: "vault-ref",
};

Deno.test("ContentProjection.of: keeps only the named paths", () => {
  const p = ContentProjection.of(["phase", "meta.owner"]);
  assertEquals(pruneValue(doc, p.root), {
    phase: "done",
    meta: { owner: "a" },
  });
});

Deno.test("ContentProjection.of: a wildcard keeps a member of every element and drops scalars", () => {
  const p = ContentProjection.of(["history[*].id"]);
  const pruned = pruneValue(doc, p.root) as { history: unknown[] };
  assertEquals(pruned.history.length, 2);
  assertEquals(pruned.history[0], { id: 1 });
  assertEquals(pruned.history[1], { id: 2 });
});

Deno.test("ContentProjection.of: an index keeps that element at its index", () => {
  const p = ContentProjection.of(["history[1].body"]);
  const pruned = pruneValue(doc, p.root) as { history: unknown[] };
  assertEquals(pruned.history.length, 2);
  assertEquals(0 in pruned.history, false);
  assertEquals(pruned.history[1], { body: "bigger" });
});

Deno.test("ContentProjection.of: a path and its prefix keep the prefix whole", () => {
  const p = ContentProjection.of(["meta.owner", "meta"]);
  assertEquals(pruneValue(doc, p.root), { meta: doc.meta });
});

Deno.test("ContentProjection.of: refuses an empty list and a malformed path", () => {
  assertThrows(() => ContentProjection.of([]), UserError);
  assertThrows(() => ContentProjection.of(["a..b"]), UserError);
});

Deno.test("ContentProjection.everything: keeps the whole value", () => {
  const p = ContentProjection.everything();
  assertEquals(p.keepsEverything, true);
  assertEquals(pruneValue(doc, p.root), doc);
});

Deno.test("ContentProjection.widenFor: a path reaching into a place keeps the whole place", () => {
  const p = ContentProjection.of(["creds.user", "phase"]).widenFor(["creds"]);
  const stored = { creds: "vault-ref-text", phase: "x", other: 1 };
  assertEquals(pruneValue(stored, p.root), {
    creds: "vault-ref-text",
    phase: "x",
  });
});

Deno.test("ContentProjection.widenFor: a place under a wildcard widens only that element", () => {
  const p = ContentProjection.of(["items[*].name"]).widenFor([{
    keys: ["items", 1],
  }]);
  const stored = {
    items: [{ name: "a", x: 1 }, "vault-ref-text", { name: "c" }],
  };
  assertEquals(pruneValue(stored, p.root), {
    items: [{ name: "a" }, "vault-ref-text", { name: "c" }],
  });
});

Deno.test("ContentProjection.widenFor: a place the projection does not reach changes nothing", () => {
  const p = ContentProjection.of(["phase"]);
  assertEquals(p.widenFor(["secret", ["meta", "owner"]]), p);
});

Deno.test("ContentProjection.widenFor: a place inside a kept subtree changes nothing", () => {
  const p = ContentProjection.of(["meta"]);
  assertEquals(p.widenFor(["meta.owner"]), p);
});

Deno.test("ContentProjection.widenFor: '*' keeps whole top-level keys", () => {
  const p = ContentProjection.of(["meta.owner", "history[0].id"]).widenFor("*");
  assertEquals(pruneValue(doc, p.root), {
    meta: doc.meta,
    history: doc.history,
  });
});

Deno.test("pruneValue: a __proto__ key stays an own member", () => {
  const parsed = JSON.parse('{"__proto__": {"a": 1}, "b": 2}');
  const pruned = pruneValue(
    parsed,
    ContentProjection.of(['["__proto__"]']).root,
  ) as Record<string, unknown>;
  assertEquals(Object.hasOwn(pruned, "__proto__"), true);
  assertEquals(Object.getPrototypeOf(pruned), Object.prototype);
});

Deno.test("ContentProjection.of: refuses paths that are not a list of strings", () => {
  for (const paths of ["status", null, 5, { 0: "a" }]) {
    assertThrows(
      () => ContentProjection.of(paths as unknown as string[]),
      UserError,
      "paths must be a list of resource paths",
    );
  }
  for (const entry of [5, null, ["a"], {}]) {
    assertThrows(
      () => ContentProjection.of([entry] as unknown as string[]),
      UserError,
      "Each resource path must be a string",
    );
  }
});

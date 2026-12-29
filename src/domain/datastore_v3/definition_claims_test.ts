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
import fc from "fast-check";
import {
  definitionClaims,
  type DefinitionFile,
  definitionFilesAfter,
  definitionsLeft,
  holdsNameAgainst,
  nameProblemsIn,
} from "./definition_claims.ts";

const file = (
  name: string,
  id: string,
  type = "acme/web",
  key = `${type}/${name}-${id}`,
): DefinitionFile => ({ key, id, type, name });

const names = (files: readonly DefinitionFile[]) =>
  files.map(({ name, id }) => `${name}:${id}`);

Deno.test("definitionClaims: a create claims its name, and saving it again does not", () => {
  const one = file("a", "1");
  assertEquals(names(definitionClaims([], [{ put: one }])), ["a:1"]);
  assertEquals(definitionClaims([one], [{ put: one }]), []);
});

Deno.test("definitionClaims: an edit that moves its own file claims nothing", () => {
  const old = file("a", "1", "acme/web", "models/a.yaml");
  const moved = file("a", "1", "acme/web", "models/deep/a.yaml");
  assertEquals(
    definitionClaims([old], [{ removed: old.key }, { put: moved }]),
    [],
  );
});

Deno.test("definitionClaims: a new name, a new type and a new id are each a claim", () => {
  const held = file("a", "1", "acme/web", "k");
  for (
    const next of [
      file("b", "1", "acme/web", "k"),
      file("a", "1", "acme/db", "k"),
      file("a", "2", "acme/web", "k"),
    ]
  ) assertEquals(definitionClaims([held], [{ put: next }]), [next]);
});

Deno.test("definitionClaims: a stale save under a name since given up is a claim", () => {
  const now = file("new", "1", "acme/web", "new.yaml");
  const stale = file("old", "1", "acme/web", "old.yaml");
  assertEquals(definitionClaims([now], [{ put: stale }]), [stale]);
});

Deno.test("definitionClaims: a file put and then removed in one commit claims nothing", () => {
  const one = file("a", "1");
  assertEquals(
    definitionClaims([], [{ put: one }, { removed: one.key }]),
    [],
  );
});

Deno.test("definitionFilesAfter: the last change to a key stands", () => {
  const one = file("a", "1", "acme/web", "k");
  const two = file("b", "1", "acme/web", "k");
  assertEquals(definitionFilesAfter([one], [{ put: two }]), [two]);
});

Deno.test("holdsNameAgainst: another id or another type holds the name, the definition's own copy does not", () => {
  const claim = file("a", "1");
  assertEquals(holdsNameAgainst(claim, file("a", "2")), true);
  assertEquals(holdsNameAgainst(claim, file("a", "1", "acme/db")), true);
  assertEquals(holdsNameAgainst(claim, file("a", "1")), false);
  assertEquals(holdsNameAgainst(claim, file("a", "1", "@acme/web")), false);
  assertEquals(holdsNameAgainst(claim, file("b", "2")), false);
});

Deno.test("holdsNameAgainst: a type named within itself is held only by its own", () => {
  const grant = file("leases", "1", "@swamp/grant");
  const behavior = file("leases", "2", "acme/web");
  assertEquals(holdsNameAgainst(grant, behavior), false);
  assertEquals(holdsNameAgainst(behavior, grant), true);
  assertEquals(
    holdsNameAgainst(grant, file("leases", "3", "swamp/grant")),
    true,
  );
});

Deno.test("property: refusing every held claim keeps each name with one definition", () => {
  const anyFile = fc.record({
    name: fc.constantFrom("a", "b"),
    id: fc.constantFrom("1", "2", "3"),
    type: fc.constantFrom("acme/web", "acme/db", "swamp/grant"),
  }).map(({ name, id, type }) => file(name, id, type));
  const change = fc.oneof(
    anyFile.map((put) => ({ put })),
    anyFile.map(({ key }) => ({ removed: key })),
  );
  fc.assert(fc.property(
    fc.array(fc.array(change, { minLength: 1, maxLength: 3 }), {
      maxLength: 12,
    }),
    (commits) => {
      let live: readonly DefinitionFile[] = [];
      for (const changes of commits) {
        const after = definitionFilesAfter(live, changes);
        const taken = definitionClaims(live, changes).some((claim) =>
          after.some((held) => holdsNameAgainst(claim, held))
        );
        if (taken) continue;
        live = after;
        for (const one of live) {
          for (const other of live) {
            if (!holdsNameAgainst(one, other)) continue;
            // a type named within itself may take a name another type holds
            assertEquals(other.type, "swamp/grant");
            assertEquals(one.type === "swamp/grant", false);
          }
        }
      }
    },
  ));
});

Deno.test("definitionsLeft: a file written over unseen still holds its name, and one the writer names or removes does not", () => {
  const held = { key: "a.yaml", id: "1", type: "test", name: "a" };
  const put = { ...held, id: "2" };
  assertEquals(definitionsLeft([held], [{ put }]), [put, held]);
  assertEquals(definitionsLeft([held], [{ put, replacesKnown: true }]), [put]);
  assertEquals(definitionsLeft([held], [{ removed: "a.yaml" }]), []);
});

Deno.test("nameProblemsIn: lists names two definitions hold and a definition under two names, and nothing the rule allows", () => {
  const at = (
    id: string,
    name: string,
    type = "test",
    tier: "auto" | "authored" = "auto",
  ) => ({ key: `${tier}/${type}/${id}/${name}.yaml`, id, name, type, tier });
  const pair = [at("1", "both"), at("2", "both", "other", "authored")];
  assertEquals(nameProblemsIn(pair), {
    shared: [{ name: "both", holders: pair }],
    twoNames: [],
  });
  assertEquals(
    nameProblemsIn([
      at("3", "new", "test", "authored"),
      at("3", "old", "test", "authored"),
    ]),
    {
      shared: [],
      twoNames: [{ id: "3", type: "test", names: ["new", "old"] }],
    },
  );
  // one definition in both tiers; a grant and a behavior; two types of record
  assertEquals(
    nameProblemsIn([
      at("4", "copied"),
      at("4", "copied", "test", "authored"),
      at("5", "leases"),
      at("6", "leases", "swamp/grant"),
      at("7", "edge", "swamp/serve-share"),
      at("8", "edge", "swamp/serve-member"),
    ]),
    { shared: [], twoNames: [] },
  );
});

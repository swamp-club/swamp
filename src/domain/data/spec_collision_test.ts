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
  findSpecCollisions,
  formatSpecCollisionWarning,
  mergeSpecCollisions,
  specCollisionsForPredicate,
} from "./spec_collision.ts";

const run = { name: "run-1", specName: "run", modelName: "workers-a" };
const host = { name: "run-1", specName: "host", modelName: "workers-b" };

Deno.test("findSpecCollisions: reports a name held under two specs with their instances", () => {
  assertEquals(findSpecCollisions([run, host]), [{
    name: "run-1",
    specs: [
      { specName: "host", modelNames: ["workers-b"] },
      { specName: "run", modelNames: ["workers-a"] },
    ],
  }]);
});

Deno.test("findSpecCollisions: one spec per name, or several instances of one spec, is no collision", () => {
  assertEquals(findSpecCollisions([]), []);
  assertEquals(findSpecCollisions([run]), []);
  assertEquals(
    findSpecCollisions([run, { ...run, modelName: "workers-c" }]),
    [],
  );
  assertEquals(
    findSpecCollisions([run, { ...host, name: "other" }]),
    [],
  );
});

Deno.test("findSpecCollisions: lists each instance once, sorted", () => {
  const collisions = findSpecCollisions([
    run,
    host,
    { ...run, modelName: "workers-0" },
    { ...run },
  ]);
  assertEquals(collisions[0].specs[1], {
    specName: "run",
    modelNames: ["workers-0", "workers-a"],
  });
});

Deno.test("formatSpecCollisionWarning: names every colliding name, spec and instance, and the fix", () => {
  const warning = formatSpecCollisionWarning(findSpecCollisions([
    run,
    host,
    { name: "b", specName: "x", modelName: "m1" },
    { name: "b", specName: "y", modelName: "m2" },
  ]));
  assertStringIncludes(warning, '"run-1" has specs "host" (from "workers-b")');
  assertStringIncludes(warning, '"run" (from "workers-a")');
  assertStringIncludes(
    warning,
    '"b" has specs "x" (from "m1"), "y" (from "m2")',
  );
  assertStringIncludes(warning, 'Add specName == "x"');
});

Deno.test("formatSpecCollisionWarning: quotes names so control characters are escaped", () => {
  const warning = formatSpecCollisionWarning(findSpecCollisions([
    { name: "a\u001b[31m", specName: "s1", modelName: "m" },
    { name: "a\u001b[31m", specName: "s2", modelName: "m" },
  ]));
  assertEquals(warning.includes("\u001b"), false);
  assertStringIncludes(warning, '"a\\u001b[31m"');
});

Deno.test("specCollisionsForPredicate: checks records only for a predicate that constrains the name", () => {
  const records = [run, host];
  assertEquals(
    specCollisionsForPredicate(
      'modelType == "@ns/workers" && name == "run-1"',
      records,
    ).length,
    1,
  );
  assertEquals(
    specCollisionsForPredicate(
      'name == "run-1" && specName == "run"',
      records,
    ),
    [],
  );
  assertEquals(
    specCollisionsForPredicate('modelType == "@ns/workers"', records),
    [],
  );
});

Deno.test("specCollisionsForPredicate: skips malformed records and unparseable predicates", () => {
  assertEquals(
    specCollisionsForPredicate('name == "run-1"', [
      run,
      { name: "run-1", specName: 3, modelName: "x" },
      null,
      "text",
    ]),
    [],
  );
  assertEquals(specCollisionsForPredicate("name ==", [run, host]), []);
});

Deno.test("mergeSpecCollisions: unites the specs and instances of each name across sets", () => {
  assertEquals(
    mergeSpecCollisions(
      findSpecCollisions([run, host]),
      undefined,
      findSpecCollisions([
        { ...run, modelName: "workers-c" },
        { ...host, specName: "log" },
      ]),
    ),
    [{
      name: "run-1",
      specs: [
        { specName: "host", modelNames: ["workers-b"] },
        { specName: "log", modelNames: ["workers-b"] },
        { specName: "run", modelNames: ["workers-a", "workers-c"] },
      ],
    }],
  );
  assertEquals(mergeSpecCollisions(), []);
});

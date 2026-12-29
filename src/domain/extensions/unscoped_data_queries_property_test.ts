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
import { detectUnscopedDataQueries } from "./unscoped_data_queries.ts";

const word = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
const space = fc.constantFrom("", " ", "  ");
const join = fc.constantFrom(" && ", " &&\n  ");

const unscoped = fc.tuple(word, word, space, space).map(
  ([type, name, s1, s2]) =>
    `modelType${s1}==${s1}"@ns/${type}"&& name${s2}==${s2}"${name}"`,
);

const quoted = (predicate: string) =>
  fc.constantFrom(
    `'${predicate.replaceAll("\n", " ")}'`,
    `\`${predicate}\``,
  );

Deno.test("detectUnscopedDataQueries: any literal unscoped predicate passed to queryData is flagged", () => {
  fc.assert(
    fc.property(
      unscoped.chain(quoted),
      (literal) => {
        const source = `await context.queryData(${literal});\n`;
        assertEquals(
          detectUnscopedDataQueries("models/m.ts", source).length,
          1,
        );
      },
    ),
  );
});

Deno.test("detectUnscopedDataQueries: adding a specName clause clears any flagged literal", () => {
  fc.assert(
    fc.property(
      fc.tuple(unscoped, word, join).chain(([predicate, spec, and]) =>
        quoted(`${predicate}${and}specName == "${spec}"`)
      ),
      (literal) => {
        const source = `await context.queryData(${literal});\n`;
        assertEquals(detectUnscopedDataQueries("models/m.ts", source), []);
      },
    ),
  );
});

Deno.test("detectUnscopedDataQueries: a predicate that is not a literal is never flagged", () => {
  fc.assert(
    fc.property(
      unscoped,
      fc.constantFrom(
        (p: string) => `const p = '${p}';\nawait context.queryData(p);\n`,
        (p: string) =>
          `const f = () => '${p}';\nawait context.queryData(f());\n`,
        (p: string) => `await context.queryData('${p}' + suffix);\n`,
      ),
      (predicate, write) => {
        assertEquals(
          detectUnscopedDataQueries("models/m.ts", write(predicate)),
          [],
        );
      },
    ),
  );
});

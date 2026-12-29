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
import { z } from "zod";
import { missingRequiredGlobalArgumentIssues } from "./zod_type_coercion.ts";

const FIELD_KINDS = ["required", "optional", "defaulted", "nullable"] as const;
type FieldKind = typeof FIELD_KINDS[number];

function fieldSchema(kind: FieldKind): z.ZodTypeAny {
  switch (kind) {
    case "required":
      return z.string();
    case "optional":
      return z.string().optional();
    case "defaulted":
      return z.string().default("d");
    case "nullable":
      return z.string().nullable();
  }
}

const arbFields = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 8 }).filter((k) => k !== "__proto__"),
  fc.record({
    kind: fc.constantFrom(...FIELD_KINDS),
    present: fc.boolean(),
  }),
  { maxKeys: 8 },
);

Deno.test("missingRequiredGlobalArgumentIssues: names exactly the absent fields that refuse undefined", () => {
  fc.assert(
    fc.property(arbFields, (fields) => {
      const schema = z.object(
        Object.fromEntries(
          Object.entries(fields).map(([key, f]) => [key, fieldSchema(f.kind)]),
        ),
      );
      const args = Object.fromEntries(
        Object.entries(fields)
          .filter(([, f]) => f.present)
          .map(([key]) => [key, "value"]),
      );
      const expected = Object.entries(fields)
        .filter(([, f]) =>
          !f.present && (f.kind === "required" || f.kind === "nullable")
        )
        .map(([key]) => key)
        .sort();
      const named = missingRequiredGlobalArgumentIssues(schema, args)
        .map((issue) => String(issue.path[0]))
        .sort();
      assertEquals(named, expected);
    }),
  );
});

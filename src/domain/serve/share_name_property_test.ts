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
import { ShareName } from "./share_name.ts";

const segment = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
const slug = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,31}$/);

Deno.test("ShareName: every valid name round-trips through parse and its parts", () => {
  fc.assert(
    fc.property(
      segment,
      fc.array(segment, { minLength: 1, maxLength: 3 }),
      slug,
      (collective, rest, share) => {
        const extension = `@${collective}/${rest.join("/")}`;
        const raw = `${extension}/${share}`;
        const name = ShareName.parse(raw);
        assertEquals(name.value, raw);
        assertEquals(name.extension, extension);
        assertEquals(name.share, share);
        assertEquals(ShareName.parse(name.value).equals(name), true);
      },
    ),
  );
});

Deno.test("ShareName: parse accepts a string exactly when problem finds none", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 60 }), (input) => {
      const problem = ShareName.problem(input);
      let parsed: ShareName | undefined;
      try {
        parsed = ShareName.parse(input);
      } catch {
        parsed = undefined;
      }
      assertEquals(parsed === undefined, problem !== undefined);
      if (parsed !== undefined) assertEquals(parsed.value, input);
    }),
  );
});

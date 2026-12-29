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
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import fc from "fast-check";
import { stampVersion2 } from "./serve_config_upgrade.ts";

const KEY = fc.constantFrom(
  "port",
  "host",
  "dashboard",
  "schedule",
  "max-run-duration",
  "auth",
);
const VALUE = fc.oneof(
  fc.integer(),
  fc.boolean(),
  fc.string(),
  fc.dictionary(fc.constantFrom("mode", "admins"), fc.string(), {
    maxKeys: 2,
  }),
);
const COMMENT = fc.option(
  fc.string().filter((s) => !s.includes("\n")).map((s) => `# ${s}`),
);

Deno.test("stampVersion2 property: keeps every original line, adds only version: 2, and a second run changes nothing", () => {
  fc.assert(
    fc.property(
      fc.dictionary(KEY, VALUE, { minKeys: 1, maxKeys: 5 }),
      COMMENT,
      (mapping, comment) => {
        const text = (comment === null ? "" : `${comment}\n`) +
          stringifyYaml(mapping);
        const stamped = stampVersion2(text);
        assertEquals(stamped, `version: 2\n${text}`);
        assertEquals(parseYaml(stamped), { ...mapping, version: 2 });
        assertEquals(stampVersion2(stamped), stamped);
      },
    ),
    { numRuns: 200 },
  );
});

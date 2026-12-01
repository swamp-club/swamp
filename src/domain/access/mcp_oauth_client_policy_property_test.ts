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
import { urlMatchesPattern } from "./mcp_oauth_client_policy.ts";

const segment = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
const host = fc.stringMatching(/^[a-z]{1,10}\.(com|test)$/);

Deno.test("urlMatchesPattern: an exact https pattern matches only itself, whatever host or path is tried", () => {
  fc.assert(
    fc.property(
      host,
      fc.array(segment, { maxLength: 4 }),
      host,
      fc.array(segment, { maxLength: 4 }),
      (h1, p1, h2, p2) => {
        const pattern = `https://${h1}/${p1.join("/")}`;
        const value = `https://${h2}/${p2.join("/")}`;
        const same = new URL(pattern).href === new URL(value).href;
        assertEquals(urlMatchesPattern(pattern, value), same);
      },
    ),
  );
});

Deno.test("urlMatchesPattern: a wildcard never lets another host, scheme or extra segment through", () => {
  fc.assert(
    fc.property(
      host,
      segment,
      host,
      fc.array(segment, { minLength: 1, maxLength: 3 }),
      (h1, s, h2, rest) => {
        const pattern = `https://${h1}/${s}/*`;
        const matched = urlMatchesPattern(
          pattern,
          `https://${h2}/${s}/${rest.join("/")}`,
        );
        assertEquals(matched, h1 === h2 && rest.length === 1);
        assertEquals(
          urlMatchesPattern(pattern, `http://${h1}/${s}/${rest[0]}`),
          false,
        );
      },
    ),
  );
});

Deno.test("urlMatchesPattern: a loopback pattern takes any port but never a lookalike host", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 65535 }),
      segment,
      host,
      (port, path, other) => {
        assertEquals(
          urlMatchesPattern(
            "http://127.0.0.1/**",
            `http://127.0.0.1:${port}/${path}`,
          ),
          true,
        );
        assertEquals(
          urlMatchesPattern(
            "http://127.0.0.1/**",
            `http://127.0.0.1.${other}:${port}/${path}`,
          ),
          false,
        );
        assertEquals(
          urlMatchesPattern(
            "http://localhost/**",
            `http://localhost.${other}/${path}`,
          ),
          false,
        );
      },
    ),
  );
});

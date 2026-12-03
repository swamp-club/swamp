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
import { forwardedClientAddress } from "./client_address.ts";

// an entry a proxy writes is one address: no comma, nothing to trim
const arbProxyEntry = fc.stringMatching(/^[0-9a-f.:[\]]{1,39}$/);
const arbClientHeader = fc.string({ maxLength: 64 });

Deno.test("forwardedClientAddress: what a client sends never changes the address its trusted proxies vouch for", () => {
  fc.assert(
    fc.property(
      arbClientHeader,
      arbClientHeader,
      fc.array(arbProxyEntry, { minLength: 1, maxLength: 4 }),
      (sentA, sentB, appended) => {
        const hops = appended.length;
        const chain = appended.join(", ");
        const read = (sent: string) =>
          forwardedClientAddress(
            sent.length > 0 ? `${sent}, ${chain}` : chain,
            "10.0.0.1",
            hops,
          );
        assertEquals(read(sentA), appended[0]);
        assertEquals(read(sentA), read(sentB));
      },
    ),
  );
});

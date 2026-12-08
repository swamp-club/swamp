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
import { Utf8StreamDecoder } from "./utf8_stream_decoder.ts";

Deno.test("Utf8StreamDecoder: returns what one unflushed decode of all the bytes returns, for any bytes in any reads", () => {
  const byte = fc.oneof(
    fc.constantFrom(
      0x00,
      0x0a,
      0x61,
      0xc3,
      0xa9,
      0xe2,
      0x82,
      0xac,
      0xf0,
      0x9f,
      0x98,
      0x80,
      0xef,
      0xbb,
      0xbf,
      0xff,
    ),
    fc.integer({ min: 0, max: 255 }),
  );
  fc.assert(
    fc.property(
      fc.array(
        fc.array(byte, { maxLength: 12 }).map((bytes) =>
          Uint8Array.from(bytes)
        ),
        { maxLength: 10 },
      ),
      (reads) => {
        const decoder = new Utf8StreamDecoder();
        const streamed = reads.map((read) => decoder.decode(read)).join("");
        const all = new Uint8Array(
          reads.reduce((length, read) => length + read.length, 0),
        );
        let offset = 0;
        for (const read of reads) {
          all.set(read, offset);
          offset += read.length;
        }
        assertEquals(
          streamed,
          new TextDecoder().decode(all, { stream: true }),
        );
      },
    ),
    { numRuns: 5000 },
  );
});

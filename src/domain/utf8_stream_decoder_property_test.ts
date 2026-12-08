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
import { Utf8DecoderStream, Utf8StreamDecoder } from "./utf8_stream_decoder.ts";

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

const reads = fc.array(
  fc.array(byte, { maxLength: 12 }).map((bytes) => Uint8Array.from(bytes)),
  { maxLength: 10 },
);

function concat(pieces: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(
    pieces.reduce((length, piece) => length + piece.length, 0),
  );
  let offset = 0;
  for (const piece of pieces) {
    all.set(piece, offset);
    offset += piece.length;
  }
  return all;
}

Deno.test("Utf8StreamDecoder: returns what one unflushed decode of all the bytes returns, for any bytes in any reads", () => {
  fc.assert(
    fc.property(reads, (pieces) => {
      const decoder = new Utf8StreamDecoder();
      const streamed = pieces.map((piece) => decoder.decode(piece)).join("");
      assertEquals(
        streamed,
        new TextDecoder().decode(concat(pieces), { stream: true }),
      );
    }),
    { numRuns: 5000 },
  );
});

Deno.test("Utf8DecoderStream: yields what one flushed decode of all the bytes returns, for any bytes in any chunks", async () => {
  await fc.assert(
    fc.asyncProperty(reads, async (pieces) => {
      const stream = ReadableStream.from(pieces).pipeThrough(
        new Utf8DecoderStream(),
      );
      let streamed = "";
      for await (const text of stream) streamed += text;
      assertEquals(streamed, new TextDecoder().decode(concat(pieces)));
    }),
    { numRuns: 2000 },
  );
});

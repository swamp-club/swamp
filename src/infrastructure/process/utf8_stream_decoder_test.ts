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
import { Utf8StreamDecoder } from "./utf8_stream_decoder.ts";

function decodeReads(reads: number[][]): string {
  const decoder = new Utf8StreamDecoder();
  return reads.map((read) => decoder.decode(Uint8Array.from(read))).join("");
}

Deno.test("Utf8StreamDecoder: strips a BOM leading the stream", () => {
  assertEquals(decodeReads([[0xef, 0xbb, 0xbf, 0x61]]), "a");
});

Deno.test("Utf8StreamDecoder: strips a leading BOM split across the first reads", () => {
  assertEquals(decodeReads([[0xef], [0xbb], [0xbf, 0x61]]), "a");
});

Deno.test("Utf8StreamDecoder: strips a leading BOM after empty reads", () => {
  assertEquals(decodeReads([[], [], [0xef, 0xbb, 0xbf, 0x61]]), "a");
});

Deno.test("Utf8StreamDecoder: keeps a BOM that starts a later read", () => {
  assertEquals(decodeReads([[0x00], [0xef, 0xbb, 0xbf]]), "\u0000\ufeff");
});

Deno.test("Utf8StreamDecoder: keeps a second BOM after a leading one", () => {
  assertEquals(
    decodeReads([[0xef, 0xbb, 0xbf], [0xef, 0xbb, 0xbf, 0x61]]),
    "\ufeffa",
  );
});

Deno.test("Utf8StreamDecoder: drops a sequence cut off at the end, as an unflushed decode does", () => {
  assertEquals(decodeReads([[0x61], [0xe2, 0x82]]), "a");
});

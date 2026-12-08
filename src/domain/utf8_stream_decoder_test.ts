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
import { Utf8DecoderStream, Utf8StreamDecoder } from "./utf8_stream_decoder.ts";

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

Deno.test("Utf8StreamDecoder: keeps one BOM of two that lead the stream, as a whole decode does", () => {
  assertEquals(decodeReads([[0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]]), "﻿");
});

Deno.test("Utf8StreamDecoder.end: flushes a sequence cut off at the end to U+FFFD", () => {
  const decoder = new Utf8StreamDecoder();
  assertEquals(decoder.decode(Uint8Array.from([0x61, 0xe2, 0x82])), "a");
  assertEquals(decoder.end(), "�");
});

Deno.test("Utf8StreamDecoder.end: flushes a cut-off leading BOM to U+FFFD before any output", () => {
  const decoder = new Utf8StreamDecoder();
  assertEquals(decoder.decode(Uint8Array.from([0xef, 0xbb])), "");
  assertEquals(decoder.end(), "�");
});

async function streamChunks(chunks: number[][]): Promise<string[]> {
  const out: string[] = [];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk));
      controller.close();
    },
  }).pipeThrough(new Utf8DecoderStream());
  for await (const text of stream) out.push(text);
  return out;
}

Deno.test("Utf8DecoderStream: keeps a BOM that starts a later chunk", async () => {
  assertEquals(
    (await streamChunks([[0x61], [0xef, 0xbb, 0xbf, 0x62]])).join(""),
    "a﻿b",
  );
});

Deno.test("Utf8DecoderStream: strips a leading BOM split across chunks", async () => {
  assertEquals(
    (await streamChunks([[0xef, 0xbb], [0xbf, 0x61]])).join(""),
    "a",
  );
});

Deno.test("Utf8DecoderStream: enqueues nothing for chunks that decode to no text", async () => {
  assertEquals(await streamChunks([[], [0xe2], [0x82, 0xac], []]), ["€"]);
});

Deno.test("Utf8DecoderStream: flushes a sequence cut off at the end to U+FFFD, as TextDecoderStream does", async () => {
  assertEquals(await streamChunks([[0x61, 0xe2, 0x82]]), ["a", "�"]);
});

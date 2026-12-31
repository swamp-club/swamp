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

import {
  assertPinnedSet,
  productionSourceFiles,
  ROOT,
  SRC_DIR,
  toPosixPath,
} from "./arch_fitness_helpers.ts";
import { relative } from "@std/path";

// Deno's streaming decoder drops a BOM that starts a later chunk; the others
// decode once on a fresh decoder, and file_masking.ts, which must refuse
// invalid text, sets ignoreBOM
const PINNED_STREAMING_DECODES = [
  "src/domain/data/content_encoding.ts",
  "src/domain/models/file_masking.ts",
  "src/domain/utf8_stream_decoder.ts",
  "src/infrastructure/process/process_executor.ts",
];

const STREAMING_DECODE = /\bstream\s*:\s*true\b/;
const TEXT_DECODER_STREAM = /\bnew\s+TextDecoderStream\s*\(/;

Deno.test("utf8 stream decode: no production file constructs a TextDecoderStream", async () => {
  const found: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    if (TEXT_DECODER_STREAM.test(await Deno.readTextFile(path))) {
      found.push(toPosixPath(relative(ROOT, path)));
    }
  }
  assertPinnedSet(
    found,
    [],
    "TextDecoderStream construction",
    "Use Utf8DecoderStream from src/domain/utf8_stream_decoder.ts, which keeps " +
      "a U+FEFF that starts a later chunk.",
  );
});

Deno.test("utf8 stream decode: only pinned files decode with stream true", async () => {
  const found: string[] = [];
  for await (const path of productionSourceFiles(SRC_DIR)) {
    if (STREAMING_DECODE.test(await Deno.readTextFile(path))) {
      found.push(toPosixPath(relative(ROOT, path)));
    }
  }
  assertPinnedSet(
    found,
    PINNED_STREAMING_DECODES,
    "Streaming TextDecoder decodes",
    "Decode chunk by chunk with Utf8StreamDecoder from " +
      "src/domain/utf8_stream_decoder.ts. Pin a file only when it decodes once " +
      "on a fresh decoder.",
  );
});

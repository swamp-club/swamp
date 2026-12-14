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

import { assert } from "@std/assert";
import fc from "fast-check";
import { escapeControlCharacters } from "../../domain/control_characters.ts";
import type { DataVersionsData } from "../../libswamp/data/versions.ts";
import { createDataVersionsRenderer } from "./data_versions.ts";
import {
  assertNoControlCharacters,
  captureRaw,
} from "../output/terminal_output_test_helpers.ts";

const text = fc.string({
  unit: fc.oneof(
    fc.constantFrom("\x00", "\x07", "\x1b", "\x7f", "\x9b", "\n", "\r", "["),
    fc.constantFrom("\x1b[31m", "\x1b[2J", "\x1b]0;title\x07", "\x9b31m"),
    fc.fullUnicode(),
  ),
});

const dataArb = fc.record({
  dataName: text,
  modelId: text,
  modelName: text,
  modelType: text,
  versions: fc.array(
    fc.record({
      version: fc.nat(),
      createdAt: text,
      size: fc.option(fc.nat(), { nil: undefined }),
      checksum: fc.option(text, { nil: undefined }),
      isLatest: fc.boolean(),
    }),
    { minLength: 1, maxLength: 4 },
  ),
  total: fc.nat(),
});

Deno.test("LogDataVersionsRenderer: no remote control character reaches the terminal, and every printed value is still there escaped", () => {
  fc.assert(
    fc.property(dataArb, (data: DataVersionsData) => {
      const output = captureRaw(() =>
        createDataVersionsRenderer("log").handlers().completed({
          kind: "completed",
          data,
        })
      );

      assertNoControlCharacters(output);
      const printed = [
        data.dataName,
        data.modelName,
        data.modelType,
        ...data.versions.flatMap((v) => [
          v.createdAt,
          ...(v.checksum === undefined ? [] : [v.checksum.slice(0, 12)]),
        ]),
      ];
      for (const value of printed) {
        const escaped = escapeControlCharacters(value);
        assert(
          output.includes(escaped),
          `${JSON.stringify(escaped)} missing from the output`,
        );
      }
    }),
  );
});

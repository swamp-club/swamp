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

import { assert, assertEquals } from "@std/assert";
import {
  fitSimilarDivider,
  SIMILAR_LIMIT,
  splitPickerMatches,
} from "./picker_match.ts";

const label = (item: string) => item;

Deno.test("splitPickerMatches: no terms means the word matches and nothing similar", () => {
  const items = ["alpha", "bravo"];
  assertEquals(splitPickerMatches(items, items, label, []), {
    matches: items,
    similar: [],
  });
});

Deno.test("splitPickerMatches: word matches keep their order and never repeat as similar", () => {
  const candidates = ["web-b", "wexb", "web-a"];
  const words = ["web-b", "web-a"];
  assertEquals(splitPickerMatches(candidates, words, label, ["web"]), {
    matches: ["web-b", "web-a"],
    similar: ["wexb"],
  });
});

Deno.test("splitPickerMatches: only candidates can be similar", () => {
  const result = splitPickerMatches(["wexb"], [], label, ["web"]);
  assertEquals(result.similar, ["wexb"]);
  assertEquals(splitPickerMatches([], [], label, ["web"]).similar, []);
});

Deno.test("splitPickerMatches: similar is capped, best match first", () => {
  const candidates = Array.from(
    { length: SIMILAR_LIMIT + 10 },
    (_, i) => `w${"x".repeat(i)}eb`,
  ).reverse();
  const { similar } = splitPickerMatches(candidates, [], label, ["web"]);
  assertEquals(similar.length, SIMILAR_LIMIT);
  // listed last, the contiguous candidate still scores best
  assertEquals(similar[0], "web");
});

Deno.test("splitPickerMatches: the label decides what fuzzy matching reads", () => {
  const items = [{ name: "cache", id: "0d0b0000-0000-4000-8000-000000000000" }];
  const byName = splitPickerMatches(items, [], (i) => i.name, ["db"]);
  assertEquals(byName.similar, []);
  const byId = splitPickerMatches(items, [], (i) => `${i.name} ${i.id}`, [
    "db",
  ]);
  assertEquals(byId.similar, items);
});

Deno.test("fitSimilarDivider: without similar rows the window is unchanged", () => {
  assertEquals(fitSimilarDivider(3, 5, 30, 4, undefined), { start: 3, end: 8 });
});

Deno.test("fitSimilarDivider: no divider fits in one row", () => {
  assertEquals(fitSimilarDivider(0, 1, 10, 0, 0), { start: 0, end: 1 });
});

Deno.test("fitSimilarDivider: a short list shows every row and the divider", () => {
  assertEquals(fitSimilarDivider(0, 10, 4, 0, 2), {
    start: 0,
    end: 4,
    dividerAt: 2,
  });
});

Deno.test("fitSimilarDivider: a divider off screen takes no row", () => {
  assertEquals(fitSimilarDivider(0, 5, 30, 0, 20), { start: 0, end: 5 });
  assertEquals(fitSimilarDivider(22, 5, 30, 24, 20), { start: 22, end: 27 });
});

Deno.test("fitSimilarDivider: on screen, the row farthest from the selection gives way", () => {
  assertEquals(fitSimilarDivider(0, 5, 10, 0, 2), {
    start: 0,
    end: 4,
    dividerAt: 2,
  });
  assertEquals(fitSimilarDivider(0, 5, 10, 4, 2), {
    start: 1,
    end: 5,
    dividerAt: 2,
  });
});

Deno.test("fitSimilarDivider: the divider can close the window, ahead of a hidden similar row", () => {
  assertEquals(fitSimilarDivider(0, 5, 10, 0, 4), {
    start: 0,
    end: 4,
    dividerAt: 4,
  });
});

Deno.test("fitSimilarDivider: never overflows the height, and the selection stays visible", () => {
  for (let total = 1; total <= 8; total++) {
    for (let height = 1; height <= 9; height++) {
      for (let similarStart = 0; similarStart < total; similarStart++) {
        for (let selected = 0; selected < total; selected++) {
          const maxStart = Math.max(0, total - height);
          for (let start = 0; start <= maxStart; start++) {
            if (selected < start || selected >= start + height) continue;
            const w = fitSimilarDivider(
              start,
              height,
              total,
              selected,
              similarStart,
            );
            const rows = w.end - w.start + (w.dividerAt === undefined ? 0 : 1);
            const at = JSON.stringify({
              total,
              height,
              similarStart,
              selected,
              start,
            });
            assert(rows <= height, `overflow ${at}`);
            assert(
              rows === Math.min(height, total + 1) || height < 2 && rows === 1,
              `wasted a row ${at}`,
            );
            assert(
              selected >= w.start && selected < w.end,
              `selection hidden ${at}`,
            );
            if (w.dividerAt !== undefined) {
              assert(
                w.start <= w.dividerAt && w.dividerAt <= w.end,
                `divider outside ${at}`,
              );
            }
          }
        }
      }
    }
  }
});

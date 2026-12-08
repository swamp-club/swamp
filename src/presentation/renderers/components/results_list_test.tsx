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

// deno-lint-ignore verbatim-module-syntax
import React from "react";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { ResultsList } from "./results_list.tsx";

function list(props: {
  rows: string[];
  start: number;
  total: number;
  dividerAt?: number;
  similarStart?: number;
}): string {
  const end = props.start + props.rows.length;
  const picker = render(
    <ResultsList<string>
      visibleItems={props.rows}
      selectedIndex={props.start}
      scrollMetrics={{
        hasMoreAbove: props.start > 0,
        hasMoreBelow: end < props.total,
        moreAboveCount: props.start,
        moreBelowCount: props.total - end,
      }}
      renderLine={(item) => <Text>{item}</Text>}
      width={60}
      dividerAt={props.dividerAt}
      similarStart={props.similarStart}
    />,
  );
  const frame = picker.lastFrame() ?? "";
  picker.unmount();
  return frame;
}

Deno.test("ResultsList: the more-below count says how many hidden rows are similar", () => {
  const frame = list({
    rows: ["m0", "m1", "m2"],
    start: 0,
    total: 10,
    similarStart: 5,
  });
  assertStringIncludes(frame, "... 7 more below (5 similar)");
  assertEquals(frame.includes("── similar ──"), false);
});

Deno.test("ResultsList: hidden matches alone leave the more-below count plain", () => {
  const frame = list({ rows: ["m0", "m1"], start: 0, total: 6 });
  assertStringIncludes(frame, "... 4 more below");
  assertEquals(frame.includes("similar"), false);
});

Deno.test("ResultsList: a divider equal to the window's end follows the last row", () => {
  const frame = list({
    rows: ["m0", "m1"],
    start: 0,
    total: 5,
    dividerAt: 2,
    similarStart: 2,
  });
  const divider = frame.indexOf("── similar ──");
  assert(divider > frame.indexOf("m1"), "the divider follows the last row");
  assert(divider < frame.indexOf("more below"), "and precedes the count");
  assertStringIncludes(frame, "... 3 more below (3 similar)");
});
